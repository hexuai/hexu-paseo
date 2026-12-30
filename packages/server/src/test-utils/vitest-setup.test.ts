import { homedir } from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { findExecutable } from "../executable-resolution/executable-resolution.js";
import { execCommand } from "../utils/spawn.js";

test("unit tests cannot start the installed OpenCode", async () => {
  const resolved = await findExecutable("opencode");

  expect(path.dirname(resolved ?? "")).toBe(path.join(homedir(), "unit-test-bin"));
  await expect(execCommand(resolved ?? "", ["--version"])).rejects.toThrow();
});
