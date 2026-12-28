import type { AgentStorage, StoredAgentRecord } from "../agent-storage.js";
/** The provider processes an earlier daemon left running. */
export interface InterruptedProcesses {
  agentIds(): string[];
  /** Reopen the agent on its running process. False when it had to start another one. */
  takeOver(agentId: string): Promise<boolean>;
  discard(agentId: string): Promise<void>;
}
interface Dependencies {
  storage: AgentStorage;
  processes?: InterruptedProcesses;
  settings(): { enabled: boolean; prompt: string };
  eligible(record: StoredAgentRecord): Promise<boolean>;
  dispatch(agentId: string, prompt: string): Promise<unknown>;
  report(agentId: string, error: unknown): void;
}
export function createRestartRecovery(deps: Dependencies) {
  // Candidates are chosen at startup; each settles once its resume was sent or abandoned.
  const resuming = new Map<string, { promise: Promise<void>; resolve(): void }>();
  const eligible = async (record: StoredAgentRecord) =>
    !record.archivedAt && !record.internal && !record.owner && (await deps.eligible(record));
  const running = new Set<string>();
  /** A process that went on without the daemon needs no prompt to continue. */
  async function takeOver(agentId: string): Promise<boolean> {
    if (!deps.processes || !running.delete(agentId)) return false;
    try {
      return await deps.processes.takeOver(agentId);
    } catch (error) {
      deps.report(agentId, error);
      await deps.processes.discard(agentId);
      return false;
    }
  }
  async function selectRunning(processes: InterruptedProcesses) {
    for (const agentId of processes.agentIds()) {
      const record = await deps.storage.get(agentId);
      if (record && !record.archivedAt && (await deps.eligible(record))) running.add(agentId);
      else void processes.discard(agentId);
    }
  }
  function holdUntilSettled(agentId: string) {
    let resolve!: () => void;
    const promise = new Promise<void>((settle) => {
      resolve = settle;
    });
    resuming.set(agentId, { promise, resolve });
  }
  async function resume(agentId: string) {
    const continued = await takeOver(agentId);
    const record = await deps.storage.get(agentId);
    if (!record?.resumeOnStartup) return;
    await deps.storage.upsert({ ...record, resumeOnStartup: false });
    if (continued) return;
    if (!deps.settings().enabled || !(await eligible(record))) return;
    await deps.dispatch(agentId, deps.settings().prompt);
  }
  return {
    /** Choose candidates before anything else reads or repairs persisted running status. */
    async prepareStartup() {
      if (deps.processes) await selectRunning(deps.processes);
      // Startup recovery repairs persisted running status once before agents are restored.
      for (const record of await deps.storage.listRestartCandidates()) {
        const pending =
          deps.settings().enabled &&
          (record.resumeOnStartup === true || record.lastStatus === "running") &&
          (await eligible(record));
        const lastStatus =
          record.lastStatus === "running" || record.lastStatus === "initializing"
            ? "closed"
            : record.lastStatus;
        // Each upsert is an fsync'd atomic write and the daemon does not listen until this loop
        // ends, so skip records that would not change. Large histories are mostly archived agents.
        if (Boolean(record.resumeOnStartup) !== pending || record.lastStatus !== lastStatus) {
          await deps.storage.upsert({ ...record, resumeOnStartup: pending, lastStatus });
        }
        if (pending) holdUntilSettled(record.id);
      }
      for (const agentId of running) if (!resuming.has(agentId)) holdUntilSettled(agentId);
    },
    async captureRunningAgents() {
      await deps.storage.flush();
      // Shutdown recovery captures running state once before the daemon exits.
      for (const record of await deps.storage.listRestartCandidates()) {
        const enabled = deps.settings().enabled;
        if (
          record.lastStatus === "running" &&
          enabled !== Boolean(record.resumeOnStartup) &&
          (await eligible(record))
        ) {
          await deps.storage.upsert({ ...record, resumeOnStartup: enabled });
        }
      }
    },
    /** Take over or resume every candidate in the background; a slow provider holds back only its agent. */
    resumePending() {
      for (const [agentId, settled] of resuming) {
        void resume(agentId)
          .catch((error) => deps.report(agentId, error))
          .finally(() => {
            resuming.delete(agentId);
            settled.resolve();
          });
      }
    },
    /** Wait until this agent's resume was sent or abandoned. Others return at once. */
    async waitForResume(agentId: string, signal: AbortSignal) {
      const settled = resuming.get(agentId);
      if (!settled) return;
      let abort!: () => void;
      const aborted = new Promise<never>((_resolve, reject) => {
        abort = () => reject(signal.reason);
        if (signal.aborted) abort();
        else signal.addEventListener("abort", abort, { once: true });
      });
      try {
        await Promise.race([settled.promise, aborted]);
      } finally {
        signal.removeEventListener("abort", abort);
      }
    },
  };
}
