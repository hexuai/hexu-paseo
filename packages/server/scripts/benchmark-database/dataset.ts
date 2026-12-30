/**
 * Seeded synthetic daemon database, written through the production stores. All text is invented.
 * The shape is assumed, not sampled: the real database is never read.
 */
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import pino from "pino";
import { openDatabase, schemaModules, type Target } from "./target.js";

/** Bump when the generated content changes, so cached datasets are rebuilt. */
const GENERATOR_VERSION = 1;

export interface SizeSpec {
  agents: number;
  /** Unarchived agents, held in memory by the daemon. */
  activeAgents: number;
  workspaces: number;
  activeWorkspaces: number;
  /** Rows of the longest timeline. */
  longRows: number;
  /** Rows of each of the timelines the streaming workload appends to. */
  midRows: number;
  /** Mean rows of every other timeline. */
  meanRows: number;
  children: number;
  receipts: number;
}

export const SIZES: Record<string, SizeSpec> = {
  small: {
    agents: 200,
    activeAgents: 30,
    workspaces: 40,
    activeWorkspaces: 15,
    longRows: 1000,
    midRows: 300,
    meanRows: 25,
    children: 30,
    receipts: 200,
  },
  typical: {
    agents: 2000,
    activeAgents: 100,
    workspaces: 300,
    activeWorkspaces: 60,
    longRows: 10_000,
    midRows: 2000,
    meanRows: 40,
    children: 300,
    receipts: 2000,
  },
  large: {
    agents: 9500,
    activeAgents: 300,
    workspaces: 1500,
    activeWorkspaces: 150,
    longRows: 60_000,
    midRows: 5000,
    meanRows: 42,
    children: 1500,
    receipts: 10_000,
  },
};

export const STREAMING_AGENTS = 6;
export const RARE_WORD = "quillonomy";
export const COMMON_WORD = "harbor";

export interface Manifest {
  size: string;
  seed: number;
  cwd: string;
  longAgentId: string;
  streamingAgentIds: string[];
  typicalAgentIds: string[];
  workspaceIds: string[];
  historyWorkspaceId: string;
  rows: number;
  bytes: number;
}

export function createRandom(seed: number) {
  let state = seed >>> 0 || 1;
  // xorshift32
  const next = () => {
    state ^= state << 13;
    state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    return state / 0x1_0000_0000;
  };
  const int = (min: number, max: number) => min + Math.floor(next() * (max - min + 1));
  const pick = <T>(items: readonly T[]) => items[Math.floor(next() * items.length)]!;
  const hex = (length: number) =>
    Array.from({ length }, () => Math.floor(next() * 16).toString(16)).join("");
  const uuid = () => `${hex(8)}-${hex(4)}-4${hex(3)}-8${hex(3)}-${hex(12)}`;
  return { next, int, pick, uuid };
}

export type Random = ReturnType<typeof createRandom>;

const SYLLABLES = ["ba", "co", "du", "fen", "gor", "hi", "jul", "kam", "lo", "mer", "nix", "pra"];

export function createText(random: Random) {
  const words = Array.from({ length: 3000 }, () =>
    Array.from({ length: random.int(1, 3) }, () => random.pick(SYLLABLES)).join(""),
  );
  words.push(...Array<string>(30).fill(COMMON_WORD));
  return (length: number) => {
    let text = "";
    while (text.length < length) text += `${random.pick(words)} `;
    return text.slice(0, length);
  };
}

export type TextSource = ReturnType<typeof createText>;

const BASE_TIME = Date.parse("2026-01-01T00:00:00.000Z");
const isoAt = (seconds: number) => new Date(BASE_TIME + seconds * 1000).toISOString();

interface Entry {
  item: Record<string, unknown>;
  timestamp: string;
  turnId: string;
  provider: string;
}

/** A turn is a prompt, then reasoning, tool calls and replies. */
function entries(input: {
  random: Random;
  text: TextSource;
  count: number;
  provider: string;
  startSeconds: number;
}): Entry[] {
  const { random, text, count, provider } = input;
  const result: Entry[] = [];
  let turn = 0;
  while (result.length < count) {
    const turnId = `turn-${random.uuid()}`;
    const push = (item: Record<string, unknown>) => {
      if (result.length >= count) return;
      const timestamp = isoAt(input.startSeconds + result.length);
      result.push({ item, timestamp, turnId, provider });
    };
    const messageId = random.uuid();
    push({
      type: "user_message",
      text: text(random.int(40, 600)),
      messageId,
      clientMessageId: messageId,
    });
    const calls = random.int(4, 16);
    for (let call = 0; call < calls; call++) {
      push({ type: "reasoning", text: text(random.int(80, 900)) });
      push(toolCall({ random, text, callId: `call-${turn}-${call}-${random.uuid()}` }));
      push({
        type: "assistant_message",
        text: text(random.int(60, 1200)),
        messageId: random.uuid(),
      });
    }
    turn++;
  }
  return result;
}

export function toolCall(input: {
  random: Random;
  text: TextSource;
  callId: string;
  status?: "running" | "completed";
}) {
  const { random, text, callId, status = "completed" } = input;
  const long = random.next() < 0.1;
  return {
    type: "tool_call" as const,
    callId,
    name: "shell",
    status,
    error: null,
    detail: {
      type: "shell" as const,
      command: text(random.int(20, 160)),
      output:
        status === "completed" ? text(long ? random.int(8000, 30_000) : random.int(200, 4000)) : "",
      exitCode: status === "completed" ? 0 : null,
    },
  };
}

function agentRecord(input: {
  random: Random;
  text: TextSource;
  index: number;
  id: string;
  provider: string;
  workspaceId: string;
  cwd: string;
  archived: boolean;
}) {
  const { random, text, index, id, provider, workspaceId, cwd, archived } = input;
  const updatedAt = isoAt(index * 600 + random.int(0, 500));
  return {
    id,
    provider,
    cwd,
    workspaceId,
    createdAt: isoAt(index * 600),
    updatedAt,
    lastActivityAt: updatedAt,
    lastUserMessageAt: updatedAt,
    title: text(random.int(15, 60)),
    labels: {},
    metadata: {},
    lastStatus: "closed",
    lastModeId: "default",
    config: { modeId: "default", model: "model-large", systemPrompt: text(200) },
    runtimeInfo: { provider, sessionId: `session-${id}`, model: "model-large" },
    lastCapabilities: {
      supportsStreaming: true,
      supportsSessionPersistence: true,
      supportsDynamicModes: true,
      supportsMcpServers: true,
      supportsReasoningStream: true,
      supportsToolInvocations: true,
    },
    lastAvailableModes: ["default", "plan", "accept", "bypass"].map((mode) => ({
      id: mode,
      label: mode,
      description: text(60),
    })),
    lastCommands: Array.from({ length: 20 }, (_, command) => ({
      name: `command-${command}`,
      description: text(60),
      argumentHint: "",
    })),
    persistence: { provider, sessionId: `session-${id}` },
    requiresAttention: false,
    ...(archived ? { archivedAt: updatedAt } : {}),
  };
}

export async function generate(
  target: Target,
  directory: string,
  size: string,
  seed: number,
): Promise<Manifest> {
  const spec = SIZES[size]!;
  const random = createRandom(seed);
  const text = createText(random);
  const logger = pino({ level: "silent" });
  const cwd = join(directory, "..", "cwd");
  mkdirSync(cwd, { recursive: true });
  const staging = `${directory}.partial`;
  rmSync(staging, { recursive: true, force: true });
  mkdirSync(staging, { recursive: true });
  const database = openDatabase(target, join(staging, "paseo.db"), logger);

  const workspaceIds = Array.from({ length: spec.workspaces }, () => `wks_${random.uuid()}`);
  const workspaces = workspaceIds.map((workspaceId, index) => {
    const createdAt = isoAt(index * 3000);
    return target.workspaceRecords.createPersistedWorkspaceRecord({
      workspaceId,
      projectId: `prj_${index % 40}`,
      cwd: join(cwd, `checkout-${index}`),
      kind: "directory",
      displayName: text(20),
      createdAt,
      updatedAt: createdAt,
      archivedAt: index < spec.activeWorkspaces ? null : createdAt,
    });
  });
  new target.workspaceTable.WorkspaceRegistryTable(database).importLegacy(workspaces, {
    importedCount: workspaces.length,
    legacyFiles: "retired",
  });

  // Agent 0 has the long history, then the streaming agents; both kinds are unarchived.
  const table = new target.agentStorageTable.AgentStorageTable(database, () => null);
  const agents = Array.from({ length: spec.agents }, (_, index) => {
    const archived = index >= spec.activeAgents;
    const workspace = archived ? random.int(0, spec.workspaces - 1) : index % spec.activeWorkspaces;
    const special = index <= STREAMING_AGENTS;
    return agentRecord({
      random,
      text,
      index,
      id: random.uuid(),
      provider: special || index % 3 === 0 ? "codex" : "claude",
      workspaceId: workspaceIds[workspace]!,
      cwd,
      archived,
    });
  });
  for (let start = 0; start < agents.length; start += 500) {
    const batch = agents
      .slice(start, start + 500)
      .map((agent) => target.agentStorage.parseStoredAgentRecord(agent));
    table.importLegacy(batch, {
      importedCount: agents.length,
      skippedCount: 0,
      legacyDir: "retired",
    });
  }

  const backend = new target.timelineBackend.SqliteTimelineBackend(database);
  let rows = 0;
  for (const [index, agent] of agents.entries()) {
    let count = Math.max(2, Math.round(-Math.log(1 - random.next()) * spec.meanRows));
    if (index === 0) count = spec.longRows;
    else if (index <= STREAMING_AGENTS) count = spec.midRows;
    const seeded = entries({
      random,
      text,
      count,
      provider: agent.provider,
      startSeconds: index * 600,
    });
    if (index === 0) {
      const first = seeded.find((entry) => entry.item.type === "assistant_message");
      if (first) first.item.text = `${RARE_WORD} ${String(first.item.text)}`;
    }
    backend.create({ agentId: agent.id }, {
      entries: seeded,
      timestamp: isoAt(index * 600),
    } as never);
    rows += count;
  }
  for (let index = 0; index < spec.children; index++) {
    const parent = agents[random.int(STREAMING_AGENTS + 1, agents.length - 1)]!;
    backend.setChild({ agentId: parent.id, subagentId: `child-${index}` }, {
      id: `child-${index}`,
      parentAgentId: parent.id,
      provider: parent.provider,
      status: "completed",
      title: text(30),
      createdAt: isoAt(index),
      updatedAt: isoAt(index),
    } as never);
  }

  new target.receiptsTable.MessageReceiptsTable(database).importReceipts(
    Array.from({ length: spec.receipts }, () => ({
      key: createHash("sha256").update(random.uuid()).digest("hex"),
      receipt: {
        fingerprint: createHash("sha256").update(random.uuid()).digest("hex"),
        state: "completed" as const,
        agentId: random.pick(agents).id,
      },
      updatedAtMs: Date.now(),
    })),
  );
  const subscriptions = target.subscriptions.createSqliteAgentSubscriptionStore(database);
  for (let index = 1; index < Math.min(40, spec.activeAgents); index++) {
    await subscriptions.upsert({
      subscriberAgentId: agents[0]!.id,
      targetAgentId: agents[index]!.id,
      targetServerId: null,
      boundToParent: true,
    });
  }
  database.close();

  const manifest: Manifest = {
    size,
    seed,
    cwd,
    longAgentId: agents[0]!.id,
    streamingAgentIds: agents.slice(1, STREAMING_AGENTS + 1).map((agent) => agent.id),
    typicalAgentIds: Array.from(
      { length: 10 },
      () => agents[random.int(spec.activeAgents, agents.length - 1)]!.id,
    ),
    workspaceIds: workspaceIds.slice(0, spec.activeWorkspaces),
    historyWorkspaceId: agents[spec.activeAgents]!.workspaceId,
    rows,
    bytes: statSync(join(staging, "paseo.db")).size,
  };
  writeFileSync(join(staging, "manifest.json"), JSON.stringify(manifest, null, 2));
  rmSync(directory, { recursive: true, force: true });
  renameSync(staging, directory);
  return manifest;
}

/** Datasets are shared by checkouts whose schema versions match. */
export function datasetDirectory(target: Target, root: string, size: string, seed: number): string {
  const schema = schemaModules(target)
    .map((module) => `${module.name}:${module.migrations.length}`)
    .join(",");
  const key = createHash("sha256")
    .update(`${GENERATOR_VERSION}|${JSON.stringify(SIZES[size])}|${schema}`)
    .digest("hex")
    .slice(0, 8);
  return join(root, `${size}-${seed}-${key}`);
}

export function readManifest(directory: string): Manifest | null {
  const path = join(directory, "manifest.json");
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Manifest) : null;
}
