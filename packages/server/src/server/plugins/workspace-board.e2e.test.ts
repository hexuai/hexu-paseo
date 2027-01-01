import { expect, test } from "vitest";
import type { AgentLaunchContext } from "../agent/agent-sdk-types.js";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { createTestAgentClient } from "../test-utils/fake-agent-client.js";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";
import { BuiltinPluginLoader, builtinPlugins } from "./builtin/index.js";

test("workspace boards share a live feed with agents and wake only mentioned teammates", async () => {
  expect(builtinPlugins).toContain("workspace-board");
  const launches: AgentLaunchContext[] = [];
  const prompts: string[] = [];
  const daemon = await createTestPaseoDaemon({
    pluginsEnabled: false,
    daemonVersion: "0.23.0",
    builtinPlugins: new BuiltinPluginLoader(undefined, ["workspace-board"]),
    agentClients: {
      codex: createTestAgentClient("codex", {
        capabilities: { supportsNativePaseoTools: true },
        onLaunch: ({ context }) => launches.push(context!),
        onStartTurn: (prompt) => prompts.push(JSON.stringify(prompt)),
      }),
    },
  });
  const client = new DaemonClient({
    url: `ws://127.0.0.1:${daemon.port}/ws`,
    appVersion: "0.23.0",
  });
  try {
    await client.connect();
    expect(client.getLastServerInfoMessage()?.features?.workspaceBoard).toBe(true);
    expect(client.getLastServerInfoMessage()?.features?.workspaceBoardPins).toBe(true);
    expect(client.getLastServerInfoMessage()?.features?.workspaceBoardThreads).toBe(true);
    await expect
      .poll(
        async () => (await client.getPluginLogs("workspace-board")).map(({ message }) => message),
        { timeout: 10_000 },
      )
      .toContain("[hexu] Plugin ready");
    const cwd = daemon.workDir;
    const created = await client.createWorkspace({ source: { kind: "directory", path: cwd } });
    const workspaceId = created.workspace!.id;
    async function join(title: string, workspace: string) {
      const { id } = await daemon.daemon.agentManager.createAgent(
        { provider: "codex", cwd },
        undefined,
        { workspaceId: workspace, initialTitle: title },
      );
      const tools = launches.at(-1)!.paseoTools!;
      return {
        id,
        call: (name: string, input: Record<string, unknown>) => tools.executeTool(name, input),
      };
    }

    const lead = await join("Lead", workspaceId);
    const worker = await join("Parser", workspaceId);
    const other = await join("Outside", "wks_other");
    const feed: unknown[] = [];
    const subscription = client.observePluginRpc("workspace-board", "watch", { workspaceId });
    subscription.subscribe({
      snapshot() {},
      update(message) {
        if (message.type === "plugin.rpc.event") feed.push(message.payload.event);
      },
    });
    await subscription.ready;
    await expect
      .poll(() => feed, { timeout: 10_000 })
      .toMatchObject([
        {
          posts: [],
          members: expect.arrayContaining([
            { id: worker.id, name: "Parser", handle: "parser", status: "idle" },
          ]),
        },
      ]);
    const result = await lead.call("post_workspace_board", { text: "@parser Check the grammar" });
    expect(result.content[0].text).toContain("Check the grammar");
    expect(result.structuredContent).toMatchObject({
      failed: [],
      post: { recipients: [worker.id] },
    });
    await expect
      .poll(() => prompts, { timeout: 8000 })
      .toEqual([expect.stringContaining("Check the grammar")]);
    await expect
      .poll(() => feed, { timeout: 10_000 })
      .toMatchObject([
        { posts: [] },
        { posts: [{ id: 1, agentId: lead.id, author: "Lead", recipients: [worker.id] }] },
      ]);
    const read = await worker.call("read_workspace_board", {});
    expect(read.structuredContent).toMatchObject({
      posts: [{ id: 1, text: "@parser Check the grammar" }],
    });
    const outside = await other.call("read_workspace_board", {});
    expect(outside.structuredContent?.posts).toEqual([]);
    expect((await lead.call("post_workspace_board", { text: `@${other.id} hello` })).isError).toBe(
      true,
    );
    expect((await worker.call("post_workspace_board", { text: "  " })).isError).toBe(true);
    await client.invokePluginRpc("workspace-board", "post", { workspaceId, text: "Ship it" });
    const next = await lead.call("read_workspace_board", { after: 1 });
    expect(next.structuredContent?.posts).toMatchObject([
      { id: 2, agentId: null, text: "Ship it" },
    ]);
    expect(prompts).toHaveLength(1);
    const first = await join("Fix 1", workspaceId);
    const second = await join("Fix 2", workspaceId);
    const group = await lead.call("post_workspace_board", {
      text: "@fix @fix-1 @lead: Review #2.",
    });
    expect(group.structuredContent).toMatchObject({
      failed: [],
      post: { recipients: expect.arrayContaining([first.id, second.id]) },
    });
    await expect.poll(() => prompts, { timeout: 10_000 }).toHaveLength(3);
    const broadcast = await lead.call("post_workspace_board", { text: "@all Check the results." });
    expect(broadcast.structuredContent).toMatchObject({
      failed: [],
      post: { recipients: expect.arrayContaining([worker.id, first.id, second.id]) },
    });
    await expect.poll(() => prompts, { timeout: 10_000 }).toHaveLength(6);

    // Threads and pins work via both RPC and agent tools.
    const reply = await client.invokePluginRpc("workspace-board", "post", {
      workspaceId,
      text: "Thread reply from owner",
      parentId: 1,
    });
    expect(reply).toMatchObject({ post: { parentId: 1, text: "Thread reply from owner" } });
    const agentReply = await worker.call("post_workspace_board", {
      text: "Nested reply flattens to root",
      parentId: (reply as { post: { id: number } }).post.id,
    });
    expect(agentReply.structuredContent).toMatchObject({
      post: { parentId: 1, text: "Nested reply flattens to root" },
    });
    const threadView = await lead.call("read_workspace_board", { parentId: 1 });
    expect(threadView.structuredContent?.posts).toHaveLength(3);

    const pinned = await client.invokePluginRpc("workspace-board", "pin", {
      workspaceId,
      postId: 1,
      pinned: true,
    });
    expect(pinned).toEqual({ pinnedIds: [1] });
    const pinnedByAgent = await lead.call("pin_workspace_board", { postId: 2, pinned: true });
    expect(pinnedByAgent.structuredContent).toEqual({ pinnedIds: [2, 1] });
    const unpinned = await client.invokePluginRpc("workspace-board", "pin", {
      workspaceId,
      postId: 2,
      pinned: false,
    });
    expect(unpinned).toEqual({ pinnedIds: [1] });

    await subscription.release();
  } finally {
    await client.close();
    await daemon.close();
  }
}, 60_000);

test.each([
  { sender: "agent", steering: true },
  { sender: "human", steering: true },
  { sender: "agent", steering: false },
  { sender: "human", steering: false },
])(
  "a $sender board mention with steering=$steering preserves the running turn",
  async ({ sender, steering }) => {
    const launches: AgentLaunchContext[] = [];
    const prompts: string[] = [];
    const steers: string[] = [];
    let interrupts = 0;
    let finish!: () => void;
    const running = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const daemon = await createTestPaseoDaemon({
      pluginsEnabled: false,
      daemonVersion: "0.23.0",
      builtinPlugins: new BuiltinPluginLoader(undefined, ["workspace-board"]),
      agentClients: {
        codex: createTestAgentClient("codex", {
          capabilities: { supportsNativePaseoTools: true },
          onLaunch: ({ context }) => launches.push(context!),
          onStartTurn: (prompt) => prompts.push(JSON.stringify(prompt)),
          beforeTurnComplete: async (prompt) => {
            if (JSON.stringify(prompt).includes("Initial work")) await running;
          },
          onInterrupt: () => {
            interrupts++;
          },
          ...(steering
            ? {
                steerActiveTurn: async (prompt) => {
                  steers.push(JSON.stringify(prompt));
                  return { status: "accepted" as const };
                },
              }
            : {}),
        }),
      },
    });
    const client = new DaemonClient({
      url: `ws://127.0.0.1:${daemon.port}/ws`,
      appVersion: "0.23.0",
    });
    try {
      await client.connect();
      const cwd = daemon.workDir;
      const { workspace } = await client.createWorkspace({
        source: { kind: "directory", path: cwd },
      });
      const workspaceId = workspace!.id;
      const manager = daemon.daemon.agentManager;
      await manager.createAgent({ provider: "codex", cwd }, undefined, {
        workspaceId,
        initialTitle: "Lead",
      });
      const tools = launches.at(-1)!.paseoTools!;
      const worker = await manager.createAgent({ provider: "codex", cwd }, undefined, {
        workspaceId,
        initialTitle: "Worker",
      });
      await client.sendMessage(worker.id, "Initial work");
      expect(manager.hasInFlightRun(worker.id)).toBe(true);

      const text = "@worker Review the result";
      const result =
        sender === "agent"
          ? (await tools.executeTool("post_workspace_board", { text })).structuredContent
          : await client.invokePluginRpc("workspace-board", "post", { workspaceId, text });
      expect(result).toMatchObject({ failed: [], post: { recipients: [worker.id] } });
      expect(prompts).toEqual([expect.stringContaining("Initial work")]);
      expect(interrupts).toBe(0);
      expect(manager.hasInFlightRun(worker.id)).toBe(true);

      if (steering) {
        expect(steers).toEqual([expect.stringContaining("Review the result")]);
      } else {
        expect(steers).toEqual([]);
        finish();
        await expect
          .poll(() => prompts, { timeout: 10_000 })
          .toEqual([
            expect.stringContaining("Initial work"),
            expect.stringContaining("Review the result"),
          ]);
        expect(interrupts).toBe(0);
      }
    } finally {
      finish();
      await client.close();
      await daemon.close();
    }
  },
  30_000,
);
