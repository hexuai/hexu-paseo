import type {
  DaemonPermission,
  LanDiscoveredPeer,
  SessionInboundMessage,
  SessionOutboundMessage,
} from "@getpaseo/protocol/messages";
import type { ConnectedHosts } from "../connected-hosts/index.js";
import type { SessionDelivery } from "../session/owned-subscriptions/index.js";
import type { LanDiscoveryService } from "./discovery.js";
import { LanPairingError, type LanPairingService } from "./pairing-service.js";

export interface LanSessionRuntime {
  discovery: LanDiscoveryService;
  pairing: LanPairingService;
  connectedHosts: ConnectedHosts;
}

/** Adapts LAN discovery and PIN pairing to source-owned session delivery. */
export class LanPairingSession {
  constructor(
    private readonly runtime: LanSessionRuntime | null,
    private readonly delivery: SessionDelivery,
    private readonly getSourceId: () => string,
    private readonly getPermissions: () => readonly DaemonPermission[],
    private readonly emit: (message: SessionOutboundMessage) => void,
  ) {}

  public dispatch(message: SessionInboundMessage): Promise<void> | undefined {
    if (!message.type.startsWith("lan.")) return;
    return this.handle(message);
  }

  private async handle(message: SessionInboundMessage): Promise<void> {
    try {
      await this.execute(message);
    } catch (error) {
      if (!("requestId" in message) || !message.requestId) return;
      const code = error instanceof LanPairingError ? error.code : "lan_pairing_error";
      const text = error instanceof Error ? error.message : String(error);
      this.emit({
        type: "rpc_error",
        payload: {
          requestId: message.requestId,
          requestType: message.type,
          code,
          error: text,
        },
      });
    }
  }

  private async listEnrichedPeers(runtime: LanSessionRuntime): Promise<LanDiscoveredPeer[]> {
    const peers = runtime.discovery.listPeers();
    if (peers.length === 0) return peers;
    try {
      const dir = await runtime.connectedHosts.list();
      const byAddressPort = new Map<string, string>();
      for (const host of dir.hosts) {
        // ConnectedHosts targetDescription is e.g. `relay://192.168.1.20:46768/srv_...`
        if (host.serverId) {
          byAddressPort.set(host.targetDescription, host.serverId);
        }
      }
      return peers.map((peer) => {
        const prefix = `relay://${peer.address}:${peer.pairingPort}/`;
        let pairedHostId: string | null = null;
        for (const [desc, sid] of byAddressPort) {
          if (desc.startsWith(prefix)) {
            pairedHostId = sid;
            break;
          }
        }
        return { ...peer, pairedHostId };
      });
    } catch {
      return peers;
    }
  }

  private async execute(message: SessionInboundMessage): Promise<void> {
    const { runtime } = this;
    if (!runtime) {
      throw new LanPairingError(
        "lan_pairing_disabled",
        "LAN pairing is off on this daemon. Check daemon.lanPairing.enabled and PASEO_LAN_DISCOVERY, then restart the daemon.",
      );
    }
    switch (message.type) {
      case "lan.discovery.list.request": {
        if (message.probe) {
          runtime.discovery.probe();
        }
        if (!message.observe) {
          this.emit({
            type: "lan.discovery.list.response",
            payload: {
              requestId: message.requestId,
              peers: await this.listEnrichedPeers(runtime),
              enabled: runtime.discovery.isEnabled(),
              pairingPort: runtime.pairing.getPairingPort(),
              selfFingerprint: runtime.pairing.getKeyFingerprint(),
            },
          });
          return;
        }
        let stop = () => {};
        const owner = this.delivery.begin("lan-discovery", undefined, () => stop());
        try {
          stop = runtime.discovery.observe(() => {
            void this.listEnrichedPeers(runtime)
              .then((peers) =>
                owner.emit({
                  type: "lan.discovery.changed",
                  payload: { subscriptionId: owner.id, peers },
                }),
              )
              .catch(() => owner.release());
          });
          this.emit({
            type: "lan.discovery.list.response",
            payload: {
              requestId: message.requestId,
              subscriptionId: owner.id,
              peers: await this.listEnrichedPeers(runtime),
              enabled: runtime.discovery.isEnabled(),
              pairingPort: runtime.pairing.getPairingPort(),
              selfFingerprint: runtime.pairing.getKeyFingerprint(),
            },
          });
        } catch (error) {
          await owner.release();
          throw error;
        }
        return;
      }

      case "lan.pairing.pending.list.request": {
        if (!message.observe) {
          this.emit({
            type: "lan.pairing.pending.list.response",
            payload: {
              requestId: message.requestId,
              requests: runtime.pairing.listPendingIncoming(),
            },
          });
          return;
        }
        let stop = () => {};
        const owner = this.delivery.begin("lan-pairing", undefined, () => stop());
        try {
          stop = runtime.pairing.observe((event) => {
            if (event.type === "incoming") {
              owner.emit({
                type: "lan.pairing.incoming",
                payload: { subscriptionId: owner.id, request: event.request },
              });
            } else {
              owner.emit({
                type: "lan.pairing.resolved",
                payload: {
                  subscriptionId: owner.id,
                  pairingId: event.pairingId,
                  outcome: event.outcome,
                  peerLabel: event.peerLabel,
                },
              });
            }
          });
          this.emit({
            type: "lan.pairing.pending.list.response",
            payload: {
              requestId: message.requestId,
              subscriptionId: owner.id,
              requests: runtime.pairing.listPendingIncoming(),
            },
          });
        } catch (error) {
          await owner.release();
          throw error;
        }
        return;
      }

      case "lan.pairing.start.request": {
        const started = await runtime.pairing.startPairing({
          discoveryId: message.discoveryId,
          includeRelay: message.includeRelay,
        });
        this.emit({
          type: "lan.pairing.start.response",
          payload: {
            requestId: message.requestId,
            ...started,
          },
        });
        return;
      }

      case "lan.pairing.submit_pin.request": {
        const paired = await runtime.pairing.submitPin({
          pairingId: message.pairingId,
          pin: message.pin,
          includeRelay: message.includeRelay,
          clientDevicePublicKeyB64: message.clientDevicePublicKeyB64,
          clientLabel: message.clientLabel,
          actorSourceId: this.getSourceId(),
          actorManageSources: this.getPermissions().includes("access.manage"),
        });
        this.emit({
          type: "lan.pairing.submit_pin.response",
          payload: {
            requestId: message.requestId,
            paired,
          },
        });
        return;
      }

      case "lan.pairing.cancel.request": {
        await runtime.pairing.cancelPairing(message.pairingId);
        this.emit({
          type: "lan.pairing.cancel.response",
          payload: { requestId: message.requestId },
        });
        return;
      }
    }
  }
}
