import { createHash } from "node:crypto";
import { cpus, totalmem } from "node:os";
import { z } from "zod";

export const WORKSPACE_SANDBOX_MODES = [
  "none",
  "auto",
  "cgroup",
  "systemd",
  "job",
  "process-group",
] as const;

export type WorkspaceSandboxMode = (typeof WORKSPACE_SANDBOX_MODES)[number];
export type ActiveWorkspaceSandboxBackend = Exclude<WorkspaceSandboxMode, "none" | "auto">;

export const MIN_WORKSPACE_MEMORY_BYTES = 16 * 1024 ** 2;
export const MIN_WORKSPACE_CPU_CORES = 0.1;
export const MIN_WORKSPACE_TASKS = 16;

const PERCENT_RE = /^([1-9]\d?|100)%$/;
const SIZE_RE = /^\d+(\.\d+)?[KMGT]$/i;
const CPU_NUMBER_RE = /^\d+(\.\d+)?$/;

export function isWorkspacePercent(value: string): boolean {
  return PERCENT_RE.test(value);
}

export function isWorkspaceSize(value: string): boolean {
  return SIZE_RE.test(value) || isWorkspacePercent(value);
}

export function normalizeSizeValue(value: string): string {
  return /^\d+(\.\d+)?[kmgt]$/.test(value) ? value.toUpperCase() : value;
}

export function parseMemoryBytes(
  value: string,
  hostTotalMem: number = totalmem(),
): number | undefined {
  const normalized = normalizeSizeValue(value.trim());
  if (normalized === "none") return undefined;
  if (isWorkspacePercent(normalized)) {
    return Math.floor((hostTotalMem * Number.parseInt(normalized, 10)) / 100);
  }
  if (!SIZE_RE.test(normalized)) return undefined;
  const unit = "KMGT".indexOf(normalized.slice(-1).toUpperCase());
  if (unit < 0) return undefined;
  return Math.floor(Number.parseFloat(normalized) * 1024 ** (unit + 1));
}

export function parseSwapBytes(
  value: string,
  hostTotalMem: number = totalmem(),
): number | undefined {
  const normalized = normalizeSizeValue(value.trim());
  if (normalized === "none") return undefined;
  if (normalized === "0") return 0;
  return parseMemoryBytes(normalized, hostTotalMem);
}

export function parseCpuCores(
  value: string,
  hostCpuCount: number = cpus().length,
): number | undefined {
  const trimmed = value.trim();
  if (trimmed === "none") return undefined;
  if (isWorkspacePercent(trimmed)) {
    return (hostCpuCount * Number.parseInt(trimmed, 10)) / 100;
  }
  if (!CPU_NUMBER_RE.test(trimmed)) return undefined;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) && parsed >= MIN_WORKSPACE_CPU_CORES ? parsed : undefined;
}

export function isValidWorkspaceMemory(value: string, hostTotalMem: number = totalmem()): boolean {
  const trimmed = value.trim();
  if (trimmed === "none") return true;
  if (!isWorkspaceSize(trimmed)) return false;
  const bytes = parseMemoryBytes(trimmed, hostTotalMem);
  return bytes !== undefined && bytes >= MIN_WORKSPACE_MEMORY_BYTES;
}

export function isValidWorkspaceSwap(value: string): boolean {
  const trimmed = value.trim();
  return trimmed === "none" || trimmed === "0" || isWorkspaceSize(trimmed);
}

export function isValidWorkspaceCpu(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed === "none" || isWorkspacePercent(trimmed)) return true;
  return CPU_NUMBER_RE.test(trimmed) && Number(trimmed) >= MIN_WORKSPACE_CPU_CORES;
}

export function isValidWorkspaceTasks(value: string | number): boolean {
  if (typeof value === "number") {
    return Number.isInteger(value) && value >= MIN_WORKSPACE_TASKS;
  }
  const trimmed = value.trim();
  return trimmed === "none" || (/^\d+$/.test(trimmed) && Number(trimmed) >= MIN_WORKSPACE_TASKS);
}

export const WorkspaceSandboxModeSchema = z.enum(WORKSPACE_SANDBOX_MODES);

export const WorkspaceSandboxPersistedConfigSchema = z
  .object({
    mode: WorkspaceSandboxModeSchema.optional().describe(
      "Per-workspace process containment backend: none, auto, cgroup, systemd, job, or process-group.",
    ),
    memory: z
      .string()
      .refine((value) => isValidWorkspaceMemory(value), {
        message: "Expected a memory size like 4G, 512M, 25% (at least 16M), or none",
      })
      .transform((value) => normalizeSizeValue(value.trim()))
      .optional()
      .describe("Per-workspace memory ceiling (e.g. 4G, 512M, 25%, or none; at least 16M)."),
    swap: z
      .string()
      .refine((value) => isValidWorkspaceSwap(value), {
        message: "Expected a swap size like 2G, 25%, 0, or none",
      })
      .transform((value) => normalizeSizeValue(value.trim()))
      .optional()
      .describe("Per-workspace swap ceiling (size, 0, or none)."),
    cpu: z
      .string()
      .refine((value) => isValidWorkspaceCpu(value), {
        message: "Expected a CPU percentage (1%-100%), core count (>= 0.1), or none",
      })
      .transform((value) => value.trim())
      .optional()
      .describe("Per-workspace CPU ceiling (e.g. 50%, 2, 0.5, or none)."),
    tasks: z
      .number()
      .int()
      .min(MIN_WORKSPACE_TASKS)
      .optional()
      .describe("Per-workspace process/thread limit (>= 16)."),
  })
  .strict();

export type WorkspaceSandboxPersistedConfig = z.infer<typeof WorkspaceSandboxPersistedConfigSchema>;

export interface WorkspaceSandboxLimits {
  memoryBytes?: number;
  swapBytes?: number;
  cpuCores?: number;
  tasks?: number;
}

export interface ResolvedWorkspaceSandboxConfig {
  mode: WorkspaceSandboxMode;
  limits: WorkspaceSandboxLimits;
  raw: {
    mode: WorkspaceSandboxMode;
    memory?: string;
    swap?: string;
    cpu?: string;
    tasks?: number;
  };
}

export function resolveWorkspaceSandboxConfig(input: {
  persisted?: WorkspaceSandboxPersistedConfig;
  env?: NodeJS.ProcessEnv;
  hostTotalMem?: number;
  hostCpuCount?: number;
}): { config: ResolvedWorkspaceSandboxConfig; overrideControlledPaths: string[] } {
  const env = input.env ?? process.env;
  const persisted = input.persisted;
  const hostTotalMem = input.hostTotalMem ?? totalmem();
  const hostCpuCount = input.hostCpuCount ?? cpus().length;
  const overrideControlledPaths: string[] = [];

  const envModeRaw = env.PASEO_WORKSPACE_SANDBOX?.trim();
  let mode: WorkspaceSandboxMode = persisted?.mode ?? "none";
  if (envModeRaw) {
    const parsed = WorkspaceSandboxModeSchema.safeParse(envModeRaw);
    if (!parsed.success) {
      throw new Error(
        `Invalid PASEO_WORKSPACE_SANDBOX value ${JSON.stringify(envModeRaw)}. Expected one of: ${WORKSPACE_SANDBOX_MODES.join(", ")}.`,
      );
    }
    mode = parsed.data;
    overrideControlledPaths.push("daemon.workspaceSandbox.mode");
  }

  const envMemoryRaw = env.PASEO_WORKSPACE_MEMORY?.trim();
  let memory = persisted?.memory;
  if (envMemoryRaw) {
    if (!isValidWorkspaceMemory(envMemoryRaw, hostTotalMem)) {
      throw new Error(`Invalid PASEO_WORKSPACE_MEMORY value ${JSON.stringify(envMemoryRaw)}.`);
    }
    memory = envMemoryRaw === "none" ? undefined : normalizeSizeValue(envMemoryRaw);
    overrideControlledPaths.push("daemon.workspaceSandbox.memory");
  } else if (memory === "none") {
    memory = undefined;
  }

  const envSwapRaw = env.PASEO_WORKSPACE_SWAP?.trim();
  let swap = persisted?.swap;
  if (envSwapRaw) {
    if (!isValidWorkspaceSwap(envSwapRaw)) {
      throw new Error(`Invalid PASEO_WORKSPACE_SWAP value ${JSON.stringify(envSwapRaw)}.`);
    }
    swap = envSwapRaw === "none" ? undefined : normalizeSizeValue(envSwapRaw);
    overrideControlledPaths.push("daemon.workspaceSandbox.swap");
  } else if (swap === "none") {
    swap = undefined;
  }

  const envCpuRaw = env.PASEO_WORKSPACE_CPU?.trim();
  let cpu = persisted?.cpu;
  if (envCpuRaw) {
    if (!isValidWorkspaceCpu(envCpuRaw)) {
      throw new Error(`Invalid PASEO_WORKSPACE_CPU value ${JSON.stringify(envCpuRaw)}.`);
    }
    cpu = envCpuRaw === "none" ? undefined : envCpuRaw;
    overrideControlledPaths.push("daemon.workspaceSandbox.cpu");
  } else if (cpu === "none") {
    cpu = undefined;
  }

  const envTasksRaw = env.PASEO_WORKSPACE_TASKS?.trim();
  let tasks = persisted?.tasks;
  if (envTasksRaw) {
    if (!isValidWorkspaceTasks(envTasksRaw)) {
      throw new Error(`Invalid PASEO_WORKSPACE_TASKS value ${JSON.stringify(envTasksRaw)}.`);
    }
    tasks = envTasksRaw === "none" ? undefined : Number.parseInt(envTasksRaw, 10);
    overrideControlledPaths.push("daemon.workspaceSandbox.tasks");
  }

  const limits: WorkspaceSandboxLimits = {
    ...(memory !== undefined ? { memoryBytes: parseMemoryBytes(memory, hostTotalMem) } : {}),
    ...(swap !== undefined ? { swapBytes: parseSwapBytes(swap, hostTotalMem) } : {}),
    ...(cpu !== undefined ? { cpuCores: parseCpuCores(cpu, hostCpuCount) } : {}),
    ...(tasks !== undefined ? { tasks } : {}),
  };

  return {
    config: {
      mode,
      limits,
      raw: {
        mode,
        ...(memory !== undefined ? { memory } : {}),
        ...(swap !== undefined ? { swap } : {}),
        ...(cpu !== undefined ? { cpu } : {}),
        ...(tasks !== undefined ? { tasks } : {}),
      },
    },
    overrideControlledPaths,
  };
}

/** Deterministic 8-hex-char tag for a Paseo home directory (no dashes for systemd slice safety). */
export function daemonHomeTag(paseoHome: string): string {
  return createHash("sha256").update(paseoHome).digest("hex").slice(0, 8);
}

/**
 * Deterministic safe identifier for a workspaceId: readable ASCII prefix + 12-hex-char hash.
 * Uses only `[a-zA-Z0-9_]` so it is safe as a cgroup directory name, systemd slice segment
 * (dashes denote slice hierarchy in systemd), Windows Job Object name, and filename.
 */
export function workspaceSandboxTag(workspaceId: string): string {
  const hash = createHash("sha256").update(workspaceId).digest("hex").slice(0, 12);
  const safePrefix = workspaceId
    .replace(/[^a-zA-Z0-9_]/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_|_$/g, "")
    .slice(0, 24);
  return safePrefix ? `ws_${safePrefix}_${hash}` : `ws_${hash}`;
}
