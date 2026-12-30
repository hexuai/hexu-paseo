import { createTempDirSync, removeTempDirSync } from "../../test-utils/temp-dir.js";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, vi } from "vitest";
import { createTestLogger } from "../../test-utils/test-logger.js";
import { openDaemonDatabase } from "../database/index.js";
import { agentCatalogSchema, SqliteAgentCatalog } from "./agent-catalog-storage.js";
import { AgentStorage, agentStorageSchema, parseStoredAgentRecord } from "./agent-storage.js";
import { timelineSchema } from "./timeline/internal/sqlite-backend.js";
import { SqliteWorkspaceRegistry, workspaceRegistrySchema } from "../sqlite-workspace-registry.js";
import { createPersistedWorkspaceRecord } from "../workspace-registry.js";

test("snapshot import rolls back completed batches and retains the last record for duplicate IDs", () => {
  const root = createTempDirSync("agent-catalog-batches-");
  const database = openDaemonDatabase({
    path: join(root, "paseo.db"),
    logger: createTestLogger(),
    modules: [timelineSchema, agentCatalogSchema],
  });
  try {
    const catalog = new SqliteAgentCatalog(database);
    const stamp = "2026-01-01T00:00:00Z";
    const first = parseStoredAgentRecord({
      id: "agent-0",
      cwd: root,
      provider: "codex",
      createdAt: stamp,
      updatedAt: stamp,
    });
    const records = Array.from({ length: 257 }, (_, index) => ({
      ...first,
      id: `agent-${index}`,
    }));
    function* interrupted() {
      yield* records;
      throw new Error("interrupted import");
    }
    expect(() => catalog.importSnapshot(interrupted())).toThrow("interrupted import");
    expect(catalog.exists()).toBe(false);
    expect(catalog.count()).toBe(0);

    const large = { ...first, id: "large-agent", title: "x".repeat(1_048_576) };
    expect(catalog.importSnapshot([...records, large, { ...first, title: "Updated" }])).toBe(true);
    expect(catalog.count()).toBe(258);
    expect(JSON.parse(catalog.find(large.id)!).title).toHaveLength(large.title.length);
    expect(JSON.parse(catalog.find(first.id)!)).toMatchObject({ title: "Updated" });
    expect(catalog.importSnapshot([])).toBe(false);
  } finally {
    database.close();
    removeTempDirSync(root);
  }
});

test("dev-home seeding exports current database rows and leaves runtime state behind", async () => {
  const root = createTempDirSync("agent-catalog-dev-seed-");
  const source = join(root, "source");
  const target = join(root, "target");
  const logger = createTestLogger();
  mkdirSync(join(source, "agents"), { recursive: true });
  const database = openDaemonDatabase({
    path: join(source, "paseo.db"),
    logger,
    modules: [agentStorageSchema, workspaceRegistrySchema],
  });
  try {
    const stamp = "2026-01-01T00:00:00Z";
    const old = { id: "old", cwd: source, provider: "codex", createdAt: stamp, updatedAt: stamp };
    const storage = new AgentStorage(join(source, "agents"), logger, { database });
    await storage.initialize();
    await storage.upsert(parseStoredAgentRecord({ ...old, id: "current", title: "Current" }));
    mkdirSync(join(source, "agents"), { recursive: true });
    writeFileSync(join(source, "agents", "old.json"), JSON.stringify(old));
    const workspaces = new SqliteWorkspaceRegistry({ database, paseoHome: source, logger });
    await workspaces.initialize();
    const workspace = createPersistedWorkspaceRecord({
      workspaceId: "current-workspace",
      projectId: "project",
      cwd: source,
      displayName: "Current workspace",
      kind: "directory",
      createdAt: stamp,
      updatedAt: stamp,
    });
    await workspaces.upsert(workspace);
    mkdirSync(join(source, "projects"), { recursive: true });
    writeFileSync(join(source, "projects", "workspaces.v2.json"), "[]");
    const script = fileURLToPath(
      new URL("../../../../../scripts/seed-dev-home.mjs", import.meta.url),
    );
    execFileSync(process.execPath, [script, source, target], { stdio: "pipe" });
    expect(JSON.parse(readFileSync(join(target, "agents", "current.json"), "utf8"))).toMatchObject({
      id: "current",
      title: "Current",
    });
    expect(existsSync(join(target, "agents", "old.json"))).toBe(false);
    expect(
      JSON.parse(readFileSync(join(target, "projects", "workspaces.v2.json"), "utf8")),
    ).toEqual([workspace]);
    expect(existsSync(join(target, "paseo.db"))).toBe(false);
  } finally {
    database.close();
    removeTempDirSync(root);
  }
});

test("global prompt recency seeks by workspace and skips excluded, internal, and background rows", async () => {
  const home = createTempDirSync("agent-catalog-prompts-");
  const logger = createTestLogger();
  const db = openDaemonDatabase({
    path: join(home, "paseo.db"),
    logger,
    modules: [agentStorageSchema],
  });
  try {
    const stamp = "2026-01-01T00:00:00Z";
    const latest = "2026-03-01T00:00:00Z";
    const base = parseStoredAgentRecord({
      id: "first",
      cwd: home,
      workspaceId: "a",
      provider: "codex",
      createdAt: stamp,
      updatedAt: stamp,
      lastUserMessageAt: stamp,
    });
    const storage = new AgentStorage(join(home, "agents"), logger, { database: db });
    for (const record of [
      base,
      { ...base, id: "top", lastUserMessageAt: latest },
      { ...base, id: "hidden", lastUserMessageAt: latest, internal: true },
      { ...base, id: "background", lastUserMessageAt: latest, background: true },
      { ...base, id: "archived", workspaceId: "b", archivedAt: stamp, lastUserMessageAt: latest },
      { ...base, id: "no-workspace", workspaceId: undefined, lastUserMessageAt: latest },
      { ...base, id: "excluded-workspace", workspaceId: "c", lastUserMessageAt: latest },
    ]) {
      await storage.upsert(record);
    }

    const excluded = ["top", "excluded-workspace"];
    expect(
      await storage.lastUserMessageAtByWorkspace(undefined, { excludeAgentIds: excluded }),
    ).toEqual(
      new Map([
        ["a", stamp],
        ["b", latest],
      ]),
    );
  } finally {
    db.close();
    removeTempDirSync(home);
  }
});

test("active reads with many empty workspaces rank candidates in requested workspace order", async () => {
  const home = createTempDirSync("agent-catalog-sparse-workspaces-");
  const logger = createTestLogger();
  const db = openDaemonDatabase({
    path: join(home, "paseo.db"),
    logger,
    modules: [agentStorageSchema],
  });
  try {
    const stamp = "2026-01-01T00:00:00Z";
    const base = parseStoredAgentRecord({
      id: "first",
      cwd: home,
      workspaceId: "a",
      provider: "codex",
      createdAt: stamp,
      updatedAt: stamp,
      lastUserMessageAt: stamp,
    });
    const storage = new AgentStorage(join(home, "agents"), logger, { database: db });
    for (const record of [
      base,
      { ...base, id: "second", workspaceId: "b" },
      { ...base, id: "archived", workspaceId: "b", archivedAt: stamp },
      { ...base, id: "third" },
      { ...base, id: "unrequested", workspaceId: "other" },
    ]) {
      await storage.upsert(record);
    }
    const requested = new Set([...Array.from({ length: 100 }, (_, i) => String(i)), "b", "a"]);
    expect((await storage.listByWorkspaces(requested)).map((record) => record.id)).toEqual([
      "second",
      "first",
      "third",
    ]);
    const singleMatch = new Set([...Array.from({ length: 100 }, (_, i) => String(i)), "a"]);
    const iterateRequest = vi.spyOn(singleMatch, Symbol.iterator);
    expect((await storage.listByWorkspaces(singleMatch)).map((record) => record.id)).toEqual([
      "first",
      "third",
    ]);
    expect(iterateRequest).not.toHaveBeenCalled();
    expect((await storage.lastUserMessageAtByWorkspace(singleMatch)).get("a")).toBe(stamp);
    expect(iterateRequest).not.toHaveBeenCalled();
    expect(
      await storage.lastUserMessageAtByWorkspace(singleMatch, {
        excludeAgentIds: ["first", "third"],
      }),
    ).toEqual(new Map());
    expect(Array.from((await storage.lastUserMessageAtByWorkspace(requested)).keys())).toEqual([
      "b",
      "a",
    ]);
    expect(
      (await storage.listByWorkspaces(requested, { includeArchived: true }))
        .map((record) => record.id)
        .sort(),
    ).toEqual(["archived", "first", "second", "third"]);
    for (let index = 0; index < 65; index++) {
      await storage.upsert({ ...base, id: `dense-${index}`, workspaceId: `dense-${index}` });
    }
    const denseRequest = new Set([...requested, "other"]);
    expect(Array.from((await storage.lastUserMessageAtByWorkspace(denseRequest)).keys())).toEqual([
      "b",
      "a",
      "other",
    ]);
  } finally {
    db.close();
    removeTempDirSync(home);
  }
});

test("daemon execution lookup follows owner changes and removals", async () => {
  const home = createTempDirSync("agent-catalog-owner-");
  const logger = createTestLogger();
  const db = openDaemonDatabase({
    path: join(home, "paseo.db"),
    logger,
    modules: [agentStorageSchema],
  });
  try {
    const owner = { kind: "daemon", daemonId: "daemon", executionId: "exec" } as const;
    const stamp = "2026-01-01T00:00:00Z";
    const base = parseStoredAgentRecord({
      id: "first",
      cwd: home,
      provider: "codex",
      createdAt: stamp,
      updatedAt: stamp,
      owner,
    });
    const storage = new AgentStorage(join(home, "agents"), logger, { database: db });
    for (const record of [
      base,
      { ...base, id: "latest", updatedAt: "2026-01-02T00:00:00Z" },
      { ...base, id: "other", owner: { ...owner, daemonId: "other" } },
    ]) {
      await storage.upsert(record);
    }
    expect(await storage.findByDaemonExecution(owner)).toMatchObject({ id: "latest" });
    await storage.upsert({ ...base, owner: { ...owner, executionId: "next" } });
    await storage.remove("latest");
    expect(await storage.findByDaemonExecution(owner)).toBeNull();
    expect(await storage.findByDaemonExecution({ ...owner, executionId: "next" })).toMatchObject({
      id: "first",
    });
  } finally {
    db.close();
    removeTempDirSync(home);
  }
});
