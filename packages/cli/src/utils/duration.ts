import { parseDuration as parseProtocolDuration } from "@getpaseo/protocol/duration";

/**
 * Parse duration string to positive, safe-integer milliseconds.
 * Supports formats like: 5m, 30s, 1h, 2h30m, 1d, 90, etc.
 * If no unit is specified, assumes seconds.
 */
export function parseDuration(input: string): number {
  const totalMs = parseProtocolDuration(input);
  if (!Number.isSafeInteger(totalMs) || totalMs <= 0) {
    throw new Error(`Invalid duration format: ${input}. Use formats like: 5m, 30s, 1h, 2h30m, 1d`);
  }
  return totalMs;
}
