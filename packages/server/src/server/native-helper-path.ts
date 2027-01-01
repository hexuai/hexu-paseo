// oxlint-disable-next-line paseo/no-sync-io -- Resolve a sibling once before spawning the native helper.
import { existsSync } from "node:fs";
import path from "node:path";

/** Supports Hexu packages and earlier Paseo-named bundles. */
export function resolveNativeHelper(
  directory: string,
  helper: "daemon" | "worker" | "terminal-worker" | "speech-worker" | "plugin-compiler",
  platform: NodeJS.Platform = process.platform,
): string {
  const name = `paseo-${helper}${platform === "win32" ? ".exe" : ""}`;
  const hexu = path.join(directory, `hexu-${name}`);
  return existsSync(hexu) ? hexu : path.join(directory, name);
}
