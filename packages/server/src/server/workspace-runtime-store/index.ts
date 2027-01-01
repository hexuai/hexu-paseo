import { resolveWorkspacePath } from "../../utils/path.js";
import type {
  WorkspaceGitRuntimeSnapshot,
  WorkspaceGitService,
  WorkspaceGitSubscription,
} from "../workspace-git-service.js";

export interface WorkspaceRuntimeStoreSetOptions {
  clearStale: boolean;
}

export interface WorkspaceRuntimeStore {
  get(cwd: string): WorkspaceGitRuntimeSnapshot | null;
  set(snapshot: WorkspaceGitRuntimeSnapshot, options?: WorkspaceRuntimeStoreSetOptions): void;
  /**
   * Marks the cached snapshot for `cwd` as stale so the next observing session re-hydrates it
   * without erasing the last-known branch/PR shown in the sidebar while re-fetching.
   */
  markStale(cwd: string): void;
  isStale(cwd: string): boolean;
  remove(cwd: string): void;
}

/**
 * Single wiring between `WorkspaceGitService` snapshot/invalidation events and
 * `WorkspaceRuntimeStore` so Forge-only polls and invalidated in-flight reads never
 * prematurely clear staleness.
 */
export function connectWorkspaceGitToRuntimeStore(
  workspaceGitService: Pick<WorkspaceGitService, "onSnapshotUpdated" | "onSnapshotInvalidated">,
  store: WorkspaceRuntimeStore,
): WorkspaceGitSubscription {
  const updatedSub = workspaceGitService.onSnapshotUpdated((snapshot, meta) => {
    store.set(snapshot, { clearStale: meta.refreshed });
  });
  const invalidatedSub = workspaceGitService.onSnapshotInvalidated((cwd) => {
    store.markStale(cwd);
  });
  return {
    unsubscribe() {
      updatedSub.unsubscribe();
      invalidatedSub.unsubscribe();
    },
  };
}

export function createWorkspaceRuntimeStore(): WorkspaceRuntimeStore {
  const snapshots = new Map<string, WorkspaceGitRuntimeSnapshot>();
  const staleCwds = new Set<string>();
  return {
    get(cwd) {
      return snapshots.get(resolveWorkspacePath(cwd)) ?? null;
    },
    set(snapshot, options) {
      const normalized = resolveWorkspacePath(snapshot.cwd);
      snapshots.set(normalized, snapshot);
      if (options?.clearStale !== false) {
        staleCwds.delete(normalized);
      }
    },
    markStale(cwd) {
      staleCwds.add(resolveWorkspacePath(cwd));
    },
    isStale(cwd) {
      return staleCwds.size > 0 && staleCwds.has(resolveWorkspacePath(cwd));
    },
    remove(cwd) {
      const normalized = resolveWorkspacePath(cwd);
      snapshots.delete(normalized);
      staleCwds.delete(normalized);
    },
  };
}
