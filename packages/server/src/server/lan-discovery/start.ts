import type { ConnectedHosts } from "../connected-hosts/index.js";
import { LanDiscoveryService, type LanDiscoveryOptions } from "./discovery.js";
import {
  computeDiscoveryId,
  computeShortKeyFingerprint,
  DEFAULT_LAN_DISCOVERY_GROUP,
  DEFAULT_LAN_DISCOVERY_PORT,
  DEFAULT_LAN_PAIRING_PORT,
} from "./network.js";
import { LanPairingService, type LanPairingServiceOptions } from "./pairing-service.js";
import type { LanSessionRuntime } from "./session.js";

type LanPairingStartOptions = Pick<LanDiscoveryOptions, "getMachineKind" | "version"> &
  Pick<
    LanPairingServiceOptions,
    | "paseoHome"
    | "serverId"
    | "daemonKeyPair"
    | "daemonPublicKeyB64"
    | "getLabel"
    | "accessService"
    | "appBaseUrl"
    | "attachLanSocket"
    | "logger"
  > & {
    connectedHosts: ConnectedHosts;
    relayControl: NonNullable<LanPairingServiceOptions["relayControl"]>;
    env: NodeJS.ProcessEnv;
  };

function readPort(value: string | undefined, minimum: number, fallback: number): number {
  const port = Number(value);
  return value?.trim() && Number.isInteger(port) && port >= minimum && port <= 65535
    ? port
    : fallback;
}

/** Opens the pairing listener, then announces its port. Null when no port could be bound. */
export async function startLanPairing(
  options: LanPairingStartOptions,
): Promise<LanSessionRuntime | null> {
  const { env, getMachineKind, version, ...pairingOptions } = options;
  const { serverId, daemonPublicKeyB64, getLabel, relayControl, connectedHosts, logger } = options;
  let pairing: LanPairingService | null = null;
  const discovery = new LanDiscoveryService({
    discoveryId: computeDiscoveryId(serverId, daemonPublicKeyB64),
    keyFingerprint: computeShortKeyFingerprint(daemonPublicKeyB64),
    getLabel,
    getMachineKind,
    version,
    getPairingPort: () => pairing?.getPairingPort() ?? null,
    getRelayEnabled: () => relayControl.settings().enabled,
    multicastGroup: env.PASEO_LAN_DISCOVERY_GROUP?.trim() || DEFAULT_LAN_DISCOVERY_GROUP,
    port: readPort(env.PASEO_LAN_DISCOVERY_PORT, 1, DEFAULT_LAN_DISCOVERY_PORT),
    logger,
  });
  pairing = new LanPairingService({
    ...pairingOptions,
    discovery,
    preferredPort: readPort(env.PASEO_LAN_PAIRING_PORT, 0, DEFAULT_LAN_PAIRING_PORT),
  });
  if ((await pairing.start()) === null) return null;
  await discovery.start();
  return { discovery, pairing, connectedHosts };
}
