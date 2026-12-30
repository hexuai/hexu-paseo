import { tmpdir } from "node:os";
import { describe, expect, test } from "vitest";
import { createTestLogger } from "../../test-utils/test-logger.js";
import { AgentManager } from "./agent-manager.js";
import type {
  AgentClient,
  AgentPersistenceHandle,
  AgentPromptInput,
  AgentRunOptions,
  AgentRunResult,
  AgentRuntimeInfo,
  AgentSession,
  AgentSessionConfig,
  AgentStreamEvent,
} from "./agent-sdk-types.js";

class OrphanToolProviderSession implements AgentSession {
  readonly provider = "fake-provider";
  readonly id = "fake-session-1";
  readonly capabilities = {
    supportsStreaming: true,
    supportsSessionPersistence: true,
    supportsDynamicModes: false,
    supportsMcpServers: false,
    supportsReasoningStream: false,
    supportsToolInvocations: true,
  };

  private readonly subscribers = new Set<(event: AgentStreamEvent) => void>();

  constructor(
    private readonly behavior: {
      historyEvents?: AgentStreamEvent[];
      onTurn?: (emit: (event: AgentStreamEvent) => void, turnId: string) => void;
    },
  ) {}

  async run(_prompt: AgentPromptInput, _options?: AgentRunOptions): Promise<AgentRunResult> {
    throw new Error("not used");
  }

  async startTurn(_prompt: AgentPromptInput): Promise<{ turnId: string }> {
    const turnId = "turn-1";
    const emit = (event: AgentStreamEvent) => {
      for (const subscriber of this.subscribers) subscriber(event);
    };
    emit({ type: "turn_started", provider: this.provider, turnId });
    this.behavior.onTurn?.(emit, turnId);
    return { turnId };
  }

  subscribe(callback: (event: AgentStreamEvent) => void): () => void {
    this.subscribers.add(callback);
    return () => this.subscribers.delete(callback);
  }

  async *streamHistory(): AsyncGenerator<AgentStreamEvent> {
    for (const event of this.behavior.historyEvents ?? []) {
      yield event;
    }
  }

  async getRuntimeInfo(): Promise<AgentRuntimeInfo> {
    return { provider: this.provider, sessionId: this.id, model: null, modeId: null };
  }

  async getAvailableModes() {
    return [];
  }

  async getCurrentMode() {
    return null;
  }

  async setMode(): Promise<void> {}

  getPendingPermissions() {
    return [];
  }

  async respondToPermission(): Promise<void> {}

  describePersistence(): AgentPersistenceHandle {
    return { provider: this.provider, sessionId: this.id, metadata: { cwd: tmpdir() } };
  }

  async interrupt(): Promise<void> {}

  async close(): Promise<void> {}
}

function createClient(sessionFactory: () => AgentSession): AgentClient {
  return {
    provider: "fake-provider",
    capabilities: {
      supportsStreaming: true,
      supportsSessionPersistence: true,
      supportsDynamicModes: false,
      supportsMcpServers: false,
      supportsReasoningStream: false,
      supportsToolInvocations: true,
    },
    async createSession(_config: AgentSessionConfig) {
      return sessionFactory();
    },
    async resumeSession() {
      return sessionFactory();
    },
    async isAvailable() {
      return true;
    },
  };
}

describe("AgentManager provider-wide orphaned running tool settlement", () => {
  test.each(["turn_completed", "turn_failed", "turn_canceled"] as const)(
    "settles unclosed running tool calls when a provider emits %s",
    async (terminalType) => {
      const logger = createTestLogger();
      const session = new OrphanToolProviderSession({
        onTurn: (emit, turnId) => {
          queueMicrotask(() => {
            emit({
              type: "timeline",
              provider: "fake-provider",
              turnId,
              item: {
                type: "tool_call",
                callId: "call-orphan",
                name: "shell",
                status: "running",
                detail: { type: "shell", command: "echo hi" },
                error: null,
              },
            });
            emit({
              type: "timeline",
              provider: "fake-provider",
              turnId,
              item: {
                type: "tool_call",
                callId: "call-done",
                name: "read",
                status: "completed",
                detail: { type: "read", filePath: "README.md" },
                error: null,
              },
            });
            if (terminalType === "turn_completed") {
              emit({ type: "turn_completed", provider: "fake-provider", turnId });
            } else if (terminalType === "turn_failed") {
              emit({ type: "turn_failed", provider: "fake-provider", turnId, error: "boom" });
            } else {
              emit({ type: "turn_canceled", provider: "fake-provider", turnId, reason: "stopped" });
            }
          });
        },
      });
      const manager = new AgentManager({
        clients: { "fake-provider": createClient(() => session) },
        logger,
      });

      const agent = await manager.createAgent(
        { provider: "fake-provider", cwd: tmpdir() },
        undefined,
        { workspaceId: undefined },
      );

      for await (const _event of manager.streamAgent(agent.id, "run tool")) {
        // drain turn
      }

      const fetched = await manager.fetchTimeline(agent.id, { direction: "tail", limit: 50 });
      const tools = fetched.rows
        .map((entry) => entry.item)
        .filter((item) => item.type === "tool_call");

      expect(tools).toEqual([
        expect.objectContaining({ callId: "call-orphan", status: "canceled" }),
        expect.objectContaining({ callId: "call-done", status: "completed" }),
      ]);
      await manager.closeAgent(agent.id);
    },
  );

  test("preserves an active background shell tool call on turn_completed", async () => {
    const logger = createTestLogger();
    const session = new OrphanToolProviderSession({
      onTurn: (emit, turnId) => {
        queueMicrotask(() => {
          emit({
            type: "background_work",
            provider: "fake-provider",
            items: [
              {
                id: "bg-shell-1",
                kind: "shell",
                label: "dev server",
                countsAsRunning: true,
              },
            ],
          });
          emit({
            type: "timeline",
            provider: "fake-provider",
            turnId,
            item: {
              type: "tool_call",
              callId: "call-bg-shell",
              name: "shell",
              status: "running",
              detail: { type: "shell", command: "npm run dev" },
              error: null,
            },
          });
          emit({ type: "turn_completed", provider: "fake-provider", turnId });
        });
      },
    });
    const manager = new AgentManager({
      clients: { "fake-provider": createClient(() => session) },
      logger,
    });

    const agent = await manager.createAgent(
      { provider: "fake-provider", cwd: tmpdir() },
      undefined,
      { workspaceId: undefined },
    );

    for await (const _event of manager.streamAgent(agent.id, "start dev server")) {
      // drain turn
    }

    const fetched = await manager.fetchTimeline(agent.id, { direction: "tail", limit: 50 });
    const bgTool = fetched.rows
      .map((entry) => entry.item)
      .find((item) => item.type === "tool_call" && item.callId === "call-bg-shell");
    expect(bgTool).toMatchObject({ callId: "call-bg-shell", status: "running" });
    await manager.closeAgent(agent.id);
  });

  test("settles unclosed running tool calls when replaying provider history on resume", async () => {
    const logger = createTestLogger();
    const session = new OrphanToolProviderSession({
      historyEvents: [
        {
          type: "timeline",
          provider: "fake-provider",
          item: {
            type: "tool_call",
            callId: "history-orphan",
            name: "Sub-agent",
            status: "running",
            detail: { type: "sub_agent", prompt: "inspect" },
            error: null,
          },
        },
        {
          type: "timeline",
          provider: "fake-provider",
          item: {
            type: "assistant_message",
            text: "Done.",
          },
        },
      ],
    });
    const manager = new AgentManager({
      clients: { "fake-provider": createClient(() => session) },
      logger,
    });

    const agent = await manager.resumeAgentFromPersistence(
      { provider: "fake-provider", sessionId: "fake-session-1", metadata: { cwd: tmpdir() } },
      { cwd: tmpdir() },
    );

    const fetched = await manager.fetchTimeline(agent.id, { direction: "tail", limit: 50 });
    const tool = fetched.rows
      .map((entry) => entry.item)
      .find((item) => item.type === "tool_call" && item.callId === "history-orphan");
    expect(tool).toMatchObject({ callId: "history-orphan", status: "canceled" });
    await manager.closeAgent(agent.id);
  });
});
