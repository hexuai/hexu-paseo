import { resolveWorkspacePath } from "../../../utils/path.js";

export interface WorkspaceRefreshQueueOptions<T> {
  concurrency: number;
  refresh: (cwd: string) => Promise<T>;
  onSuccess?: (cwd: string, result: T) => void | Promise<void>;
  onError?: (cwd: string, error: unknown) => void;
}

export interface WorkspaceRefreshQueueMetrics {
  activeCount: number;
  pendingCount: number;
}

/**
 * Bounded, dynamically reprioritized one-shot refresh queue keyed by resolved workspace directory.
 *
 * Callers supply the current priority-ordered list of directories via `sync(orderedCwds)` and
 * preempt promoted directories via `cancel(cwd)`. The queue enforces bounded concurrency,
 * deduplicates directories across pending and in-flight work, and suppresses stale callbacks
 * for cancelled or disposed runs.
 */
export interface WorkspaceRefreshQueue {
  sync(orderedCwds: Iterable<string>): void;
  cancel(cwd: string): void;
  clear(): void;
  getMetrics(): WorkspaceRefreshQueueMetrics;
  dispose(): void;
}

interface ActiveRefreshRun {
  cancelled: boolean;
}

export function createWorkspaceRefreshQueue<T>(
  options: WorkspaceRefreshQueueOptions<T>,
): WorkspaceRefreshQueue {
  const maxConcurrency = Math.max(1, options.concurrency);
  const activeRuns = new Map<string, ActiveRefreshRun>();
  let pendingCwds = new Set<string>();
  let pendingOrder = pendingCwds.values();
  let disposed = false;

  function drain(): void {
    if (disposed) return;
    // Keep the iterator between completions so each pending entry is visited once.
    while (activeRuns.size < maxConcurrency && pendingCwds.size > 0) {
      const next = pendingOrder.next();
      if (next.done) break;
      const cwd = next.value;
      pendingCwds.delete(cwd);
      if (!activeRuns.has(cwd)) startRun(cwd);
    }
  }

  async function executeRun(cwd: string, run: ActiveRefreshRun): Promise<void> {
    let outcome: { ok: true; result: T } | { ok: false; error: unknown };
    try {
      outcome = { ok: true, result: await options.refresh(cwd) };
    } catch (error) {
      outcome = { ok: false, error };
    }
    // Release the active slot before completion callbacks so an immediate follow-up `sync()`
    // triggered by mid-flight invalidation is not deduplicated against the finished run.
    if (activeRuns.get(cwd) === run) {
      activeRuns.delete(cwd);
    }
    try {
      if (disposed || run.cancelled) {
        return;
      }
      if (outcome.ok) {
        await options.onSuccess?.(cwd, outcome.result);
      } else {
        options.onError?.(cwd, outcome.error);
      }
    } catch (error) {
      if (!disposed && !run.cancelled) {
        options.onError?.(cwd, error);
      }
    } finally {
      drain();
    }
  }

  function startRun(cwd: string): void {
    const run: ActiveRefreshRun = { cancelled: false };
    activeRuns.set(cwd, run);
    void executeRun(cwd, run);
  }

  return {
    sync(orderedCwds) {
      if (disposed) {
        return;
      }
      const nextPending = new Set<string>();
      for (const cwd of orderedCwds) {
        const normalized = resolveWorkspacePath(cwd);
        const active = activeRuns.get(normalized);
        if (active) {
          // If a previously preempted run is still in flight and the directory is back in
          // the refresh set, let its completion notify the caller instead of dropping it.
          active.cancelled = false;
          continue;
        }
        nextPending.add(normalized);
      }
      pendingCwds = nextPending;
      pendingOrder = pendingCwds.values();
      drain();
    },

    cancel(cwd) {
      const normalized = resolveWorkspacePath(cwd);
      pendingCwds.delete(normalized);
      const active = activeRuns.get(normalized);
      if (active) {
        active.cancelled = true;
      }
    },

    clear() {
      pendingCwds.clear();
      pendingOrder = pendingCwds.values();
    },

    getMetrics() {
      return {
        activeCount: activeRuns.size,
        pendingCount: pendingCwds.size,
      };
    },

    dispose() {
      disposed = true;
      pendingCwds.clear();
      pendingOrder = pendingCwds.values();
      for (const run of activeRuns.values()) {
        run.cancelled = true;
      }
    },
  };
}
