import dgram from "node:dgram";
import { once } from "node:events";
import { createServer } from "node:net";
import { Writable } from "node:stream";
import pino from "pino";
import { afterEach, describe, expect, onTestFinished, test, vi } from "vitest";
import { WebSocket } from "ws";
import type { SessionInboundMessage, SessionOutboundMessage } from "@getpaseo/protocol/messages";
import { resolveConfigFromPersisted } from "../config.js";
import { PersistedConfigSchema } from "../persisted-config.js";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";
import { DEFAULT_LAN_DISCOVERY_GROUP } from "./index.js";
import { FakeUdpSocket } from "./test-utils/fake-udp-socket.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function reserveClosedPort(): Promise<number> {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No TCP port");
  server.close();
  await once(server, "close");
  return address.port;
}

type RawMessage = SessionOutboundMessage & { payload?: Record<string, unknown> };

async function openSession(port: number) {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  const received: RawMessage[] = [];
  const waiting = new Set<() => void>();
  socket.on("message", (data) => {
    const frame = JSON.parse(String(data)) as { type: string; message?: RawMessage };
    if (frame.type === "session" && frame.message) received.push(frame.message);
    for (const check of waiting) check();
  });
  onTestFinished(() => socket.terminate());
  await once(socket, "open");

  const next = (matches: (message: RawMessage) => boolean): Promise<RawMessage> =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        waiting.delete(check);
        reject(new Error(`No matching message in ${received.map((m) => m.type).join(", ")}`));
      }, 5000);
      function check() {
        const found = received.find(matches);
        if (!found) return;
        clearTimeout(timer);
        waiting.delete(check);
        resolve(found);
      }
      waiting.add(check);
      check();
    });

  socket.send(
    JSON.stringify({ type: "hello", clientId: "lan-test", clientType: "cli", protocolVersion: 1 }),
  );
  const info = await next(
    (message) => message.type === "status" && message.payload?.status === "server_info",
  );
  return {
    features: (info.payload?.features ?? {}) as Record<string, unknown>,
    next,
    request(message: SessionInboundMessage & { requestId: string }): Promise<RawMessage> {
      socket.send(JSON.stringify({ type: "session", message }));
      return next(({ payload }) => payload?.requestId === message.requestId);
    },
  };
}

async function startDaemon(input: { saved?: boolean; override?: string; logger?: pino.Logger }) {
  const pairingPort = await reserveClosedPort();
  vi.stubEnv("PASEO_LAN_PAIRING_PORT", String(pairingPort));
  const udp: FakeUdpSocket[] = [];
  vi.spyOn(dgram, "createSocket").mockImplementation(() => {
    const socket = new FakeUdpSocket();
    udp.push(socket);
    return socket as unknown as dgram.Socket;
  });
  const { lanPairingEnabled } = resolveConfigFromPersisted(
    "/tmp/paseo-lan-pairing",
    PersistedConfigSchema.parse({
      version: 1,
      daemon: input.saved === undefined ? {} : { lanPairing: { enabled: input.saved } },
    }),
    { env: { PASEO_LAN_DISCOVERY: input.override } },
  );
  const daemon = await createTestPaseoDaemon({ lanPairingEnabled, logger: input.logger });
  onTestFinished(() => daemon.close());
  return { pairingPort, udp, session: await openSession(daemon.port) };
}

function postInitiate(pairingPort: number): Promise<Response> {
  return fetch(`http://127.0.0.1:${pairingPort}/lan-pair/v1/initiate`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      initiatorDiscoveryId: "a".repeat(32),
      initiatorKeyFingerprint: "b".repeat(16),
      initiatorLabel: "Laptop",
    }),
  });
}

describe("daemon LAN pairing", () => {
  test.each([
    { name: "by default" },
    { name: "with PASEO_LAN_DISCOVERY=1 over a saved false", saved: false, override: "1" },
  ])("listens, announces and advertises $name", async ({ saved, override }) => {
    const { pairingPort, udp, session } = await startDaemon({ saved, override });

    expect((await postInitiate(pairingPort)).status).toBe(200);
    expect(udp).toHaveLength(1);
    expect(udp[0].groups).toContain(DEFAULT_LAN_DISCOVERY_GROUP);
    expect(udp[0].sent).toContainEqual(expect.objectContaining({ type: "announce", pairingPort }));
    expect(session.features.lanPairing).toBe(true);
    expect(
      await session.request({ type: "lan.discovery.list.request", requestId: "list" }),
    ).toMatchObject({ type: "lan.discovery.list.response", payload: { pairingPort } });
  });

  test.each([
    { name: "a saved false", saved: false },
    { name: "PASEO_LAN_DISCOVERY=0 over a saved true", saved: true, override: "0" },
  ])("opens nothing and answers requests with an error under $name", async (input) => {
    const { pairingPort, udp, session } = await startDaemon(input);

    await expect(postInitiate(pairingPort)).rejects.toThrow();
    expect(udp).toHaveLength(0);
    expect(session.features).not.toHaveProperty("lanPairing");
    const requests = [
      { type: "lan.discovery.list.request", requestId: "list", observe: true },
      { type: "lan.pairing.pending.list.request", requestId: "pending" },
      { type: "lan.pairing.start.request", requestId: "start", discoveryId: "a".repeat(32) },
      { type: "lan.pairing.submit_pin.request", requestId: "pin", pairingId: "p", pin: "123456" },
      { type: "lan.pairing.cancel.request", requestId: "cancel", pairingId: "p" },
    ] satisfies Array<SessionInboundMessage & { requestId: string }>;
    for (const request of requests) {
      expect(await session.request(request)).toMatchObject({
        type: "rpc_error",
        payload: { requestType: request.type, code: "lan_pairing_disabled" },
      });
    }
  });

  test("never logs the PIN of an incoming request", async () => {
    let log = "";
    const logger = pino(
      { level: "trace" },
      new Writable({
        write(chunk, _encoding, done) {
          log += String(chunk);
          done();
        },
      }),
    );
    const { pairingPort, session } = await startDaemon({ logger });
    await session.request({
      type: "lan.pairing.pending.list.request",
      requestId: "observe",
      observe: true,
    });

    expect((await postInitiate(pairingPort)).status).toBe(200);
    const incoming = await session.next((message) => message.type === "lan.pairing.incoming");
    if (incoming.type !== "lan.pairing.incoming") throw new Error("Expected a pairing request");
    const digits = incoming.payload.request.pin.replace(/\s/g, "");
    expect(digits).toMatch(/^\d{6}$/);

    expect(log).toContain("lan_pairing_requested");
    expect(log).not.toMatch(
      new RegExp(`(?<!\\d)${digits.slice(0, 3)}\\s?${digits.slice(3)}(?!\\d)`),
    );
  });
});
