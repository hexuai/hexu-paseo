import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  access,
  cp,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { availableParallelism } from "node:os";
import path from "node:path";
import { NATIVE_PLUGIN_CACHE_ENV } from "./native-sidecar.js";

const OUTPUT_LIMIT = 4_000;
/** Built executables kept in the cache, newest first. */
const CACHE_LIMIT = 24;

/**
 * Compiles a plugin's ESM server bundle to an executable and returns its path. The result is
 * cached by bundle and Paseo build. Needs clang; a first build takes minutes, later ones reuse
 * the compiled SDK.
 */
export async function compileNativePlugin(
  bundle: string,
  runtime = path.dirname(process.execPath),
  cache = process.env[NATIVE_PLUGIN_CACHE_ENV],
): Promise<string> {
  if (!cache) throw new Error(`${NATIVE_PLUGIN_CACHE_ENV} is not set`);
  const revision = await readFile(path.join(runtime, "revision"), "utf8");
  const isWin = process.platform === "win32";
  const exe = isWin ? ".exe" : "";
  const key = createHash("sha256").update(revision).update("\0").update(bundle).digest("hex");
  const executable = path.join(cache, `${key.slice(0, 32)}.plugin${exe}`);
  if (await exists(executable)) return executable;

  // One fixed entry path: Porffor keys its object cache by it, so plugins share the SDK's objects.
  const work = path.join(cache, "build");
  await mkdir(work, { recursive: true });
  const dependencies = path.join(work, ".cache", "porffor", "deps");
  if (!(await exists(dependencies))) {
    await cp(path.join(runtime, "porffor-deps"), dependencies, { recursive: true });
  }
  await rm(path.join(work, "node_modules"), { force: true });
  await symlink(
    path.join(runtime, "sdk", "node_modules"),
    path.join(work, "node_modules"),
    isWin ? "junction" : "dir",
  );
  await writeFile(path.join(work, "plugin.mjs"), bundle);
  const runner = path.join(runtime, "sdk/packages/server/src/server/plugins/native-plugin.ts");
  await writeFile(
    path.join(work, "entry.mjs"),
    `import contribute from "./plugin.mjs";\nimport { runNativePlugin } from ${JSON.stringify(runner)};\nrunNativePlugin(contribute);\n`,
  );
  const output = path.join(work, `plugin${exe}`);
  await runPorffor(path.join(runtime, `porf${exe}`), work, output);
  await rename(output, executable);
  await pruneCache(cache, path.basename(executable));
  return executable;
}

function runPorffor(porffor: string, work: string, output: string): Promise<void> {
  const jobs = Math.max(1, Math.floor(availableParallelism() / 2));
  const args = ["native", "-Oz", "-s", `-j=${jobs}`, "entry.mjs", "-o", output];
  return new Promise((resolve, reject) => {
    const child = spawn(porffor, args, {
      cwd: work,
      // Porffor caches objects and dependencies under HOME.
      env: { ...process.env, HOME: work, USERPROFILE: work, TMPDIR: work },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let log = "";
    const append = (chunk: Buffer) => {
      log = `${log}${chunk.toString()}`.slice(-OUTPUT_LIMIT);
    };
    child.stdout.on("data", append);
    child.stderr.on("data", append);
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) resolve();
      else
        reject(
          new Error(
            `Plugin could not be compiled (exit ${code}). It needs clang.\n${compilerErrors(log)}`,
          ),
        );
    });
  });
}

/** The error lines of a compiler log, which are otherwise buried in warnings. */
function compilerErrors(log: string): string {
  const errors = log.split("\n").filter((line) => /\berror\b/i.test(line));
  return errors.length > 0 ? errors.join("\n") : log;
}

async function pruneCache(cache: string, current: string): Promise<void> {
  const names = (await readdir(cache)).filter(
    (name) => name.endsWith(".plugin") && name !== current,
  );
  const entries = await Promise.all(
    names.map(async (name) => ({ name, time: (await stat(path.join(cache, name))).mtimeMs })),
  );
  entries.sort((left, right) => right.time - left.time);
  await Promise.all(
    entries.slice(CACHE_LIMIT - 1).map(({ name }) => rm(path.join(cache, name), { force: true })),
  );
}

async function exists(file: string): Promise<boolean> {
  return access(file).then(
    () => true,
    () => false,
  );
}
