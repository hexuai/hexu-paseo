/**
 * Each workload drives production classes, so how often they reach the database is theirs. What is
 * assumed is the client request sequence and the provider event mix, noted at each workload.
 * Source references are relative to `packages/server/src/server` unless they name a package.
 */
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import pino from "pino";
import {
  COMMON_WORD,
  createRandom,
  createText,
  RARE_WORD,
  toolCall,
  type Manifest,
} from "./dataset.js";
import { wrapStore, type Collector } from "./instrument.js";
import { openDatabase, type Target } from "./target.js";

export interface WorkloadContext {
  target: Target;
  collector: Collector;
  manifest: Manifest;
  home: string;
  seed: number;
  /** Times one repeat. Work outside it is not counted. */
  measure(run: () => Promise<void>): Promise<void>;
  counters: Record<string, number>;
}

export interface Workload {
  repeat(): Promise<void>;
  close(): Promise<void>;
}

const logger = pino({ level: "silent" });

function count(context: WorkloadContext, name: string, value = 1): void {
  if (context.collector.active) context.counters[name] = (context.counters[name] ?? 0) + value;
}

/** What `bootstrap.ts` builds over one database. */
async function openDaemon(context: WorkloadContext) {
  const { target, collector, home } = context;
  const database = openDatabase(target, join(home, "paseo.db"), logger);
  const timeline = target.timeline.createStoredAgentTimeline(database);
  const queue = wrapStore(
    collector,
    target.queue.createSqliteAgentMessageQueueStore(database),
    "queue",
  );
  const subscriptions = wrapStore(
    collector,
    target.subscriptions.createSqliteAgentSubscriptionStore(database),
    "subscriptions",
  );
  const storage = new target.agentStorage.AgentStorage(join(home, "agents"), logger, { database });
  const workspaces = new target.workspaces.SqliteWorkspaceRegistry({
    database,
    paseoHome: home,
    logger,
  });
  const receipts = new target.receipts.MessageReceipts({
    database,
    legacyDirectory: join(home, "receipts"),
    logger,
  });
  return { database, timeline, queue, subscriptions, storage, workspaces, receipts };
}

type Daemon = Awaited<ReturnType<typeof openDaemon>>;

/** The database reads of a daemon start, in the order `bootstrap.ts` makes them. */
async function startupReads(daemon: Daemon): Promise<void> {
  // agent/agent-messages/delivery.ts
  await daemon.queue.listAll();
  // bootstrap.ts, then agent/restart-recovery/index.ts
  await daemon.storage.initialize();
  await daemon.storage.listActive();
  await daemon.storage.listArchivedMidTurn();
  // workspace-registry-bootstrap.ts: hasPersistedState, initialize, listActive, id backfill
  await daemon.workspaces.hasPersistedState();
  await daemon.workspaces.initialize();
  await daemon.workspaces.listActive();
  await daemon.storage.listWithoutWorkspaceId();
  await daemon.receipts.initialize();
  // agent/agent-subscriptions/index.ts
  await daemon.subscriptions.list();
  // bootstrap.ts
  await daemon.storage.countAll();
}

function closeDaemon(daemon: Daemon): void {
  daemon.receipts.close();
  daemon.database.close();
}

/** Open, migrate check and startup reads with a warm OS page cache. */
function coldOpen(context: WorkloadContext): Workload {
  return {
    async repeat() {
      let daemon: Daemon | undefined;
      await context.measure(async () => {
        daemon = await openDaemon(context);
        await startupReads(daemon);
      });
      closeDaemon(daemon!);
    },
    async close() {},
  };
}

function directoryFor(context: WorkloadContext, daemon: Daemon, manager: unknown) {
  return new context.target.directory.AgentDirectory({
    manager: manager as never,
    storage: daemon.storage,
    workspaces: daemon.workspaces,
    // Projections are stubs: building client payloads is not database work.
    projectLive: async (agent) => ({ ...agent, status: agent.lifecycle }) as never,
    projectStored: (record) => ({ ...record, status: record.lastStatus }) as never,
    isProviderVisible: () => true,
    registeredProviders: () => ["codex", "claude"],
  });
}

async function startDaemon(context: WorkloadContext) {
  const daemon = await openDaemon(context);
  await startupReads(daemon);
  return daemon;
}

function createManager(context: WorkloadContext, daemon: Daemon, client?: unknown) {
  return new context.target.manager.AgentManager({
    clients: client ? { codex: client as never } : {},
    registry: daemon.storage,
    timeline: daemon.timeline,
    // Windows are ended by the workload, so batching does not depend on host speed.
    agentStreamCoalesceWindowMs: 2 ** 31 - 1,
    logger,
  });
}

/**
 * Opens the long timeline as a client does (app/src/timeline/timeline-sync-plan.ts: tail and
 * "before" pages of 40 rows with whole turns), pages back nine times, catches up once, then opens
 * ten ordinary archived agents. Request handling follows session.ts.
 */
async function timelinePaging(context: WorkloadContext): Promise<Workload> {
  const daemon = await startDaemon(context);
  const manager = createManager(context, daemon);
  const { longAgentId, typicalAgentIds } = context.manifest;

  async function fetch(agentId: string, options: Record<string, unknown>) {
    await context.target.loading.loadAgentHistory(agentId, {
      agentManager: manager,
      agentStorage: daemon.storage,
      logger,
    } as never);
    const page = await manager.fetchTimeline(agentId, {
      limit: 40,
      wholeTurns: true,
      ...options,
    } as never);
    await daemon.storage.get(agentId);
    count(context, "pages");
    count(context, "rows returned", page.rows.length);
    return page;
  }

  return {
    async repeat() {
      await context.measure(async () => {
        let page = await fetch(longAgentId, { direction: "tail" });
        const tail = page.endSeq!;
        for (let older = 0; older < 9 && page.hasOlder; older++) {
          page = await fetch(longAgentId, {
            direction: "before",
            cursor: { epoch: page.epoch, seq: page.startSeq! },
          });
        }
        await fetch(longAgentId, {
          direction: "after",
          cursor: { epoch: page.epoch, seq: tail - 100 },
        });
        for (const agentId of typicalAgentIds) await fetch(agentId, { direction: "tail" });
      });
    },
    async close() {
      closeDaemon(daemon);
    },
  };
}

/**
 * Searches as `agent.timeline.search.request` does (`AgentManager.searchTimeline`): the long
 * timeline for a word that fills a page, for one on an early row, and an ordinary agent for a
 * word it lacks.
 */
async function timelineSearch(context: WorkloadContext): Promise<Workload> {
  const daemon = await startDaemon(context);
  const manager = createManager(context, daemon);
  const searches = [
    [context.manifest.longAgentId, COMMON_WORD],
    [context.manifest.longAgentId, RARE_WORD],
    [context.manifest.typicalAgentIds[0]!, "absentword"],
  ] as const;
  return {
    async repeat() {
      await context.measure(async () => {
        for (const [agentId, query] of searches) {
          await context.target.loading.loadAgentHistory(agentId, {
            agentManager: manager,
            agentStorage: daemon.storage,
            logger,
          } as never);
          const result = await manager.searchTimeline(agentId, { query });
          count(context, "searches");
          count(context, "matches", result.locations.length);
        }
      });
    },
    async close() {
      closeDaemon(daemon);
    },
  };
}

/**
 * One client connecting and opening history: agents (memory) and workspaces in pages of 200, as
 * app/src/runtime/directory-sync/index.ts asks, then the first history page, one
 * workspace's archived agents and archived workspaces.
 */
async function listing(context: WorkloadContext): Promise<Workload> {
  const daemon = await startDaemon(context);
  const manager = createManager(context, daemon);
  const directory = directoryFor(context, daemon, manager);

  async function historyPage(filter: Record<string, unknown>, key: string, limit: number) {
    const scan = directory.scan({
      filter: { includeUnavailablePersisted: true, includeArchived: true, ...filter },
      sort: [{ key: key as "updated_at", direction: "desc" }],
      cursor: null,
      firstBatchSize: limit + 1,
    });
    let listed = 0;
    for await (const batch of scan) {
      for (const agent of batch.slice(0, limit + 1 - listed)) {
        await agent.load();
        listed++;
      }
      if (listed > limit) break;
    }
    count(context, "history entries", listed);
  }

  return {
    async repeat() {
      await context.measure(async () => {
        // session.ts: loadSortedAgentCandidates
        const agents = await directory.listCandidates({ includeBackground: true });
        count(context, "agents listed", agents.length);
        // workspace-directory.ts: activity sort reads every workspace's prompt time
        const workspaces = await daemon.workspaces.listActive();
        const ids = workspaces.map((workspace) => workspace.workspaceId);
        const times = await directory.workspaceLastUserMessageTimes(ids);
        count(context, "workspaces listed", times.size);
        await directory.listCandidates({ workspaceIds: ids.slice(0, 200) });
        await historyPage({}, "updated_at", 200);
        await historyPage(
          { workspaceId: context.manifest.historyWorkspaceId, archivedOnly: true },
          "archived_at",
          20,
        );
        await daemon.workspaces.listArchived({ limit: 50 });
      });
    },
    async close() {
      closeDaemon(daemon);
    },
  };
}

const CAPABILITIES = {
  supportsStreaming: true,
  supportsSessionPersistence: true,
  supportsDynamicModes: false,
  supportsMcpServers: false,
  supportsReasoningStream: true,
  supportsToolInvocations: true,
};

class Session {
  readonly provider = "codex";
  readonly capabilities = CAPABILITIES;
  private readonly subscribers = new Set<(event: unknown) => void>();
  private turns = 0;
  constructor(readonly id: string) {}
  turnId = "";
  async startTurn() {
    this.turnId = `bench-${this.id}-${++this.turns}`;
    return { turnId: this.turnId };
  }
  subscribe(callback: (event: unknown) => void) {
    this.subscribers.add(callback);
    return () => this.subscribers.delete(callback);
  }
  push(event: unknown) {
    for (const callback of this.subscribers) callback(event);
  }
  async *streamHistory() {}
  async getRuntimeInfo() {
    return { provider: this.provider, sessionId: this.id, model: "model-large", modeId: "default" };
  }
  async getAvailableModes() {
    return [];
  }
  async getCurrentMode() {
    return "default";
  }
  async setMode() {}
  getPendingPermissions() {
    return [];
  }
  async respondToPermission() {}
  describePersistence() {
    return { provider: this.provider, sessionId: this.id };
  }
  async interrupt() {}
  async close() {}
}

/** Model calls in a turn, and coalescing windows each one spends on reasoning and on text. */
const MODEL_CALLS = 6;
const REASONING_WINDOWS = 6;
const TEXT_WINDOWS = 8;
/** Provider deltas merged into one append by a 60 ms window (agent/agent-stream-coalescer.ts). */
const DELTAS_PER_WINDOW = 3;
const DELTA_CHARS = 14;

/**
 * Six agents run one turn each, window by window, on existing histories of `midRows` rows. Per
 * model call: reasoning, text, one tool call (running, completed) and one usage report. The
 * manager decides every write. One connected client rebuilds the agent's workspace on each
 * `agent_state` (session/agent-updates/agent-updates-service.ts), which reads prompt times
 * (workspace-directory.ts). Prompts pass message receipts (session.ts).
 */
async function streaming(context: WorkloadContext): Promise<Workload> {
  const daemon = await startDaemon(context);
  const sessions = new Map<string, Session>();
  let resuming = "";
  const client = {
    provider: "codex",
    capabilities: CAPABILITIES,
    async resumeSession() {
      const session = new Session(resuming);
      sessions.set(resuming, session);
      return session;
    },
    async fetchCatalog() {
      return { models: [], modes: [] };
    },
    async isAvailable() {
      return true;
    },
  };
  const manager = createManager(context, daemon, client);
  const directory = directoryFor(context, daemon, manager);
  const internals = manager as unknown as {
    drainSessionEvents(agentId: string): Promise<void>;
    agentStreamCoalescer: { flushFor(agentId: string): void };
  };
  const agentIds = context.manifest.streamingAgentIds;
  for (const agentId of agentIds) {
    resuming = agentId;
    await manager.resumeAgentFromPersistence(
      { provider: "codex", sessionId: `session-${agentId}` },
      { cwd: context.manifest.cwd },
      agentId,
    );
  }
  await manager.flush();

  // One flush at a time per subscription; later changes merge into the next
  // (session/workspace-updates/workspace-updates-service.ts).
  const queued = new Set<string>();
  let flushing: Promise<void> | null = null;
  async function flushWorkspaces() {
    while (queued.size > 0) {
      const ids = [...queued];
      queued.clear();
      count(context, "workspace flushes");
      await directory.workspaceLastUserMessageTimes(ids);
    }
    flushing = null;
  }
  manager.subscribe(
    (event) => {
      if (event.type !== "agent_state" || !event.agent.workspaceId) return;
      count(context, "agent_state events");
      queued.add(event.agent.workspaceId);
      flushing ??= flushWorkspaces();
    },
    { replayState: false },
  );

  const random = createRandom(context.seed);
  const text = createText(random);
  let turn = 0;

  /** The events of each window of one turn. */
  function* windows(agentId: string): Generator<unknown[]> {
    const timeline = (item: unknown) => ({ type: "timeline", provider: "codex", item });
    for (let call = 0; call < MODEL_CALLS; call++) {
      const messageId = random.uuid();
      for (let window = 0; window < REASONING_WINDOWS; window++) {
        yield Array.from({ length: DELTAS_PER_WINDOW }, () =>
          timeline({ type: "reasoning", text: text(DELTA_CHARS) }),
        );
      }
      for (let window = 0; window < TEXT_WINDOWS; window++) {
        yield Array.from({ length: DELTAS_PER_WINDOW }, () =>
          timeline({ type: "assistant_message", text: text(DELTA_CHARS), messageId }),
        );
      }
      const callId = `bench-${turn}-${call}-${agentId}`;
      yield [timeline(toolCall({ random, text, callId, status: "running" }))];
      yield [timeline(toolCall({ random, text, callId }))];
      const usage = { inputTokens: 1000 * (call + 1), outputTokens: 500 };
      yield [{ type: "usage_updated", provider: "codex", usage }];
    }
    yield [{ type: "turn_completed", provider: "codex", usage: { inputTokens: 1 } }];
  }

  async function startTurn(agentId: string) {
    const messageId = random.uuid();
    const prompt = text(200);
    let done: Promise<void> = Promise.resolve();
    await daemon.receipts.send({
      agentId,
      messageId,
      request: { prompt },
      send: async (beforeDispatch) => {
        await beforeDispatch();
        const events = manager.streamAgent(agentId, prompt, { clientMessageId: messageId });
        done = (async () => {
          for await (const event of events) void event;
        })();
        for (let spin = 0; spin < 1000; spin++) {
          if (manager.getAgent(agentId)?.lifecycle === "running") return;
          await setImmediate();
        }
        throw new Error("The turn did not start");
      },
    });
    return () => done;
  }

  return {
    async repeat() {
      turn++;
      // Generated ahead, so building the events is not part of the measurement.
      const scripts = agentIds.map((agentId) => ({ agentId, windows: [...windows(agentId)] }));
      await context.measure(async () => {
        const turns = [];
        for (const agentId of agentIds) turns.push(await startTurn(agentId));
        for (let index = 0; index < scripts[0]!.windows.length; index++) {
          for (const script of scripts) {
            const session = sessions.get(script.agentId)!;
            for (const event of script.windows[index]!) {
              session.push({ ...(event as object), turnId: session.turnId });
              count(context, "provider events");
            }
            await internals.drainSessionEvents(script.agentId);
            internals.agentStreamCoalescer.flushFor(script.agentId);
            await daemon.timeline.settled({ agentId: script.agentId });
          }
          await manager.flush();
          await flushing;
        }
        for (const done of turns) await done();
        await manager.flush();
        await daemon.storage.flush();
        await flushing;
        count(context, "turns", agentIds.length);
      });
    },
    async close() {
      closeDaemon(daemon);
    },
  };
}

export const WORKLOADS = {
  cold_open: async (context: WorkloadContext) => coldOpen(context),
  timeline_paging: timelinePaging,
  streaming,
  listing,
  timeline_search: timelineSearch,
} satisfies Record<string, (context: WorkloadContext) => Promise<Workload>>;

export type WorkloadName = keyof typeof WORKLOADS;
