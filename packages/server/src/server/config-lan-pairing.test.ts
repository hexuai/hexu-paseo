import { describe, expect, test } from "vitest";

import { resolveConfigFromPersisted } from "./config.js";
import { daemonLaunchEnvironment } from "./config-environment.js";
import { PersistedConfigSchema } from "./persisted-config.js";

function resolve(enabled: boolean | undefined, override: string | undefined) {
  const persisted = PersistedConfigSchema.parse({
    version: 1,
    daemon: enabled === undefined ? {} : { lanPairing: { enabled } },
  });
  return resolveConfigFromPersisted("/tmp/paseo-lan-pairing", persisted, {
    env: { PASEO_LAN_DISCOVERY: override },
  });
}

describe("daemon.lanPairing.enabled", () => {
  test.each([
    { saved: undefined, override: undefined, expected: true },
    { saved: true, override: undefined, expected: true },
    { saved: false, override: undefined, expected: false },
    { saved: undefined, override: "0", expected: false },
    { saved: true, override: "0", expected: false },
    { saved: false, override: "1", expected: true },
    { saved: false, override: "true", expected: false },
    { saved: true, override: "false", expected: true },
    { saved: undefined, override: "", expected: true },
  ])("saved $saved with PASEO_LAN_DISCOVERY=$override gives $expected", (row) => {
    expect(resolve(row.saved, row.override).lanPairingEnabled).toBe(row.expected);
  });

  test("only an effective override takes the setting away from config.json", () => {
    const paths = (override: string | undefined) =>
      resolve(undefined, override).configReload?.overrideControlledPaths;
    expect(paths("0")).toContain("daemon.lanPairing.enabled");
    expect(paths("1")).toContain("daemon.lanPairing.enabled");
    expect(paths("off")).not.toContain("daemon.lanPairing.enabled");
    expect(paths(undefined)).not.toContain("daemon.lanPairing.enabled");
  });

  test("a managed launch keeps the override", () => {
    const env = daemonLaunchEnvironment({
      env: { PASEO_LAN_DISCOVERY: "0", PASEO_LISTEN: "127.0.0.1:1" },
      home: "/tmp/paseo-lan-pairing",
      mode: "managed",
    });
    expect(env).toMatchObject({ PASEO_LAN_DISCOVERY: "0" });
    expect(env.PASEO_LISTEN).toBeUndefined();
  });

  test("rejects unknown keys and non-boolean values", () => {
    for (const lanPairing of [{ enabled: "false" }, { enable: false }]) {
      expect(PersistedConfigSchema.safeParse({ version: 1, daemon: { lanPairing } }).success).toBe(
        false,
      );
    }
  });
});
