import { type ChildProcess, spawn, type StdioOptions } from "node:child_process";
// oxlint-disable-next-line paseo/no-sync-io -- a stat or two before each helper process starts
import { existsSync } from "node:fs";
import path from "node:path";
import { resolvePaseoHome } from "../paseo-home.js";
import { attachNativeSidecarCodec } from "./native-sidecar-codec.js";

export const isNativeBuild = (): boolean => process.versions.v8 === "0.0.0";

/** Where the plugin compiler keeps the executables it builds. */
export const NATIVE_PLUGIN_CACHE_ENV = "PASEO_NATIVE_PLUGIN_CACHE";

export function resolveNativeCompilerBinary(
  root: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const exe = platform === "win32" ? ".exe" : "";
  const preferred = path.join(root, `hexu-paseo-plugin-compiler${exe}`);
  if (existsSync(preferred)) {
    return preferred;
  }
  const legacy = path.join(root, `paseo-plugin-compiler${exe}`);
  if (existsSync(legacy)) {
    return legacy;
  }
  return preferred;
}

/**
 * Native binaries cannot evaluate plugin code. They ship a plugin compiler that turns a server
 * bundle into an executable (compiler-native.ts), and run that executable as the plugin process.
 */
export function spawnNativeCompiler(stdio: StdioOptions): ChildProcess {
  const root = path.join(path.dirname(process.execPath), "plugin-runtime");
  const exe = process.platform === "win32" ? ".exe" : "";
  return spawnNativeSidecar(resolveNativeCompilerBinary(root), stdio, {
    ...process.env,
    ESBUILD_BINARY_PATH: path.join(root, `esbuild${exe}`),
    [NATIVE_PLUGIN_CACHE_ENV]: path.join(resolvePaseoHome(), "native-plugins"),
  });
}

export function spawnNativeSidecar(
  executable: string,
  stdio: StdioOptions,
  env: NodeJS.ProcessEnv = process.env,
): ChildProcess {
  const child = spawn(executable, [], { stdio, env, windowsHide: true });
  if (child.pid === undefined) {
    child.once("error", () => {});
    throw new Error(`Could not start ${executable}`);
  }
  attachNativeSidecarCodec(child);
  return child;
}
