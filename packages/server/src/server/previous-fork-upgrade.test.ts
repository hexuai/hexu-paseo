import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { createTempDirSync, removeTempDirSync } from "../test-utils/temp-dir.js";
import { createTestLogger } from "../test-utils/test-logger.js";
import { agentCatalogSchema, SqliteAgentCatalog } from "./agent/agent-catalog-storage.js";
import { agentStorageSchema } from "./agent/agent-storage-table.js";
import {
  AgentStorage,
  parseStoredAgentRecord,
  type StoredAgentRecord,
} from "./agent/agent-storage.js";
import { timelineSchema } from "./agent/timeline/internal/sqlite-backend.js";
import { openDaemonDatabase, type DaemonDatabase } from "./database/index.js";
import { readAllDatabaseAgentRecords } from "./test-utils/agent-storage.js";
import { SqliteWorkspaceRegistry, workspaceRegistrySchema } from "./sqlite-workspace-registry.js";
import {
  SqliteWorkspaceRegistryStorage,
  workspaceRegistrySchema as previousWorkspaceRegistrySchema,
} from "./workspace-registry-storage.js";
import {
  createPersistedWorkspaceRecord,
  type PersistedWorkspaceRecord,
} from "./workspace-registry.js";

const OLD = "2026-01-01T00:00:00.000Z";
const NEWER = "2026-02-01T00:00:00.000Z";
const NEWEST = "2026-03-01T00:00:00.000Z";

let home: string;

beforeEach(() => {
  home = createTempDirSync("previous-fork-upgrade-");
});

afterEach(() => {
  removeTempDirSync(home);
});

function agent(id: string, overrides: Partial<StoredAgentRecord> = {}): StoredAgentRecord {
  return parseStoredAgentRecord({
    id,
    provider: "codex",
    cwd: "/repo",
    createdAt: OLD,
    updatedAt: OLD,
    title: "json",
    ...overrides,
  });
}

function workspace(
  workspaceId: string,
  overrides: Partial<PersistedWorkspaceRecord> = {},
): PersistedWorkspaceRecord {
  return createPersistedWorkspaceRecord({
    workspaceId,
    projectId: "project",
    cwd: `/repo/${workspaceId}`,
    kind: "directory",
    displayName: "json",
    createdAt: OLD,
    updatedAt: OLD,
    ...overrides,
  });
}

function writeJson(filePath: string, value: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, JSON.stringify(value));
}

function writeJsonAgents(records: readonly StoredAgentRecord[]): void {
  for (const record of records) {
    writeJson(join(home, "agents", "-repo", `${record.id}.json`), record);
  }
}

function writeJsonWorkspaces(records: readonly PersistedWorkspaceRecord[]): void {
  writeJson(join(home, "projects", "workspaces.json"), records);
}

function open(modules: Parameters<typeof openDaemonDatabase>[0]["modules"]): DaemonDatabase {
  return openDaemonDatabase({
    path: join(home, "paseo.db"),
    logger: createTestLogger(),
    modules,
  });
}

/** Writes paseo.db the way the previous fork build did, with its own schema modules. */
function previousBuild(run: (database: DaemonDatabase) => void): void {
  const database = open([timelineSchema, previousWorkspaceRegistrySchema, agentCatalogSchema]);
  try {
    run(database);
  } finally {
    database.close();
  }
}

/** The previous build imports `imported` from JSON, then works on the tables only. */
function previousAgents(input: {
  imported?: readonly StoredAgentRecord[];
  written?: readonly StoredAgentRecord[];
  removed?: readonly string[];
}): void {
  previousBuild((database) => {
    const catalog = new SqliteAgentCatalog(database);
    catalog.importSnapshot(input.imported ?? []);
    for (const record of input.written ?? []) catalog.upsert(record);
    for (const id of input.removed ?? []) catalog.remove(id);
  });
}

function previousWorkspaces(input: {
  imported?: readonly PersistedWorkspaceRecord[];
  written?: readonly PersistedWorkspaceRecord[];
  removed?: readonly string[];
}): void {
  previousBuild((database) => {
    const storage = new SqliteWorkspaceRegistryStorage<PersistedWorkspaceRecord>(
      database,
      (record) => record.cwd,
    );
    const entries = (records: readonly PersistedWorkspaceRecord[] = []) =>
      records.map((record) => [record.workspaceId, record] as const);
    storage.importSnapshot(entries(input.imported));
    storage.writeRecords(entries(input.written), input.removed);
  });
}

async function withUpgraded<T>(
  run: (daemon: {
    database: DaemonDatabase;
    agents: AgentStorage;
    workspaces: SqliteWorkspaceRegistry;
  }) => Promise<T>,
): Promise<T> {
  const logger = createTestLogger();
  const database = open([timelineSchema, workspaceRegistrySchema, agentStorageSchema]);
  try {
    return await run({
      database,
      agents: new AgentStorage(join(home, "agents"), logger, { database }),
      workspaces: new SqliteWorkspaceRegistry({ database, paseoHome: home, logger }),
    });
  } finally {
    database.close();
  }
}

async function upgradedAgents(): Promise<Record<string, string | null | undefined>> {
  return withUpgraded(async ({ database, agents }) => {
    await agents.initialize();
    return Object.fromEntries(
      readAllDatabaseAgentRecords(database).map((record) => [record.id, record.title]),
    );
  });
}

async function upgradedWorkspaces(): Promise<Record<string, string>> {
  return withUpgraded(async ({ workspaces }) =>
    Object.fromEntries(
      (await workspaces.listAll()).map((record) => [record.workspaceId, record.displayName]),
    ),
  );
}

function rows(database: DaemonDatabase, query: string): unknown[] {
  return database.read((sql) => sql.all(query));
}

function previousRows(): unknown[] {
  const database = open([timelineSchema]);
  try {
    return [
      ...rows(database, "SELECT position, id, record FROM agent_catalog_records ORDER BY position"),
      ...rows(
        database,
        "SELECT position, id, record FROM workspace_registry_records ORDER BY position",
      ),
    ];
  } finally {
    database.close();
  }
}

function importReport(database: DaemonDatabase, table: string): unknown {
  const [row] = database.read((sql) =>
    sql.all<{ value: string }>(`SELECT value FROM ${table} WHERE key = 'previous_fork_import_v1'`),
  );
  return row && JSON.parse(row.value);
}

function execute(database: DaemonDatabase, statement: string): void {
  database.write((sql) => sql.exec(statement));
}

/** Makes the upgrade fail at a chosen insert, as a crash there would, then removes the fault. */
async function cutOff(
  database: DaemonDatabase,
  target: { table: string; when: string },
  registry: { initialize(): Promise<void> },
): Promise<void> {
  execute(
    database,
    `CREATE TRIGGER cut BEFORE INSERT ON ${target.table} WHEN ${target.when} ` +
      "BEGIN SELECT RAISE(ABORT, 'cut'); END",
  );
  await expect(registry.initialize()).rejects.toThrow("cut");
  execute(database, "DROP TRIGGER cut");
}

async function idsHolding(agents: AgentStorage, provider: string, handle: string) {
  const records = await agents.listByProviderSession(provider, handle, {
    includePreviousSessions: true,
  });
  return records.map((record) => record.id);
}

/** The home the previous build leaves: stale JSON beside tables that moved on. */
function seedDivergedHome(): void {
  const stale = [agent("changed"), agent("same"), agent("deleted")];
  writeJsonAgents(stale);
  previousAgents({
    imported: stale,
    written: [agent("changed", { title: "table", updatedAt: NEWER }), agent("table-only")],
    removed: ["deleted"],
  });
  const staleWorkspaces = [workspace("changed"), workspace("same"), workspace("deleted")];
  writeJsonWorkspaces(staleWorkspaces);
  previousWorkspaces({
    imported: staleWorkspaces,
    written: [
      workspace("changed", { displayName: "table", updatedAt: NEWER }),
      workspace("table-only"),
    ],
    removed: ["deleted"],
  });
}

const DIVERGED = { changed: "table", same: "json", "table-only": "json" };

describe("a home written by the previous fork build", () => {
  test("keeps the agents its tables hold, not the stale JSON", async () => {
    seedDivergedHome();
    const before = previousRows();

    expect(await upgradedAgents()).toEqual(DIVERGED);
    expect(previousRows()).toEqual(before);
    await withUpgraded(async ({ database }) => {
      expect(importReport(database, "agent_storage_meta")).toEqual({
        importedCount: 3,
        skippedCount: 0,
      });
    });
    expect(existsSync(join(home, "agents"))).toBe(false);
    expect(existsSync(join(home, "agents.migrated"))).toBe(true);
  });

  test("keeps the workspaces its tables hold, not the stale JSON", async () => {
    seedDivergedHome();
    const before = previousRows();

    expect(await upgradedWorkspaces()).toEqual(DIVERGED);
    expect(previousRows()).toEqual(before);
    await withUpgraded(async ({ database }) => {
      expect(importReport(database, "workspace_registry_meta")).toEqual({
        importedCount: 3,
        skippedCount: 0,
      });
    });
  });

  test("counts workspaces as persisted when no JSON was ever written", async () => {
    previousWorkspaces({ written: [workspace("table-only")] });

    await withUpgraded(async ({ workspaces }) => {
      expect(await workspaces.hasPersistedState()).toBe(true);
    });
  });

  test("leaves JSON authoritative when the old import never completed", async () => {
    writeJsonAgents([agent("json")]);
    writeJsonWorkspaces([workspace("json")]);
    previousBuild(() => undefined);

    expect(await upgradedAgents()).toEqual({ json: "json" });
    expect(await upgradedWorkspaces()).toEqual({ json: "json" });
  });

  test("keeps archived, internal and background agents and their provider sessions", async () => {
    previousAgents({
      written: [
        agent("archived", {
          archivedAt: NEWER,
          resumeOnStartup: true,
          persistence: { provider: "codex", sessionId: "s-archived", nativeHandle: "n-archived" },
        }),
        agent("internal", { internal: true }),
        agent("background", {
          background: true,
          persistence: { provider: "codex", sessionId: "s-now" },
          previousSessions: [{ provider: "claude", sessionId: "s-before" }],
        }),
      ],
    });

    await withUpgraded(async ({ agents }) => {
      expect(await agents.get("archived")).toMatchObject({
        archivedAt: NEWER,
        resumeOnStartup: false,
      });
      expect(await agents.get("internal")).toMatchObject({ internal: true });
      expect(await agents.get("background")).toMatchObject({ background: true });
      expect(await idsHolding(agents, "codex", "s-archived")).toEqual(["archived"]);
      expect(await idsHolding(agents, "codex", "n-archived")).toEqual(["archived"]);
      expect(await idsHolding(agents, "codex", "s-now")).toEqual(["background"]);
      expect(await idsHolding(agents, "claude", "s-before")).toEqual(["background"]);
    });
  });

  test("skips an invalid row, keeps it in the old table and imports the rest", async () => {
    previousAgents({ written: [agent("good")] });
    previousWorkspaces({ written: [workspace("good")] });
    previousBuild((database) => {
      execute(database, "INSERT INTO agent_catalog_records (id, record) VALUES ('bad', '{}')");
      execute(
        database,
        "INSERT INTO workspace_registry_records (id, cwd, record) VALUES ('bad', '/', '{}')",
      );
    });
    const before = previousRows();

    expect(await upgradedAgents()).toEqual({ good: "json" });
    expect(await upgradedWorkspaces()).toEqual({ good: "json" });
    expect(previousRows()).toEqual(before);
    await withUpgraded(async ({ database }) => {
      const report = { importedCount: 1, skippedCount: 1 };
      expect(importReport(database, "agent_storage_meta")).toEqual(report);
      expect(importReport(database, "workspace_registry_meta")).toEqual(report);
    });
  });

  test.each([
    ["between batches", "agents", "NEW.id = 'agent-1100'"],
    ["before the marker", "agent_storage_meta", "1"],
  ])("finishes an agent import cut off %s", async (_name, table, when) => {
    previousAgents({
      written: Array.from({ length: 1200 }, (_, index) => agent(`agent-${index}`)),
    });
    await withUpgraded(async ({ database, agents }) => {
      await cutOff(database, { table, when }, agents);
    });

    expect(Object.keys(await upgradedAgents())).toHaveLength(1200);
  });

  test("finishes a workspace import cut off before the marker", async () => {
    seedDivergedHome();
    await withUpgraded(async ({ database, workspaces }) => {
      await cutOff(database, { table: "workspace_registry_meta", when: "1" }, workspaces);
    });

    expect(await upgradedWorkspaces()).toEqual(DIVERGED);
  });

  test("changes nothing on the second start", async () => {
    seedDivergedHome();
    await upgradedAgents();
    await upgradedWorkspaces();
    await withUpgraded(async ({ agents, workspaces }) => {
      await agents.remove("table-only");
      await workspaces.remove("table-only");
    });
    const snapshot = () =>
      withUpgraded(async ({ database, agents, workspaces }) => {
        await agents.initialize();
        await workspaces.initialize();
        return [
          rows(database, "SELECT * FROM agents ORDER BY id"),
          rows(database, "SELECT * FROM agent_storage_meta ORDER BY key"),
          rows(database, "SELECT * FROM workspaces ORDER BY workspace_id"),
          rows(database, "SELECT * FROM workspace_registry_meta ORDER BY key"),
        ];
      });
    const first = await snapshot();

    expect(await snapshot()).toEqual(first);
    expect(await upgradedAgents()).toEqual({ changed: "table", same: "json" });
    expect(await upgradedWorkspaces()).toEqual({ changed: "table", same: "json" });
  });
});

describe("a home this build already opened from the stale JSON", () => {
  const IDS = [
    "stale",
    "same-time",
    "edited",
    "outdated-edit",
    "removed",
    "gone-before",
    "edited-gone",
  ];

  /** First this build imports the JSON only, then the previous build's tables appear beside it. */
  async function seed(): Promise<void> {
    writeJsonAgents(IDS.map((id) => agent(id)));
    writeJsonWorkspaces(IDS.map((id) => workspace(id)));
    await withUpgraded(async ({ agents, workspaces }) => {
      await agents.initialize();
      await workspaces.initialize();
      // What happened under this build before the upgrade path existed.
      for (const id of ["edited", "edited-gone"]) {
        await agents.upsert(agent(id, { title: "new build", updatedAt: NEWEST }));
        await workspaces.upsert(workspace(id, { displayName: "new build", updatedAt: NEWEST }));
      }
      await agents.upsert(agent("outdated-edit", { title: "new build", updatedAt: NEWER }));
      await workspaces.upsert(
        workspace("outdated-edit", { displayName: "new build", updatedAt: NEWER }),
      );
      await agents.upsert(agent("created"));
      await workspaces.upsert(workspace("created"));
      await agents.remove("removed");
      await workspaces.remove("removed");
    });
    const kept = new Set(["stale", "same-time", "edited", "outdated-edit", "removed"]);
    previousAgents({
      imported: IDS.map((id) => agent(id)),
      written: [
        agent("stale", { title: "table", updatedAt: NEWER }),
        agent("same-time", { title: "table" }),
        agent("edited", { title: "table", updatedAt: NEWER }),
        agent("outdated-edit", { title: "table", updatedAt: NEWEST }),
        agent("table-only", { title: "table" }),
      ],
      removed: IDS.filter((id) => !kept.has(id)),
    });
    previousWorkspaces({
      imported: IDS.map((id) => workspace(id)),
      written: [
        workspace("stale", { displayName: "table", updatedAt: NEWER }),
        workspace("same-time", { displayName: "table" }),
        workspace("edited", { displayName: "table", updatedAt: NEWER }),
        workspace("outdated-edit", { displayName: "table", updatedAt: NEWEST }),
        workspace("table-only", { displayName: "table" }),
      ],
      removed: IDS.filter((id) => !kept.has(id)),
    });
  }

  const RECOVERED = {
    stale: "table",
    "same-time": "table",
    edited: "new build",
    "outdated-edit": "table",
    "edited-gone": "new build",
    created: "json",
    "table-only": "table",
  };

  test("recovers agents without losing what changed since", async () => {
    await seed();

    expect(await upgradedAgents()).toEqual(RECOVERED);
    expect(await upgradedAgents()).toEqual(RECOVERED);
  });

  test("recovers workspaces without losing what changed since", async () => {
    await seed();

    expect(await upgradedWorkspaces()).toEqual(RECOVERED);
    expect(await upgradedWorkspaces()).toEqual(RECOVERED);
  });

  test("keeps every record when the JSON backups are gone", async () => {
    await seed();
    removeTempDirSync(join(home, "agents.migrated"));
    removeTempDirSync(join(home, "projects", "workspaces.json.migrated"));
    // Without the JSON, a record at the same time cannot be told from an edit, so it stays.
    const everything = {
      ...RECOVERED,
      "same-time": "json",
      removed: "json",
      "gone-before": "json",
    };

    expect(await upgradedAgents()).toEqual(everything);
    expect(await upgradedWorkspaces()).toEqual(everything);
  });
});

describe("a home the previous fork build never wrote", () => {
  test("starts empty", async () => {
    expect(await upgradedAgents()).toEqual({});
    expect(await upgradedWorkspaces()).toEqual({});
    await withUpgraded(async ({ database, workspaces }) => {
      await workspaces.initialize();
      expect(importReport(database, "agent_storage_meta")).toBeUndefined();
      expect(importReport(database, "workspace_registry_meta")).toBeUndefined();
    });
  });

  test("imports upstream JSON records and retires the files", async () => {
    writeJsonAgents([agent("json")]);
    writeJsonWorkspaces([workspace("json")]);

    expect(await upgradedAgents()).toEqual({ json: "json" });
    expect(await upgradedWorkspaces()).toEqual({ json: "json" });
    expect(existsSync(join(home, "agents.migrated"))).toBe(true);
    expect(existsSync(join(home, "projects", "workspaces.json.migrated"))).toBe(true);
    await withUpgraded(async ({ database }) => {
      expect(importReport(database, "agent_storage_meta")).toBeUndefined();
    });
  });
});
