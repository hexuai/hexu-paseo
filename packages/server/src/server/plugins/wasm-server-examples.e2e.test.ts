import { createTempDir } from "../../test-utils/temp-dir.js";
import path from "node:path";
import { expect, onTestFinished, test } from "vitest";
import type { SessionOpenWireRequest } from "./agent-tools.js";
import type { PluginRpcCaller } from "./index.js";
import {
  createPluginTestServiceForStore,
  createPluginTestStore,
} from "./test-fixtures/plugin-service-harness.js";

const examples = process.env.HEXU_WASM_EXAMPLES;
const shared = process.env.HEXU_WASM_SHARED;
const owner: PluginRpcCaller = {
  account: {
    id: "owner",
    service: false,
    label: "Owner",
    permissions: ["daemon.manage"],
    metadata: {},
  },
  origin: { transport: "local_ipc" },
  scopedSession: { principalId: "owner", authMethod: "local_credential" },
};

async function start() {
  const home = await createTempDir("wasm-service-");
  const service = createPluginTestServiceForStore({
    home,
    store: createPluginTestStore(home),
    daemonVersion: "0.23.3",
  });
  onTestFinished(async () => {
    await service.stopAllPlugins();
  });
  await service.start();
  return service;
}

test.skipIf(!shared)("runs the import-free dual-role counter", async () => {
  const service = await start();
  const { id } = await service.installDirectory({ path: shared! });
  expect(
    await service.invokePluginRpc(id, "counter.add", { count: 39, by: 3 }, owner),
  ).toMatchObject({ output: { count: 42 } });
});

test.skipIf(!examples)("loads real Rust and C modules through PluginService", async () => {
  const service = await start();
  for (const lang of ["rust", "c"]) {
    const id = "wasm-server-" + lang;
    await service.installDirectory({ path: path.join(examples!, id) });
  }
  const agent = {
    id: "test",
    workspaceId: "workspace",
    provider: "test",
    title: "Test",
    cwd: "/repo",
    parentAgentId: null,
    background: false,
    metadata: {},
  };
  const request: SessionOpenWireRequest = {
    ...agent,
    agentId: agent.id,
    purpose: "interactive",
    reason: "create",
    capabilities: { tools: true, disabledTools: [], appendSystemPrompt: true, mcpServers: true },
    labels: {},
    tools: [],
    env: {},
    mcpServers: {},
  };
  const open = async () => {
    await service.openSession(request);
    service.sessionLaunched(agent.id);
    return service.sessionTools(agent.id);
  };
  const tools = await open();
  expect(tools.map((t) => t.name).sort()).toEqual([
    "c_tally_add",
    "c_tally_read",
    "rust_tally_add",
    "rust_tally_read",
  ]);
  const restricted = await service.openSession({
    ...request,
    agentId: "restricted",
    capabilities: { ...request.capabilities, disabledTools: ["c_tally_add", "rust_tally_add"] },
  });
  expect(restricted.tools.map((tool) => tool.name).sort()).toEqual([
    "c_tally_read",
    "rust_tally_read",
  ]);
  service.closeSession("restricted");
  for (const lang of ["rust", "c"]) {
    const id = "wasm-server-" + lang;
    const add = tools.find((tool) => tool.name === lang + "_tally_add")!;
    const call = (input: unknown) =>
      service.callTool(id, add.pluginInstanceId, agent, add.name, input);
    const read = () => service.invokePluginRpc(id, "tally.read", {}, owner);
    expect(
      await service.invokePluginRpc(
        id,
        "hexu.actions.describe",
        { actionId: "rpc:tally.add" },
        owner,
      ),
    ).toMatchObject({ output: { actions: [{ id: "rpc:tally.add", input: add.inputSchema }] } });
    expect(await read()).toMatchObject({
      output: { count: 0 },
      requiredPermissions: ["daemon.manage"],
    });
    await expect(
      service.invokePluginRpc(
        id,
        "tally.read",
        {},
        {
          ...owner,
          account: { ...owner.account, permissions: [] },
        },
      ),
    ).rejects.toThrow();
    await expect(service.invokePluginRpc(id, "missing", {}, owner)).rejects.toThrow();
    expect((await call({ by: -1 })).isError).toBe(true);
    expect((await call({ by: 1.5 })).isError).toBe(true);
    expect((await call({ by: 1_000_001 })).isError).toBe(true);
    expect((await call({ by: 1, extra: true })).isError).toBe(true);
    const result = await call({ by: 39 });
    expect(JSON.parse(result.text!)).toEqual({ count: 39, nowMs: expect.any(Number) });
    await Promise.all([1, 2].map((by) => service.invokePluginRpc(id, "tally.add", { by }, owner)));
    expect(await read()).toMatchObject({ output: { count: 42 } });
    await service.reloadPlugin(id);
    expect(service.getLogs(id).map((e) => e.message)).toEqual(
      expect.arrayContaining(["Tally updated", "Tally stopped"]),
    );
    expect((await call({ by: 5 })).isError).toBe(true);
    expect(await read()).toMatchObject({ output: { count: 42 } });
    const current = (await open()).find((tool) => tool.name === lang + "_tally_read")!;
    const toolRead = () => service.callTool(id, current.pluginInstanceId, agent, current.name, {});
    expect(JSON.parse((await toolRead()).text!)).toMatchObject({ count: 42 });
    service.closeSession(agent.id);
    expect((await toolRead()).isError).toBe(true);
    await service.disablePlugin(id);
    await expect(read()).rejects.toThrow();
    await service.enablePlugin(id);
    expect(await read()).toMatchObject({ output: { count: 42 } });
    await open();
  }
});
