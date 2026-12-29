import { execFile } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { LaunchWrap } from "../../utils/launch-wrap.js";
import { ensurePrivateDirectoryAsync } from "../private-files.js";
import { daemonHomeTag, workspaceSandboxTag } from "./config.js";

const execFileAsync = promisify(execFile);

export const WORKSPACE_SANDBOX_ID_ENV = "PASEO_WORKSPACE_SANDBOX_ID";
export const WORKSPACE_SANDBOX_HOME_ENV = "PASEO_WORKSPACE_SANDBOX_HOME";

// Records the child's PID before execing the real command so teardown can signal both the
// tracked PID/process-group and any env-tagged double-forked survivors.
const PID_RECORD_TRAMPOLINE = 'printf "%d\\n" "$$" >> "$1" && shift && exec "$@"';

const GRACE_WAIT_MS = 400;
const POLL_MS = 25;

function readTextSync(filePath: string): string | undefined {
  try {
    return readFileSync(filePath, "utf8");
  } catch {
    return undefined;
  }
}

function collectProtectedPids(): Set<number> {
  const protectedPids = new Set<number>([process.pid]);
  if (process.platform === "linux") {
    let current = process.pid;
    for (let depth = 0; depth < 64 && current > 1; depth += 1) {
      const status = readTextSync(`/proc/${current}/status`);
      const ppid = Number(/^PPid:\s+(\d+)/m.exec(status ?? "")?.[1] ?? 0);
      if (!Number.isInteger(ppid) || ppid <= 1 || protectedPids.has(ppid)) break;
      protectedPids.add(ppid);
      current = ppid;
    }
  } else if (process.ppid > 1) {
    protectedPids.add(process.ppid);
  }
  return protectedPids;
}

async function readProcessGroupId(pid: number): Promise<number | null> {
  if (process.platform === "linux") {
    try {
      const stat = await readFile(`/proc/${pid}/stat`, "utf8");
      const close = stat.lastIndexOf(")");
      if (close < 0) return null;
      const fields = stat
        .slice(close + 2)
        .trim()
        .split(/\s+/);
      // After "(comm)": state(0) ppid(1) pgrp(2)
      const pgid = Number(fields[2]);
      return Number.isInteger(pgid) && pgid > 1 ? pgid : null;
    } catch {
      return null;
    }
  }
  try {
    const { stdout } = await execFileAsync("ps", ["-o", "pgid=", "-p", String(pid)], {
      timeout: 2_000,
    });
    const pgid = Number(stdout.trim());
    return Number.isInteger(pgid) && pgid > 1 ? pgid : null;
  } catch {
    return null;
  }
}

// A zombie still answers kill(pid, 0). Linux appends the state after the last
// closing parenthesis because the process name itself can contain parentheses.
export function isTerminatedLinuxProcess(stat: string): boolean {
  const end = stat.lastIndexOf(")");
  if (end < 0) return false;
  const state = stat.slice(end + 1).trimStart()[0];
  return state === "Z" || state === "X";
}

async function isPidAlive(pid: number): Promise<boolean> {
  try {
    process.kill(pid, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
  if (process.platform !== "linux") return true;
  try {
    return !isTerminatedLinuxProcess(await readFile(`/proc/${pid}/stat`, "utf8"));
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
}

/**
 * Finds live processes carrying both `PASEO_WORKSPACE_SANDBOX_HOME=<homeTag>` and
 * `PASEO_WORKSPACE_SANDBOX_ID=<workspaceId>` (catches `setsid()` / double-forked orphans).
 */
async function findEnvTaggedProcesses(
  homeTag: string,
  workspaceId: string,
  protectedPids: ReadonlySet<number>,
): Promise<number[]> {
  const homeNeedle = `${WORKSPACE_SANDBOX_HOME_ENV}=${homeTag}`;
  const wsNeedle = `${WORKSPACE_SANDBOX_ID_ENV}=${workspaceId}`;
  const found: number[] = [];

  if (process.platform === "linux") {
    let entries: string[];
    try {
      entries = readdirSync("/proc");
    } catch {
      return found;
    }
    for (const entry of entries) {
      if (!/^\d+$/.test(entry)) continue;
      const pid = Number(entry);
      if (protectedPids.has(pid)) continue;
      let raw: string;
      try {
        raw = readFileSync(`/proc/${entry}/environ`, "utf8");
      } catch {
        continue;
      }
      if (!raw.includes(wsNeedle) || !raw.includes(homeNeedle)) continue;
      const vars = raw.split("\0");
      if (vars.includes(homeNeedle) && vars.includes(wsNeedle)) {
        found.push(pid);
      }
    }
    return found;
  }

  if (process.platform === "darwin") {
    try {
      const uid = process.getuid?.();
      const args =
        uid !== undefined
          ? ["eww", "-u", String(uid), "-o", "pid=,command="]
          : ["eww", "-o", "pid=,command="];
      const { stdout } = await execFileAsync("ps", args, {
        timeout: 5_000,
        maxBuffer: 8 * 1024 * 1024,
      });
      for (const line of stdout.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const match = /^(\d+)\s+(.*)$/.exec(trimmed);
        if (!match) continue;
        const pid = Number(match[1]);
        if (!Number.isInteger(pid) || pid <= 1 || protectedPids.has(pid)) continue;
        const text = ` ${match[2]} `;
        if (text.includes(` ${homeNeedle} `) && text.includes(` ${wsNeedle} `)) {
          found.push(pid);
        }
      }
    } catch {
      // Best-effort sweep on macOS.
    }
  }

  return found;
}

/**
 * Best-effort POSIX containment backend (macOS primary, Linux fallback when cgroup/systemd
 * are unavailable). Tracks process groups and tags children with workspace env markers so
 * teardown reaps both direct trees and double-forked / `setsid()` survivors.
 * Does NOT enforce hard aggregate RAM/CPU/tasks ceilings.
 */
export class PosixProcessGroupBackend {
  readonly kind = "process-group" as const;
  readonly enforcesResourceLimits = false;
  private readonly dir: string;
  private readonly homeTag: string;

  constructor(paseoHome: string) {
    this.dir = path.join(paseoHome, "workspace-sandboxes");
    this.homeTag = daemonHomeTag(paseoHome);
  }

  pidFilePath(workspaceId: string): string {
    return path.join(this.dir, `${workspaceSandboxTag(workspaceId)}.pids`);
  }

  async ensureWorkspace(workspaceId: string): Promise<{
    pidFile: string;
    wrap: LaunchWrap;
    env: Record<string, string>;
  }> {
    await ensurePrivateDirectoryAsync(this.dir);
    const pidFile = this.pidFilePath(workspaceId);
    return {
      pidFile,
      wrap: ["/bin/sh", "-c", PID_RECORD_TRAMPOLINE, "paseo-ws-pg", pidFile],
      env: {
        [WORKSPACE_SANDBOX_HOME_ENV]: this.homeTag,
        [WORKSPACE_SANDBOX_ID_ENV]: workspaceId,
      },
    };
  }

  async teardownWorkspace(workspaceId: string, pidFiles: readonly string[]): Promise<void> {
    const protectedPids = collectProtectedPids();
    const selfPgid = await readProcessGroupId(process.pid);
    const targetPids = new Set<number>();
    const targetPgids = new Set<number>();

    const allPidFiles = new Set([this.pidFilePath(workspaceId), ...pidFiles]);
    for (const file of allPidFiles) {
      let raw: string;
      try {
        raw = await readFile(file, "utf8");
      } catch {
        continue;
      }
      for (const line of raw.split(/\s+/)) {
        const pid = Number.parseInt(line, 10);
        if (!Number.isInteger(pid) || pid <= 1 || protectedPids.has(pid)) continue;
        if (!(await isPidAlive(pid))) continue;
        targetPids.add(pid);
        const pgid = await readProcessGroupId(pid);
        if (pgid !== null && pgid !== selfPgid && !protectedPids.has(pgid)) {
          targetPgids.add(pgid);
        }
      }
    }

    const envPids = await findEnvTaggedProcesses(this.homeTag, workspaceId, protectedPids);
    for (const pid of envPids) {
      targetPids.add(pid);
      const pgid = await readProcessGroupId(pid);
      if (pgid !== null && pgid !== selfPgid && !protectedPids.has(pgid)) {
        targetPgids.add(pgid);
      }
    }

    const sendSignal = (signal: NodeJS.Signals): void => {
      for (const pgid of targetPgids) {
        try {
          process.kill(-pgid, signal);
        } catch {
          // Process group already gone.
        }
      }
      for (const pid of targetPids) {
        try {
          process.kill(pid, signal);
        } catch {
          // Process already gone.
        }
      }
    };

    if (targetPids.size > 0 || targetPgids.size > 0) {
      sendSignal("SIGTERM");
      const deadline = Date.now() + GRACE_WAIT_MS;
      while (Date.now() < deadline) {
        if (!(await Promise.all([...targetPids].map(isPidAlive))).some(Boolean)) break;
        await new Promise((resolve) => setTimeout(resolve, POLL_MS));
      }
      // Second sweep for any process forked during SIGTERM grace.
      for (const pid of await findEnvTaggedProcesses(this.homeTag, workspaceId, protectedPids)) {
        targetPids.add(pid);
      }
      sendSignal("SIGKILL");
    }

    for (const file of allPidFiles) {
      await rm(file, { force: true }).catch(() => {});
    }
  }
}
