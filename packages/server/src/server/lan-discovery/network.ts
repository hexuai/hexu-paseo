import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { networkInterfaces } from "node:os";

export const DEFAULT_LAN_DISCOVERY_GROUP = "239.255.77.67";
export const DEFAULT_LAN_DISCOVERY_PORT = 46767;
export const DEFAULT_LAN_PAIRING_PORT = 46768;

export function normalizeRemoteAddress(raw: string | undefined | null): string {
  if (!raw) return "";
  let addr = raw.trim();
  if (addr.startsWith("::ffff:")) {
    addr = addr.slice(7);
  }
  const zoneIdx = addr.indexOf("%");
  if (zoneIdx !== -1) {
    addr = addr.slice(0, zoneIdx);
  }
  return addr;
}

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const nums = parts.map((part) => (/^\d{1,3}$/.test(part) ? Number(part) : -1));
  if (nums.some((n) => n < 0 || n > 255)) return null;
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

function ipv4ToUint32(octets: [number, number, number, number]): number {
  return ((octets[0] << 24) | (octets[1] << 16) | (octets[2] << 8) | octets[3]) >>> 0;
}

export function isLoopbackAddress(raw: string | undefined | null): boolean {
  const addr = normalizeRemoteAddress(raw);
  if (!addr) return false;
  if (addr === "::1") return true;
  const octets = parseIpv4Octets(addr);
  return octets !== null && octets[0] === 127;
}

/**
 * Accepts RFC 1918 private LAN, IPv4/IPv6 link-local, CGNAT/Tailscale (100.64.0.0/10),
 * IPv6 ULA (fc00::/7), and optionally loopback. Rejects public, multicast, unspecified,
 * and broadcast addresses.
 */
export function isAllowedLanAddress(
  raw: string | undefined | null,
  options?: { allowLoopback?: boolean },
): boolean {
  const addr = normalizeRemoteAddress(raw);
  if (!addr) return false;
  const allowLoopback = options?.allowLoopback ?? true;

  const family = isIP(addr);
  if (family === 4) {
    const octets = parseIpv4Octets(addr);
    if (!octets) return false;
    const [a, b, , d] = octets;
    if (a === 0 || a >= 224) return false; // unspecified, multicast, reserved, broadcast
    if (a === 127) return allowLoopback;
    if (a === 10) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 169 && b === 254) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (d === 255) return false;
    return false;
  }

  if (family === 6) {
    const lower = addr.toLowerCase();
    if (lower === "::1") return allowLoopback;
    if (lower === "::" || lower.startsWith("ff")) return false;
    if (
      lower.startsWith("fe8") ||
      lower.startsWith("fe9") ||
      lower.startsWith("fea") ||
      lower.startsWith("feb")
    ) {
      return true;
    }
    if (lower.startsWith("fc") || lower.startsWith("fd")) return true;
    return false;
  }

  return false;
}

/** Whether a saved connection is the encrypted direct URL that LAN pairing produces. */
export function isPairedLanConnection(connection: string): boolean {
  if (!URL.canParse(connection)) return false;
  const url = new URL(connection);
  return (
    url.protocol === "relay:" &&
    url.searchParams.get("security") === "protected" &&
    isAllowedLanAddress(url.hostname.replace(/^\[|\]$/g, ""))
  );
}

export interface LocalLanInterface {
  name: string;
  address: string;
  netmask: string;
  internal: boolean;
}

export function listLocalIPv4Interfaces(readInterfaces = networkInterfaces): LocalLanInterface[] {
  const result: LocalLanInterface[] = [];
  const ifaces = readInterfaces();
  for (const [name, entries] of Object.entries(ifaces)) {
    if (!entries) continue;
    for (const entry of entries) {
      if (entry.family !== "IPv4") continue;
      if (!isAllowedLanAddress(entry.address, { allowLoopback: true })) continue;
      result.push({
        name,
        address: entry.address,
        netmask: entry.netmask,
        internal: entry.internal,
      });
    }
  }
  return result;
}

/** Picks the local IPv4 address sharing a subnet with `peerAddress`, falling back to any LAN IPv4. */
export function pickReachableLanAddress(
  peerAddress: string,
  readInterfaces = networkInterfaces,
): string | null {
  const normalizedPeer = normalizeRemoteAddress(peerAddress);
  if (isLoopbackAddress(normalizedPeer)) {
    return "127.0.0.1";
  }
  const ifaces = listLocalIPv4Interfaces(readInterfaces).filter((entry) => !entry.internal);
  const peerOctets = parseIpv4Octets(normalizedPeer);
  if (peerOctets) {
    const peerNum = ipv4ToUint32(peerOctets);
    for (const iface of ifaces) {
      const localOctets = parseIpv4Octets(iface.address);
      const maskOctets = parseIpv4Octets(iface.netmask);
      if (!localOctets || !maskOctets) continue;
      const mask = ipv4ToUint32(maskOctets);
      if ((ipv4ToUint32(localOctets) & mask) >>> 0 === (peerNum & mask) >>> 0) {
        return iface.address;
      }
    }
  }
  return ifaces[0]?.address ?? null;
}

export function sanitizeLanLabel(
  raw: string | undefined | null,
  fallback = "Paseo Daemon",
): string {
  if (typeof raw !== "string") return fallback;
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 64);
  return cleaned.length > 0 ? cleaned : fallback;
}

export function computeDiscoveryId(serverId: string, daemonPublicKeyB64: string): string {
  return createHash("sha256")
    .update(`paseo-lan-v1:${serverId}:${daemonPublicKeyB64}`)
    .digest("hex")
    .slice(0, 32);
}

export function computeShortKeyFingerprint(daemonPublicKeyB64: string): string {
  return createHash("sha256").update(daemonPublicKeyB64).digest("hex").slice(0, 16);
}
