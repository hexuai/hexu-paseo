import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { SWARM_POST_ID_BASE } from "./board.js";
import { AntigravitySwarmBridge } from "./swarm-bridge.js";

test("reads Antigravity swarm board.jsonl, members.json, and plan.json into workspace board state", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "paseo-swarm-bridge-"));
  const appDataDir = path.join(root, "antigravity-cli");
  const sessionId = "coord-session-123";
  const swarmDir = path.join(appDataDir, "brain", sessionId, ".system_generated", "swarm");
  try {
    await mkdir(swarmDir, { recursive: true });
    await writeFile(
      path.join(swarmDir, "swarm.json"),
      JSON.stringify({
        version: 1,
        backend: "local",
        swarm_id: sessionId,
        created_at: "2026-12-30T01:00:00Z",
      }),
    );
    await writeFile(
      path.join(swarmDir, "members.json"),
      JSON.stringify({
        title: "Board Overhaul Swarm",
        members: {
          coordinator: {
            conversation_id: sessionId,
            role: "coordinator",
            phase: "RUNNING",
            wake_mode: "mentions",
            model: "gemini-helium-medium",
          },
          auditor: {
            conversation_id: "worker-auditor-1",
            role: "worker",
            phase: "RUNNING",
            wake_mode: "working",
            model: "gemini-neon-high",
          },
          fixer: {
            conversation_id: "worker-fixer-2",
            role: "worker",
            phase: "KILLED",
            killed: true,
          },
        },
      }),
    );
    await writeFile(
      path.join(swarmDir, "plan.json"),
      JSON.stringify({
        goal: {
          title: "Upgrade Workspace Board",
          line: "Avatars, Markdown, threads, and pinned topics.",
        },
        tasks: {
          auditor: "Inspect board hot paths",
          fixer: "Implement board UI",
        },
        threads: [
          {
            id: "t-ui",
            title: "Board UI",
            goal: "Render markdown and JRPG avatars cleanly.",
            tasks: ["auditor", "fixer"],
          },
        ],
      }),
    );
    await writeFile(
      path.join(swarmDir, "board.jsonl"),
      [
        JSON.stringify({
          seq: 1,
          agent: "coordinator",
          text: "@auditor Inspect **board.rs** and report back.",
          time: "2026-12-30 01:05:00",
          kind: "brief",
        }),
        JSON.stringify({
          seq: 2,
          agent: "auditor",
          text: "@coordinator Found 2 hot paths in `board.rs`.",
          time: "2026-12-30 01:07:30",
        }),
      ].join("\n") + "\n",
    );

    const bridge = new AntigravitySwarmBridge(path.join(root, "plugin-data"), [appDataDir]);
    const snapshot = await bridge.readForWorkspace([
      {
        id: "ag_coord",
        provider: "antigravity",
        title: "Lead Coordinator",
        status: "running",
        nativeSessionId: sessionId,
      },
    ]);

    expect(snapshot).not.toBeNull();
    expect(snapshot!.metadata).toEqual({
      swarmId: sessionId,
      coordinatorAgentId: "ag_coord",
      title: "Board Overhaul Swarm",
      goalTitle: "Upgrade Workspace Board",
      goalLine: "Avatars, Markdown, threads, and pinned topics.",
      threads: [
        {
          id: "t-ui",
          title: "Board UI",
          goal: "Render markdown and JRPG avatars cleanly.",
          tasks: ["auditor", "fixer"],
        },
      ],
    });

    expect(snapshot!.members).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "ag_coord",
          name: "Lead Coordinator",
          handle: "coordinator",
          role: "coordinator",
        }),
        expect.objectContaining({
          id: "worker-auditor-1",
          name: "auditor",
          handle: "auditor",
          status: "working",
          role: "worker",
          task: "Inspect board hot paths",
          coordinatorAgentId: "ag_coord",
        }),
        expect.objectContaining({
          id: "worker-fixer-2",
          name: "fixer",
          status: "killed",
        }),
      ]),
    );

    expect(snapshot!.posts).toEqual([
      expect.objectContaining({
        id: SWARM_POST_ID_BASE + 1,
        swarmSeq: 1,
        swarmId: sessionId,
        swarmThreadId: "t-ui",
        kind: "brief",
        agentId: "ag_coord",
        author: "Lead Coordinator",
        recipients: ["worker-auditor-1"],
        time: "2026-12-30T01:05:00Z",
      }),
      expect.objectContaining({
        id: SWARM_POST_ID_BASE + 2,
        swarmSeq: 2,
        swarmThreadId: "t-ui",
        agentId: "worker-auditor-1",
        author: "auditor",
        recipients: ["ag_coord"],
        time: "2026-12-30T01:07:30Z",
      }),
    ]);

    // Second read hits mtime/size cache and returns the exact same snapshot instance.
    const cached = await bridge.readForWorkspace([
      {
        id: "ag_coord",
        provider: "antigravity",
        title: "Lead Coordinator",
        status: "running",
        nativeSessionId: sessionId,
      },
    ]);
    expect(cached).toBe(snapshot);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
