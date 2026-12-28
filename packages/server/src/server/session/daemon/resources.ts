import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export interface ResourcePsi {
  someAvg10: number;
  someAvg60: number;
  someAvg300: number;
  fullAvg10: number;
  fullAvg60: number;
  fullAvg300: number;
}

export interface ResourceProcess {
  pid: number;
  parent: number;
  started: number;
  name: string;
  args: string;
  ownerKind: "agent" | "terminal" | "script" | "paseo";
  ownerId?: string;
  ownerCwd?: string;
  ownerWorkspace?: string;
  ownerName?: string;
  cpu: number;
  memory: number;
  diskRead: number;
  diskWrite: number;
  listeningPorts?: number[];
}

export interface ResourceMount {
  mountPoint: string;
  fstype: string;
  source: string;
  readOnly: boolean;
  totalBytes: number;
  availBytes: number;
  usedBytes: number;
  filesTotal?: number;
  filesFree?: number;
}

export interface ResourceNvme {
  device: string;
  model: string;
  tempC: number | null;
  warnC: number | null;
  critC: number | null;
  linkSpeed: string;
  linkWidth: string;
}

export interface ResourceNetIface {
  name: string;
  rxBps: number;
  txBps: number;
}

export interface ResourcesSnapshot {
  hostname: string;
  platform: string;
  sampledAtMs: number;
  cores: number;
  totalMemory: number;
  availableMemory: number;
  swapTotal: number;
  swapUsed: number;
  zramOrigBytes: number;
  zramComprBytes: number;
  zramCount: number;
  oomKillsDelta: number;
  dirtyBytes: number;
  writebackBytes: number;
  pageCacheBytes: number;
  diskTotal: number | null;
  diskFree: number | null;
  inotifyInstances: number;
  inotifyWatches: number;
  inotifyMaxWatches: number;
  inotifyMaxInstances: number;
  psiCpu: ResourcePsi | null;
  psiMem: ResourcePsi | null;
  psiIo: ResourcePsi | null;
  netTotalRxBps: number;
  netTotalTxBps: number;
  netIfaces: ResourceNetIface[];
  nvme: ResourceNvme[];
  mounts: ResourceMount[];
  processes: ResourceProcess[];
}

interface PrevSampleState {
  sampledAtMs: number;
  procTicks: Map<string, { ticks: number; readBytes: number; writeBytes: number }>;
  netTotals: Map<string, { rx: number; tx: number }>;
  oomKills: number | null;
}

const LOCAL_FS_TYPES = new Set([
  "btrfs",
  "ext4",
  "ext3",
  "ext2",
  "xfs",
  "zfs",
  "f2fs",
  "bcachefs",
  "vfat",
  "exfat",
  "ntfs3",
  "apfs",
]);

const SKIP_MOUNT_PREFIXES = ["/proc", "/sys", "/dev", "/run/credentials", "/snap"];
const STATFS_TIMEOUT_MS = 250;
const MAX_TRACKED_FDS = 256;
const CLK_TCK = 100;

let prevState: PrevSampleState | null = null;

async function readText(filePath: string): Promise<string | null> {
  try {
    return await fs.readFile(filePath, "utf8");
  } catch {
    return null;
  }
}

export function parsePsiText(text: string): ResourcePsi | null {
  let someAvg10 = 0;
  let someAvg60 = 0;
  let someAvg300 = 0;
  let fullAvg10 = 0;
  let fullAvg60 = 0;
  let fullAvg300 = 0;
  let found = false;

  for (const line of text.split("\n")) {
    const parts = line.trim().split(/\s+/);
    const kind = parts[0];
    if (kind !== "some" && kind !== "full") {
      continue;
    }
    found = true;
    for (const tok of parts.slice(1)) {
      const [k, v] = tok.split("=");
      const num = Number(v);
      if (!Number.isFinite(num)) continue;
      if (kind === "some") {
        if (k === "avg10") someAvg10 = num;
        else if (k === "avg60") someAvg60 = num;
        else if (k === "avg300") someAvg300 = num;
      } else {
        if (k === "avg10") fullAvg10 = num;
        else if (k === "avg60") fullAvg60 = num;
        else if (k === "avg300") fullAvg300 = num;
      }
    }
  }

  return found ? { someAvg10, someAvg60, someAvg300, fullAvg10, fullAvg60, fullAvg300 } : null;
}

export function parseNetDevText(text: string): Map<string, { rx: number; tx: number }> {
  const out = new Map<string, { rx: number; tx: number }>();
  for (const line of text.split("\n").slice(2)) {
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    const name = line.slice(0, colon).trim();
    if (!name || name === "lo") continue;
    const cols = line
      .slice(colon + 1)
      .trim()
      .split(/\s+/);
    if (cols.length < 10) continue;
    const rx = Number(cols[0]);
    const tx = Number(cols[8]);
    if (Number.isFinite(rx) && Number.isFinite(tx)) {
      out.set(name, { rx, tx });
    }
  }
  return out;
}

export function parseListeningTcpText(text: string): Map<number, number> {
  const inodes = new Map<number, number>();
  for (const line of text.split("\n").slice(1)) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 10 || cols[3] !== "0A") continue;
    const addr = cols[1];
    const colon = addr.lastIndexOf(":");
    if (colon < 0) continue;
    const port = Number.parseInt(addr.slice(colon + 1), 16);
    const inode = Number.parseInt(cols[9], 10);
    if (Number.isFinite(port) && port > 0 && Number.isFinite(inode) && inode > 0) {
      inodes.set(inode, port);
    }
  }
  return inodes;
}

function parseMeminfo(text: string): {
  total: number;
  avail: number;
  swapTotal: number;
  swapFree: number;
  dirty: number;
  writeback: number;
  cached: number;
} {
  let total = 0;
  let avail = 0;
  let swapTotal = 0;
  let swapFree = 0;
  let dirty = 0;
  let writeback = 0;
  let cached = 0;
  for (const line of text.split("\n")) {
    const m = /^([^:]+):\s+(\d+)/.exec(line);
    if (!m) continue;
    const bytes = Number(m[2]) * 1024;
    switch (m[1]) {
      case "MemTotal":
        total = bytes;
        break;
      case "MemAvailable":
        avail = bytes;
        break;
      case "SwapTotal":
        swapTotal = bytes;
        break;
      case "SwapFree":
        swapFree = bytes;
        break;
      case "Dirty":
        dirty = bytes;
        break;
      case "Writeback":
        writeback = bytes;
        break;
      case "Cached":
        cached = bytes;
        break;
    }
  }
  return { total, avail, swapTotal, swapFree, dirty, writeback, cached };
}

function parseOomKills(vmstat: string): number | null {
  for (const line of vmstat.split("\n")) {
    if (line.startsWith("oom_kill ")) {
      const val = Number(line.slice("oom_kill ".length).trim());
      return Number.isFinite(val) ? val : null;
    }
  }
  return null;
}

async function statfsWithTimeout(
  target: string,
): Promise<{ total: number; avail: number; filesTotal: number; filesFree: number } | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const stats = await Promise.race([
      fs.statfs(target),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), STATFS_TIMEOUT_MS);
        timer.unref?.();
      }),
    ]);
    if (!stats) return null;
    const bsize = Number(stats.bsize);
    return {
      total: Number(stats.blocks) * bsize,
      avail: Number(stats.bavail) * bsize,
      filesTotal: Number(stats.files),
      filesFree: Number(stats.ffree),
    };
  } catch {
    return null;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function collectZram(): Promise<{ orig: number; compr: number; count: number }> {
  let orig = 0;
  let compr = 0;
  let count = 0;
  try {
    const entries = await fs.readdir("/sys/block");
    for (const name of entries) {
      if (!name.startsWith("zram")) continue;
      const text = await readText(`/sys/block/${name}/mm_stat`);
      if (!text) continue;
      const cols = text.trim().split(/\s+/);
      if (cols.length < 2) continue;
      const o = Number(cols[0]);
      const c = Number(cols[1]);
      if (Number.isFinite(o) && Number.isFinite(c) && (o > 0 || c > 0)) {
        orig += o;
        compr += c;
        count += 1;
      }
    }
  } catch {
    // Ignore when /sys/block is unavailable.
  }
  return { orig, compr, count };
}

async function collectNvme(): Promise<ResourceNvme[]> {
  const out: ResourceNvme[] = [];
  try {
    const entries = await fs.readdir("/sys/class/nvme");
    for (const dev of entries.sort()) {
      if (!dev.startsWith("nvme")) continue;
      const base = `/sys/class/nvme/${dev}`;
      const [modelRaw, speedRaw, widthRaw] = await Promise.all([
        readText(`${base}/model`),
        readText(`${base}/device/current_link_speed`),
        readText(`${base}/device/current_link_width`),
      ]);
      let tempC: number | null = null;
      let warnC: number | null = null;
      let critC: number | null = null;
      try {
        const children = await fs.readdir(base);
        const hwmon = children.find((c) => c.startsWith("hwmon"));
        if (hwmon) {
          const [t, w, c] = await Promise.all([
            readText(`${base}/${hwmon}/temp1_input`),
            readText(`${base}/${hwmon}/temp1_max`),
            readText(`${base}/${hwmon}/temp1_crit`),
          ]);
          if (t) {
            const n = Number(t.trim());
            if (Number.isFinite(n)) tempC = n / 1000;
          }
          if (w) {
            const n = Number(w.trim());
            if (Number.isFinite(n)) warnC = n / 1000;
          }
          if (c) {
            const n = Number(c.trim());
            if (Number.isFinite(n)) critC = n / 1000;
          }
        }
      } catch {
        // Ignore missing hwmon.
      }
      out.push({
        device: dev,
        model: (modelRaw ?? "").trim(),
        tempC,
        warnC,
        critC,
        linkSpeed: (speedRaw ?? "").trim(),
        linkWidth: (widthRaw ?? "").trim(),
      });
    }
  } catch {
    // Ignore when /sys/class/nvme is unavailable.
  }
  return out;
}

async function collectMountsLinux(): Promise<ResourceMount[]> {
  const text = await readText("/proc/self/mountinfo");
  if (!text) return [];
  const seenSources = new Set<string>();
  const candidates: Array<{
    mountPoint: string;
    fstype: string;
    source: string;
    readOnly: boolean;
  }> = [];

  for (const line of text.split("\n")) {
    const sep = line.indexOf(" - ");
    if (sep < 0) continue;
    const left = line.slice(0, sep).split(" ");
    const right = line.slice(sep + 3).split(" ");
    if (left.length < 6 || right.length < 2) continue;
    const mountPoint = left[4].replace(/\\040/g, " ");
    const opts = left[5].split(",");
    const fstype = right[0];
    const source = right[1];
    if (!LOCAL_FS_TYPES.has(fstype)) continue;
    if (SKIP_MOUNT_PREFIXES.some((p) => mountPoint === p || mountPoint.startsWith(`${p}/`))) {
      continue;
    }
    const dedupKey = `${fstype}:${source}`;
    if (seenSources.has(dedupKey)) continue;
    seenSources.add(dedupKey);
    candidates.push({
      mountPoint,
      fstype,
      source,
      readOnly: opts.includes("ro"),
    });
  }

  const results = await Promise.all(
    candidates.slice(0, 16).map(async (c) => {
      const s = await statfsWithTimeout(c.mountPoint);
      if (!s || s.total <= 0) return null;
      return {
        mountPoint: c.mountPoint,
        fstype: c.fstype,
        source: c.source,
        readOnly: c.readOnly,
        totalBytes: s.total,
        availBytes: s.avail,
        usedBytes: Math.max(0, s.total - s.avail),
        filesTotal: s.filesTotal,
        filesFree: s.filesFree,
      } satisfies ResourceMount;
    }),
  );

  return results.filter((m): m is NonNullable<typeof m> => m !== null);
}

interface RawProcEntry {
  pid: number;
  parent: number;
  started: number;
  name: string;
  ticks: number;
  rssBytes: number;
}

function parseProcStat(pid: number, text: string): RawProcEntry | null {
  const open = text.indexOf("(");
  const close = text.lastIndexOf(")");
  if (open < 0 || close <= open) return null;
  const name = text.slice(open + 1, close);
  const fields = text
    .slice(close + 2)
    .trim()
    .split(/\s+/);
  if (fields.length < 22) return null;
  const parent = Number(fields[1]);
  const utime = Number(fields[11]);
  const stime = Number(fields[12]);
  const started = Number(fields[19]);
  const rssPages = Number(fields[21]);
  if (
    !Number.isFinite(parent) ||
    !Number.isFinite(utime) ||
    !Number.isFinite(stime) ||
    !Number.isFinite(started)
  ) {
    return null;
  }
  return {
    pid,
    parent,
    started,
    name,
    ticks: utime + stime,
    rssBytes: Number.isFinite(rssPages) ? rssPages * 4096 : 0,
  };
}

function parseOwnerFromEnv(envBuf: Buffer): {
  ownerKind: "agent" | "terminal" | "script" | "paseo";
  ownerId?: string;
  ownerCwd?: string;
  ownerWorkspace?: string;
  ownerName?: string;
} | null {
  const text = envBuf.toString("utf8");
  let agentId: string | undefined;
  let agentCwd: string | undefined;
  let terminalId: string | undefined;
  let scriptName: string | undefined;
  let workspaceId: string | undefined;
  for (const part of text.split("\0")) {
    if (part.startsWith("PASEO_AGENT_ID=")) agentId = part.slice("PASEO_AGENT_ID=".length);
    else if (part.startsWith("PASEO_AGENT_CWD=")) agentCwd = part.slice("PASEO_AGENT_CWD=".length);
    else if (part.startsWith("PASEO_TERMINAL_ID="))
      terminalId = part.slice("PASEO_TERMINAL_ID=".length);
    else if (part.startsWith("PASEO_SCRIPT_NAME="))
      scriptName = part.slice("PASEO_SCRIPT_NAME=".length);
    else if (part.startsWith("PASEO_WORKSPACE_ID="))
      workspaceId = part.slice("PASEO_WORKSPACE_ID=".length);
  }
  if (agentId) {
    return { ownerKind: "agent", ownerId: agentId, ownerCwd: agentCwd, ownerWorkspace: workspaceId };
  }
  if (scriptName) {
    return { ownerKind: "script", ownerName: scriptName, ownerWorkspace: workspaceId };
  }
  if (terminalId) {
    return { ownerKind: "terminal", ownerId: terminalId, ownerWorkspace: workspaceId };
  }
  return null;
}

async function collectLinuxProcesses(
  elapsedSec: number,
  prevTicks: Map<string, { ticks: number; readBytes: number; writeBytes: number }>,
): Promise<{
  processes: ResourceProcess[];
  nextTicks: Map<string, { ticks: number; readBytes: number; writeBytes: number }>;
  inotifyInstances: number;
  inotifyWatches: number;
}> {
  const nextTicks = new Map<string, { ticks: number; readBytes: number; writeBytes: number }>();
  let entries: string[];
  try {
    entries = await fs.readdir("/proc");
  } catch {
    return { processes: [], nextTicks, inotifyInstances: 0, inotifyWatches: 0 };
  }

  const pids = entries
    .filter((e) => /^\d+$/.test(e))
    .map((e) => Number(e))
    .filter((n) => Number.isFinite(n) && n > 0);

  const rawByPid = new Map<number, RawProcEntry>();
  await Promise.all(
    pids.map(async (pid) => {
      const stat = await readText(`/proc/${pid}/stat`);
      if (!stat) return;
      const parsed = parseProcStat(pid, stat);
      if (parsed) rawByPid.set(pid, parsed);
    }),
  );

  // Identify tracked PIDs: descendants of the daemon process or any PID carrying PASEO_* env vars.
  const daemonPid = process.pid;
  const descendants = new Set<number>([daemonPid]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const [pid, info] of rawByPid) {
      if (!descendants.has(pid) && descendants.has(info.parent)) {
        descendants.add(pid);
        grew = true;
      }
    }
  }

  const [tcp4, tcp6] = await Promise.all([
    readText("/proc/net/tcp"),
    readText("/proc/net/tcp6"),
  ]);
  const listeningInodes = new Map<number, number>();
  if (tcp4) {
    for (const [inode, port] of parseListeningTcpText(tcp4)) listeningInodes.set(inode, port);
  }
  if (tcp6) {
    for (const [inode, port] of parseListeningTcpText(tcp6)) listeningInodes.set(inode, port);
  }

  const ownerByPid = new Map<
    number,
    {
      ownerKind: "agent" | "terminal" | "script" | "paseo";
      ownerId?: string;
      ownerCwd?: string;
      ownerWorkspace?: string;
      ownerName?: string;
    }
  >();

  // Probe environ for daemon descendants plus any other readable PID (usually just same-UID).
  await Promise.all(
    Array.from(rawByPid.keys()).map(async (pid) => {
      try {
        const envBuf = await fs.readFile(`/proc/${pid}/environ`);
        const owner = parseOwnerFromEnv(envBuf);
        if (owner) {
          ownerByPid.set(pid, owner);
          return;
        }
      } catch {
        // EACCES for other users' PIDs; skip silently.
      }
      if (descendants.has(pid)) {
        ownerByPid.set(pid, { ownerKind: "paseo" });
      }
    }),
  );

  // Inherit agent/terminal/script owner down the process tree.
  for (const pid of ownerByPid.keys()) {
    if (ownerByPid.get(pid)?.ownerKind !== "paseo") continue;
    let cur = rawByPid.get(pid)?.parent;
    let hops = 0;
    while (cur && hops < 32) {
      const parentOwner = ownerByPid.get(cur);
      if (parentOwner && parentOwner.ownerKind !== "paseo") {
        ownerByPid.set(pid, parentOwner);
        break;
      }
      cur = rawByPid.get(cur)?.parent;
      hops += 1;
    }
  }

  let inotifyInstances = 0;
  let inotifyWatches = 0;
  const processes: ResourceProcess[] = [];

  await Promise.all(
    Array.from(ownerByPid.entries()).map(async ([pid, owner]) => {
      const raw = rawByPid.get(pid);
      if (!raw) return;
      const [cmdBuf, ioText] = await Promise.all([
        fs.readFile(`/proc/${pid}/cmdline`).catch(() => null),
        readText(`/proc/${pid}/io`),
      ]);
      let args = "";
      if (cmdBuf && cmdBuf.length > 0) {
        const parts = cmdBuf
          .toString("utf8")
          .split("\0")
          .filter((s) => s.length > 0);
        args = parts.slice(1).join(" ").slice(0, 240);
      }

      let readBytes = 0;
      let writeBytes = 0;
      if (ioText) {
        for (const line of ioText.split("\n")) {
          if (line.startsWith("read_bytes:")) {
            readBytes = Number(line.slice("read_bytes:".length).trim()) || 0;
          } else if (line.startsWith("write_bytes:")) {
            writeBytes = Number(line.slice("write_bytes:".length).trim()) || 0;
          }
        }
      }

      const key = `${pid}:${raw.started}`;
      const prev = prevTicks.get(key);
      nextTicks.set(key, { ticks: raw.ticks, readBytes, writeBytes });

      let cpu = 0;
      let diskRead = 0;
      let diskWrite = 0;
      if (prev && elapsedSec > 0.05) {
        const dticks = Math.max(0, raw.ticks - prev.ticks);
        cpu = (dticks / CLK_TCK / elapsedSec) * 100;
        diskRead = Math.max(0, readBytes - prev.readBytes) / elapsedSec;
        diskWrite = Math.max(0, writeBytes - prev.writeBytes) / elapsedSec;
      }

      const ports: number[] = [];
      try {
        const fds = await fs.readdir(`/proc/${pid}/fd`);
        for (const fd of fds.slice(0, MAX_TRACKED_FDS)) {
          let target: string;
          try {
            target = await fs.readlink(`/proc/${pid}/fd/${fd}`);
          } catch {
            continue;
          }
          if (target.startsWith("socket:[") && target.endsWith("]")) {
            const inode = Number(target.slice(8, -1));
            const port = listeningInodes.get(inode);
            if (port !== undefined && !ports.includes(port)) {
              ports.push(port);
            }
          } else if (target === "anon_inode:inotify") {
            inotifyInstances += 1;
            const fdinfo = await readText(`/proc/${pid}/fdinfo/${fd}`);
            if (fdinfo) {
              for (const line of fdinfo.split("\n")) {
                if (line.startsWith("inotify ")) inotifyWatches += 1;
              }
            }
          }
        }
      } catch {
        // Ignore transient fd errors.
      }
      ports.sort((a, b) => a - b);

      processes.push({
        pid,
        parent: raw.parent,
        started: raw.started,
        name: raw.name,
        args,
        ownerKind: owner.ownerKind,
        ownerId: owner.ownerId,
        ownerCwd: owner.ownerCwd,
        ownerWorkspace: owner.ownerWorkspace,
        ownerName: owner.ownerName,
        cpu: Math.round(cpu * 10) / 10,
        memory: raw.rssBytes,
        diskRead: Math.round(diskRead),
        diskWrite: Math.round(diskWrite),
        listeningPorts: ports.length > 0 ? ports : undefined,
      });
    }),
  );

  return { processes, nextTicks, inotifyInstances, inotifyWatches };
}

export async function collectHostResourcesSnapshot(
  includeFs = true,
): Promise<ResourcesSnapshot> {
  const nowMs = Date.now();
  const hostname = os.hostname();
  const platform = process.platform;
  const cores = Math.max(1, os.cpus().length);

  const prev = prevState && nowMs - prevState.sampledAtMs <= 30_000 ? prevState : null;
  const elapsedSec = prev ? Math.max(0.1, (nowMs - prev.sampledAtMs) / 1000) : 0;

  if (platform !== "linux") {
    const totalMemory = os.totalmem();
    const availableMemory = os.freemem();
    const rootStat = await statfsWithTimeout(path.parse(os.homedir()).root || "/");
    const rss = process.memoryUsage().rss;
    const mounts: ResourceMount[] = rootStat
      ? [
          {
            mountPoint: path.parse(os.homedir()).root || "/",
            fstype: platform,
            source: "local",
            readOnly: false,
            totalBytes: rootStat.total,
            availBytes: rootStat.avail,
            usedBytes: Math.max(0, rootStat.total - rootStat.avail),
            filesTotal: rootStat.filesTotal,
            filesFree: rootStat.filesFree,
          },
        ]
      : [];
    prevState = {
      sampledAtMs: nowMs,
      procTicks: new Map(),
      netTotals: new Map(),
      oomKills: null,
    };
    return {
      hostname,
      platform,
      sampledAtMs: nowMs,
      cores,
      totalMemory,
      availableMemory,
      swapTotal: 0,
      swapUsed: 0,
      zramOrigBytes: 0,
      zramComprBytes: 0,
      zramCount: 0,
      oomKillsDelta: 0,
      dirtyBytes: 0,
      writebackBytes: 0,
      pageCacheBytes: 0,
      diskTotal: rootStat?.total ?? null,
      diskFree: rootStat?.avail ?? null,
      inotifyInstances: 0,
      inotifyWatches: 0,
      inotifyMaxWatches: 0,
      inotifyMaxInstances: 0,
      psiCpu: null,
      psiMem: null,
      psiIo: null,
      netTotalRxBps: 0,
      netTotalTxBps: 0,
      netIfaces: [],
      nvme: [],
      mounts,
      processes: [
        {
          pid: process.pid,
          parent: process.ppid,
          started: 0,
          name: "paseo",
          args: process.argv.slice(1).join(" ").slice(0, 200),
          ownerKind: "paseo",
          cpu: 0,
          memory: rss,
          diskRead: 0,
          diskWrite: 0,
        },
      ],
    };
  }

  const [
    memText,
    vmstatText,
    psiCpuText,
    psiMemText,
    psiIoText,
    netDevText,
    maxWatchesText,
    maxInstText,
    homeStat,
    zram,
    nvme,
    mounts,
    procData,
  ] = await Promise.all([
    readText("/proc/meminfo"),
    readText("/proc/vmstat"),
    readText("/proc/pressure/cpu"),
    readText("/proc/pressure/memory"),
    readText("/proc/pressure/io"),
    readText("/proc/net/dev"),
    readText("/proc/sys/fs/inotify/max_user_watches"),
    readText("/proc/sys/fs/inotify/max_user_instances"),
    statfsWithTimeout(os.homedir()),
    includeFs ? collectZram() : Promise.resolve({ orig: 0, compr: 0, count: 0 }),
    includeFs ? collectNvme() : Promise.resolve([]),
    includeFs ? collectMountsLinux() : Promise.resolve([]),
    collectLinuxProcesses(elapsedSec, prev?.procTicks ?? new Map()),
  ]);

  const mem = memText
    ? parseMeminfo(memText)
    : {
        total: os.totalmem(),
        avail: os.freemem(),
        swapTotal: 0,
        swapFree: 0,
        dirty: 0,
        writeback: 0,
        cached: 0,
      };

  const curOom = vmstatText ? parseOomKills(vmstatText) : null;
  const oomKillsDelta =
    curOom !== null && prev?.oomKills !== null && prev?.oomKills !== undefined
      ? Math.max(0, curOom - prev.oomKills)
      : 0;

  const curNet = netDevText ? parseNetDevText(netDevText) : new Map<string, { rx: number; tx: number }>();
  const netIfaces: ResourceNetIface[] = [];
  let netTotalRxBps = 0;
  let netTotalTxBps = 0;
  if (prev && elapsedSec > 0.05) {
    for (const [name, cur] of curNet) {
      const p = prev.netTotals.get(name);
      if (!p) continue;
      const rxBps = Math.round(Math.max(0, cur.rx - p.rx) / elapsedSec);
      const txBps = Math.round(Math.max(0, cur.tx - p.tx) / elapsedSec);
      netTotalRxBps += rxBps;
      netTotalTxBps += txBps;
      netIfaces.push({ name, rxBps, txBps });
    }
    netIfaces.sort((a, b) => b.rxBps + b.txBps - (a.rxBps + a.txBps));
  }

  prevState = {
    sampledAtMs: nowMs,
    procTicks: procData.nextTicks,
    netTotals: curNet,
    oomKills: curOom,
  };

  return {
    hostname,
    platform,
    sampledAtMs: nowMs,
    cores,
    totalMemory: mem.total,
    availableMemory: mem.avail,
    swapTotal: mem.swapTotal,
    swapUsed: Math.max(0, mem.swapTotal - mem.swapFree),
    zramOrigBytes: zram.orig,
    zramComprBytes: zram.compr,
    zramCount: zram.count,
    oomKillsDelta,
    dirtyBytes: mem.dirty,
    writebackBytes: mem.writeback,
    pageCacheBytes: mem.cached,
    diskTotal: homeStat?.total ?? null,
    diskFree: homeStat?.avail ?? null,
    inotifyInstances: procData.inotifyInstances,
    inotifyWatches: procData.inotifyWatches,
    inotifyMaxWatches: Number(maxWatchesText?.trim() ?? 0) || 0,
    inotifyMaxInstances: Number(maxInstText?.trim() ?? 0) || 0,
    psiCpu: psiCpuText ? parsePsiText(psiCpuText) : null,
    psiMem: psiMemText ? parsePsiText(psiMemText) : null,
    psiIo: psiIoText ? parsePsiText(psiIoText) : null,
    netTotalRxBps,
    netTotalTxBps,
    netIfaces: netIfaces.slice(0, 8),
    nvme,
    mounts,
    processes: procData.processes,
  };
}
