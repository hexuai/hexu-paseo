import { readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { writePrivateFileAtomic } from "../private-files.js";

export const WORKSPACE_SANDBOX_LEDGER_VERSION = 1;
const LEDGER_FILENAME = "workspace-sandboxes.json";

const WorkspaceLedgerEntrySchema = z
  .object({
    cgroupPaths: z.array(z.string()).default([]),
    systemdSlices: z.array(z.string()).default([]),
    windowsJobNames: z.array(z.string()).default([]),
    pidFiles: z.array(z.string()).default([]),
  })
  .strict();

const WorkspaceSandboxLedgerSchema = z
  .object({
    version: z.number().int().positive(),
    workspaces: z.record(z.string(), WorkspaceLedgerEntrySchema).default({}),
  })
  .strict();

export interface WorkspaceSandboxLedgerEntry {
  cgroupPaths: string[];
  systemdSlices: string[];
  windowsJobNames: string[];
  pidFiles: string[];
}

export function emptyLedgerEntry(): WorkspaceSandboxLedgerEntry {
  return {
    cgroupPaths: [],
    systemdSlices: [],
    windowsJobNames: [],
    pidFiles: [],
  };
}

/**
 * Tracks active per-workspace containment resources on disk (mode 0600) so a replacement
 * daemon after `tp restart --keep-terminals` can still tear down pre-restart workspace
 * cgroups, slices, jobs, or process-group PID files on archive.
 */
export class WorkspaceSandboxLedger {
  private readonly filePath: string;
  private workspaces = new Map<string, WorkspaceSandboxLedgerEntry>();
  private loaded = false;
  private readOnlyNewerVersion = false;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(paseoHome: string) {
    this.filePath = path.join(paseoHome, LEDGER_FILENAME);
  }

  get path(): string {
    return this.filePath;
  }

  async load(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    let raw: string;
    try {
      raw = await readFile(this.filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      return;
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch {
      return;
    }
    if (
      typeof parsedJson === "object" &&
      parsedJson !== null &&
      "version" in parsedJson &&
      typeof (parsedJson as { version?: unknown }).version === "number" &&
      (parsedJson as { version: number }).version > WORKSPACE_SANDBOX_LEDGER_VERSION
    ) {
      // Leave non-cache data from newer versions untouched.
      this.readOnlyNewerVersion = true;
      return;
    }
    const parsed = WorkspaceSandboxLedgerSchema.safeParse(parsedJson);
    if (!parsed.success || parsed.data.version !== WORKSPACE_SANDBOX_LEDGER_VERSION) return;
    for (const [workspaceId, entry] of Object.entries(parsed.data.workspaces)) {
      this.workspaces.set(workspaceId, {
        cgroupPaths: [...new Set(entry.cgroupPaths)],
        systemdSlices: [...new Set(entry.systemdSlices)],
        windowsJobNames: [...new Set(entry.windowsJobNames)],
        pidFiles: [...new Set(entry.pidFiles)],
      });
    }
  }

  get(workspaceId: string): WorkspaceSandboxLedgerEntry | undefined {
    const entry = this.workspaces.get(workspaceId);
    if (!entry) return undefined;
    return {
      cgroupPaths: [...entry.cgroupPaths],
      systemdSlices: [...entry.systemdSlices],
      windowsJobNames: [...entry.windowsJobNames],
      pidFiles: [...entry.pidFiles],
    };
  }

  listWorkspaceIds(): string[] {
    return [...this.workspaces.keys()];
  }

  async record(
    workspaceId: string,
    field: keyof WorkspaceSandboxLedgerEntry,
    value: string,
  ): Promise<void> {
    await this.load();
    const existing = this.workspaces.get(workspaceId) ?? emptyLedgerEntry();
    if (existing[field].includes(value)) return;
    existing[field].push(value);
    this.workspaces.set(workspaceId, existing);
    await this.flush();
  }

  async remove(workspaceId: string): Promise<void> {
    await this.load();
    if (!this.workspaces.delete(workspaceId)) return;
    await this.flush();
  }

  private flush(): Promise<void> {
    if (this.readOnlyNewerVersion) return Promise.resolve();
    const snapshot = {
      version: WORKSPACE_SANDBOX_LEDGER_VERSION,
      workspaces: Object.fromEntries(this.workspaces.entries()),
    };
    const payload = `${JSON.stringify(snapshot, null, 2)}\n`;
    const next = this.writeQueue.then(async () => {
      await writePrivateFileAtomic(this.filePath, payload);
      return undefined;
    });
    this.writeQueue = next.catch(() => {});
    return next;
  }
}
