import { type ChildProcess, fork, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import pLimit, { type LimitFunction } from "p-limit";
import { ZodError } from "zod";
import type * as build from "./compiler-build.js";
import { compileNativePlugin } from "./compiler-native.js";
import { isNativeBuild, spawnNativeCompiler } from "./native-sidecar.js";
import type { PluginManifest } from "./manifest.js";
import type { CompilerReply } from "./compiler-worker.js";

export {
  SERVER_HOST_MODULES,
  resolveExistingAsarUnpackedEsbuildBinary,
  unpackedEsbuildBinaryFromPackageDir,
} from "./compiler-esbuild.js";

export type CompilerTask =
  | { kind: "entries"; entries: Parameters<typeof build.compilePlugin>[0] }
  | { kind: "directory"; directory: string; version: string; builtinId?: string }
  | {
      kind: "prepare";
      directory: string;
      commands: PluginManifest["build"];
      environment: NodeJS.ProcessEnv;
    };

interface TaskResult {
  entries: Awaited<ReturnType<typeof build.compilePlugin>>;
  directory: Awaited<ReturnType<typeof build.compileDirectoryPlugin>>;
  prepare: void;
}

const IDLE_TIMEOUT_MS = 1_000;
// Each worker holds a TypeScript heap and daemons run under a memory cap: do not scale with CPUs.
// Native bundling workers have a higher startup cost and are recycled after each task.
const DEFAULT_POOL_SIZE = 2;
const NATIVE_POOL_SIZE = 1;

interface CompilerProcess {
  child: ChildProcess;
  exited: Promise<void>;
}

type CompilerLog = (data: Record<string, unknown>, message: string) => void;

export class PluginCompiler {
  private readonly limit: LimitFunction;
  private readonly slots: CompilerSlot[];
  /** Last released first, so tasks that do not overlap keep reusing one warm worker. */
  private readonly freeSlots: CompilerSlot[];
  private readonly accepted = new Set<Promise<unknown>>();

  private readonly resolveNativeBundle: ((bundle: string) => Promise<string>) | undefined;

  constructor(
    options: {
      forkWorker?: typeof fork;
      poolSize?: number;
      native?: boolean;
      resolveNativeBundle?: (bundle: string) => Promise<string>;
    } = {},
  ) {
    const native = options.native ?? isNativeBuild();
    this.resolveNativeBundle = native
      ? (options.resolveNativeBundle ?? compileNativePlugin)
      : undefined;
    const poolSize = options.poolSize ?? (native ? NATIVE_POOL_SIZE : DEFAULT_POOL_SIZE);
    this.limit = pLimit(poolSize);
    this.slots = Array.from(
      { length: poolSize },
      () => new CompilerSlot(options.forkWorker ?? fork, native),
    );
    this.freeSlots = [...this.slots];
  }

  run<T extends CompilerTask>(task: T, onLog?: CompilerLog): Promise<TaskResult[T["kind"]]> {
    const bundled = this.limit(async () => {
      const slot = this.freeSlots.pop()!;
      try {
        return await slot.run(task, onLog);
      } finally {
        this.freeSlots.push(slot);
      }
    });
    // Release the esbuild slot before checking the executable cache or waiting for Porffor.
    const result = bundled.then(async (value) => {
      if (this.resolveNativeBundle && value && value.serverBundle !== null) {
        return { ...value, serverBundle: await this.resolveNativeBundle(value.serverBundle) };
      }
      return value;
    });
    this.accepted.add(result);
    const forget = () => this.accepted.delete(result);
    void result.then(forget, forget);
    return result;
  }

  /** Finishes the tasks already accepted, then waits for every worker to exit. */
  async close(): Promise<void> {
    await Promise.allSettled(this.accepted);
    await Promise.all(this.slots.map((slot) => slot.close()));
  }
}

// One worker process and its lifetime. It is reused during a build batch, then released to free
// TypeScript's heap. esbuild starts a native child. Terminating a worker thread closes its libuv
// loop before it can reap that child, leaving a zombie under the daemon PID.
class CompilerSlot {
  private worker: CompilerProcess | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private stopping: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly forkWorker: typeof fork,
    private readonly native: boolean,
  ) {}

  async run<T extends CompilerTask>(task: T, onLog?: CompilerLog): Promise<TaskResult[T["kind"]]> {
    try {
      return await this.runOnce(task, onLog);
    } catch (error) {
      // Bundling is idempotent. Retry once if a native bundling worker crashes.
      if (this.native && task.kind !== "prepare" && error instanceof CompilerWorkerExitError) {
        return await this.runOnce(task, onLog);
      }
      throw error;
    }
  }

  private async runOnce<T extends CompilerTask>(
    task: T,
    onLog?: CompilerLog,
  ): Promise<TaskResult[T["kind"]]> {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    await this.stopping;
    const worker = this.worker ?? this.startWorker();
    worker.child.ref();
    worker.child.channel?.ref?.();
    try {
      return await this.request<T>(worker, task, onLog);
    } finally {
      if (this.worker === worker) {
        if (this.native) {
          // Retire the native worker after each task to release its heap.
          this.stopWorker(worker);
          await this.stopping;
        } else {
          worker.child.unref();
          worker.child.channel?.unref?.();
          this.idleTimer = setTimeout(() => this.stopWorker(worker), IDLE_TIMEOUT_MS);
          this.idleTimer.unref();
        }
      } else {
        await this.stopping;
      }
    }
  }

  async close(): Promise<void> {
    if (this.worker) {
      // The caller is waiting for the exit, so the event loop has to stay alive for it.
      this.worker.child.ref();
      this.stopWorker(this.worker);
    }
    await this.stopping;
  }

  private startWorker(): CompilerProcess {
    const source = import.meta.url.endsWith(".ts");
    const workerUrl = new URL(
      source ? "./compiler-worker.ts" : "./compiler-worker.js",
      import.meta.url,
    );
    const workerExecArgv = source
      ? [
          "--experimental-strip-types",
          "--import",
          `data:text/javascript,${encodeURIComponent(
            [
              'import { register } from "node:module";',
              'import { pathToFileURL } from "node:url";',
              `register(${JSON.stringify(new URL("../../terminal/terminal-ts-loader.mjs", import.meta.url).href)}, pathToFileURL("./"));`,
            ].join(" "),
          )}`,
        ]
      : [];
    let child: ChildProcess;
    if (isNativeBuild()) {
      child = spawnNativeCompiler(["ignore", "inherit", "inherit", "ipc"]);
    } else if ("paseoAot" in globalThis) {
      const aotEnv = { ...process.env };
      delete aotEnv.BUN_BE_BUN;
      child = spawn(process.execPath, [fileURLToPath(workerUrl)], {
        env: aotEnv,
        serialization: "advanced",
        windowsHide: true,
        stdio: ["ignore", "inherit", "inherit", "ipc"],
      });
    } else {
      child = this.forkWorker(workerUrl, [], {
        execArgv: workerExecArgv,
        serialization: "advanced",
        windowsHide: true,
        stdio: ["ignore", "inherit", "inherit", "ipc"],
      });
    }
    const exited = new Promise<void>((resolve) => {
      child.once("exit", () => resolve());
      child.on("error", () => {
        if (child.pid === undefined) resolve();
      });
    });
    const worker = { child, exited };
    this.worker = worker;
    child.once("disconnect", () => this.stopWorker(worker));
    void exited.then(() => this.stopWorker(worker));
    return worker;
  }

  private stopWorker(worker: CompilerProcess): void {
    if (this.worker !== worker) return;
    this.worker = null;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    this.stopping = worker.exited;
    // Close IPC so the compiler can finish any in-flight work and exit. Its
    // pipes close with it, ending esbuild's service.
    if (worker.child.connected) worker.child.disconnect();
  }

  private async request<T extends CompilerTask>(
    worker: CompilerProcess,
    task: T,
    onLog?: CompilerLog,
  ): Promise<TaskResult[T["kind"]]> {
    let onMessage: (reply: CompilerReply) => void;
    let onError: (error: Error) => void;
    let onExit: (code: number | null, signal: NodeJS.Signals | null) => void;
    let onDisconnect: () => void;
    const { child } = worker;
    try {
      return await new Promise<TaskResult[T["kind"]]>((resolve, reject) => {
        onError = reject;
        onExit = (code, signal) =>
          reject(
            new CompilerWorkerExitError(
              `Plugin compiler worker exited (${signal ? `signal ${signal}` : `code ${code}`})`,
            ),
          );
        onDisconnect = () =>
          reject(new CompilerWorkerExitError("Plugin compiler worker disconnected"));
        onMessage = (reply) => {
          if (reply.kind === "log") {
            onLog?.(reply.data, reply.message);
          } else if (reply.kind === "result") {
            resolve(reply.value as TaskResult[T["kind"]]);
          } else {
            const error = reply.issues ? new ZodError(reply.issues) : reply.error;
            Object.assign(error, reply.properties);
            if (reply.errors) Object.assign(error, { errors: reply.errors });
            if (reply.warnings) Object.assign(error, { warnings: reply.warnings });
            reject(error);
          }
        };
        child.on("error", onError);
        child.on("exit", onExit);
        child.on("disconnect", onDisconnect);
        child.on("message", onMessage);
        child.send(task, (error) => {
          if (!error) return;
          this.stopWorker(worker);
          reject(error);
        });
      });
    } finally {
      child.off("message", onMessage!);
      child.off("error", onError!);
      child.off("exit", onExit!);
      child.off("disconnect", onDisconnect!);
    }
  }
}

class CompilerWorkerExitError extends Error {}

const compiler = new PluginCompiler();

export function runCompilerTask<T extends CompilerTask>(
  task: T,
  onLog?: CompilerLog,
): Promise<TaskResult[T["kind"]]> {
  return compiler.run(task, onLog);
}

export function compilePlugin(entries: Parameters<typeof build.compilePlugin>[0]) {
  return runCompilerTask({ kind: "entries", entries });
}

export function compileDirectoryPlugin(directory: string, version: string, builtinId?: string) {
  return runCompilerTask({ kind: "directory", directory, version, builtinId });
}
