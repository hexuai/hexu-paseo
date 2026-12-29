import { execFile, spawnSync } from "node:child_process";
import { accessSync, constants as fsConstants, existsSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { LaunchWrap } from "../../utils/launch-wrap.js";
import { daemonHomeTag, workspaceSandboxTag, type WorkspaceSandboxLimits } from "./config.js";

const execFileAsync = promisify(execFile);

const SAFE_SLICE_RE = /^paseo-[a-f0-9]{8}-ws_[a-zA-Z0-9_]+\.slice$/;

function findExecutableOnPath(name: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const pathEnv = env.PATH ?? "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, name);
    try {
      accessSync(candidate, fsConstants.X_OK);
      return candidate;
    } catch {
      // Keep searching.
    }
  }
  return null;
}

export interface SystemdProbeResult {
  systemdRunPath: string;
  systemctlPath: string;
  useUserBus: boolean;
  version: number;
}

export function probeLinuxSystemd(): SystemdProbeResult | null {
  if (process.platform !== "linux") return null;
  if (!existsSync("/run/systemd/system")) return null;
  const systemdRunPath = findExecutableOnPath("systemd-run");
  const systemctlPath = findExecutableOnPath("systemctl");
  if (!systemdRunPath || !systemctlPath) return null;

  const versionRes = spawnSync(systemdRunPath, ["--version"], { encoding: "utf8" });
  if (versionRes.status !== 0) return null;
  const version = Number(/^systemd (\d+)/.exec(versionRes.stdout ?? "")?.[1] ?? 0);
  const useUserBus = process.getuid?.() !== 0;
  const userFlags = useUserBus ? ["--user"] : [];

  const probe = spawnSync(
    systemdRunPath,
    [...userFlags, "--scope", "--quiet", "--collect", "--", "/bin/true"],
    { encoding: "utf8", timeout: 5_000 },
  );
  if (probe.status !== 0) return null;

  return { systemdRunPath, systemctlPath, useUserBus, version };
}

export function isSafeWorkspaceSliceName(sliceName: string): boolean {
  return SAFE_SLICE_RE.test(sliceName);
}

export class LinuxSystemdBackend {
  readonly kind = "systemd" as const;
  private readonly homeTag: string;

  constructor(
    paseoHome: string,
    private readonly probe: SystemdProbeResult,
  ) {
    this.homeTag = daemonHomeTag(paseoHome);
  }

  sliceName(workspaceId: string): string {
    return `paseo-${this.homeTag}-${workspaceSandboxTag(workspaceId)}.slice`;
  }

  async ensureWorkspace(
    workspaceId: string,
    limits: WorkspaceSandboxLimits,
  ): Promise<{ slice: string; wrap: LaunchWrap }> {
    const slice = this.sliceName(workspaceId);
    await this.applyLimitsToSlice(slice, limits);
    const userFlags = this.probe.useUserBus ? ["--user"] : [];
    const oomArgs = this.probe.version >= 253 ? ["-p", "OOMPolicy=continue"] : [];
    const wrap: LaunchWrap = [
      this.probe.systemdRunPath,
      ...userFlags,
      "--scope",
      "--quiet",
      "--collect",
      `--slice=${slice}`,
      ...oomArgs,
      "--",
    ];
    return { slice, wrap };
  }

  async applyLimitsToSlice(slice: string, limits: WorkspaceSandboxLimits): Promise<void> {
    if (!isSafeWorkspaceSliceName(slice)) return;
    const userFlags = this.probe.useUserBus ? ["--user"] : [];
    const properties: string[] = [
      `MemoryMax=${limits.memoryBytes !== undefined ? String(limits.memoryBytes) : "infinity"}`,
      `MemorySwapMax=${limits.swapBytes !== undefined ? String(limits.swapBytes) : "infinity"}`,
      `CPUQuota=${limits.cpuCores !== undefined ? `${Math.max(1, Math.round(limits.cpuCores * 100))}%` : ""}`,
      `TasksMax=${limits.tasks !== undefined ? String(limits.tasks) : "infinity"}`,
    ];
    await execFileAsync(
      this.probe.systemctlPath,
      [...userFlags, "set-property", "--runtime", slice, ...properties],
      { timeout: 5_000 },
    );
  }

  async teardownSlice(slice: string): Promise<void> {
    if (!isSafeWorkspaceSliceName(slice)) return;
    const userFlags = this.probe.useUserBus ? ["--user"] : [];
    try {
      await execFileAsync(this.probe.systemctlPath, [...userFlags, "stop", slice], {
        timeout: 10_000,
      });
    } catch {
      // Slice already stopped or gone.
    }
  }
}
