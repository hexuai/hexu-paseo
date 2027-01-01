import { constants } from "node:fs";
import { lstat, mkdir, mkdtemp, open, opendir, realpath, rename } from "node:fs/promises";
import path from "node:path";
import type { PluginStorageOperation, PluginStorageResult } from "@getpaseo/protocol/messages";

const scopes = ["settings", "data"] as const;
type Scope = (typeof scopes)[number];
const maxEntries = 500;
const maxDepth = 16;
const maxPreviewBytes = 512 * 1024;

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

function parts(relative: string): string[] {
  const segments = relative.split("/");
  if (
    segments.length > maxDepth ||
    segments.some(
      (segment) =>
        !segment ||
        segment === "." ||
        segment === ".." ||
        /[\\:]/.test(segment) ||
        segment.includes("\0") ||
        (process.platform === "win32" && /[. ]$/.test(segment)),
    )
  ) {
    throw new Error("Invalid plugin storage path");
  }
  return segments;
}

async function metadata(target: string) {
  const stat = await lstat(target);
  if (stat.isSymbolicLink()) throw new Error("Plugin storage symlinks are not supported");
  return stat;
}

/** Keep each Linux directory pinned while resolving its children. */
async function inDirectory<T>(directory: string, work: (base: string) => Promise<T>): Promise<T> {
  const stat = await metadata(directory);
  if (!stat.isDirectory()) throw new Error("Expected a plugin storage directory");
  if (process.platform !== "linux") {
    if ((await realpath(directory)) !== directory)
      throw new Error("Unsafe plugin storage directory");
    return work(directory);
  }
  const handle = await open(
    directory,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  try {
    return await work(`/proc/self/fd/${handle.fd}`);
  } finally {
    await handle.close();
  }
}

async function beneath<T>(
  base: string,
  segments: readonly string[],
  work: (target: string) => Promise<T>,
): Promise<T> {
  const [name, ...rest] = segments;
  if (!name) throw new Error("Missing plugin storage path");
  const target = path.join(base, name);
  if (!rest.length) return work(target);
  return inDirectory(target, (directory) => beneath(directory, rest, work));
}

type Listing = Extract<PluginStorageResult, { kind: "list" }>;

interface Scan {
  entries: Listing["entries"];
  totalBytes: number;
  scanned: number;
  truncated: boolean;
}

async function scanDirectory(
  directory: string,
  scope: Scope,
  prefix: string,
  depth: number,
  scan: Scan,
): Promise<void> {
  await inDirectory(directory, async (base) => {
    const children = await opendir(base);
    for await (const child of children) {
      if (++scan.scanned > maxEntries) {
        scan.truncated = true;
        break;
      }
      if (child.isSymbolicLink()) continue;
      const target = path.join(base, child.name);
      const relative = prefix + child.name;
      let stat;
      try {
        parts(relative);
        stat = await lstat(target);
      } catch (error) {
        if (missing(error)) continue;
        if (error instanceof Error && error.message === "Invalid plugin storage path") continue;
        throw error;
      }
      if (!stat.isDirectory() && !stat.isFile()) continue;
      const size = stat.isFile() ? Math.min(stat.size, Number.MAX_SAFE_INTEGER) : 0;
      scan.entries.push({
        scope,
        path: relative,
        size,
        modifiedAt: stat.mtime.toISOString(),
        directory: stat.isDirectory(),
      });
      scan.totalBytes = Math.min(scan.totalBytes + size, Number.MAX_SAFE_INTEGER);
      if (stat.isDirectory()) {
        if (depth < maxDepth) await scanDirectory(target, scope, relative + "/", depth + 1, scan);
        else scan.truncated = true;
      }
    }
  });
}

async function listStorage(home: string, base: string, pluginId: string): Promise<Listing> {
  const roots = {
    settings: path.join(home, "plugin-settings", pluginId),
    data: path.join(home, "plugin-data", pluginId),
  };
  const scan: Scan = { entries: [], totalBytes: 0, scanned: 0, truncated: false };
  for (const scope of scopes) {
    try {
      await beneath(base, [`plugin-${scope}`, pluginId], (root) =>
        scanDirectory(root, scope, "", 1, scan),
      );
    } catch (error) {
      if (!missing(error)) throw error;
    }
  }
  const { entries, totalBytes, truncated } = scan;
  entries.sort((a, b) => a.scope.localeCompare(b.scope) || a.path.localeCompare(b.path));
  return { kind: "list", roots, entries, totalBytes, truncated };
}

async function readPreview(target: string): Promise<PluginStorageResult> {
  const stat = await metadata(target);
  if (!stat.isFile() || stat.nlink !== 1) throw new Error("Expected a regular plugin file");
  const file = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = await file.stat();
    if (!opened.isFile() || opened.nlink !== 1) throw new Error("Expected a regular plugin file");
    const buffer = Buffer.alloc(maxPreviewBytes + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await file.read(buffer, length, buffer.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    const truncated = length > maxPreviewBytes;
    const bytes = buffer.subarray(0, Math.min(length, maxPreviewBytes));
    if (bytes.includes(0)) return { kind: "preview", binary: true, truncated };
    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes, { stream: truncated });
      return { kind: "preview", text, binary: false, truncated };
    } catch {
      return { kind: "preview", binary: true, truncated };
    }
  } finally {
    await file.close();
  }
}

async function moveToBackup(
  base: string,
  destination: string,
  pluginId: string,
  scope: Scope,
  relative: string[],
): Promise<void> {
  await beneath(base, [`plugin-${scope}`, pluginId, ...relative], async (target) => {
    const stat = await metadata(target);
    if (!stat.isDirectory() && (!stat.isFile() || !relative.length)) {
      throw new Error("Unsupported plugin storage entry");
    }
    const saved = path.join(destination, scope, ...relative);
    if (relative.length) await mkdir(path.dirname(saved), { recursive: true, mode: 0o700 });
    // Rename removes and backs up the entry in one operation, or leaves the source in place.
    await rename(target, saved);
  });
}

async function backUpStorage(
  home: string,
  base: string,
  pluginId: string,
  operation: Extract<PluginStorageOperation, { kind: "delete" | "clear" }>,
  relative: string[],
): Promise<PluginStorageResult> {
  const selected = operation.scope === "all" ? scopes : [operation.scope];
  const backupRoot = path.join(base, "cleanup-backups");
  try {
    await mkdir(backupRoot, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code !== "EEXIST") throw error;
  }
  return inDirectory(backupRoot, async (backupBase) => {
    const backup = await mkdtemp(
      path.join(backupBase, `plugin-storage-${pluginId}-${Date.now()}-`),
    );
    const backupPath = path.join(home, "cleanup-backups", path.basename(backup));
    try {
      await inDirectory(backup, async (destination) => {
        for (const scope of selected) {
          try {
            await moveToBackup(base, destination, pluginId, scope, relative);
          } catch (error) {
            if (operation.kind !== "clear" || !missing(error)) throw error;
          }
        }
      });
    } catch (error) {
      throw new Error(`Storage change failed (backup: ${backupPath}): ${String(error)}`, {
        cause: error,
      });
    }
    return { kind: "changed", backupPath };
  });
}

export async function managePluginStorage(
  home: string,
  pluginId: string,
  operation: PluginStorageOperation,
): Promise<PluginStorageResult> {
  if (!/^[a-z][a-z0-9-]*$/.test(pluginId) || pluginId.length > 128) {
    throw new Error("Invalid plugin ID");
  }
  const relative = "path" in operation ? parts(operation.path) : [];
  const canonicalHome = await realpath(home);
  return inDirectory(canonicalHome, (base) => {
    switch (operation.kind) {
      case "list":
        return listStorage(canonicalHome, base, pluginId);
      case "preview":
        return beneath(base, [`plugin-${operation.scope}`, pluginId, ...relative], readPreview);
      case "delete":
      case "clear":
        return backUpStorage(canonicalHome, base, pluginId, operation, relative);
    }
  });
}
