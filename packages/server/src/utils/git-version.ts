import { getConfiguredGitExecutable } from "./run-git-command.js";
import { execCommand } from "./spawn.js";

export interface GitVersion {
  major: number;
  minor: number;
  patch: number;
}

export function parseGitVersion(versionOutput: string): GitVersion | null {
  const match = /git version (\d+)\.(\d+)(?:\.(\d+))?/.exec(versionOutput);
  if (!match) return null;
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3] ?? 0) };
}

export function isGitVersionAtLeast(
  version: GitVersion | null,
  min: readonly [number, number],
): boolean {
  if (!version) return false;
  return version.major > min[0] || (version.major === min[0] && version.minor >= min[1]);
}

let cachedGitVersion: Promise<GitVersion | null> | null = null;
let cachedGitExecutable: string | null = null;

export function resetCachedGitVersion(): void {
  cachedGitVersion = null;
  cachedGitExecutable = null;
}

/** Reads `<git|ugit> --version` once per configured git executable. */
export function readGitVersion(): Promise<GitVersion | null> {
  const executable = getConfiguredGitExecutable();
  if (cachedGitVersion === null || cachedGitExecutable !== executable) {
    cachedGitExecutable = executable;
    // Started like every daemon git command, directly and without a PATH lookup in Node.
    cachedGitVersion = execCommand(executable, ["--version"], { shell: false }).then(
      ({ stdout }) => parseGitVersion(stdout),
      () => null,
    );
  }
  return cachedGitVersion;
}
