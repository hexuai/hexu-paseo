import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import pino from "pino";
import { openDaemonDatabase } from "./database/internal/daemon-database.js";
import { AgentStorage, agentStorageSchema } from "./agent/agent-storage.js";
import { SqliteWorkspaceRegistry, workspaceRegistrySchema } from "./sqlite-workspace-registry.js";
import { acquirePidLock, getPidLockInfo, releasePidLock, takeoverPidLock } from "./pid-lock.js";
import { ServerInfoStatusPayloadSchema } from "@getpaseo/protocol/messages";

const silentLogger = pino({ level: "silent" });

describe("warm handover primitives", () => {
  it("opens an already-WAL database concurrently and reloads WAL writes made during warm-up", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "paseo-warm-wal-"));
    const dbPath = path.join(dir, "paseo.db");
    const modules = [agentStorageSchema, workspaceRegistrySchema];
    const oldDb = openDaemonDatabase({ path: dbPath, modules, logger: silentLogger });
    const newDb = openDaemonDatabase({ path: dbPath, modules, logger: silentLogger });

    try {
      const oldWorkspaces = new SqliteWorkspaceRegistry({
        database: oldDb,
        paseoHome: dir,
        logger: silentLogger,
      });
      const newWorkspaces = new SqliteWorkspaceRegistry({
        database: newDb,
        paseoHome: dir,
        logger: silentLogger,
      });
      await oldWorkspaces.initialize();
      await newWorkspaces.initialize();

      const oldAgents = new AgentStorage(path.join(dir, "agents"), silentLogger, {
        database: oldDb,
      });
      const newAgents = new AgentStorage(path.join(dir, "agents"), silentLogger, {
        database: newDb,
      });
      await oldAgents.initialize();
      await newAgents.initialize();

      // Simulate concurrent writes by the live old daemon during Phase 1 warm-up.
      const now = new Date().toISOString();
      await oldWorkspaces.upsert({
        workspaceId: "ws_handover_1",
        projectId: "proj_handover_1",
        kind: "directory",
        displayName: "Handover Workspace",
        cwd: dir,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
      });
      await oldAgents.upsert({
        id: "ag_handover_1",
        provider: "claude",
        cwd: dir,
        workspaceId: "ws_handover_1",
        title: "Written during warm-up",
        createdAt: new Date(now),
        updatedAt: new Date(now),
        status: "idle",
        lastActivityAt: new Date(now),
      });
      await oldAgents.flush();
      oldDb.flush();

      // Before activation reload, new standby cache does not yet see the concurrent write.
      expect((await newWorkspaces.listActive()).map((w) => w.workspaceId)).not.toContain(
        "ws_handover_1",
      );
      expect((await newAgents.listActive()).map((a) => a.id)).not.toContain("ag_handover_1");

      // Activation refreshes active caches from SQLite WAL.
      await newWorkspaces.reloadActiveFromDatabase();
      await newAgents.reloadActiveFromDatabase();

      expect((await newWorkspaces.listActive()).map((w) => w.workspaceId)).toContain(
        "ws_handover_1",
      );
      expect((await newAgents.listActive()).map((a) => a.id)).toContain("ag_handover_1");
    } finally {
      newDb.close();
      oldDb.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("atomically hands over paseo.pid without letting the old owner remove the new lock", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "paseo-warm-pid-"));
    try {
      await acquirePidLock(dir, "127.0.0.1:6767", { ownerPid: 11111 });
      const before = await getPidLockInfo(dir);
      expect(before?.pid).toBe(11111);

      await takeoverPidLock(
        dir,
        {
          listen: "127.0.0.1:6767",
          serverId: "srv_test",
          ownerEndpoint: "/tmp/owner-test.sock",
        },
        { ownerPid: 22222 },
      );

      // Old daemon releasing its lock after handover must leave the new owner intact.
      await releasePidLock(dir, { ownerPid: 11111 });

      const after = await getPidLockInfo(dir);
      expect(after?.pid).toBe(22222);
      expect(after?.serverId).toBe("srv_test");
      expect(after?.ownerEndpoint).toBe("/tmp/owner-test.sock");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("advertises warmHandover in server_info features for client feature detection", () => {
    const parsed = ServerInfoStatusPayloadSchema.parse({
      status: "server_info",
      serverId: "srv_1",
      hostname: "host-1",
      version: "1.0.0",
      features: { warmHandover: true },
    });
    expect(parsed.features?.warmHandover).toBe(true);

    const stock = ServerInfoStatusPayloadSchema.parse({
      status: "server_info",
      serverId: "srv_stock",
      hostname: "host-stock",
      version: "0.23.0",
      features: {},
    });
    expect(stock.features?.warmHandover).toBeUndefined();
  });
});
