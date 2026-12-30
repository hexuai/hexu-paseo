import { execCommand } from "@getpaseo/plugin/server";
import type {
  ProviderError,
  ProviderInstallationLaunch,
  ProviderStatus,
  ProviderStatusRequest,
} from "@getpaseo/plugin/server/provider";
import { inspectMicroagentConfiguration } from "./config.js";

export const MICROAGENT_DOCS_URL = "https://github.com/maci0/microagent#readme";
export const MICROAGENT_INSTALL_URL = "https://github.com/maci0/microagent#install";

// microagent 0.22.0 introduced `microagent acp`.
const MIN_MICROAGENT_VERSION = [0, 22, 0] as const;
const MIN_MICROAGENT_VERSION_LABEL = MIN_MICROAGENT_VERSION.join(".");
const VERSION_TIMEOUT_MS = 5_000;

const INSTALL_HINTS =
  "Install with `curl -fsSL https://raw.githubusercontent.com/maci0/microagent/main/install.sh | sh` (add ~/.local/bin to PATH if missing).";
const UPGRADE_HINTS = "Upgrade with `microagent update`.";
export const MISSING_PROVIDER_MESSAGE =
  "Microagent is not configured. Run `microagent setup` in a terminal, or set base_url and api_key in ~/.microagent/config.toml (or MICROAGENT_BASE_URL and MICROAGENT_API_KEY).";

export function parseSemverTriplet(version: string): readonly [number, number, number] | null {
  const match = /\b(\d+)\.(\d+)\.(\d+)/.exec(version);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function isVersionAtLeast(
  actual: readonly [number, number, number],
  minimum: readonly [number, number, number],
): boolean {
  for (let index = 0; index < 3; index += 1) {
    if (actual[index] !== minimum[index]) return actual[index] > minimum[index];
  }
  return true;
}

/** The release `microagent acp --version` reports, without reading or writing config. */
export async function readMicroagentVersion(
  launch: Pick<ProviderInstallationLaunch, "command" | "args" | "env">,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const { stdout } = await execCommand(launch.command, [...launch.args, "--version"], {
    env: launch.env,
    timeout: VERSION_TIMEOUT_MS,
    maxBuffer: 8192,
    signal,
  });
  const firstLine = stdout.trim().split("\n")[0]?.trim();
  return /\b\d+\.\d+\.\d+\S*/.exec(stdout)?.[0] ?? (firstLine || undefined);
}

function formatMissingConfigMessage(missingBaseUrl: boolean, missingApiKey: boolean): string {
  const missing: string[] = [];
  if (missingBaseUrl) missing.push("base_url");
  if (missingApiKey) missing.push("api_key");
  const detail = missing.length > 0 ? ` (missing ${missing.join(" and ")})` : "";
  return `Microagent is not configured${detail}. Run \`microagent setup\` in a terminal, or set base_url and api_key in ~/.microagent/config.toml (or MICROAGENT_BASE_URL and MICROAGENT_API_KEY).`;
}

export async function checkMicroagentStatus({
  launch,
}: ProviderStatusRequest): Promise<ProviderStatus> {
  if (!launch) {
    return {
      available: false,
      diagnostic: `Install Microagent ${MIN_MICROAGENT_VERSION_LABEL} or later (microagent was not found on PATH or in ~/.local/bin).\n${INSTALL_HINTS}`,
    };
  }

  const version = await readMicroagentVersion(launch).catch(() => undefined);
  const release = version === undefined ? null : parseSemverTriplet(version);
  if (!release) {
    return {
      available: false,
      diagnostic: `Microagent CLI did not report its version. Install or upgrade to ${MIN_MICROAGENT_VERSION_LABEL} or later.\n${UPGRADE_HINTS}`,
    };
  }
  if (!isVersionAtLeast(release, MIN_MICROAGENT_VERSION)) {
    return {
      available: false,
      diagnostic: `Microagent ${version} is older than ${MIN_MICROAGENT_VERSION_LABEL} and does not support ACP. Upgrade to ${MIN_MICROAGENT_VERSION_LABEL} or later.\n${UPGRADE_HINTS}`,
    };
  }

  const config = await inspectMicroagentConfiguration(launch);
  if (config.configError) {
    return {
      available: false,
      diagnostic: config.configError,
    };
  }
  if (!config.configured) {
    return {
      available: false,
      diagnostic: formatMissingConfigMessage(config.missingBaseUrl, config.missingApiKey),
    };
  }

  return {
    available: true,
    diagnostic: `Configured (microagent ${version})`,
  };
}

export function mapMicroagentProviderError(error: ProviderError): ProviderError {
  if (error.message.includes("No provider is configured")) {
    return {
      ...error,
      message: MISSING_PROVIDER_MESSAGE,
      diagnostic: error.diagnostic ?? error.message,
    };
  }
  return error;
}
