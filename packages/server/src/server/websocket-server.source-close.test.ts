import { expect, test, vi } from "vitest";
import { Session } from "./session.js";
import {
  VoiceAssistantWebSocketServer,
  type WebSocketLike,
} from "./websocket-server.js";
import { SourceTransportClosedError } from "./websocket/source-transport-closed.js";

test("stops queued source writes and detaches once when the socket closes during a write", async () => {
  const warn = vi.fn();
  const detachSocket = vi.fn(async () => {});
  const server = Object.assign(Object.create(VoiceAssistantWebSocketServer.prototype), {
    releasingSockets: new WeakSet(),
    frameSockets: new WeakMap(),
    tp3ShmRings: new WeakMap(),
    turbopaseoCoalescers: new WeakMap(),
    turbopaseoSessions: new WeakMap(),
    applicationSocketLease: { release: vi.fn() },
    sessions: new WeakMap(),
    logger: { warn },
    detachSocket,
  }) as {
    sessions: WeakMap<object, unknown>;
    sendBinaryToClientAndWait(socket: WebSocketLike, frame: Uint8Array): Promise<void>;
    releaseSocket(socket: WebSocketLike, details: object): Promise<void>;
  };
  const session = Object.assign(Object.create(Session.prototype), {
    sessionLogger: { warn },
  }) as { observeSourceSend(send: () => Promise<void>): Promise<void> };
  let completeWrite: ((error?: Error) => void) | undefined;
  const send = vi.fn((_data: unknown, callback?: (error?: Error) => void) => {
    completeWrite = callback;
  });
  const socket: WebSocketLike = {
    readyState: 1,
    send,
    close: vi.fn(),
    on: vi.fn(),
    once: vi.fn(),
  };
  server.sessions.set(socket, {
    session: { delivery: { permitsBinary: () => true } },
  });

  const publish = () =>
    session.observeSourceSend(() => server.sendBinaryToClientAndWait(socket, Uint8Array.of(1)));
  const first = publish();
  const queued = publish();
  expect(send).toHaveBeenCalledTimes(1);
  socket.readyState = 2;
  completeWrite?.(Object.assign(new Error("broken pipe"), { code: "EPIPE" }));

  await expect(first).rejects.toBeInstanceOf(SourceTransportClosedError);
  await expect(queued).rejects.toBeInstanceOf(SourceTransportClosedError);
  await expect(publish()).rejects.toBeInstanceOf(SourceTransportClosedError);
  await server.releaseSocket(socket, {});
  expect(send).toHaveBeenCalledTimes(1);
  expect(detachSocket).toHaveBeenCalledExactlyOnceWith(socket, {});
  expect(warn).not.toHaveBeenCalled();
});
