import {
  accessSync,
  constants as fsConstants,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { mkdir, readdir, readFile, rmdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { LaunchWrap } from "../../utils/launch-wrap.js";
import { daemonHomeTag, workspaceSandboxTag, type WorkspaceSandboxLimits } from "./config.js";

export const CGROUP_FS_ROOT = "/sys/fs/cgroup";
export const WORKSPACE_CGROUP_ROOT_ENV = "PASEO_WORKSPACE_CGROUP_ROOT";
export const DAEMON_CGROUP_ROOT_ENV = "PASEO_DAEMON_CGROUP_ROOT";

const CPU_PERIOD_USEC = 100_000;
const MIN_CPU_QUOTA_USEC = 1_000;
const WORKSPACE_CPU_WEIGHT = "100";
const TEARDOWN_TIMEOUT_MS = 5_000;
const TEARDOWN_POLL_MS = 25;

// POSIX pre-exec trampoline: writes "0" (current process) to the workspace's cgroup.procs
// before execing the real command so all children, threads, and double-forked daemons
// are born inside the workspace cgroup with zero parent-side race.
const CGROUP_TRAMPOLINE = 'printf "0\\n" > "$1" && shift && exec "$@"';

export interface LinuxWorkspaceCgroupStats {
  path: string;
  memoryCurrentBytes: number | null;
  memoryMaxBytes: number | null;
  swapCurrentBytes: number | null;
  swapMaxBytes: number | null;
  pidsCurrent: number | null;
  pidsMax: number | null;
  cpuUsageUsec: number | null;
  oomKills: number | null;
}

function readTextSync(filePath: string): string | undefined {
  try {
    return readFileSync(filePath, "utf8");
  } catch {
    return undefined;
  }
}

async function readText(filePath: string): Promise<string | undefined> {
  try {
    return await readFile(filePath, "utf8");
  } catch {
    return undefined;
  }
}

function isWritableDir(dirPath: string): boolean {
  try {
    accessSync(dirPath, fsConstants.R_OK | fsConstants.W_OK | fsConstants.X_OK);
    return existsSync(path.join(dirPath, "cgroup.controllers"));
  } catch {
    return false;
  }
}

/**
 * Validates that a cgroup directory path is strictly inside `/sys/fs/cgroup/` and looks
 * like a Paseo workspace cgroup leaf (`ws_...`), preventing accidental kills of unrelated cgroups.
 */
export function isSafeWorkspaceCgroupPath(cgroupDir: string): boolean {
  const normalized = path.posix.normalize(cgroupDir);
  if (!normalized.startsWith(`${CGROUP_FS_ROOT}/`)) return false;
  if (normalized === CGROUP_FS_ROOT) return false;
  const leaf = path.posix.basename(normalized);
  return leaf.startsWith("ws_");
}

function collectSelfAndAncestors(): Set<number> {
  const protectedPids = new Set<number>([process.pid]);
  let current = process.pid;
  for (let depth = 0; depth < 64 && current > 1; depth += 1) {
    const status = readTextSync(`/proc/${current}/status`);
    const ppid = Number(/^PPid:\s+(\d+)/m.exec(status ?? "")?.[1] ?? 0);
    if (!Number.isInteger(ppid) || ppid <= 1 || protectedPids.has(ppid)) break;
    protectedPids.add(ppid);
    current = ppid;
  }
  return protectedPids;
}

function enableAvailableControllers(cgroupDir: string): string[] {
  const available = (readTextSync(path.join(cgroupDir, "cgroup.controllers")) ?? "")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  const desired = ["memory", "cpu", "pids"].filter((controller) => available.includes(controller));
  if (desired.length === 0) return [];
  try {
    writeFileSync(
      path.join(cgroupDir, "cgroup.subtree_control"),
      desired.map((controller) => `+${controller}`).join(" "),
    );
    return desired;
  } catch {
    // Try enabling individually in case one controller is blocked by kernel policy.
    const enabled: string[] = [];
    for (const controller of desired) {
      try {
        writeFileSync(path.join(cgroupDir, "cgroup.subtree_control"), `+${controller}`);
        enabled.push(controller);
      } catch {
        // Ignore unavailable controller.
      }
    }
    return enabled;
  }
}

/**
 * Probes for a usable Linux cgroup v2 directory where per-workspace child cgroups can be created:
 * 1. Explicit `PASEO_WORKSPACE_CGROUP_ROOT` exported by `tp start` / `tp restart`.
 * 2. Sibling `workspaces/` next to the daemon's own `daemon/` leaf cgroup.
 * 3. Direct writable `/sys/fs/cgroup` (e.g. root container without `tp`), creating
 *    `/sys/fs/cgroup/paseo-workspaces-<homeTag>`.
 */
export function discoverLinuxCgroupWorkspaceRoot(input: {
  paseoHome: string;
  env?: NodeJS.ProcessEnv;
  selfCgroupPath?: string;
}): string | null {
  if (process.platform !== "linux") return null;
  if (!existsSync(path.join(CGROUP_FS_ROOT, "cgroup.controllers"))) return null;

  const env = input.env ?? process.env;
  const envRoot = env[WORKSPACE_CGROUP_ROOT_ENV]?.trim();
  if (envRoot) {
    const normalized = path.posix.normalize(envRoot);
    if (normalized.startsWith(`${CGROUP_FS_ROOT}/`) && isWritableDir(normalized)) {
      enableAvailableControllers(normalized);
      return normalized;
    }
  }

  const selfRel =
    input.selfCgroupPath ?? /^0::(.*)$/m.exec(readTextSync("/proc/self/cgroup") ?? "")?.[1]?.trim();
  if (selfRel && selfRel.endsWith("/daemon")) {
    const parentAbs = path.posix.join(CGROUP_FS_ROOT, path.posix.dirname(selfRel));
    const workspacesAbs = path.posix.join(parentAbs, "workspaces");
    if (isWritableDir(workspacesAbs)) {
      enableAvailableControllers(workspacesAbs);
      return workspacesAbs;
    }
  }

  // Direct cgroupfs root fallback (e.g. root in a container without tp).
  if (isWritableDir(CGROUP_FS_ROOT)) {
    const directRoot = path.posix.join(
      CGROUP_FS_ROOT,
      `paseo-workspaces-${daemonHomeTag(input.paseoHome)}`,
    );
    try {
      mkdirSync(directRoot, { recursive: true });
      enableAvailableControllers(CGROUP_FS_ROOT);
      enableAvailableControllers(directRoot);
      if (isWritableDir(directRoot)) {
        return directRoot;
      }
    } catch {
      // Not permitted at cgroupfs root.
    }
  }

  return null;
}

export class LinuxCgroupBackend {
  readonly kind = "cgroup" as const;
  readonly root: string;
  readonly controllers: readonly string[];

  constructor(root: string) {
    this.root = path.posix.normalize(root);
    this.controllers = enableAvailableControllers(this.root);
    if (this.controllers.length === 0) {
      const subtree = (readTextSync(path.join(this.root, "cgroup.subtree_control")) ?? "")
        .trim()
        .split(/\s+/)
        .filter(Boolean);
      this.controllers = subtree;
    }
  }

  workspaceDir(workspaceId: string): string {
    return path.posix.join(this.root, workspaceSandboxTag(workspaceId));
  }

  async ensureWorkspace(
    workspaceId: string,
    limits: WorkspaceSandboxLimits,
  ): Promise<{ path: string; wrap: LaunchWrap }> {
    const wsDir = this.workspaceDir(workspaceId);
    await mkdir(wsDir, { recursive: true });
    await this.applyLimitsToDir(wsDir, limits);
    const procsPath = path.posix.join(wsDir, "cgroup.procs");
    return {
      path: wsDir,
      wrap: ["/bin/sh", "-c", CGROUP_TRAMPOLINE, "paseo-ws-cgroup", procsPath],
    };
  }

  async applyLimitsToDir(wsDir: string, limits: WorkspaceSandboxLimits): Promise<void> {
    if (!isSafeWorkspaceCgroupPath(wsDir)) return;
    const controllersRaw = await readText(path.posix.join(wsDir, "cgroup.controllers"));
    if (controllersRaw === undefined) return;
    const available = new Set(controllersRaw.trim().split(/\s+/).filter(Boolean));

    const writeControl = async (file: string, value: string, optional = false): Promise<void> => {
      try {
        await writeFile(path.posix.join(wsDir, file), value, "utf8");
      } catch (error) {
        if (!optional) throw error;
      }
    };

    if (available.has("memory")) {
      await writeControl(
        "memory.max",
        limits.memoryBytes !== undefined ? String(limits.memoryBytes) : "max",
      );
      await writeControl(
        "memory.swap.max",
        limits.swapBytes !== undefined ? String(limits.swapBytes) : "max",
        true,
      );
      // Keep OOM kills scoped to the offending process inside this workspace.
      await writeControl("memory.oom.group", "0", true);
    }

    if (available.has("cpu")) {
      const cpuValue =
        limits.cpuCores !== undefined
          ? `${Math.max(MIN_CPU_QUOTA_USEC, Math.round(limits.cpuCores * CPU_PERIOD_USEC))} ${CPU_PERIOD_USEC}`
          : `max ${CPU_PERIOD_USEC}`;
      await writeControl("cpu.max", cpuValue);
      await writeControl("cpu.weight", WORKSPACE_CPU_WEIGHT, true);
    }

    if (available.has("pids")) {
      await writeControl("pids.max", limits.tasks !== undefined ? String(limits.tasks) : "max");
    }
  }

  async teardownPath(wsDir: string): Promise<void> {
    if (!isSafeWorkspaceCgroupPath(wsDir)) return;
    if (!existsSync(wsDir)) return;

    const killFile = path.posix.join(wsDir, "cgroup.kill");
    const procsFile = path.posix.join(wsDir, "cgroup.procs");
    const eventsFile = path.posix.join(wsDir, "cgroup.events");
    const protectedPids = collectSelfAndAncestors();

    const killAll = async (): Promise<void> => {
      // Defensive check: never invoke cgroup.kill on a cgroup containing this daemon.
      const currentProcs = await readCgroupPids(procsFile);
      if (currentProcs.some((pid) => protectedPids.has(pid))) {
        return;
      }
      try {
        await writeFile(killFile, "1", "utf8");
        return;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT") {
          // Pre-5.14 kernel without cgroup.kill, or cgroup already removed.
        } else {
          // Fall through to PID-by-PID kill.
        }
      }
      for (const pid of currentProcs) {
        if (protectedPids.has(pid)) continue;
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Already exited.
        }
      }
    };

    const deadline = Date.now() + TEARDOWN_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (!existsSync(wsDir)) return;
      await killAll();
      const events = await readText(eventsFile);
      const pids = await readCgroupPids(procsFile);
      const populatedZero = events !== undefined && /\bpopulated\s+0\b/.test(events);
      if (pids.length === 0 && (populatedZero || events === undefined)) {
        break;
      }
      await delay(TEARDOWN_POLL_MS);
    }

    // Remove the empty workspace cgroup directory (retrying briefly while kernel reaps).
    for (let attempt = 0; attempt < 20; attempt += 1) {
      try {
        await rmdir(wsDir);
        break;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT") break;
        if (code !== "EBUSY" && code !== "ENOTEMPTY") break;
        await killAll();
        await delay(TEARDOWN_POLL_MS);
      }
    }

    // If this workspace cgroup lived under a previous daemon scope's `workspaces/` dir,
    // remove that parent `workspaces/` dir once it becomes empty.
    const parentDir = path.posix.dirname(wsDir);
    if (parentDir !== this.root && path.posix.basename(parentDir) === "workspaces") {
      try {
        const entries = await readdir(parentDir);
        if (entries.every((name) => !name.startsWith("ws_"))) {
          await rmdir(parentDir);
        }
      } catch {
        // Still busy or already gone.
      }
    }
  }

  async readStats(wsDir: string): Promise<LinuxWorkspaceCgroupStats | null> {
    if (!isSafeWorkspaceCgroupPath(wsDir) || !existsSync(wsDir)) return null;
    const parseOptNum = (raw: string | undefined): number | null => {
      const trimmed = raw?.trim();
      if (!trimmed || trimmed === "max") return null;
      const num = Number(trimmed);
      return Number.isFinite(num) ? num : null;
    };
    const [memCur, memMax, swapCur, swapMax, pidsCur, pidsMax, cpuStat, memEvents] =
      await Promise.all([
        readText(path.posix.join(wsDir, "memory.current")),
        readText(path.posix.join(wsDir, "memory.max")),
        readText(path.posix.join(wsDir, "memory.swap.current")),
        readText(path.posix.join(wsDir, "memory.swap.max")),
        readText(path.posix.join(wsDir, "pids.current")),
        readText(path.posix.join(wsDir, "pids.max")),
        readText(path.posix.join(wsDir, "cpu.stat")),
        readText(path.posix.join(wsDir, "memory.events")),
      ]);
    const cpuUsage = /^usage_usec\s+(\d+)/m.exec(cpuStat ?? "")?.[1];
    const oomKills = /^oom_kill\s+(\d+)/m.exec(memEvents ?? "")?.[1];
    return {
      path: wsDir,
      memoryCurrentBytes: parseOptNum(memCur),
      memoryMaxBytes: parseOptNum(memMax),
      swapCurrentBytes: parseOptNum(swapCur),
      swapMaxBytes: parseOptNum(swapMax),
      pidsCurrent: parseOptNum(pidsCur),
      pidsMax: parseOptNum(pidsMax),
      cpuUsageUsec: cpuUsage !== undefined ? Number(cpuUsage) : null,
      oomKills: oomKills !== undefined ? Number(oomKills) : null,
    };
  }
}

async function readCgroupPids(procsFile: string): Promise<number[]> {
  const raw = await readText(procsFile);
  if (!raw) return [];
  return raw
    .trim()
    .split(/\s+/)
    .map((line) => Number.parseInt(line, 10))
    .filter((pid) => Number.isInteger(pid) && pid > 0);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
