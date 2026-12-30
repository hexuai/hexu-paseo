export { LanDiscoveryService, type LanDiscoveryOptions } from "./discovery.js";
export {
  LanPairingError,
  LanPairingService,
  type LanPairingObserverEvent,
  type LanPairingServiceOptions,
} from "./pairing-service.js";
export { LanPairingSession, type LanSessionRuntime } from "./session.js";
export { startLanPairing } from "./start.js";
export {
  computeDiscoveryId,
  computeShortKeyFingerprint,
  DEFAULT_LAN_DISCOVERY_GROUP,
  DEFAULT_LAN_DISCOVERY_PORT,
  DEFAULT_LAN_PAIRING_PORT,
  isAllowedLanAddress,
  isLoopbackAddress,
  normalizeRemoteAddress,
  pickReachableLanAddress,
  sanitizeLanLabel,
} from "./network.js";
export {
  completeSpake2ResponderExchange,
  computeSpake2InitiatorExchange,
  createSpake2ResponderState,
  decryptPairingPayload,
  encryptPairingPayload,
  normalizePin,
  timingSafeHexEqual,
  type EncryptedEnvelope,
  type Spake2Context,
  type Spake2DerivedKeys,
  type Spake2InitiatorExchange,
  type Spake2ResponderState,
} from "./pake.js";
