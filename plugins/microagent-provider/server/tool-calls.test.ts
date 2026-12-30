import type { AcpToolCallSnapshot } from "@getpaseo/plugin/server/acp";
import { describe, expect, it } from "vitest";
import { mapMicroagentToolCall, mapMicroagentToolCallTimeline } from "./tool-calls.js";

function call(overrides: Partial<AcpToolCallSnapshot>): AcpToolCallSnapshot {
  return {
    id: "call_1",
    name: "edit",
    title: "edit",
    kind: "edit",
    status: "completed",
    input: {},
    output: null,
    locations: [],
    ...overrides,
  };
}

function textContent(text: string) {
  return [{ type: "content", content: { type: "text", text } }];
}

describe("mapMicroagentToolCall", () => {
  it("maps snake_case edit inputs to canonical edit detail", () => {
    const mapped = mapMicroagentToolCall(
      call({
        name: "edit",
        input: { path: "src/app.ts", old_string: "const a = 1;", new_string: "const a = 2;" },
      }),
      { sessionId: "s1" },
    );
    expect(mapped.detail).toEqual({
      type: "edit",
      filePath: "src/app.ts",
      oldString: "const a = 1;",
      newString: "const a = 2;",
    });
  });

  it("maps write inputs to canonical write detail with content", () => {
    const mapped = mapMicroagentToolCall(
      call({
        name: "write",
        input: { path: "README.md", content: "# Hello\n" },
        content: textContent("wrote 8 bytes"),
      }),
      { sessionId: "s1" },
    );
    expect(mapped.detail).toEqual({
      type: "write",
      filePath: "README.md",
      content: "# Hello\n",
    });
  });

  it("maps multi_edit inputs for single and multiple edits", () => {
    const single = mapMicroagentToolCall(
      call({
        name: "multi_edit",
        input: {
          edits: [{ path: "a.ts", old_string: "old", new_string: "new" }],
        },
      }),
      { sessionId: "s1" },
    );
    expect(single.detail).toEqual({
      type: "edit",
      filePath: "a.ts",
      oldString: "old",
      newString: "new",
    });

    const multi = mapMicroagentToolCall(
      call({
        name: "multi_edit",
        input: {
          edits: [
            { path: "a.ts", old_string: "x", new_string: "y" },
            { path: "b.ts", old_string: "1", new_string: "2" },
          ],
        },
      }),
      { sessionId: "s1" },
    );
    expect(multi.detail).toMatchObject({
      type: "edit",
      filePath: "a.ts (+1 more)",
    });
    expect(multi.detail?.type === "edit" ? multi.detail.unifiedDiff : "").toContain("--- a/b.ts");
  });

  it("maps apply_patch and extracts file path from unified diff headers", () => {
    const patch = "--- a/src/lib.rs\n+++ b/src/lib.rs\n@@ -1 +1 @@\n-old\n+new\n";
    const mapped = mapMicroagentToolCall(call({ name: "apply_patch", input: { patch } }), {
      sessionId: "s1",
    });
    expect(mapped.detail).toEqual({
      type: "edit",
      filePath: "src/lib.rs",
      unifiedDiff: patch,
    });
  });

  it("extracts bash exit code from Microagent output trailers", () => {
    const failed = mapMicroagentToolCall(
      call({
        name: "bash",
        kind: "execute",
        input: { command: "echo hi; exit 3" },
        content: textContent("hi\n\n(exit: exited 3)"),
      }),
      { sessionId: "s1" },
    );
    expect(failed.detail).toEqual({
      type: "shell",
      command: "echo hi; exit 3",
      output: "hi\n\n(exit: exited 3)",
      exitCode: 3,
    });

    const silent = mapMicroagentToolCall(
      call({
        name: "bash",
        kind: "execute",
        input: { command: "exit 2" },
        content: textContent("(no output, exited 2)"),
      }),
      { sessionId: "s1" },
    );
    expect(silent.detail).toMatchObject({ type: "shell", exitCode: 2 });
  });

  it("maps git, read_many, search, glob, think, fetch, http, and subagent", () => {
    expect(
      mapMicroagentToolCall(
        call({
          name: "git",
          kind: "search",
          input: { cmd: "diff", rev: "HEAD~1", path: "src/main.rs" },
          content: textContent("diff output"),
        }),
        { sessionId: "s1" },
      ).detail,
    ).toEqual({
      type: "shell",
      command: "git diff HEAD~1 -- src/main.rs",
      output: "diff output",
    });

    expect(
      mapMicroagentToolCall(
        call({
          name: "read_many",
          kind: "read",
          input: { files: [{ path: "a.rs" }, { path: "b.rs" }] },
          content: textContent("contents"),
        }),
        { sessionId: "s1" },
      ).detail,
    ).toEqual({
      type: "read",
      filePath: "a.rs (+1 more)",
      content: "contents",
    });

    expect(
      mapMicroagentToolCall(
        call({
          name: "search",
          kind: "search",
          input: { pattern: "foo", path: "src", glob: "*.rs" },
          content: textContent("src/lib.rs:1:foo"),
        }),
        { sessionId: "s1" },
      ).detail,
    ).toEqual({
      type: "search",
      toolName: "grep",
      query: "foo",
      content: "src/lib.rs:1:foo",
      annotations: ["src", "*.rs"],
    });

    expect(
      mapMicroagentToolCall(
        call({
          name: "glob",
          kind: "search",
          input: { pattern: "**/*.ts" },
          content: textContent("a.ts"),
        }),
        { sessionId: "s1" },
      ).detail,
    ).toEqual({
      type: "search",
      toolName: "glob",
      query: "**/*.ts",
      content: "a.ts",
    });

    expect(
      mapMicroagentToolCall(
        call({ name: "think", kind: "other", input: { thought: "plan carefully" } }),
        { sessionId: "s1" },
      ).detail,
    ).toEqual({
      type: "plain_text",
      label: "Thought",
      icon: "brain",
      text: "plan carefully",
    });

    expect(
      mapMicroagentToolCall(
        call({
          name: "http",
          kind: "other",
          input: { url: "https://example.com/api", method: "POST" },
          content: textContent('{"ok":true}'),
        }),
        { sessionId: "s1" },
      ).detail,
    ).toEqual({
      type: "fetch",
      url: "https://example.com/api",
      prompt: "POST",
      result: '{"ok":true}',
    });

    expect(
      mapMicroagentToolCall(
        call({
          name: "subagent",
          kind: "other",
          input: { prompt: "check tests" },
          content: textContent("all passed"),
        }),
        { sessionId: "s1" },
      ).detail,
    ).toEqual({
      type: "sub_agent",
      description: "check tests",
      log: "all passed",
    });
  });

  it("resolves MCP tool identity for mcp__server__tool calls", () => {
    const mapped = mapMicroagentToolCall(
      call({ name: "mcp__paseo__list_agents", kind: "other", input: {} }),
      { sessionId: "s1", mcpServerNames: ["paseo"] },
    );
    expect(mapped.mcp).toEqual({ server: "paseo", tool: "list_agents" });
  });
});

describe("mapMicroagentToolCallTimeline", () => {
  it("suppresses running todo calls and emits canonical todo item on completion", () => {
    const input = {
      items: [
        { text: "Audit ACP", status: "done" },
        { text: "Implement plugin", status: "doing" },
        { text: "Verify E2E", status: "pending" },
      ],
    };
    expect(
      mapMicroagentToolCallTimeline(
        call({ name: "todo", kind: "other", status: "in_progress", input }),
        { sessionId: "s1" },
      ),
    ).toEqual({ items: [] });

    expect(
      mapMicroagentToolCallTimeline(
        call({ id: "todo_1", name: "todo", kind: "other", status: "completed", input }),
        { sessionId: "s1" },
      ),
    ).toEqual({
      items: [
        {
          id: "todo_1",
          type: "todo",
          items: [
            { text: "Audit ACP", completed: true, status: "completed" },
            { text: "Implement plugin", completed: false, status: "in_progress" },
            { text: "Verify E2E", completed: false, status: "pending" },
          ],
        },
      ],
    });
  });
});
