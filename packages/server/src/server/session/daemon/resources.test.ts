import { describe, expect, it } from "vitest";
import {
  collectHostResourcesSnapshot,
  parseListeningTcpText,
  parseNetDevText,
  parsePsiText,
} from "./resources.js";

describe("daemon host resources collector", () => {
  it("parses PSI, /proc/net/dev, and listening TCP sockets", () => {
    const psi = parsePsiText(
      "some avg10=1.25 avg60=0.50 avg300=0.10 total=12345\nfull avg10=0.20 avg60=0.05 avg300=0.00 total=999\n",
    );
    expect(psi).toEqual({
      someAvg10: 1.25,
      someAvg60: 0.5,
      someAvg300: 0.1,
      fullAvg10: 0.2,
      fullAvg60: 0.05,
      fullAvg300: 0,
    });

    const net = parseNetDevText(
      [
        "Inter-|   Receive |  Transmit",
        " face |bytes packets errs drop fifo frame compressed multicast|bytes packets errs drop fifo colls carrier compressed",
        "    lo: 1000 10 0 0 0 0 0 0 1000 10 0 0 0 0 0 0",
        "  eth0: 50000 100 0 0 0 0 0 0 25000 50 0 0 0 0 0 0",
      ].join("\n"),
    );
    expect(net.has("lo")).toBe(false);
    expect(net.get("eth0")).toEqual({ rx: 50000, tx: 25000 });

    const tcp = parseListeningTcpText(
      [
        "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
        "   0: 0100007F:1A6F 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 987654 1 0000 100 0 0 10 0",
        "   1: 0100007F:0BB8 0100007F:C000 01 00000000:00000000 00:00000000 00000000  1000        0 111111 1 0000 100 0 0 10 0",
      ].join("\n"),
    );
    expect(tcp.get(987654)).toBe(0x1a6f);
    expect(tcp.has(111111)).toBe(false);
  });

  it("collects a live on-demand snapshot with host cores, memory, and mounts", async () => {
    const snap = await collectHostResourcesSnapshot(true);
    expect(snap.cores).toBeGreaterThan(0);
    expect(snap.totalMemory).toBeGreaterThan(0);
    expect(snap.hostname.length).toBeGreaterThan(0);
    expect(snap.processes.length).toBeGreaterThan(0);
  });
});
