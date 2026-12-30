import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";

/**
 * Resolves the native `paseo-worker` binary at spawn time so a worker hot-reload picks up a newly
 * activated release under `opt/turbopaseo/current` instead of respawning the old release directory.
 */
export function resolveNativeWorkerBinary(
  options: {
    execPath?: string;
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
  } = {},
): string {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const workerName = platform === "win32" ? "paseo-worker.exe" : "paseo-worker";

  const envWorker = env.PASEO_WORKER_BIN?.trim();
  if (envWorker && existsSync(envWorker)) {
    try {
      return realpathSync(envWorker);
    } catch {
      return envWorker;
    }
  }

  const execPath = (options.execPath ?? process.execPath).replace(/ \(deleted\)$/, "");
  const releaseDir = path.dirname(execPath);
  const optDir = path.dirname(releaseDir);

  if (path.basename(optDir) === "turbopaseo") {
    const current = path.join(optDir, "current");
    if (existsSync(current)) {
      let candidate: string | null = null;
      try {
        const stat = lstatSync(current);
        if (stat.isSymbolicLink() || stat.isDirectory()) {
          candidate = path.join(current, workerName);
        } else if (stat.isFile()) {
          const releaseName = readFileSync(current, "utf8").trim();
          if (
            releaseName.length > 0 &&
            releaseName !== "." &&
            releaseName !== ".." &&
            !/[\\/]/.test(releaseName)
          ) {
            candidate = path.join(optDir, releaseName, workerName);
          }
        }
      } catch {
        candidate = null;
      }
      if (candidate && existsSync(candidate)) {
        try {
          return realpathSync(candidate);
        } catch {
          return candidate;
        }
      }
    }
  }

  return path.join(releaseDir, workerName);
}
