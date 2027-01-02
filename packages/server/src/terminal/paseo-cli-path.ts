import { existsSync } from "node:fs";
import { join, dirname, resolve as resolvePath } from "node:path";

// Where the Paseo CLI lives, for the PATH entry every terminal gets. Kept apart from terminal.ts
// so the daemon can resolve it without loading node-pty.
// Launchers that ship the CLI (@getpaseo/cli, @getpaseo/desktop, Nix) pass PASEO_CLI;
// @getpaseo/server does not depend on @getpaseo/cli.

export function resolveExternalProcessPath(filePath: string): string {
  return filePath.replace(/\.asar(?=[/\\]|$)/, ".asar.unpacked");
}

export function resolvePaseoCliBinDir(): string | null {
  const cliExecutable = resolvePaseoCliExecutablePath();
  return cliExecutable ? dirname(cliExecutable) : null;
}

export function resolvePaseoCliExecutablePath(): string | null {
  const configuredCli = process.env.PASEO_CLI?.trim();
  if (configuredCli) return resolvePath(configuredCli);
  if (process.versions.v8 === "0.0.0") {
    for (const name of process.platform === "win32"
      ? ["hexud.exe", "paseo.exe"]
      : ["hexud", "paseo"]) {
      const sibling = join(dirname(process.execPath), name);
      if (existsSync(sibling)) {
        return sibling;
      }
    }
    return null;
  }
  return null;
}
