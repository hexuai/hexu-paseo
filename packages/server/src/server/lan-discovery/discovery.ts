import dgram, { type RemoteInfo, type Socket } from "node:dgram";
import type pino from "pino";
import type { LanDiscoveredPeer } from "@getpaseo/protocol/messages";
import {
  DEFAULT_LAN_DISCOVERY_GROUP,
  DEFAULT_LAN_DISCOVERY_PORT,
  isAllowedLanAddress,
  listLocalIPv4Interfaces,
  normalizeRemoteAddress,
  sanitizeLanLabel,
} from "./network.js";

const BEACON_MAGIC = "paseo-lan-v1";
const MAX_PACKET_BYTES = 1024;
const MAX_TRACKED_PEERS = 64;
const PEER_TTL_MS = 45_000;
const ANNOUNCE_INTERVAL_MS = 12_000;
const SWEEP_INTERVAL_MS = 10_000;
const MIN_QUERY_REPLY_INTERVAL_MS = 2_000;
const MIN_PROBE_INTERVAL_MS = 2_000;

interface LanBeaconPacket {
  magic: typeof BEACON_MAGIC;
  type: "announce" | "query" | "bye";
  discoveryId: string;
  label?: string;
  machineKind?: string | null;
  version?: string | null;
  keyFingerprint?: string;
  pairingPort?: number;
  relayEnabled?: boolean;
  ts?: number;
}

interface TrackedPeer {
  discoveryId: string;
  label: string;
  machineKind: string | null;
  version: string | null;
  keyFingerprint: string;
  address: string;
  pairingPort: number;
  relayEnabled: boolean;
  lastSeenMs: number;
}

export interface LanDiscoveryOptions {
  discoveryId: string;
  keyFingerprint: string;
  getLabel: () => string;
  getMachineKind: () => string | null;
  version: string;
  getPairingPort: () => number | null;
  getRelayEnabled: () => boolean;
  enabled?: boolean;
  multicastGroup?: string;
  port?: number;
  allowLoopback?: boolean;
  logger?: pino.Logger;
}

export class LanDiscoveryService {
  private readonly discoveryId: string;
  private readonly keyFingerprint: string;
  private readonly getLabel: () => string;
  private readonly getMachineKind: () => string | null;
  private readonly version: string;
  private readonly getPairingPort: () => number | null;
  private readonly getRelayEnabled: () => boolean;
  private readonly enabled: boolean;
  private readonly multicastGroup: string;
  private readonly port: number;
  private readonly allowLoopback: boolean;
  private readonly logger?: pino.Logger;

  private socket: Socket | null = null;
  private readonly joinedInterfaces = new Set<string>();
  private readonly peers = new Map<string, TrackedPeer>();
  private readonly listeners = new Set<() => void>();
  private announceTimer: ReturnType<typeof setInterval> | null = null;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;
  private queryReplyTimer: ReturnType<typeof setTimeout> | null = null;
  private lastAnnounceSentMs = 0;
  private lastProbeSentMs = 0;
  private stopped = false;

  constructor(options: LanDiscoveryOptions) {
    this.discoveryId = options.discoveryId;
    this.keyFingerprint = options.keyFingerprint;
    this.getLabel = options.getLabel;
    this.getMachineKind = options.getMachineKind;
    this.version = options.version;
    this.getPairingPort = options.getPairingPort;
    this.getRelayEnabled = options.getRelayEnabled;
    this.enabled = options.enabled ?? true;
    this.multicastGroup = options.multicastGroup ?? DEFAULT_LAN_DISCOVERY_GROUP;
    this.port = options.port ?? DEFAULT_LAN_DISCOVERY_PORT;
    this.allowLoopback = options.allowLoopback ?? true;
    this.logger = options.logger?.child({ module: "lan-discovery" });
  }

  public isEnabled(): boolean {
    return this.enabled && this.socket !== null && !this.stopped;
  }

  public async start(): Promise<void> {
    if (!this.enabled || this.stopped || this.socket) return;
    const sock = dgram.createSocket({ type: "udp4", reuseAddr: true });
    sock.on("error", (err) => {
      this.logger?.debug({ err }, "lan_discovery_socket_error");
    });
    sock.on("message", (msg, rinfo) => {
      this.handlePacket(msg, rinfo);
    });
    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (err: Error) => {
          sock.off("listening", onListening);
          reject(err);
        };
        const onListening = () => {
          sock.off("error", onError);
          resolve();
        };
        sock.once("error", onError);
        sock.once("listening", onListening);
        sock.bind(this.port);
      });
    } catch (err) {
      this.logger?.warn({ err, port: this.port }, "lan_discovery_bind_failed");
      try {
        sock.close();
      } catch {
        // ignore
      }
      return;
    }

    this.socket = sock;
    try {
      sock.setMulticastTTL(1);
      sock.setMulticastLoopback(this.allowLoopback);
    } catch (err) {
      this.logger?.debug({ err }, "lan_discovery_multicast_opts_failed");
    }
    this.joinMulticastInterfaces();
    this.sendAnnounce();
    this.probe();

    this.announceTimer = setInterval(() => {
      this.joinMulticastInterfaces();
      this.sendAnnounce();
    }, ANNOUNCE_INTERVAL_MS);
    this.announceTimer.unref();

    this.sweepTimer = setInterval(() => {
      this.sweepExpired();
    }, SWEEP_INTERVAL_MS);
    this.sweepTimer.unref();
  }

  public async stop(): Promise<void> {
    this.stopped = true;
    if (this.announceTimer) {
      clearInterval(this.announceTimer);
      this.announceTimer = null;
    }
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    if (this.queryReplyTimer) {
      clearTimeout(this.queryReplyTimer);
      this.queryReplyTimer = null;
    }
    const sock = this.socket;
    this.socket = null;
    if (sock) {
      this.sendRaw(sock, {
        magic: BEACON_MAGIC,
        type: "bye",
        discoveryId: this.discoveryId,
        ts: Date.now(),
      });
      await new Promise<void>((resolve) => {
        try {
          sock.close(() => resolve());
        } catch {
          resolve();
        }
      });
    }
    this.joinedInterfaces.clear();
    this.peers.clear();
    this.listeners.clear();
  }

  public observe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  public probe(): void {
    if (!this.socket || this.stopped) return;
    const now = Date.now();
    if (now - this.lastProbeSentMs < MIN_PROBE_INTERVAL_MS) return;
    this.lastProbeSentMs = now;
    this.joinMulticastInterfaces();
    this.sendRaw(this.socket, {
      magic: BEACON_MAGIC,
      type: "query",
      discoveryId: this.discoveryId,
      ts: now,
    });
  }

  public listPeers(): LanDiscoveredPeer[] {
    this.sweepExpired();
    return [...this.peers.values()]
      .sort((a, b) => a.label.localeCompare(b.label) || a.address.localeCompare(b.address))
      .map((peer) => ({
        discoveryId: peer.discoveryId,
        label: peer.label,
        machineKind: peer.machineKind,
        version: peer.version,
        keyFingerprint: peer.keyFingerprint,
        address: peer.address,
        pairingPort: peer.pairingPort,
        relayEnabled: peer.relayEnabled,
        lastSeenAt: new Date(peer.lastSeenMs).toISOString(),
      }));
  }

  public getPeer(discoveryId: string): LanDiscoveredPeer | null {
    this.sweepExpired();
    const peer = this.peers.get(discoveryId);
    if (!peer) return null;
    return {
      discoveryId: peer.discoveryId,
      label: peer.label,
      machineKind: peer.machineKind,
      version: peer.version,
      keyFingerprint: peer.keyFingerprint,
      address: peer.address,
      pairingPort: peer.pairingPort,
      relayEnabled: peer.relayEnabled,
      lastSeenAt: new Date(peer.lastSeenMs).toISOString(),
    };
  }

  public announceNow(): void {
    this.sendAnnounce();
  }

  private joinMulticastInterfaces(): void {
    const sock = this.socket;
    if (!sock) return;
    const candidates = new Set<string>(["0.0.0.0"]);
    for (const iface of listLocalIPv4Interfaces()) {
      if (!iface.internal || this.allowLoopback) {
        candidates.add(iface.address);
      }
    }
    for (const addr of candidates) {
      if (this.joinedInterfaces.has(addr)) continue;
      try {
        if (addr === "0.0.0.0") {
          sock.addMembership(this.multicastGroup);
        } else {
          sock.addMembership(this.multicastGroup, addr);
        }
        this.joinedInterfaces.add(addr);
      } catch {
        // Interface may not support multicast or already joined.
      }
    }
  }

  private sendAnnounce(): void {
    if (!this.socket || this.stopped) return;
    const pairingPort = this.getPairingPort();
    if (!pairingPort || pairingPort < 1 || pairingPort > 65535) return;
    this.lastAnnounceSentMs = Date.now();
    this.sendRaw(this.socket, {
      magic: BEACON_MAGIC,
      type: "announce",
      discoveryId: this.discoveryId,
      label: sanitizeLanLabel(this.getLabel()),
      machineKind: this.getMachineKind(),
      version: this.version.slice(0, 32),
      keyFingerprint: this.keyFingerprint,
      pairingPort,
      relayEnabled: this.getRelayEnabled(),
      ts: this.lastAnnounceSentMs,
    });
  }

  private sendRaw(sock: Socket, packet: LanBeaconPacket): void {
    const buf = Buffer.from(JSON.stringify(packet), "utf8");
    if (buf.length > MAX_PACKET_BYTES) return;
    const targets = listLocalIPv4Interfaces()
      .filter((iface) => !iface.internal || this.allowLoopback)
      .map((iface) => iface.address);
    if (targets.length === 0) {
      try {
        sock.send(buf, 0, buf.length, this.port, this.multicastGroup);
      } catch {
        // Best-effort LAN multicast; network may be offline.
      }
      return;
    }
    for (const addr of targets) {
      try {
        sock.setMulticastInterface(addr);
        sock.send(buf, 0, buf.length, this.port, this.multicastGroup);
      } catch {
        // Interface may not route multicast; continue trying other interfaces.
      }
    }
  }

  private handlePacket(raw: Buffer, rinfo: RemoteInfo): void {
    if (this.stopped || raw.length === 0 || raw.length > MAX_PACKET_BYTES) return;
    const sourceAddress = normalizeRemoteAddress(rinfo.address);
    if (!isAllowedLanAddress(sourceAddress, { allowLoopback: this.allowLoopback })) return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw.toString("utf8"));
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== "object") return;
    const msg = parsed as Record<string, unknown>;
    if (msg.magic !== BEACON_MAGIC) return;

    const discoveryId = typeof msg.discoveryId === "string" ? msg.discoveryId : "";
    if (!/^[0-9a-f]{32}$/.test(discoveryId) || discoveryId === this.discoveryId) return;

    if (msg.type === "query") {
      this.scheduleQueryReply();
      return;
    }

    if (msg.type === "bye") {
      if (this.peers.delete(discoveryId)) {
        this.notify();
      }
      return;
    }

    if (msg.type !== "announce") return;
    const keyFingerprint = typeof msg.keyFingerprint === "string" ? msg.keyFingerprint : "";
    if (!/^[0-9a-f]{16}$/.test(keyFingerprint)) return;
    const pairingPort =
      typeof msg.pairingPort === "number" &&
      Number.isInteger(msg.pairingPort) &&
      msg.pairingPort >= 1 &&
      msg.pairingPort <= 65535
        ? msg.pairingPort
        : null;
    if (pairingPort === null) return;

    const label = sanitizeLanLabel(typeof msg.label === "string" ? msg.label : null);
    const machineKind =
      typeof msg.machineKind === "string" && msg.machineKind.length <= 32
        ? sanitizeLanLabel(msg.machineKind, "") || null
        : null;
    const version =
      typeof msg.version === "string" && msg.version.length <= 32
        ? sanitizeLanLabel(msg.version, "") || null
        : null;
    const relayEnabled = msg.relayEnabled === true;
    const now = Date.now();

    const existing = this.peers.get(discoveryId);
    const changed =
      !existing ||
      existing.label !== label ||
      existing.machineKind !== machineKind ||
      existing.version !== version ||
      existing.keyFingerprint !== keyFingerprint ||
      existing.address !== sourceAddress ||
      existing.pairingPort !== pairingPort ||
      existing.relayEnabled !== relayEnabled;

    if (!existing && this.peers.size >= MAX_TRACKED_PEERS) {
      let oldestKey: string | null = null;
      let oldestMs = Infinity;
      for (const [id, peer] of this.peers) {
        if (peer.lastSeenMs < oldestMs) {
          oldestMs = peer.lastSeenMs;
          oldestKey = id;
        }
      }
      if (oldestKey) this.peers.delete(oldestKey);
    }

    this.peers.set(discoveryId, {
      discoveryId,
      label,
      machineKind,
      version,
      keyFingerprint,
      address: sourceAddress,
      pairingPort,
      relayEnabled,
      lastSeenMs: now,
    });
    if (changed) {
      this.notify();
    }
  }

  private scheduleQueryReply(): void {
    if (this.stopped || this.queryReplyTimer) return;
    const elapsed = Date.now() - this.lastAnnounceSentMs;
    const waitMs =
      Math.max(50, MIN_QUERY_REPLY_INTERVAL_MS - elapsed) + Math.floor(Math.random() * 150);
    this.queryReplyTimer = setTimeout(() => {
      this.queryReplyTimer = null;
      this.sendAnnounce();
    }, waitMs);
    this.queryReplyTimer.unref();
  }

  private sweepExpired(): void {
    const cutoff = Date.now() - PEER_TTL_MS;
    let removed = false;
    for (const [id, peer] of this.peers) {
      if (peer.lastSeenMs < cutoff) {
        this.peers.delete(id);
        removed = true;
      }
    }
    if (removed) this.notify();
  }

  private notify(): void {
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {
        // ignore observer errors
      }
    }
  }
}
