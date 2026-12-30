import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  inspectMicroagentConfiguration,
  microagentConfigFingerprint,
  parseMicroagentArgs,
  parseMicroagentTopLevelConfig,
  resolveMicroagentConfigPath,
} from "./config.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "paseo-microagent-cfg-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("parseMicroagentArgs", () => {
  it("parses short, long, and equals forms and stops at --", () => {
    expect(
      parseMicroagentArgs([
        "acp",
        "-b",
        "https://api.example.com/v1",
        "--api-key=secret-key",
        "--config",
        "/tmp/custom.toml",
        "--",
        "--base-url",
        "https://ignored.example.com",
      ]),
    ).toEqual({
      baseUrl: "https://api.example.com/v1",
      apiKey: "secret-key",
      config: "/tmp/custom.toml",
    });
  });
});

describe("parseMicroagentTopLevelConfig", () => {
  it("reads top-level base_url and api_key and ignores multiline strings and tables", () => {
    const toml = [
      "\uFEFF# comment",
      `system_prompt_extra = '''`,
      `base_url = "https://inside-multiline.invalid"`,
      `api_key = "not-a-key"`,
      `'''`,
      `base_url = "https://api.example.com/v1" # trailing comment`,
      `api_key = 'sk-literal-123'`,
      "",
      "[tools.web_search]",
      `api_key = "table-key"`,
      `base_url = "https://table.invalid"`,
    ].join("\n");

    expect(parseMicroagentTopLevelConfig(toml)).toEqual({
      baseUrl: "https://api.example.com/v1",
      apiKey: "sk-literal-123",
    });
  });

  it("ignores keys inside nested tables when top-level keys are absent", () => {
    const toml = ["[[mcp]]", 'name = "docs"', 'base_url = "https://mcp.invalid"'].join("\n");
    expect(parseMicroagentTopLevelConfig(toml)).toEqual({
      baseUrl: undefined,
      apiKey: undefined,
    });
  });
});

describe("resolveMicroagentConfigPath", () => {
  it("honors empty MICROAGENT_CONFIG as disabling config files", () => {
    expect(
      resolveMicroagentConfigPath({
        args: ["acp"],
        env: { HOME: "/tmp/home", MICROAGENT_CONFIG: "" },
      }),
    ).toEqual({ path: null, explicit: false });
  });

  it("expands tilde paths against launch HOME", () => {
    expect(
      resolveMicroagentConfigPath({
        args: ["acp", "--config", "~/custom.toml"],
        env: { HOME: "/tmp/home" },
      }),
    ).toEqual({ path: path.join("/tmp/home", "custom.toml"), explicit: true });
  });
});

describe("inspectMicroagentConfiguration", () => {
  it("reports missing keys when default config does not exist", async () => {
    const home = await makeTempDir();
    const status = await inspectMicroagentConfiguration({
      args: ["acp"],
      env: { HOME: home },
    });
    expect(status).toEqual({
      configured: false,
      missingBaseUrl: true,
      missingApiKey: true,
      configPath: path.join(home, ".microagent", "config.toml"),
    });
  });

  it("reads base_url and api_key from config.toml without writing anything", async () => {
    const dir = await makeTempDir();
    const cfg = path.join(dir, "config.toml");
    await writeFile(cfg, 'base_url = "https://api.example.com/v1"\napi_key = "sk-test"\n', "utf8");
    const status = await inspectMicroagentConfiguration({
      args: ["acp", "--config", cfg],
      env: { HOME: dir },
    });
    expect(status.configured).toBe(true);
    expect(status.missingBaseUrl).toBe(false);
    expect(status.missingApiKey).toBe(false);
  });

  it("fails explicitly when MICROAGENT_CONFIG points to a missing file", async () => {
    const dir = await makeTempDir();
    const missing = path.join(dir, "missing.toml");
    const status = await inspectMicroagentConfiguration({
      args: ["acp"],
      env: { HOME: dir, MICROAGENT_CONFIG: missing },
    });
    expect(status.configured).toBe(false);
    expect(status.configError).toContain(missing);
  });

  it("accepts env vars even when MICROAGENT_CONFIG disables config file reading", async () => {
    const status = await inspectMicroagentConfiguration({
      args: ["acp"],
      env: {
        MICROAGENT_CONFIG: "",
        MICROAGENT_BASE_URL: "https://api.example.com/v1",
        MICROAGENT_API_KEY: "sk-env",
      },
    });
    expect(status.configured).toBe(true);
  });
});

describe("microagentConfigFingerprint", () => {
  it("changes when config.toml changes and ignores API key changes", async () => {
    const dir = await makeTempDir();
    const cfg = path.join(dir, "config.toml");
    await writeFile(cfg, 'models = ["a"]\n', "utf8");

    const before = await microagentConfigFingerprint({
      args: ["acp", "--config", cfg, "--api-key", "sk-one"],
      env: { HOME: dir, MICROAGENT_API_KEY: "sk-one" },
    });
    const sameWithDifferentSecret = await microagentConfigFingerprint({
      args: ["acp", "--config", cfg, "--api-key", "sk-two"],
      env: { HOME: dir, MICROAGENT_API_KEY: "sk-two" },
    });
    expect(sameWithDifferentSecret).toBe(before);

    await writeFile(cfg, 'models = ["a", "b"]\ndiscover_models = true\n', "utf8");
    const after = await microagentConfigFingerprint({
      args: ["acp", "--config", cfg, "--api-key", "sk-two"],
      env: { HOME: dir, MICROAGENT_API_KEY: "sk-two" },
    });
    expect(after).not.toBe(before);
  });
});
