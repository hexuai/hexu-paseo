import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
  scryptSync,
  timingSafeEqual,
} from "node:crypto";
import { ed25519 } from "@noble/curves/ed25519.js";

/**
 * RFC 9382 Section 4 nothing-up-my-sleeve prime-order generators for edwards25519.
 */
const SPAKE2_M = ed25519.Point.fromHex(
  "d048032c6ea0b6d697ddc2e86bda85a33adac920f1bf18e1b0c6d166a5cecdaf",
);
const SPAKE2_N = ed25519.Point.fromHex(
  "d3bfb518f44f3430f29d0c92af503865a1ed3281dc69b35dd868ba85f886c4ab",
);
const ORDER = ed25519.Point.Fn.ORDER;
const COFACTOR = 8n;
const TRANSCRIPT_DOMAIN = Buffer.from("paseo-lan-spake2-v1", "utf8");

export interface Spake2Context {
  pairingId: string;
  initiatorDiscoveryId: string;
  responderDiscoveryId: string;
  saltB64: string;
}

export interface Spake2ResponderState {
  readonly y: bigint;
  readonly w: bigint;
  readonly wBytes: Buffer;
  readonly pBHex: string;
}

export interface Spake2DerivedKeys {
  readonly prk: Buffer;
  readonly confirmAHex: string;
  readonly confirmBHex: string;
  readonly keyAtoB: Buffer;
  readonly keyBtoA: Buffer;
}

export interface Spake2InitiatorExchange extends Spake2DerivedKeys {
  readonly pAHex: string;
}

export interface EncryptedEnvelope {
  ivB64: string;
  ciphertextB64: string;
  tagB64: string;
}

export function normalizePin(pin: string): string | null {
  const digits = pin.replace(/[\s-]+/g, "");
  if (!/^\d{6,12}$/.test(digits)) return null;
  return digits;
}

function bytesToScalarModOrder(bytes: Uint8Array): bigint {
  let value = 0n;
  for (let i = bytes.length - 1; i >= 0; i -= 1) {
    value = (value << 8n) | BigInt(bytes[i]!);
  }
  const reduced = value % (ORDER - 1n);
  return reduced + 1n;
}

function randomScalar(): bigint {
  return bytesToScalarModOrder(randomBytes(48));
}

function derivePasswordScalar(pin: string, context: Spake2Context): { w: bigint; wBytes: Buffer } {
  const normalized = normalizePin(pin);
  if (!normalized) {
    throw new Error("Pairing PIN must contain 6 to 12 digits");
  }
  const domainSalt = createHash("sha256")
    .update(
      `${context.saltB64}\0${context.pairingId}\0${context.initiatorDiscoveryId}\0${context.responderDiscoveryId}`,
    )
    .digest();
  const derived = scryptSync(normalized, domainSalt, 32, { N: 16384, r: 8, p: 1 });
  const w = bytesToScalarModOrder(derived);
  return { w, wBytes: Buffer.from(derived) };
}

function parseValidPoint(hex: string): typeof ed25519.Point.BASE | null {
  if (typeof hex !== "string" || !/^[0-9a-f]{64}$/i.test(hex)) return null;
  try {
    const point = ed25519.Point.fromHex(hex);
    if (point.equals(ed25519.Point.ZERO)) return null;
    if (point.multiply(COFACTOR).equals(ed25519.Point.ZERO)) return null;
    return point;
  } catch {
    return null;
  }
}

function appendLengthPrefixed(chunks: Buffer[], data: Uint8Array | string): void {
  const buf = typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data);
  const len = Buffer.alloc(4);
  len.writeUInt32BE(buf.length, 0);
  chunks.push(len, buf);
}

function deriveSessionKeys(
  context: Spake2Context,
  pABytes: Uint8Array,
  pBBytes: Uint8Array,
  kBytes: Uint8Array,
  wBytes: Buffer,
): Spake2DerivedKeys {
  const chunks: Buffer[] = [];
  appendLengthPrefixed(chunks, TRANSCRIPT_DOMAIN);
  appendLengthPrefixed(chunks, context.pairingId);
  appendLengthPrefixed(chunks, context.initiatorDiscoveryId);
  appendLengthPrefixed(chunks, context.responderDiscoveryId);
  appendLengthPrefixed(chunks, context.saltB64);
  appendLengthPrefixed(chunks, pABytes);
  appendLengthPrefixed(chunks, pBBytes);
  appendLengthPrefixed(chunks, kBytes);
  appendLengthPrefixed(chunks, wBytes);

  const prk = createHash("sha256").update(Buffer.concat(chunks)).digest();
  const salt = Buffer.from(context.saltB64, "base64");
  const kcA = Buffer.from(hkdfSync("sha256", prk, salt, "paseo-lan-confirm-a", 32));
  const kcB = Buffer.from(hkdfSync("sha256", prk, salt, "paseo-lan-confirm-b", 32));
  const keyAtoB = Buffer.from(hkdfSync("sha256", prk, salt, "paseo-lan-enc-a2b", 32));
  const keyBtoA = Buffer.from(hkdfSync("sha256", prk, salt, "paseo-lan-enc-b2a", 32));

  const confirmAHex = createHmac("sha256", kcA).update("confirm-a").digest("hex");
  const confirmBHex = createHmac("sha256", kcB).update("confirm-b").digest("hex");

  return { prk, confirmAHex, confirmBHex, keyAtoB, keyBtoA };
}

export function timingSafeHexEqual(a: string, b: string): boolean {
  if (typeof a !== "string" || typeof b !== "string") return false;
  if (a.length !== b.length || a.length === 0 || a.length % 2 !== 0) return false;
  if (!/^[0-9a-f]+$/i.test(a) || !/^[0-9a-f]+$/i.test(b)) return false;
  const bufA = Buffer.from(a, "hex");
  const bufB = Buffer.from(b, "hex");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

/** Responder computes pB = y*G + w*N (leaks zero information about PIN). */
export function createSpake2ResponderState(
  pin: string,
  context: Spake2Context,
): Spake2ResponderState {
  const { w, wBytes } = derivePasswordScalar(pin, context);
  const y = randomScalar();
  const pB = ed25519.Point.BASE.multiply(y).add(SPAKE2_N.multiply(w));
  return {
    y,
    w,
    wBytes,
    pBHex: pB.toHex(),
  };
}

/** Initiator computes pA = x*G + w*M and derives confirmation MACs & AES-GCM keys. */
export function computeSpake2InitiatorExchange(
  pin: string,
  context: Spake2Context,
  pBHex: string,
): Spake2InitiatorExchange {
  const pB = parseValidPoint(pBHex);
  if (!pB) {
    throw new Error("Invalid responder pairing key");
  }
  const { w, wBytes } = derivePasswordScalar(pin, context);
  const x = randomScalar();
  const pA = ed25519.Point.BASE.multiply(x).add(SPAKE2_M.multiply(w));
  const blinded = pB.subtract(SPAKE2_N.multiply(w));
  const K = blinded.multiply(x).multiply(COFACTOR);
  if (K.equals(ed25519.Point.ZERO)) {
    throw new Error("Invalid pairing shared point");
  }
  const keys = deriveSessionKeys(context, pA.toBytes(), pB.toBytes(), K.toBytes(), wBytes);
  return {
    ...keys,
    pAHex: pA.toHex(),
  };
}

/** Responder verifies pA and confirmA in constant time and derives keys. */
export function completeSpake2ResponderExchange(
  state: Spake2ResponderState,
  context: Spake2Context,
  pAHex: string,
  confirmAHex: string,
): ({ ok: true } & Spake2DerivedKeys) | { ok: false } {
  const pA = parseValidPoint(pAHex);
  if (!pA) return { ok: false };
  const pB = ed25519.Point.fromHex(state.pBHex);
  const blinded = pA.subtract(SPAKE2_M.multiply(state.w));
  const K = blinded.multiply(state.y).multiply(COFACTOR);
  if (K.equals(ed25519.Point.ZERO)) return { ok: false };
  const keys = deriveSessionKeys(context, pA.toBytes(), pB.toBytes(), K.toBytes(), state.wBytes);
  if (!timingSafeHexEqual(confirmAHex, keys.confirmAHex)) {
    return { ok: false };
  }
  return { ok: true, ...keys };
}

export function encryptPairingPayload(
  key: Buffer,
  aad: Buffer,
  payload: unknown,
): EncryptedEnvelope {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(aad);
  const plaintext = Buffer.from(JSON.stringify(payload), "utf8");
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    ivB64: iv.toString("base64"),
    ciphertextB64: ciphertext.toString("base64"),
    tagB64: tag.toString("base64"),
  };
}

export function decryptPairingPayload<T = unknown>(
  key: Buffer,
  aad: Buffer,
  envelope: EncryptedEnvelope,
): T {
  const iv = Buffer.from(envelope.ivB64, "base64");
  const ciphertext = Buffer.from(envelope.ciphertextB64, "base64");
  const tag = Buffer.from(envelope.tagB64, "base64");
  if (iv.length !== 12 || tag.length !== 16) {
    throw new Error("Invalid encrypted pairing envelope");
  }
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAAD(aad);
  decipher.setAuthTag(tag);
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return JSON.parse(plaintext.toString("utf8")) as T;
}
