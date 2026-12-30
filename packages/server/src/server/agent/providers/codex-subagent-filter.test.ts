import { describe, expect, it } from "vitest";
import { isCodexSubagentThread } from "./codex-app-server-agent.js";

describe("isCodexSubagentThread", () => {
  it("recognizes Codex guardian, review, thread_spawn, and attached subagent threads", () => {
    expect(
      isCodexSubagentThread({
        id: "t-guardian",
        source: '{"subagent":{"other":"guardian"}}',
      }),
    ).toBe(true);
    expect(
      isCodexSubagentThread({
        id: "t-review",
        source: '{"subagent":"review"}',
      }),
    ).toBe(true);
    expect(
      isCodexSubagentThread({
        id: "t-spawn-obj",
        source: { subagent: { thread_spawn: { parent_thread_id: "t-parent" } } },
      }),
    ).toBe(true);
    expect(
      isCodexSubagentThread({
        id: "t-attached",
        source: "cli",
        attached_thread_parent_id: "t-parent",
      }),
    ).toBe(true);
  });

  it("keeps top-level Codex user threads importable", () => {
    expect(isCodexSubagentThread({ id: "t-vscode", source: "vscode" })).toBe(false);
    expect(isCodexSubagentThread({ id: "t-cli", source: "cli" })).toBe(false);
    expect(isCodexSubagentThread({ id: "t-exec", source: "exec" })).toBe(false);
  });
});
