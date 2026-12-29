import type { PrepareWorktreeLifecycleCommand } from "../utils/worktree.js";
import type { PluginLifecycle, PluginWireBeforeRequests } from "./plugins/lifecycle/index.js";
import type { DaemonCaller } from "./authorization/index.js";
import type { WorkspaceSandboxManager } from "./workspace-sandbox/index.js";

/**
 * Runs plugins' `command.run.before` hooks and applies per-workspace containment for each
 * setup, teardown, or port script command.
 */
export function commandRunHook(
  lifecycle: Pick<PluginLifecycle, "before"> | null,
  scope: {
    workspaceId: string | null;
    cwd: string;
    purpose: PluginWireBeforeRequests["command.run.before"]["purpose"];
    caller?: DaemonCaller;
  },
  workspaceSandbox?: Pick<WorkspaceSandboxManager, "enabled" | "prepareLaunch"> | null,
): PrepareWorktreeLifecycleCommand | undefined {
  if (!lifecycle && !workspaceSandbox?.enabled) return undefined;
  const { caller, ...hookScope } = scope;
  return async ({ command, env }) => {
    const hooked = lifecycle
      ? await lifecycle.before("command.run.before", { ...hookScope, command, env }, caller)
      : { env, wrap: undefined };
    if (!workspaceSandbox || !scope.workspaceId) {
      return { env: hooked.env, ...(hooked.wrap ? { wrap: hooked.wrap } : {}) };
    }
    const contained = await workspaceSandbox.prepareLaunch(scope.workspaceId, {
      wrap: hooked.wrap,
      env: hooked.env,
      allowWhileArchiving: scope.purpose === "teardown",
    });
    return { env: contained.env, ...(contained.wrap ? { wrap: contained.wrap } : {}) };
  };
}
