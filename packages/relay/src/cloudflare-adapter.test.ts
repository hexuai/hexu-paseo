import { afterEach, describe, expect, it, vi } from "vitest";
import relayWorker, { RelayDurableObject } from "./cloudflare-adapter.js";

type DurableObjectStateArg = ConstructorParameters<typeof RelayDurableObject>[0];
type RelayEnvArg = Parameters<typeof relayWorker.fetch>[1];

type MockSocket = WebSocket & {
  send: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  serializeAttachment: ReturnType<typeof vi.fn>;
  deserializeAttachment: ReturnType<typeof vi.fn>;
};

function createMockSocket(attachment: unknown = null): MockSocket {
  let storedAttachment = attachment;
  return {
    send: vi.fn(),
    close: vi.fn(),
    serializeAttachment: vi.fn((value: unknown) => {
      storedAttachment = value;
    }),
    deserializeAttachment: vi.fn(() => storedAttachment),
  } as unknown as MockSocket;
}

function createMockState() {
  const socketsByTag = new Map<string, WebSocket[]>();
  const state = {
    acceptWebSocket: vi.fn(),
    getWebSockets: vi.fn((tag?: string): WebSocket[] => {
      if (!tag) {
        const out: WebSocket[] = [];
        for (const sockets of socketsByTag.values()) out.push(...sockets);
        return out;
      }
      return socketsByTag.get(tag) ?? [];
    }),
  };

  return {
    state,
    setTagSockets: (tag: string, sockets: WebSocket[]) => {
      socketsByTag.set(tag, sockets);
    },
  };
}

async function withMockWebSocketPair(
  run: (sockets: { clientWs: MockSocket; serverWs: MockSocket }) => Promise<void> | void,
): Promise<void> {
  const serverWs = createMockSocket();
  const clientWs = createMockSocket();
  const WebSocketPairMock = class {
    [index: number]: WebSocket;
    constructor() {
      this[0] = clientWs as unknown as WebSocket;
      this[1] = serverWs as unknown as WebSocket;
    }
  };

  const previousPair = (globalThis as unknown as { WebSocketPair?: unknown }).WebSocketPair;
  (globalThis as unknown as { WebSocketPair: unknown }).WebSocketPair = WebSocketPairMock;
  try {
    await run({ clientWs, serverWs });
  } finally {
    if (previousPair === undefined) {
      delete (globalThis as unknown as { WebSocketPair?: unknown }).WebSocketPair;
    } else {
      (globalThis as unknown as { WebSocketPair: unknown }).WebSocketPair = previousPair;
    }
  }
}

const swallow = () => undefined;

describe("RelayDurableObject versioning", () => {
  it("accepts legacy v1 client sockets without connectionId", async () => {
    const { state } = createMockState();
    await withMockWebSocketPair(async () => {
      const relay = new RelayDurableObject(state as unknown as DurableObjectStateArg);
      const req = new Request("https://relay.test/ws?role=client&serverId=srv_test&v=1", {
        headers: {
          Upgrade: "websocket",
        },
      });
      await relay.fetch(req).catch(swallow);
      expect(state.acceptWebSocket).toHaveBeenCalled();
    });
  });

  it("assigns a connectionId when v2 client connects without one", async () => {
    const { state } = createMockState();
    await withMockWebSocketPair(async ({ serverWs }) => {
      const relay = new RelayDurableObject(state as unknown as DurableObjectStateArg);
      const req = new Request("https://relay.test/ws?role=client&serverId=srv_test&v=2", {
        headers: { Upgrade: "websocket" },
      });
      await relay.fetch(req).catch(swallow);
      expect(state.acceptWebSocket).toHaveBeenCalled();
      const attachment = serverWs.deserializeAttachment();
      expect(attachment).toMatchObject({
        role: "client",
        connectionId: expect.stringMatching(/^conn_/),
      });
    });
  });
});

describe("RelayDurableObject control nudge/reset behavior", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("does not nudge or reset control after the client already disconnected", () => {
    vi.useFakeTimers();
    const clientId = "clt_stale_timer";
    const control = createMockSocket();
    const { state, setTagSockets } = createMockState();

    setTagSockets("server-control", [control]);
    setTagSockets("client", []);
    setTagSockets(`client:${clientId}`, []);
    setTagSockets(`server:${clientId}`, []);

    const relay = new RelayDurableObject(state as unknown as DurableObjectStateArg);
    (
      relay as unknown as { nudgeOrResetControlForConnection(id: string): void }
    ).nudgeOrResetControlForConnection(clientId);

    vi.advanceTimersByTime(15_000);

    expect(control.send).not.toHaveBeenCalled();
    expect(control.close).not.toHaveBeenCalled();
  });

  it("resets control when the client remains connected but no server-data socket appears", () => {
    vi.useFakeTimers();
    const clientId = "clt_waiting_for_daemon";
    const control = createMockSocket();
    const client = createMockSocket({
      role: "client",
      connectionId: clientId,
      serverId: "srv_test",
      createdAt: Date.now(),
    });
    const { state, setTagSockets } = createMockState();

    setTagSockets("server-control", [control]);
    setTagSockets("client", [client]);
    setTagSockets(`client:${clientId}`, [client]);
    setTagSockets(`server:${clientId}`, []);

    const relay = new RelayDurableObject(state as unknown as DurableObjectStateArg);
    (
      relay as unknown as { nudgeOrResetControlForConnection(id: string): void }
    ).nudgeOrResetControlForConnection(clientId);

    vi.advanceTimersByTime(10_000);
    expect(control.send).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(5_000);
    expect(control.close).toHaveBeenCalledWith(1011, "Control unresponsive");
  });

  it("does not replace existing client sockets for the same connectionId", async () => {
    const existingClient = createMockSocket({
      version: "2",
      role: "client",
      connectionId: "clt_same_session",
      serverId: "srv_test",
      createdAt: Date.now(),
    });
    const { state, setTagSockets } = createMockState();
    setTagSockets("client:clt_same_session", [existingClient]);
    setTagSockets("client", [existingClient]);

    await withMockWebSocketPair(async () => {
      const relay = new RelayDurableObject(state as unknown as DurableObjectStateArg);
      const req = new Request(
        "https://relay.test/ws?role=client&serverId=srv_test&connectionId=clt_same_session&v=2",
        {
          headers: {
            Upgrade: "websocket",
          },
        },
      );

      await relay.fetch(req).catch(swallow);
      expect(existingClient.close).not.toHaveBeenCalled();
    });
  });

  it("keeps server data socket alive while at least one client socket remains", () => {
    const clientId = "clt_multi";
    const disconnectedClient = createMockSocket({
      version: "2",
      role: "client",
      connectionId: clientId,
      serverId: "srv_test",
      createdAt: Date.now(),
    });
    const stillConnectedClient = createMockSocket({
      version: "2",
      role: "client",
      connectionId: clientId,
      serverId: "srv_test",
      createdAt: Date.now(),
    });
    const serverData = createMockSocket();
    const control = createMockSocket();
    const { state, setTagSockets } = createMockState();

    setTagSockets("server-control", [control]);
    setTagSockets(`server:${clientId}`, [serverData]);
    setTagSockets("client", [stillConnectedClient]);
    setTagSockets(`client:${clientId}`, [stillConnectedClient]);

    const relay = new RelayDurableObject(state as unknown as DurableObjectStateArg);
    relay.webSocketClose(
      disconnectedClient as unknown as WebSocket,
      1001,
      "Client disconnected",
      true,
    );

    expect(serverData.close).not.toHaveBeenCalled();
    expect(control.send).not.toHaveBeenCalledWith(
      JSON.stringify({ type: "disconnected", connectionId: clientId }),
    );
  });
});

describe("RelayDurableObject frame buffering on send failure", () => {
  const clientAttachment = (connectionId: string) => ({
    version: "2",
    role: "client",
    connectionId,
    serverId: "srv_test",
    createdAt: Date.now(),
  });

  function switchingProtocolsError() {
    try {
      void new Response(null, { status: 101 });
      return null;
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      return error;
    }
  }

  async function connectServerData(
    relay: InstanceType<typeof RelayDurableObject>,
    connectionId: string,
    failAt?: number,
  ) {
    const delivered: string[] = [];
    await withMockWebSocketPair(async ({ serverWs }) => {
      serverWs.send.mockImplementation((frame: unknown) => {
        if (delivered.length + 1 === failAt) throw new Error("send failed");
        delivered.push(String(frame));
      });
      const req = new Request(
        `https://relay.test/ws?role=server&serverId=srv_test&connectionId=${connectionId}&v=2`,
        { headers: { Upgrade: "websocket" } },
      );
      try {
        expect((await relay.fetch(req)).status).toBe(101);
      } catch (error) {
        // Some runtimes reject 101 after the adapter has attached the socket.
        if (
          !(error instanceof RangeError) ||
          error.message !== switchingProtocolsError()?.message
        ) {
          throw error;
        }
      }
      expect(serverWs.deserializeAttachment()).toMatchObject({
        role: "server",
        connectionId,
      });
      if (failAt) expect(serverWs.close).toHaveBeenCalledWith(1011, "Send failed");
    });
    return delivered;
  }

  function failedSocket() {
    const socket = createMockSocket();
    socket.send.mockImplementation(() => {
      throw new Error("send failed");
    });
    return socket;
  }

  it("re-buffers the failed frame and every frame behind it, in order, when a flush send throws", async () => {
    const connectionId = "clt_flush_fails";
    const client = createMockSocket(clientAttachment(connectionId));
    const { state, setTagSockets } = createMockState();
    setTagSockets(`server:${connectionId}`, []);
    setTagSockets("server-control", []);

    const relay = new RelayDurableObject(state as unknown as DurableObjectStateArg);
    for (const frame of ["f1", "f2", "f3"]) {
      relay.webSocketMessage(client as unknown as WebSocket, frame);
    }

    const firstAttempt = await connectServerData(relay, connectionId, 2);
    expect(firstAttempt).toEqual(["f1"]);

    const secondAttempt = await connectServerData(relay, connectionId);
    expect(secondAttempt).toEqual(["f2", "f3"]);
    expect([...firstAttempt, ...secondAttempt]).toEqual(["f1", "f2", "f3"]);
  });

  it("buffers a client frame whose forward to the server socket throws, and delivers it on reconnect", async () => {
    const connectionId = "clt_forward_fails";
    const client = createMockSocket(clientAttachment(connectionId));
    const deadServer = failedSocket();
    const { state, setTagSockets } = createMockState();
    setTagSockets(`server:${connectionId}`, [deadServer]);
    setTagSockets("server-control", []);

    const relay = new RelayDurableObject(state as unknown as DurableObjectStateArg);
    relay.webSocketMessage(client as unknown as WebSocket, "forwarded-later");

    setTagSockets(`server:${connectionId}`, []);
    const delivered = await connectServerData(relay, connectionId);
    expect(delivered).toEqual(["forwarded-later"]);
  });

  it("restarts the client handshake when all server sends fail", () => {
    const connectionId = "clt_restart";
    const client = createMockSocket(clientAttachment(connectionId));
    const server = createMockSocket({
      ...clientAttachment(connectionId),
      role: "server",
    });
    server.send.mockImplementation(() => {
      throw new Error("send failed");
    });
    const { state, setTagSockets } = createMockState();
    setTagSockets(`server:${connectionId}`, [server]);
    setTagSockets(`client:${connectionId}`, [client]);
    const relay = new RelayDurableObject(state as unknown as DurableObjectStateArg);
    relay.webSocketMessage(client, "f1");
    expect(server.close).toHaveBeenCalledWith(1011, "Send failed");
    relay.webSocketClose(server, 1011, "Send failed", false);
    expect(client.close).toHaveBeenCalledWith(1012, "Server disconnected");
    relay.webSocketClose(client, 1012, "Server disconnected", false);
  });

  it("buffers a client frame only when no registered server socket delivers it", async () => {
    const client = createMockSocket(clientAttachment("clt_multi_partial"));
    const deadServer = failedSocket();
    const liveServer = createMockSocket();
    const { state, setTagSockets } = createMockState();
    setTagSockets("server-control", []);

    const relay = new RelayDurableObject(state as unknown as DurableObjectStateArg);

    // One of two registered sockets delivers: nothing is buffered, so a reconnect
    // flush must not redeliver a duplicate.
    setTagSockets("server:clt_multi_partial", [deadServer, liveServer]);
    relay.webSocketMessage(client as unknown as WebSocket, "delivered-once");
    expect(liveServer.send).toHaveBeenCalledWith("delivered-once");

    setTagSockets("server:clt_multi_partial", []);
    const redelivered = await connectServerData(relay, "clt_multi_partial");
    expect(redelivered).toEqual([]);

    // No registered socket delivers: the frame is buffered exactly once.
    const secondDead = failedSocket();
    setTagSockets("server:clt_multi_partial", [deadServer, secondDead]);
    relay.webSocketMessage(client as unknown as WebSocket, "buffered-once");

    setTagSockets("server:clt_multi_partial", []);
    const bufferedDelivery = await connectServerData(relay, "clt_multi_partial");
    expect(bufferedDelivery).toEqual(["buffered-once"]);
  });
});

describe("RelayDurableObject stale socket events", () => {
  const CONNECTION_ID = "clt_replaced";

  afterEach(() => {
    vi.useRealTimers();
  });

  // Like the runtime, keeps a closed socket listed until its close event is delivered.
  function createRelayHarness() {
    const accepted: Array<{ ws: MockSocket; tags: string[] }> = [];
    const state = {
      acceptWebSocket: (ws: WebSocket, tags: string[] = []) => {
        accepted.push({ ws: ws as MockSocket, tags });
      },
      getWebSockets: (tag?: string): WebSocket[] =>
        accepted.filter(({ tags }) => !tag || tags.includes(tag)).map(({ ws }) => ws),
    };
    const relay = new RelayDurableObject(state as unknown as DurableObjectStateArg);

    async function connect(role: "client" | "server", connectionId?: string): Promise<MockSocket> {
      const url = new URL(`https://relay.test/ws?role=${role}&serverId=srv_test&v=2`);
      if (connectionId) url.searchParams.set("connectionId", connectionId);
      const count = accepted.length;
      await withMockWebSocketPair(async () => {
        // Node rejects a 101 Response after the adapter has accepted the socket.
        await relay
          .fetch(new Request(url, { headers: { Upgrade: "websocket" } }))
          .catch((error: unknown) => {
            if (!(error instanceof RangeError)) throw error;
          });
      });
      expect(accepted).toHaveLength(count + 1);
      return accepted[count]!.ws;
    }

    function deliverClose(ws: MockSocket, code = 1006): void {
      const index = accepted.findIndex((entry) => entry.ws === ws);
      expect(index).toBeGreaterThanOrEqual(0);
      accepted.splice(index, 1);
      relay.webSocketClose(ws, code, "late close", false);
    }

    return { relay, connect, deliverClose };
  }

  type RelayHarness = ReturnType<typeof createRelayHarness>;

  function expectRelaying(relay: RelayHarness["relay"], client: MockSocket, server: MockSocket) {
    expect(client.close).not.toHaveBeenCalled();
    expect(server.close).not.toHaveBeenCalled();
    relay.webSocketMessage(client, "from-client");
    expect(server.send).toHaveBeenLastCalledWith("from-client");
    relay.webSocketMessage(server, "from-server");
    expect(client.send).toHaveBeenLastCalledWith("from-server");
  }

  it("keeps the replacement client relaying after the old client errors and closes late", async () => {
    const { relay, connect, deliverClose } = createRelayHarness();
    const control = await connect("server");
    const oldClient = await connect("client", CONNECTION_ID);
    const serverData = await connect("server", CONNECTION_ID);
    const newClient = await connect("client", CONNECTION_ID);

    relay.webSocketError(oldClient, new Error("connection reset"));
    deliverClose(oldClient);

    expect(control.send).not.toHaveBeenCalledWith(
      JSON.stringify({ type: "disconnected", connectionId: CONNECTION_ID }),
    );
    expectRelaying(relay, newClient, serverData);
  });

  it("keeps a reconnected client when the previous client's data socket closes late", async () => {
    const { relay, connect, deliverClose } = createRelayHarness();
    const oldClient = await connect("client", CONNECTION_ID);
    const oldServerData = await connect("server", CONNECTION_ID);
    deliverClose(oldClient);
    expect(oldServerData.close).toHaveBeenCalledWith(1001, "Client disconnected");

    const newClient = await connect("client", CONNECTION_ID);
    relay.webSocketMessage(newClient, "hello");
    deliverClose(oldServerData, 1001);
    expect(oldServerData.send).not.toHaveBeenCalled();

    const newServerData = await connect("server", CONNECTION_ID);
    expect(newServerData.send).toHaveBeenCalledWith("hello");
    expectRelaying(relay, newClient, newServerData);
  });

  it("ignores late events from a replaced data socket", async () => {
    const { relay, connect, deliverClose } = createRelayHarness();
    const oldServerData = await connect("server", CONNECTION_ID);
    const client = await connect("client", CONNECTION_ID);
    const newServerData = await connect("server", CONNECTION_ID);
    expect(oldServerData.close).toHaveBeenCalledWith(1008, "Replaced by new connection");

    relay.webSocketMessage(oldServerData, "stale");
    expect(client.send).not.toHaveBeenCalled();
    relay.webSocketError(oldServerData, new Error("connection reset"));
    deliverClose(oldServerData);

    expectRelaying(relay, client, newServerData);
  });

  it("restarts only clients that used the replaced data socket", async () => {
    const { relay, connect, deliverClose } = createRelayHarness();
    const oldServerData = await connect("server", CONNECTION_ID);
    const oldClient = await connect("client", CONNECTION_ID);
    relay.webSocketMessage(oldServerData, "ready");
    const newClient = await connect("client", CONNECTION_ID);
    const newServerData = await connect("server", CONNECTION_ID);

    expect(oldClient.close).toHaveBeenCalledWith(1012, "Server disconnected");
    deliverClose(oldClient, 1012);
    deliverClose(oldServerData);

    expectRelaying(relay, newClient, newServerData);
  });

  it("closes waiting clients when the replacement closes before the replaced data socket", async () => {
    const { connect, deliverClose } = createRelayHarness();
    await connect("server", CONNECTION_ID);
    const client = await connect("client", CONNECTION_ID);
    const newServerData = await connect("server", CONNECTION_ID);

    deliverClose(newServerData);

    expect(client.close).toHaveBeenCalledWith(1012, "Server disconnected");
  });

  it("keeps the replacement control socket when the old one closes late", async () => {
    const { relay, connect, deliverClose } = createRelayHarness();
    const oldControl = await connect("server");
    const client = await connect("client", CONNECTION_ID);
    const serverData = await connect("server", CONNECTION_ID);
    const newControl = await connect("server");
    expect(oldControl.close).toHaveBeenCalledWith(1008, "Replaced by new connection");

    relay.webSocketError(oldControl, new Error("connection reset"));
    deliverClose(oldControl);

    expect(newControl.close).not.toHaveBeenCalled();
    expectRelaying(relay, client, serverData);
    await connect("client", "clt_next");
    expect(newControl.send).toHaveBeenLastCalledWith(
      JSON.stringify({ type: "connected", connectionId: "clt_next" }),
    );
  });

  it("does not reset a control socket that connected after the nudge", async () => {
    vi.useFakeTimers();
    const { connect, deliverClose } = createRelayHarness();
    const oldControl = await connect("server");
    await connect("client", CONNECTION_ID);
    vi.advanceTimersByTime(10_000);
    const newControl = await connect("server");
    deliverClose(oldControl);

    vi.advanceTimersByTime(5_000);

    expect(newControl.close).not.toHaveBeenCalled();
  });
});

describe("relay worker endpoint routing", () => {
  it("routes missing v to legacy v1 isolated DO ids", async () => {
    const fetch = vi.fn(
      async (request: Request) => new Response(`ok:${new URL(request.url).searchParams.get("v")}`),
    );
    const get = vi.fn(() => ({ fetch }));
    const idFromName = vi.fn(() => ({ toString: () => "id" }));

    const response = await relayWorker.fetch(
      new Request("https://relay.test/ws?serverId=srv_test&role=server"),
      { RELAY: { idFromName, get } } as unknown as RelayEnvArg,
    );

    expect(idFromName).toHaveBeenCalledWith("relay-v1:srv_test");
    expect(fetch).toHaveBeenCalledTimes(1);
    await expect(response.text()).resolves.toBe("ok:1");
  });

  it("routes v=2 to v2 isolated DO ids", async () => {
    const fetch = vi.fn(
      async (request: Request) => new Response(`ok:${new URL(request.url).searchParams.get("v")}`),
    );
    const get = vi.fn(() => ({ fetch }));
    const idFromName = vi.fn(() => ({ toString: () => "id" }));

    const response = await relayWorker.fetch(
      new Request("https://relay.test/ws?serverId=srv_test&role=server&v=2"),
      { RELAY: { idFromName, get } } as unknown as RelayEnvArg,
    );

    expect(idFromName).toHaveBeenCalledWith("relay-v2:srv_test");
    expect(fetch).toHaveBeenCalledTimes(1);
    await expect(response.text()).resolves.toBe("ok:2");
  });

  it("rejects invalid v values", async () => {
    const fetch = vi.fn();
    const get = vi.fn(() => ({ fetch }));
    const idFromName = vi.fn(() => ({ toString: () => "id" }));

    const response = await relayWorker.fetch(
      new Request("https://relay.test/ws?serverId=srv_test&role=server&v=nope"),
      { RELAY: { idFromName, get } } as unknown as RelayEnvArg,
    );

    expect(response.status).toBe(400);
    await expect(response.text()).resolves.toBe("Invalid v parameter (expected 1 or 2)");
    expect(idFromName).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("rejects role=server rt-* connections without auth before touching Durable Objects", async () => {
    const fetch = vi.fn();
    const get = vi.fn(() => ({ fetch }));
    const idFromName = vi.fn(() => ({ toString: () => "id" }));

    const routeId = "rt-2nrmx77olntinarpfhkhs7win5pheswrd3tjcup6foc3uqkiz4dq";
    const response = await relayWorker.fetch(
      new Request(`https://relay.test/ws?serverId=${routeId}&role=server&v=2`),
      { RELAY: { idFromName, get } } as unknown as RelayEnvArg,
    );

    expect(response.status).toBe(403);
    expect(response.headers.get("x-paseo-relay-error")).toBe("missing_auth");
    expect(idFromName).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("rejects role=server rt-* connections with malformed auth before touching Durable Objects", async () => {
    const fetch = vi.fn();
    const get = vi.fn(() => ({ fetch }));
    const idFromName = vi.fn(() => ({ toString: () => "id" }));

    const routeId = "rt-2nrmx77olntinarpfhkhs7win5pheswrd3tjcup6foc3uqkiz4dq";
    const response = await relayWorker.fetch(
      new Request(`https://relay.test/ws?serverId=${routeId}&role=server&v=2`, {
        headers: { Authorization: "Bearer preimage.v1.bad" },
      }),
      { RELAY: { idFromName, get } } as unknown as RelayEnvArg,
    );

    expect(response.status).toBe(403);
    expect(response.headers.get("x-paseo-relay-error")).toBe("invalid_auth");
    expect(idFromName).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("rejects role=server bad-grammar rt-* routes with route_denied before touching Durable Objects", async () => {
    const fetch = vi.fn();
    const get = vi.fn(() => ({ fetch }));
    const idFromName = vi.fn(() => ({ toString: () => "id" }));

    const response = await relayWorker.fetch(
      new Request("https://relay.test/ws?serverId=rt-bad&role=server&v=2"),
      { RELAY: { idFromName, get } } as unknown as RelayEnvArg,
    );

    expect(response.status).toBe(403);
    expect(response.headers.get("x-paseo-relay-error")).toBe("route_denied");
    expect(idFromName).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("admits role=server rt-* connections with matching preimage auth to the DO", async () => {
    const fetch = vi.fn(async () => new Response("ok"));
    const get = vi.fn(() => ({ fetch }));
    const idFromName = vi.fn(() => ({ toString: () => "id" }));

    const routeId = "rt-2nrmx77olntinarpfhkhs7win5pheswrd3tjcup6foc3uqkiz4dq";
    const response = await relayWorker.fetch(
      new Request(`https://relay.test/ws?serverId=${routeId}&role=server&v=2`, {
        headers: { Authorization: `Bearer preimage.v1.${"A".repeat(43)}` },
      }),
      { RELAY: { idFromName, get } } as unknown as RelayEnvArg,
    );

    expect(response.status).toBe(200);
    expect(idFromName).toHaveBeenCalledWith(`relay-v2:${routeId}`);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("allows role=client rt-* connections without Authorization header", async () => {
    const fetch = vi.fn(async () => new Response("ok"));
    const get = vi.fn(() => ({ fetch }));
    const idFromName = vi.fn(() => ({ toString: () => "id" }));

    const routeId = "rt-2nrmx77olntinarpfhkhs7win5pheswrd3tjcup6foc3uqkiz4dq";
    const response = await relayWorker.fetch(
      new Request(`https://relay.test/ws?serverId=${routeId}&role=client&v=2`),
      { RELAY: { idFromName, get } } as unknown as RelayEnvArg,
    );

    expect(response.status).toBe(200);
    expect(idFromName).toHaveBeenCalledWith(`relay-v2:${routeId}`);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("uses binary TP1 control frames for turbopaseo server-control sockets and JSON for legacy ones", () => {
    const tpControl = createMockSocket({
      version: "2",
      role: "server",
      connectionId: null,
      serverId: "srv_test",
      turbopaseo: true,
      createdAt: Date.now(),
    });
    const legacyControl = createMockSocket({
      version: "2",
      role: "server",
      connectionId: null,
      serverId: "srv_test",
      createdAt: Date.now(),
    });
    const { state, setTagSockets } = createMockState();
    setTagSockets("server-control", [tpControl, legacyControl]);
    const relay = new RelayDurableObject(state as unknown as DurableObjectStateArg);

    // Binary TP1 ping (0x54, 0x04) on turbopaseo control socket -> binary TP1 pong (0x54, 0x05, ...)
    const pingBuf = new Uint8Array([0x54, 0x04]).buffer;
    relay.webSocketMessage(tpControl as unknown as WebSocket, pingBuf);
    expect(tpControl.send).toHaveBeenCalledTimes(1);
    const tpPong = tpControl.send.mock.calls[0]?.[0];
    expect(tpPong instanceof ArrayBuffer || tpPong instanceof Uint8Array).toBe(true);
    const tpPongBytes =
      tpPong instanceof ArrayBuffer ? new Uint8Array(tpPong) : (tpPong as Uint8Array);
    expect(tpPongBytes[0]).toBe(0x54);
    expect(tpPongBytes[1]).toBe(0x05);

    // Legacy JSON ping on legacy control socket -> legacy JSON pong
    relay.webSocketMessage(legacyControl as unknown as WebSocket, JSON.stringify({ type: "ping" }));
    expect(legacyControl.send).toHaveBeenCalledTimes(1);
    const legacyPong = legacyControl.send.mock.calls[0]?.[0];
    expect(typeof legacyPong).toBe("string");
    expect(JSON.parse(legacyPong as string)).toMatchObject({ type: "pong" });
  });
});
