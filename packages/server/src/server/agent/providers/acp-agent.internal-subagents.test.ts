import { describe, expect, it } from "vitest";
import {
  isAcpSubagentSession,
  mapToolSnapshotToTimeline,
  type ACPToolSnapshot,
} from "./acp-agent.js";

function makeSnapshot(overrides: Partial<ACPToolSnapshot>): ACPToolSnapshot {
  return {
    toolCallId: "call-1",
    title: "Tool",
    kind: "other",
    status: "completed",
    content: null,
    locations: null,
    rawInput: null,
    rawOutput: null,
    ...overrides,
  };
}

describe("ACP internal subagent recognition", () => {
  it("maps Microagent subagent tool calls to sub_agent detail", () => {
    const item = mapToolSnapshotToTimeline(
      makeSnapshot({
        toolCallId: "micro-1",
        name: "subagent",
        title: "subagent",
        rawInput: { prompt: "Summarize build errors", max_turns: 4 },
        content: [{ type: "content", content: { type: "text", text: "0 errors" } }],
      }),
      new Map(),
    );

    expect(item.detail).toEqual({
      type: "sub_agent",
      subAgentType: "subagent",
      description: "Summarize build errors",
      log: "0 errors",
    });
  });

  it("maps Gemini CLI / Goose / Hermes / Cursor / Copilot delegate and task subagent calls", () => {
    const gemini = mapToolSnapshotToTimeline(
      makeSnapshot({
        toolCallId: "gem-1",
        name: "delegate_to_agent",
        title: "Delegate to agent",
        rawInput: { agent: "codebase_investigator", objective: "Trace auth flow" },
        rawOutput: { session_id: "gem-child-1" },
      }),
      new Map(),
    );
    expect(gemini.detail).toEqual({
      type: "sub_agent",
      subAgentType: "codebase_investigator",
      description: "Trace auth flow",
      childSessionId: "gem-child-1",
      log: "",
    });

    const cursorTask = mapToolSnapshotToTimeline(
      makeSnapshot({
        toolCallId: "cur-1",
        name: "Task",
        title: "Task",
        rawInput: { subagent_type: "explore", description: "Check CSS grid" },
        rawOutput: { agentId: "cur-sub-2" },
      }),
      new Map(),
    );
    expect(cursorTask.detail).toEqual({
      type: "sub_agent",
      subAgentType: "explore",
      description: "Check CSS grid",
      childSessionId: "cur-sub-2",
      log: "",
    });
  });

  it("never classifies Paseo MCP create_agent or generic todo task calls as internal subagents", () => {
    const paseoCreate = mapToolSnapshotToTimeline(
      makeSnapshot({
        toolCallId: "paseo-1",
        name: "paseo.create_agent",
        title: "paseo.create_agent",
        mcp: { server: "paseo", tool: "create_agent" },
        rawInput: { prompt: "Start a Paseo managed agent", provider: "codex" },
        rawOutput: { agentId: "paseo-agent-1" },
      }),
      new Map(),
    );
    expect(paseoCreate.detail.type).toBe("unknown");

    const plainTask = mapToolSnapshotToTimeline(
      makeSnapshot({
        toolCallId: "todo-1",
        name: "task",
        title: "task",
        rawInput: { title: "Buy milk", completed: false },
      }),
      new Map(),
    );
    expect(plainTask.detail.type).toBe("unknown");
  });

  it("identifies ACP child/subagent sessions via _meta for import filtering", () => {
    expect(
      isAcpSubagentSession({
        sessionId: "child-1",
        cwd: "/w",
        _meta: { parentSessionId: "parent-1" },
      } as Parameters<typeof isAcpSubagentSession>[0]),
    ).toBe(true);
    expect(
      isAcpSubagentSession({
        sessionId: "child-2",
        cwd: "/w",
        _meta: { spawnerConversationId: "parent-1" },
      } as Parameters<typeof isAcpSubagentSession>[0]),
    ).toBe(true);
    expect(
      isAcpSubagentSession({
        sessionId: "child-3",
        cwd: "/w",
        _meta: { isSubagent: true },
      } as Parameters<typeof isAcpSubagentSession>[0]),
    ).toBe(true);
    expect(
      isAcpSubagentSession({
        sessionId: "top-1",
        cwd: "/w",
      } as Parameters<typeof isAcpSubagentSession>[0]),
    ).toBe(false);
  });
});
