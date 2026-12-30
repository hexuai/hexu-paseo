import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ProviderLaunch } from "@getpaseo/plugin/server/provider";

export interface MicroagentCliFlags {
  baseUrl?: string;
  apiKey?: string;
  config?: string;
}

export interface ResolvedMicroagentConfigPath {
  path: string | null;
  explicit: boolean;
}

export interface MicroagentConfigurationStatus {
  configured: boolean;
  missingBaseUrl: boolean;
  missingApiKey: boolean;
  configPath: string | null;
  configError?: string;
}

function trimNonEmpty(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function resolveHomeDir(env: Readonly<Record<string, string>>): string | undefined {
  if (Object.hasOwn(env, "HOME")) {
    return trimNonEmpty(env.HOME);
  }
  if (process.platform === "win32" && Object.hasOwn(env, "USERPROFILE")) {
    return trimNonEmpty(env.USERPROFILE);
  }
  return trimNonEmpty(homedir());
}

function expandTilde(filePath: string, home: string | undefined): string {
  if (!home) return filePath;
  if (filePath === "~") return home;
  if (filePath.startsWith("~/") || (process.platform === "win32" && filePath.startsWith("~\\"))) {
    return join(home, filePath.slice(2));
  }
  return filePath;
}

/** Parses Microagent CLI flags relevant to endpoint/config resolution from launch args. */
export function parseMicroagentArgs(args: readonly string[]): MicroagentCliFlags {
  const flags: MicroagentCliFlags = {};
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--") break;
    if (arg === "-b" || arg === "--base-url") {
      flags.baseUrl = args[++i];
      continue;
    }
    if (arg.startsWith("--base-url=")) {
      flags.baseUrl = arg.slice("--base-url=".length);
      continue;
    }
    if (arg === "-k" || arg === "--api-key") {
      flags.apiKey = args[++i];
      continue;
    }
    if (arg.startsWith("--api-key=")) {
      flags.apiKey = arg.slice("--api-key=".length);
      continue;
    }
    if (arg === "--config") {
      flags.config = args[++i];
      continue;
    }
    if (arg.startsWith("--config=")) {
      flags.config = arg.slice("--config=".length);
    }
  }
  return flags;
}

/** Returns launch args with any literal `-k`/`--api-key` secret redacted for cache keys. */
function sanitizedArgsForCache(args: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "-k" || arg === "--api-key") {
      out.push(arg, "<redacted>");
      i += 1;
      continue;
    }
    if (arg.startsWith("--api-key=")) {
      out.push("--api-key=<redacted>");
      continue;
    }
    out.push(arg);
  }
  return out;
}

/** Resolves the TOML config path using Microagent's exact flag/env/default precedence. */
export function resolveMicroagentConfigPath(
  launch: Pick<ProviderLaunch, "args" | "env">,
): ResolvedMicroagentConfigPath {
  const home = resolveHomeDir(launch.env);
  const cli = parseMicroagentArgs(launch.args);

  if (cli.config !== undefined) {
    const trimmed = trimNonEmpty(cli.config);
    return trimmed
      ? { path: expandTilde(trimmed, home), explicit: true }
      : { path: null, explicit: false };
  }

  if (Object.hasOwn(launch.env, "MICROAGENT_CONFIG")) {
    // Empty MICROAGENT_CONFIG explicitly disables reading any config file.
    const trimmed = trimNonEmpty(launch.env.MICROAGENT_CONFIG);
    return trimmed
      ? { path: expandTilde(trimmed, home), explicit: true }
      : { path: null, explicit: false };
  }

  if (!home) {
    return { path: null, explicit: false };
  }
  return { path: join(home, ".microagent", "config.toml"), explicit: false };
}

function unescapeBasicString(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch !== "\\" || i + 1 >= raw.length) {
      out += ch;
      continue;
    }
    const next = raw[++i];
    switch (next) {
      case "n":
        out += "\n";
        break;
      case "r":
        out += "\r";
        break;
      case "t":
        out += "\t";
        break;
      case "b":
        out += "\b";
        break;
      case "f":
        out += "\f";
        break;
      case '"':
        out += '"';
        break;
      case "\\":
        out += "\\";
        break;
      default:
        out += next;
    }
  }
  return out;
}

function parseSingleLineTomlString(raw: string): string | undefined {
  const value = raw.trim();
  if (value.length === 0) return undefined;
  if (value.startsWith('"')) {
    let escaped = false;
    for (let i = 1; i < value.length; i += 1) {
      const ch = value[i];
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === "\\") {
        escaped = true;
        continue;
      }
      if (ch === '"') {
        return unescapeBasicString(value.slice(1, i));
      }
    }
    return undefined;
  }
  if (value.startsWith("'")) {
    const close = value.indexOf("'", 1);
    return close === -1 ? undefined : value.slice(1, close);
  }
  const commentIndex = value.indexOf("#");
  const bare = (commentIndex === -1 ? value : value.slice(0, commentIndex)).trim();
  return bare.length > 0 ? bare : undefined;
}

function findUnescapedTripleQuote(
  line: string,
  delimiter: '"""' | "'''",
  fromIndex: number,
): number {
  for (let i = fromIndex; i <= line.length - 3; i += 1) {
    if (!line.startsWith(delimiter, i)) continue;
    if (delimiter === "'''") return i;
    let backslashes = 0;
    for (let j = i - 1; j >= fromIndex && line[j] === "\\"; j -= 1) {
      backslashes += 1;
    }
    if (backslashes % 2 === 0) return i;
  }
  return -1;
}

/**
 * Reads top-level `base_url` and `api_key` from a Microagent TOML config without
 * mutating disk or misreading keys inside multi-line strings or nested `[tables]`.
 */
export function parseMicroagentTopLevelConfig(text: string): {
  baseUrl?: string;
  apiKey?: string;
} {
  const stripped = text.startsWith("\uFEFF") ? text.slice(1) : text;
  const lines = stripped.split(/\r?\n/);
  let multilineDelimiter: '"""' | "'''" | null = null;
  let baseUrl: string | undefined;
  let apiKey: string | undefined;

  for (const rawLine of lines) {
    if (multilineDelimiter !== null) {
      const close = findUnescapedTripleQuote(rawLine, multilineDelimiter, 0);
      if (close !== -1) multilineDelimiter = null;
      continue;
    }

    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#")) continue;
    // Top-level provider settings only live before the first `[table]` header.
    if (line.startsWith("[")) break;

    const eq = line.indexOf("=");
    if (eq === -1) continue;

    const key = line.slice(0, eq).trim();
    const rawValue = line.slice(eq + 1).trim();

    if (rawValue.startsWith('"""') || rawValue.startsWith("'''")) {
      const delimiter: '"""' | "'''" = rawValue.startsWith('"""') ? '"""' : "'''";
      const close = findUnescapedTripleQuote(rawValue, delimiter, 3);
      if (close === -1) multilineDelimiter = delimiter;
      continue;
    }

    if (key === "base_url") {
      baseUrl = trimNonEmpty(parseSingleLineTomlString(rawValue));
    } else if (key === "api_key") {
      apiKey = trimNonEmpty(parseSingleLineTomlString(rawValue));
    }
  }

  return { baseUrl, apiKey };
}

/**
 * Read-only check of whether Microagent has both a base URL and an API key
 * configured, without invoking `microagent acp` (which writes a template config
 * file when none exists).
 */
export async function inspectMicroagentConfiguration(
  launch: Pick<ProviderLaunch, "args" | "env">,
): Promise<MicroagentConfigurationStatus> {
  const cli = parseMicroagentArgs(launch.args);
  let baseUrl = trimNonEmpty(cli.baseUrl) ?? trimNonEmpty(launch.env.MICROAGENT_BASE_URL);
  let apiKey = trimNonEmpty(cli.apiKey) ?? trimNonEmpty(launch.env.MICROAGENT_API_KEY);
  const resolved = resolveMicroagentConfigPath(launch);

  if (resolved.path && (resolved.explicit || !baseUrl || !apiKey)) {
    try {
      const contents = await readFile(resolved.path, "utf8");
      const parsed = parseMicroagentTopLevelConfig(contents);
      baseUrl ??= parsed.baseUrl;
      apiKey ??= parsed.apiKey;
    } catch (error) {
      if (resolved.explicit) {
        const detail = error instanceof Error ? error.message : String(error);
        return {
          configured: false,
          missingBaseUrl: !baseUrl,
          missingApiKey: !apiKey,
          configPath: resolved.path,
          configError: `Could not read Microagent config ${resolved.path}: ${detail}`,
        };
      }
    }
  }

  return {
    configured: Boolean(baseUrl && apiKey),
    missingBaseUrl: !baseUrl,
    missingApiKey: !apiKey,
    configPath: resolved.path,
  };
}

/**
 * Fingerprints Microagent's config file metadata and non-secret selector inputs
 * so editing `models`, `model`, or `discover_models` in `config.toml` refreshes
 * Paseo's cached catalog automatically without reading or hashing secrets.
 */
export async function microagentConfigFingerprint(
  launch: Pick<ProviderLaunch, "args" | "env">,
): Promise<string> {
  const resolved = resolveMicroagentConfigPath(launch);
  let fileMeta: readonly string[] | null = null;
  if (resolved.path) {
    const info = await stat(resolved.path, { bigint: true }).catch(() => null);
    if (info?.isFile()) {
      fileMeta = [info.ino, info.size, info.mtimeNs, info.ctimeNs].map(String);
    }
  }
  const payload = [
    resolved.path,
    fileMeta,
    sanitizedArgsForCache(launch.args),
    trimNonEmpty(launch.env.MICROAGENT_MODEL) ?? null,
    trimNonEmpty(launch.env.MICROAGENT_BASE_URL) ?? null,
    Object.hasOwn(launch.env, "MICROAGENT_CONFIG") ? launch.env.MICROAGENT_CONFIG : null,
    trimNonEmpty(launch.env.MICROAGENT_REASONING_EFFORT) ?? null,
  ];
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}
