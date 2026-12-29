import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Logger } from "pino";

/** Production modules of the checkout under test, loaded from its sources. */
export async function loadTarget(checkout: string) {
  const load = async <T>(path: string): Promise<T> =>
    (await import(pathToFileURL(join(checkout, "packages/server/src", path)).href)) as T;
  return {
    database: await load<typeof import("../../src/server/database/index.js")>(
      "server/database/index.ts",
    ),
    timeline: await load<typeof import("../../src/server/agent/timeline/index.js")>(
      "server/agent/timeline/index.ts",
    ),
    timelineBackend: await load<
      typeof import("../../src/server/agent/timeline/internal/sqlite-backend.js")
    >("server/agent/timeline/internal/sqlite-backend.ts"),
    agentStorage: await load<typeof import("../../src/server/agent/agent-storage.js")>(
      "server/agent/agent-storage.ts",
    ),
    agentStorageTable: await load<typeof import("../../src/server/agent/agent-storage-table.js")>(
      "server/agent/agent-storage-table.ts",
    ),
    workspaces: await load<typeof import("../../src/server/sqlite-workspace-registry.js")>(
      "server/sqlite-workspace-registry.ts",
    ),
    workspaceTable: await load<typeof import("../../src/server/workspace-registry-table.js")>(
      "server/workspace-registry-table.ts",
    ),
    workspaceRecords: await load<typeof import("../../src/server/workspace-registry.js")>(
      "server/workspace-registry.ts",
    ),
    queue: await load<
      typeof import("../../src/server/agent/agent-messages/internal/sqlite-store.js")
    >("server/agent/agent-messages/internal/sqlite-store.ts"),
    subscriptions: await load<
      typeof import("../../src/server/agent/agent-subscriptions/internal/sqlite-store.js")
    >("server/agent/agent-subscriptions/internal/sqlite-store.ts"),
    receipts: await load<typeof import("../../src/server/message-receipts/index.js")>(
      "server/message-receipts/index.ts",
    ),
    receiptsTable: await load<typeof import("../../src/server/message-receipts/receipts-table.js")>(
      "server/message-receipts/receipts-table.ts",
    ),
    mcpServer: await load<typeof import("../../src/server/mcp-server/internal/schema.js")>(
      "server/mcp-server/internal/schema.ts",
    ),
    access: await load<typeof import("../../src/server/access/internal/schema.js")>(
      "server/access/internal/schema.ts",
    ),
    creation: await load<typeof import("../../src/server/creation/receipts-table.js")>(
      "server/creation/receipts-table.ts",
    ),
    providerInstances: await load<
      typeof import("../../src/server/agent/provider-instances/internal/secrets.js")
    >("server/agent/provider-instances/internal/secrets.ts"),
    manager: await load<typeof import("../../src/server/agent/agent-manager.js")>(
      "server/agent/agent-manager.ts",
    ),
    loading: await load<typeof import("../../src/server/agent/agent-loading.js")>(
      "server/agent/agent-loading.ts",
    ),
    directory: await load<typeof import("../../src/server/agent/directory.js")>(
      "server/agent/directory.ts",
    ),
  };
}

export type Target = Awaited<ReturnType<typeof loadTarget>>;

/**
 * The modules `bootstrap.ts` opens the daemon database with, in its order. `--checkout` may name a
 * version without `agentListIndexesSchema`.
 */
export function schemaModules(target: Target) {
  return [
    target.timeline.timelineSchema,
    target.queue.agentMessageQueueSchema,
    target.subscriptions.agentSubscriptionsSchema,
    target.mcpServer.mcpServerSchema,
    target.access.accessSchema,
    target.workspaceTable.workspaceRegistrySchema,
    target.creation.creationStoreSchema,
    target.receiptsTable.messageReceiptsSchema,
    target.agentStorageTable.agentStorageSchema,
    ...(target.agentStorageTable.agentListIndexesSchema
      ? [target.agentStorageTable.agentListIndexesSchema]
      : []),
    target.providerInstances.providerInstancesSchema,
  ];
}

export function openDatabase(target: Target, path: string, logger: Logger) {
  return target.database.openDaemonDatabase({ path, modules: schemaModules(target), logger });
}
