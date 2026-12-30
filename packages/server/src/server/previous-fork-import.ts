import { promises as fs } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import type { Logger } from "pino";
import pLimit from "p-limit";

import { listRecordFiles, withoutStaleResume } from "./agent/agent-storage-legacy.js";
import type { AgentStorageTable } from "./agent/agent-storage-table.js";
import type { StoredAgentRecord } from "./agent/agent-storage.js";
import type { DaemonDatabase, ReadSql } from "./database/index.js";
import { exists, findBackups } from "./file-backup.js";
import {
  readRegistryRecordsFile,
  type WorkspaceRegistryFiles,
} from "./workspace-registry-storage.js";
import type { WorkspaceRegistryTable } from "./workspace-registry-table.js";
import { PersistedWorkspaceRecordSchema } from "./workspace-registry.js";

// COMPAT(previousForkTables): added in v0.23.0, remove after 2027-06-22 once no host upgrades
// from the fork build that kept agents in `agent_catalog_records` and workspaces in
// `workspace_registry_records`.

const MARKER_KEY = "previous_fork_import_v1";
const BATCH_SIZE = 500;
const READ_CONCURRENCY = 64;

interface Store<TRecord> {
  database: DaemonDatabase;
  logger: Logger;
  previousTable: "agent_catalog_records" | "workspace_registry_records";
  stateTable: "agent_catalog_state" | "workspace_registry_state";
  metaTable: "agent_storage_meta" | "workspace_registry_meta";
  parse: (value: unknown) => TRecord;
  idOf: (record: TRecord) => string;
  get: (id: string) => TRecord | null;
  write: (record: TRecord) => void;
  remove: (id: string) => void;
  /** Whether this build already imported the JSON records, so it may have deleted some. */
  jsonImported: boolean;
  /** Stops the JSON import and leaves its files to be renamed. */
  markJsonImport: () => void;
  /** Visits every readable JSON record, renamed backups included. */
  readJson: (visit: (record: TRecord) => void) => Promise<void>;
  count: () => number;
}

// Not `sqlite_master`, which has no index: every start asks this.
function hasTable(sql: ReadSql, name: string): boolean {
  return sql.get("SELECT 1 FROM pragma_table_info(?)", name) !== undefined;
}

/** The previous build's state row: its JSON import completed, so its table is authoritative. */
export function isPreviousTableAuthoritative(
  database: DaemonDatabase,
  stateTable: Store<unknown>["stateTable"],
): boolean {
  return database.read(
    (sql) => hasTable(sql, stateTable) && sql.get(`SELECT 1 FROM ${stateTable}`) !== undefined,
  );
}

/**
 * Copies the previous build's table into this build's, once, in one transaction. The previous
 * table is only read. An invalid row is logged and skipped.
 *
 * Where this build already imported the stale JSON:
 * - a record still equal to its JSON takes the table's version, or goes if the table has none;
 * - a record changed since keeps its version unless the table's `updatedAt` is later;
 * - a record with a JSON file but no row here was deleted by this build and stays deleted.
 */
async function importPreviousTable<TRecord extends { updatedAt: string }>(
  store: Store<TRecord>,
): Promise<boolean> {
  const { database, logger, metaTable, previousTable } = store;
  const done = database.read(
    (sql) => sql.get(`SELECT 1 FROM ${metaTable} WHERE key = ?`, MARKER_KEY) !== undefined,
  );
  if (done || !isPreviousTableAuthoritative(database, store.stateTable)) return false;

  const jsonIds = new Set<string>();
  const unchanged = new Set<string>();
  if (store.jsonImported || store.count() > 0) {
    await store.readJson((record) => {
      const id = store.idOf(record);
      jsonIds.add(id);
      const stored = store.get(id);
      if (stored && isDeepStrictEqual(stored, record)) unchanged.add(id);
    });
    if (jsonIds.size === 0) {
      logger.warn(
        { previousTable },
        "No JSON records to compare with; records deleted since may come back",
      );
    }
  }

  database.write((sql) => {
    const previousIds = new Set<string>();
    let importedCount = 0;
    let skippedCount = 0;
    let keptCount = 0;
    let after = 0;
    for (;;) {
      const rows = sql.all<{ position: number; id: string; record: string }>(
        `SELECT position, id, record FROM ${previousTable} ` +
          "WHERE position > ? ORDER BY position LIMIT ?",
        after,
        BATCH_SIZE,
      );
      if (rows.length === 0) break;
      for (const row of rows) {
        after = row.position;
        previousIds.add(row.id);
        let record: TRecord;
        try {
          record = store.parse(JSON.parse(row.record));
        } catch (error) {
          skippedCount += 1;
          logger.error({ err: error, id: row.id, previousTable }, "Skipping invalid record");
          continue;
        }
        const id = store.idOf(record);
        const stored = store.get(id);
        if (!stored && store.jsonImported && jsonIds.has(id)) continue;
        if (
          stored &&
          !unchanged.has(id) &&
          !(Date.parse(record.updatedAt) > Date.parse(stored.updatedAt))
        ) {
          if (!isDeepStrictEqual(stored, record)) {
            keptCount += 1;
            logger.warn(
              { id, previousTable },
              "Kept the record changed here; the previous build's version stays in its table",
            );
          }
          continue;
        }
        store.write(record);
        importedCount += 1;
      }
    }
    for (const id of unchanged) {
      if (previousIds.has(id)) continue;
      store.remove(id);
      logger.info({ id, previousTable }, "Removed a record the previous build had deleted");
    }
    if (!store.jsonImported) store.markJsonImport();
    sql.run(
      `INSERT INTO ${metaTable} (key, value) VALUES (?, ?)`,
      MARKER_KEY,
      JSON.stringify({ importedCount, skippedCount }),
    );
    logger.info(
      { importedCount, skippedCount, keptCount, previousTable },
      "Imported the previous build's records",
    );
  });
  return true;
}

async function agentJsonDirectories(directory: string): Promise<string[]> {
  const directories = [directory];
  let backup = `${directory}.migrated`;
  for (let number = 2; await exists(backup); number += 1) {
    directories.push(backup);
    backup = `${directory}.migrated-${number}`;
  }
  return directories;
}

export async function importPreviousForkAgents(input: {
  database: DaemonDatabase;
  table: AgentStorageTable;
  directory: string;
  parse: (value: unknown) => StoredAgentRecord;
  logger: Logger;
}): Promise<void> {
  const { database, table, directory, logger } = input;
  const parse = (value: unknown) => withoutStaleResume(input.parse(value));

  await importPreviousTable<StoredAgentRecord>({
    database,
    logger,
    previousTable: "agent_catalog_records",
    stateTable: "agent_catalog_state",
    metaTable: "agent_storage_meta",
    parse,
    idOf: (record) => record.id,
    get: (id) => table.get(id),
    write: (record) => table.writeIfChanged(record),
    remove: (id) => table.delete(id),
    count: () => table.count(),
    jsonImported: table.readLegacyImport() !== null,
    markJsonImport: () =>
      table.markLegacyImport({ importedCount: 0, skippedCount: 0, legacyDir: "pending" }),
    readJson: async (visit) => {
      const limit = pLimit(READ_CONCURRENCY);
      for (const root of await agentJsonDirectories(directory)) {
        const files = await listRecordFiles(root);
        for (let start = 0; start < files.length; start += BATCH_SIZE) {
          await Promise.all(
            files.slice(start, start + BATCH_SIZE).map((file) =>
              limit(async () => {
                const content = await fs.readFile(file, "utf8");
                let record: StoredAgentRecord;
                try {
                  // Through JSON once more, as a stored record went.
                  record = parse(JSON.parse(JSON.stringify(parse(JSON.parse(content)))));
                } catch {
                  return; // The JSON import skipped it too.
                }
                visit(record);
              }),
            ),
          );
        }
      }
    },
  });
}

/** The files the JSON import read, or the latest backup it renamed them to. */
async function workspaceJsonFile(files: WorkspaceRegistryFiles): Promise<string | null> {
  const paths = [files.filePath, files.legacyFilePath];
  for (const filePath of paths) {
    if (await exists(filePath)) return filePath;
  }
  for (const filePath of paths) {
    const { latest } = await findBackups(filePath);
    if (latest) return latest;
  }
  return null;
}

export async function importPreviousForkWorkspaces(input: {
  database: DaemonDatabase;
  table: WorkspaceRegistryTable;
  files: WorkspaceRegistryFiles;
  logger: Logger;
}): Promise<void> {
  const { database, table, files, logger } = input;
  const parse = (value: unknown) => PersistedWorkspaceRecordSchema.parse(value);

  await importPreviousTable({
    database,
    logger,
    previousTable: "workspace_registry_records",
    stateTable: "workspace_registry_state",
    metaTable: "workspace_registry_meta",
    parse,
    idOf: (record) => record.workspaceId,
    get: (id) => table.get(id),
    write: (record) => table.write([record]),
    remove: (id) => table.delete(id),
    count: () => table.count(),
    jsonImported: table.readLegacyImport() !== null,
    markJsonImport: () => table.markLegacyImport({ importedCount: 0, legacyFiles: "pending" }),
    readJson: async (visit) => {
      const filePath = await workspaceJsonFile(files);
      if (!filePath) return;
      try {
        const json = await readRegistryRecordsFile(filePath, PersistedWorkspaceRecordSchema);
        if (!json.found) return;
        for (const record of json.records) visit(parse(JSON.parse(JSON.stringify(record))));
      } catch (error) {
        // The table is authoritative, so an unreadable JSON file must not stop its import.
        logger.warn({ err: error, filePath }, "Cannot read the JSON workspace records");
      }
    },
  });
}
