import { $, ProcessPromise } from "zx";
import { join } from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { envWithoutPaseo } from "./daemon-env.ts";

const cliHome = mkdtempSync(join(tmpdir(), "paseo-test-cli-os-home-"));
process.once("exit", () => rmSync(cliHome, { recursive: true, force: true }));

const CLI_ENTRY = join(import.meta.dirname, "..", "..", "dist", "index.js");

export function runLocalPaseo(
  args: string[],
  env: NodeJS.ProcessEnv = {},
  cwd = process.cwd(),
): ProcessPromise {
  $.verbose = false;
  const nativeCli = process.env.PASEO_TEST_CLI;
  const command = nativeCli ? [nativeCli] : [process.execPath, CLI_ENTRY];
  return $({
    cwd,
    env: {
      ...envWithoutPaseo(),
      PASEO_LAN_DISCOVERY: "0",
      ...env,
      HOME: cliHome,
      USERPROFILE: cliHome,
    },
  })`${command} ${args}`.nothrow();
}
