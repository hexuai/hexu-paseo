import { once } from "node:events";
import dgram from "node:dgram";
import { afterEach, expect, onTestFinished, test, vi } from "vitest";
import { LanDiscoveryService, type LanDiscoveryOptions } from "./index.js";
import { FakeUdpSocket } from "./test-utils/fake-udp-socket.js";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function loopback(address: string) {
  return { name: "lo", address, netmask: "255.0.0.0", internal: true };
}

function createService(id: string, options: Partial<LanDiscoveryOptions> = {}) {
  const service = new LanDiscoveryService({
    discoveryId: id.repeat(32),
    keyFingerprint: id.repeat(16),
    getLabel: () => id,
    getMachineKind: () => null,
    version: "1.0.0",
    getPairingPort: () => 1234,
    getRelayEnabled: () => false,
    listInterfaces: () => [loopback("127.0.0.1")],
    ...options,
  });
  onTestFinished(() => service.stop());
  return service;
}

test("daemons that lose each other's first packets meet one second later", async () => {
  vi.useFakeTimers();
  let dropping = true;
  const sockets: FakeUdpSocket[] = [];
  vi.spyOn(dgram, "createSocket").mockImplementation(() => {
    const socket = new FakeUdpSocket((data, from) => {
      if (dropping) return;
      for (const other of sockets) {
        if (other !== from) other.emit("message", data, { address: "127.0.0.1" });
      }
    });
    sockets.push(socket);
    return socket as unknown as dgram.Socket;
  });
  const a = createService("a");
  const b = createService("b");
  await a.start();
  await b.start();
  dropping = false;

  await vi.advanceTimersByTimeAsync(999);
  expect(a.listPeers()).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  expect(a.listPeers().map((peer) => peer.label)).toEqual(["b"]);
  expect(b.listPeers().map((peer) => peer.label)).toEqual(["a"]);
});

// Only Linux gives every 127.0.0.0/8 address to the loopback interface.
test.runIf(process.platform === "linux")(
  "announces through every interface and says bye on stop",
  async () => {
    const group = "239.255.77.68";
    const receiver = dgram.createSocket({ type: "udp4", reuseAddr: true });
    onTestFinished(() => void receiver.close());
    receiver.bind(0);
    await once(receiver, "listening");
    receiver.addMembership(group, "127.0.0.1");
    const addresses = ["127.0.0.1", "127.0.0.2", "127.0.0.3"];
    const pending = new Set(
      addresses.flatMap((address) => [`announce ${address}`, `bye ${address}`]),
    );
    const complete = new Promise<void>((resolve) => {
      receiver.on("message", (data, { address }) => {
        const { type } = JSON.parse(data.toString("utf8")) as { type: string };
        pending.delete(`${type} ${address}`);
        if (pending.size === 0) resolve();
      });
    });

    const service = createService("a", {
      multicastGroup: group,
      port: receiver.address().port,
      listInterfaces: () => addresses.map(loopback),
    });
    await service.start();
    await service.stop();

    await Promise.race([complete, new Promise((resolve) => setTimeout(resolve, 3000))]);
    expect([...pending]).toEqual([]);
  },
);
