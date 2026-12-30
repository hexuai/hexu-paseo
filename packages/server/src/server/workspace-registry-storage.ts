import fs from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import { setImmediate } from "node:timers/promises";
import type { DaemonDatabase, SchemaModule } from "./database/index.js";
import { parseWorkspaceObservationTimestamp } from "./workspace-observation-time.js";
import type { WorkspaceActivityRecord, WorkspaceObservationRecord } from "./workspace-registry.js";

import { writeJsonFileAtomic } from "./atomic-file.js";
import { exists, findBackups, moveToBackup } from "./file-backup.js";

// Keep the marker out of both legacy array files and the *.json metadata copied to dev homes.
function markerPath(filePath: string): string {
  return `${filePath}.sqlite-migrated`;
}

export interface WorkspaceRegistryFiles {
  filePath: string;
  legacyFilePath: string;
}

export function workspaceRegistryFiles(paseoHome: string): WorkspaceRegistryFiles {
  return {
    filePath: join(paseoHome, "projects", "workspaces.v2.json"),
    legacyFilePath: join(paseoHome, "projects", "workspaces.json"),
  };
}

export type WorkspaceRegistryStorageProblem =
  | "unreadable"
  | "migration_failed"
  | "write_failed"
  | "already_migrated";

export class WorkspaceRegistryStorageError extends Error {
  constructor(
    readonly filePath: string,
    readonly problem: WorkspaceRegistryStorageProblem,
    options: { cause?: unknown; backupFile?: string | null } = {},
  ) {
    super(describeStorageProblem(filePath, problem, options.backupFile ?? null), options);
    this.name = "WorkspaceRegistryStorageError";
  }
}

function describeStorageProblem(
  filePath: string,
  problem: WorkspaceRegistryStorageProblem,
  backupFile: string | null,
): string {
  if (problem === "unreadable") {
    return `Workspace registry ${filePath} cannot be read. No records were changed. Fix or remove the file, then restart the daemon.`;
  }
  if (problem === "migration_failed") {
    return `Workspace registry ${filePath} could not be imported into paseo.db. No records were changed. Fix or remove the file, then restart the daemon.`;
  }
  if (problem === "write_failed") {
    return `The workspace registry could not be written to paseo.db. The JSON files in ${dirname(filePath)} were not changed and still hold the workspaces. Keep them, fix the storage problem, then restart the daemon.`;
  }
  const restore = `Workspace registry ${filePath} was already moved into paseo.db, but this paseo.db does not hold it. Restore the paseo.db that goes with this home`;
  if (backupFile === null) return `${restore}, then restart the daemon.`;
  const backup = join(dirname(filePath), backupFile);
  return `${restore}, or copy ${backup} over ${filePath} and remove ${markerPath(filePath)} if present to import the records as they were before the move, then restart the daemon.`;
}

type StoredFile<TRecord> = { found: false } | { found: true; records: TRecord[] };

const bunFileFn: ((path: string) => { json: () => Promise<unknown> }) | null = (() => {
  const runtime = (
    globalThis as { Bun?: { file?: (path: string) => { json: () => Promise<unknown> } } }
  ).Bun;
  return typeof runtime?.file === "function" ? runtime.file.bind(runtime) : null;
})();

const arraySchemaCache = new WeakMap<
  z.ZodType<unknown, unknown>,
  z.ZodArray<z.ZodType<unknown, unknown>>
>();

function getArraySchema<TRecord>(
  schema: z.ZodType<TRecord, unknown>,
): z.ZodType<TRecord[], unknown> {
  let cached = arraySchemaCache.get(schema);
  if (!cached) {
    cached = z.array(schema);
    arraySchemaCache.set(schema, cached);
  }
  return cached as z.ZodType<TRecord[], unknown>;
}
/**
 * The one strict single-file reader both registries share. A missing file is
 * `found: false` (callers decide empty vs legacy fallback); any other read,
 * parse, or schema failure throws instead of loading empty, because the next
 * write would replace what is on disk.
 */
export async function readRegistryRecordsFile<TRecord>(
  filePath: string,
  schema: z.ZodType<TRecord, unknown>,
): Promise<StoredFile<TRecord>> {
  let parsed: unknown;
  if (bunFileFn) {
    try {
      parsed = await bunFileFn(filePath).json();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { found: false };
      throw new WorkspaceRegistryStorageError(filePath, "unreadable", { cause: error });
    }
  } else {
    let raw: string;
    try {
      raw = await fs.readFile(filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { found: false };
      throw new WorkspaceRegistryStorageError(filePath, "unreadable", { cause: error });
    }
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw new WorkspaceRegistryStorageError(filePath, "unreadable", { cause: error });
    }
  }
  try {
    return { found: true, records: getArraySchema(schema).parse(parsed) };
  } catch (error) {
    throw new WorkspaceRegistryStorageError(filePath, "unreadable", { cause: error });
  }
}

export async function existsLegacyWorkspaceRegistry(
  files: WorkspaceRegistryFiles,
): Promise<boolean> {
  return (await exists(files.filePath)) || (await exists(files.legacyFilePath));
}

/**
 * The records to import. An unreadable file throws instead of importing nothing, and a v2 file
 * that exists is authoritative even when it holds no records.
 */
export async function loadWorkspaceRecords<TRecord>(
  input: WorkspaceRegistryFiles & { schema: z.ZodType<TRecord, unknown> },
): Promise<StoredFile<TRecord>> {
  const current = await readRegistryRecordsFile(input.filePath, input.schema);
  if (current.found) return current;

  // COMPAT(workspaceRegistryV2): added in v0.22.0, remove after 2027-06-10 once no host
  // upgrades from a daemon older than v0.22.0.
  try {
    return await readRegistryRecordsFile(input.legacyFilePath, input.schema);
  } catch (error) {
    throw new WorkspaceRegistryStorageError(input.legacyFilePath, "migration_failed", {
      cause: error,
    });
  }
}

const TombstoneSchema = z.strictObject({
  migratedToSqlite: z.literal(true),
  /** The file the records were imported from, or null when there was none. */
  backupFile: z
    .string()
    .regex(/^workspaces(\.v2)?\.json\.migrated(-\d+)?$/)
    .nullable()
    .optional(),
  database: z.literal("paseo.db").optional(),
  migratedAt: z.string().optional(),
  message: z.string().optional(),
});

type WorkspaceRegistryTombstone = z.infer<typeof TombstoneSchema>;

/** The tombstone at `filePath`, or null when the file is missing or holds something else. */
async function readWorkspaceRegistryTombstone(
  filePath: string,
): Promise<WorkspaceRegistryTombstone | null> {
  try {
    const raw = await fs.readFile(filePath, "utf8");
    // A registry is a list, so only an object is worth parsing.
    if (!raw.trimStart().startsWith("{")) return null;
    return TombstoneSchema.parse(JSON.parse(raw));
  } catch {
    return null;
  }
}

export async function assertWorkspaceRegistryNotMigrated(filePath: string): Promise<void> {
  const marker = markerPath(filePath);
  const tombstone = (await exists(marker))
    ? ((await readWorkspaceRegistryTombstone(marker)) ?? {})
    : await readWorkspaceRegistryTombstone(filePath);
  if (tombstone) {
    throw new WorkspaceRegistryStorageError(filePath, "already_migrated", tombstone);
  }
}

/** Safe to repeat if the daemon stops between the import commit and retirement. */
export async function retireLegacyWorkspaceRegistry(
  files: WorkspaceRegistryFiles,
  state: "pending" | "retired",
): Promise<void> {
  const marker = markerPath(files.filePath);

  // Early Nightlies marked the import retired with the marker in the legacy array file.
  const tombstone = await readWorkspaceRegistryTombstone(files.filePath);
  if (tombstone) {
    // The old message says to copy a backup over "this file", which is now the marker.
    await writeJsonFileAtomic(marker, { ...tombstone, message: undefined });
    await fs.unlink(files.filePath);
    return;
  }
  if (state === "retired" || (await exists(marker))) return;

  await moveToBackup(files.filePath);
  await moveToBackup(files.legacyFilePath);

  const backup =
    (await findBackups(files.filePath)).latest ?? (await findBackups(files.legacyFilePath)).latest;
  await writeJsonFileAtomic(marker, {
    migratedToSqlite: true,
    database: "paseo.db",
    backupFile: backup && basename(backup),
    migratedAt: new Date().toISOString(),
  });
}

/** The first timeline schema version whose daemon can open a migrated workspace registry. */
export const WORKSPACE_REGISTRY_READER_VERSION = 5;

const ACTIVE_WORKSPACE = "coalesce(json_extract(record, '$.archivedAt'), '') = ''";
const VISIBLE_WORKSPACE = "coalesce(json_extract(record, '$.background'), 0) = 0";
const WORKSPACE_PROJECT = "json_extract(record, '$.projectId')";
// Unary plus removes the text column affinity so JSON numbers cannot match string IDs.
const WORKSPACE_ID_MATCHES = "(json_extract(record, '$.workspaceId') IS +id)";
const writeRevisions = new WeakMap<DaemonDatabase, number>();

function isWorkspaceBackgroundType(value: string | null): boolean {
  return value === null || value === "true" || value === "false";
}

export const workspaceRegistrySchema: SchemaModule = {
  name: "workspace_registry",
  migrations: [
    {
      up: (sql) =>
        sql.exec(`
      CREATE TABLE workspace_registry_records (
        position INTEGER PRIMARY KEY,
        id TEXT NOT NULL UNIQUE,
        cwd TEXT NOT NULL,
        record TEXT NOT NULL
      );
      CREATE INDEX workspace_registry_cwd ON workspace_registry_records (cwd, position);
      CREATE TABLE workspace_registry_state (
        id INTEGER PRIMARY KEY CHECK (id = 1)
      );
    `),
    },
    {
      up: (sql) =>
        sql.exec(
          `CREATE INDEX workspace_registry_active ON workspace_registry_records(position)
          WHERE ${ACTIVE_WORKSPACE}`,
        ),
    },
    {
      up: (sql) =>
        sql.exec(
          `CREATE INDEX workspace_registry_active_project
          ON workspace_registry_records(${WORKSPACE_PROJECT}, position) WHERE ${ACTIVE_WORKSPACE}`,
        ),
    },
    {
      up: (sql) =>
        sql.exec(
          `CREATE INDEX workspace_registry_visible_project
          ON workspace_registry_records(${WORKSPACE_PROJECT})
          WHERE ${ACTIVE_WORKSPACE} AND ${VISIBLE_WORKSPACE}`,
        ),
    },
  ],
};

export class SqliteWorkspaceRegistryStorage<T> {
  constructor(
    private readonly database: DaemonDatabase,
    private readonly getPath: (record: T) => string,
  ) {}

  exists(): boolean {
    return this.database.read(
      (sql) => sql.get("SELECT 1 FROM workspace_registry_state WHERE id = 1") !== undefined,
    );
  }

  importSnapshot(records: Iterable<readonly [string, T]>): boolean {
    return this.database.write((sql) => {
      if (sql.get("SELECT 1 FROM workspace_registry_state WHERE id = 1")) return false;
      this.writeRecords(records);
      return true;
    });
  }

  readRecords(read: (record: unknown) => void, activeOnly = false): void {
    const predicate = activeOnly ? ` WHERE ${ACTIVE_WORKSPACE}` : "";
    this.database.read((sql) => {
      for (const row of sql.iterate<{ record: string }>(
        `SELECT record FROM workspace_registry_records${predicate} ORDER BY position`,
      )) {
        read(JSON.parse(row.record));
      }
    });
  }

  readRecord(id: string): unknown {
    return this.database.read((sql) => {
      const row = sql.get<{ record: string }>(
        "SELECT record FROM workspace_registry_records WHERE id = ?",
        id,
      );
      return row ? JSON.parse(row.record) : undefined;
    });
  }

  readRecordsById(ids: readonly string[]): Map<string, unknown> {
    return this.database.read((sql) => {
      const records = new Map<string, unknown>();
      const batchSize = 512;
      for (let offset = 0; offset < ids.length; offset += batchSize) {
        const batch = ids.slice(offset, offset + batchSize);
        const parameters = batch.map(() => "?").join(", ");
        for (const row of sql.iterate<{ id: string; record: string }>(
          `SELECT id, record FROM workspace_registry_records WHERE id IN (${parameters})`,
          ...batch,
        )) {
          records.set(row.id, JSON.parse(row.record));
        }
      }
      return records;
    });
  }

  readActiveProject(projectId: string, read: (json: string) => void): void {
    this.database.read((sql) => {
      for (const row of sql.iterate<{ record: string }>(
        `SELECT record FROM workspace_registry_records
        WHERE ${ACTIVE_WORKSPACE} AND ${WORKSPACE_PROJECT} = ? ORDER BY position`,
        projectId,
      )) {
        read(row.record);
      }
    });
  }

  hasVisibleWorkspaceForProject(projectId: string, isDeferred: (id: string) => boolean): boolean {
    return this.database.read((sql) => {
      for (const { id } of sql.iterate<{ id: string }>(
        `SELECT id FROM workspace_registry_records
        WHERE ${ACTIVE_WORKSPACE} AND ${WORKSPACE_PROJECT} = ?
          AND ${VISIBLE_WORKSPACE}`,
        projectId,
      )) {
        if (!isDeferred(id)) return true;
      }
      return false;
    });
  }

  readActiveProjectIds(projectId: string, read: (id: string) => void): void {
    this.database.read((sql) => {
      for (const { id } of sql.iterate<{ id: string }>(
        `SELECT id FROM workspace_registry_records
        WHERE ${ACTIVE_WORKSPACE} AND ${WORKSPACE_PROJECT} = ? ORDER BY position`,
        projectId,
      )) {
        read(id);
      }
    });
  }

  readProjectActivity(projectId: string): Promise<WorkspaceActivityRecord[] | null> {
    let lastCreatedAt: string | undefined;
    return this.readActiveBatches<
      {
        id: string;
        idMatches: number;
        createdAt: unknown;
        updatedAt: unknown;
        backgroundType: string | null;
      },
      WorkspaceActivityRecord
    >(
      `id, ${WORKSPACE_ID_MATCHES} AS idMatches,
       json_extract(record, '$.createdAt') AS createdAt,
       json_extract(record, '$.updatedAt') AS updatedAt,
       json_type(record, '$.background') AS backgroundType`,
      projectId,
      (row) => {
        if (
          row.idMatches !== 1 ||
          typeof row.createdAt !== "string" ||
          typeof row.updatedAt !== "string" ||
          !isWorkspaceBackgroundType(row.backgroundType)
        )
          return null;
        if (row.createdAt !== lastCreatedAt) lastCreatedAt = row.createdAt;
        return {
          workspaceId: row.id,
          projectId,
          createdAt: lastCreatedAt,
          updatedAt: row.updatedAt,
          background: row.backgroundType === "true",
        };
      },
    );
  }

  readObservationRecords(signal?: AbortSignal): Promise<WorkspaceObservationRecord[] | null> {
    let lastCreated: string | undefined;
    let lastUpdated: string | undefined;
    let lastCreatedMs = Number.NEGATIVE_INFINITY;
    let lastUpdatedMs = Number.NEGATIVE_INFINITY;
    // Projects are commonly shared by many workspace rows. Keep the interning cache bounded.
    const projects = new Map<string, string>();
    return this.readActiveBatches<
      {
        id: string;
        workspaceId: unknown;
        cwd: unknown;
        projectId: unknown;
        kind: unknown;
        createdAt: unknown;
        updatedAt: unknown;
        pinnedAt: unknown;
        backgroundType: string | null;
      },
      WorkspaceObservationRecord
    >(
      `id, json_extract(record, '$.workspaceId') AS workspaceId,
       json_extract(record, '$.cwd') AS cwd,
       ${WORKSPACE_PROJECT} AS projectId,
       json_extract(record, '$.kind') AS kind,
       json_extract(record, '$.createdAt') AS createdAt,
       json_extract(record, '$.updatedAt') AS updatedAt,
       json_extract(record, '$.pinnedAt') AS pinnedAt,
       json_type(record, '$.background') AS backgroundType`,
      undefined,
      (row) => {
        if (
          row.workspaceId !== row.id ||
          typeof row.cwd !== "string" ||
          typeof row.projectId !== "string" ||
          (row.kind !== "local_checkout" && row.kind !== "worktree" && row.kind !== "directory") ||
          typeof row.createdAt !== "string" ||
          typeof row.updatedAt !== "string" ||
          (row.pinnedAt !== null && typeof row.pinnedAt !== "string") ||
          !isWorkspaceBackgroundType(row.backgroundType)
        )
          return null;
        if (row.createdAt !== lastCreated) {
          lastCreated = row.createdAt;
          lastCreatedMs = parseWorkspaceObservationTimestamp(lastCreated);
        }
        if (row.updatedAt !== lastUpdated) {
          lastUpdated = row.updatedAt;
          lastUpdatedMs =
            lastUpdated === lastCreated
              ? lastCreatedMs
              : parseWorkspaceObservationTimestamp(lastUpdated);
        }
        let projectId = projects.get(row.projectId);
        if (projectId === undefined) {
          projectId = row.projectId;
          if (projects.size === 4_096) projects.clear();
          projects.set(projectId, projectId);
        }
        return {
          workspaceId: row.id,
          cwd: row.cwd,
          projectId,
          kind: row.kind,
          pinned: Boolean(row.pinnedAt),
          observationActivityMs: Math.max(lastCreatedMs, lastUpdatedMs),
          background: row.backgroundType === "true",
        };
      },
      signal,
    );
  }

  private async readActiveBatches<Row, Result>(
    columns: string,
    projectId: string | undefined,
    project: (row: Row) => Result | null,
    signal?: AbortSignal,
  ): Promise<Result[] | null> {
    const batchSize = 8_192;
    const writeRevision = writeRevisions.get(this.database);
    let dataVersion: number | undefined;
    let position: number | undefined;
    const records: Result[] = [];
    for (;;) {
      signal?.throwIfAborted();
      const next = this.database.read((sql) => {
        // Each batch opens a new snapshot. Discard the scan if either connection path wrote.
        const current = sql.get<{ data_version: number }>("PRAGMA data_version")!.data_version;
        dataVersion ??= current;
        if (writeRevisions.get(this.database) !== writeRevision || current !== dataVersion) {
          return null;
        }
        return sql.all<Row & { position: number }>(
          `SELECT position, ${columns} FROM workspace_registry_records
           WHERE ${ACTIVE_WORKSPACE} ${projectId === undefined ? "" : `AND ${WORKSPACE_PROJECT} = ?`}
           ${position === undefined ? "" : "AND position > ?"} ORDER BY position LIMIT ?`,
          ...(projectId === undefined ? [] : [projectId]),
          ...(position === undefined ? [] : [position]),
          batchSize,
        );
      });
      if (!next) return null;
      for (const row of next) {
        const record = project(row);
        if (!record) return null;
        records.push(record);
      }
      if (next.length < batchSize) return records;
      position = next.at(-1)!.position;
      await setImmediate();
    }
  }

  hasActiveProjectAtOffset(projectId: string, offset: number): boolean {
    return this.database.read(
      (sql) =>
        sql.get(
          `SELECT 1 FROM workspace_registry_records
        WHERE ${ACTIVE_WORKSPACE} AND ${WORKSPACE_PROJECT} = ? LIMIT 1 OFFSET ?`,
          projectId,
          offset,
        ) !== undefined,
    );
  }

  recordsAtPath(cwd: string): unknown[] {
    return this.database.read((sql) =>
      Array.from(
        sql.iterate<{ record: string }>(
          "SELECT record FROM workspace_registry_records WHERE cwd = ? ORDER BY position",
          cwd,
        ),
        (row: { record: string }) => JSON.parse(row.record),
      ),
    );
  }

  idsAtPath(cwd: string): string[] {
    return this.database.read((sql) =>
      Array.from(
        sql.iterate<{ id: string }>(
          "SELECT id FROM workspace_registry_records WHERE cwd = ? ORDER BY position",
          cwd,
        ),
        (row) => row.id,
      ),
    );
  }

  writeRecords(updates: Iterable<readonly [string, T]>, removed: Iterable<string> = []): void {
    this.database.write((sql) => {
      for (const id of removed) {
        sql.run("DELETE FROM workspace_registry_records WHERE id = ?", id);
      }
      for (const [id, record] of updates) {
        sql.run(
          "INSERT INTO workspace_registry_records (id, cwd, record) VALUES (?, ?, ?) " +
            "ON CONFLICT (id) DO UPDATE SET cwd = excluded.cwd, record = excluded.record",
          id,
          this.getPath(record),
          JSON.stringify(record),
        );
      }
      const { changes } = sql.run("INSERT OR IGNORE INTO workspace_registry_state VALUES (1)");
      if (changes) {
        // A reader that only knows about the legacy JSON must never reopen it as authoritative.
        sql.run(
          "UPDATE schema_versions SET min_reader_version = max(min_reader_version, ?) " +
            "WHERE module = 'timeline' AND version >= ?",
          WORKSPACE_REGISTRY_READER_VERSION,
          WORKSPACE_REGISTRY_READER_VERSION,
        );
      }
    });
    writeRevisions.set(this.database, (writeRevisions.get(this.database) ?? 0) + 1);
  }
}
