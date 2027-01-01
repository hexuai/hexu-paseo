import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { resolveNativeHelper } from "../src/server/native-helper-path.js";

function resolveActiveReleaseDirectory(optDir: string): string | null {
  if (path.basename(optDir) !== "hexu") return null;
  const current = path.join(optDir, "current");
  try {
    const stat = lstatSync(current);
    if (stat.isSymbolicLink() || stat.isDirectory()) return current;
    if (!stat.isFile()) return null;
    const release = readFileSync(current, "utf8").trim();
    if (!release || release === "." || release === ".." || /[\\/]/.test(release)) return null;
    return path.join(optDir, release);
  } catch {
    return null;
  }
}

function realPathIfAvailable(file: string): string {
  try {
    return realpathSync(file);
  } catch {
    return file;
  }
}

/** Resolve the worker again on every spawn so an activated release can take over. */
export function resolveNativeWorkerBinary(
  options: {
    execPath?: string;
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
  } = {},
): string {
  const platform = options.platform ?? process.platform;
  const explicitWorker = (options.env ?? process.env).PASEO_WORKER_BIN?.trim();
  if (explicitWorker && existsSync(explicitWorker)) return realPathIfAvailable(explicitWorker);

  const execPath = (options.execPath ?? process.execPath).replace(/ \(deleted\)$/, "");
  const releaseDir = path.dirname(execPath);
  const active = resolveActiveReleaseDirectory(path.dirname(releaseDir));
  if (active) {
    const worker = resolveNativeHelper(active, "worker", platform);
    if (existsSync(worker)) return realPathIfAvailable(worker);
  }
  return resolveNativeHelper(releaseDir, "worker", platform);
}
