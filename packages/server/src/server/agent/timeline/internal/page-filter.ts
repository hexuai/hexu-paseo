import type { TimelineSearchPage } from "../../timeline-projection.js";
import { normalizeSearchText, stripSearchCarriageReturns } from "./search-text.js";

const ALPHABET = 36;
const ROLE_BYTES = 2048;

export type SearchPageFilter = (bits: Uint8Array) => boolean;
const HASH_MASK = ROLE_BYTES * 8 - 1;
const TRIGRAM_PREFIX_SPACE = ALPHABET ** 2;
const TRIGRAM_SPACE = ALPHABET ** 3;
const FIVEGRAM_PREFIX_SPACE = ALPHABET ** 4;

// ASCII lookup table (0..127):
// 0..35 -> alphanumeric digit value (A-Z folded to a-z, 0-9 -> 26..35)
// -1    -> separator
// -2    -> carriage return (\r), skipped without breaking grams
const ASCII_CHAR_MAP = new Int8Array(128).fill(-1);
for (let c = 48; c <= 57; c++) ASCII_CHAR_MAP[c] = c - 22;
for (let c = 65; c <= 90; c++) ASCII_CHAR_MAP[c] = c - 65;
for (let c = 97; c <= 122; c++) ASCII_CHAR_MAP[c] = c - 97;
ASCII_CHAR_MAP[13] = -2;

function grams(text: string, width: 3 | 5, visit: (gram: number) => void): void {
  const prefixSpace = width === 5 ? FIVEGRAM_PREFIX_SPACE : TRIGRAM_PREFIX_SPACE;
  const salt = width === 5 ? TRIGRAM_SPACE : 0;
  let rolling = 0;
  let length = 0;
  for (let index = 0; index < text.length; index++) {
    const char = text.charCodeAt(index);
    let value = -1;
    if (char >= 97 && char <= 122) value = char - 97;
    else if (char >= 48 && char <= 57) value = char - 22;
    if (value < 0) {
      rolling = 0;
      length = 0;
      continue;
    }
    rolling = (rolling % prefixSpace) * ALPHABET + value;
    if (++length >= width) visit(rolling + salt);
  }
}

function hashBits(gram: number, visit: (bit: number) => void): void {
  const hash = Math.imul(gram ^ (gram >>> 16), 0x45d9f3b);
  visit((hash ^ (hash >>> 16)) & HASH_MASK);
  visit((Math.imul(hash ^ (hash >>> 11), 0x27d4eb2d) >>> 12) & HASH_MASK);
}

function markPageGrams(raw: string, bits: Uint8Array, offset: number): void {
  // Normalize before indexing so late entities and Unicode never restart the scan.
  const text = /[&\u0080-\uffff]/.test(raw)
    ? normalizeSearchText(stripSearchCarriageReturns(raw))
    : raw;
  let p0 = 0;
  let p1 = 0;
  let p2 = 0;
  let p3 = 0;
  let length = 0;
  for (let index = 0; index < text.length; index++) {
    const char = text.charCodeAt(index);
    const value = char < 128 ? ASCII_CHAR_MAP[char]! : -1;
    if (value < 0) {
      if (value === -2) continue;
      length = 0;
      continue;
    }
    // Build both base-36 grams from the last four digits. The length checks below
    // ignore stale digits until the new word has enough characters.
    const r3 = p1 * TRIGRAM_PREFIX_SPACE + p0 * ALPHABET + value;
    const r5 = p3 * FIVEGRAM_PREFIX_SPACE + p2 * TRIGRAM_SPACE + r3;
    p3 = p2;
    p2 = p1;
    p1 = p0;
    p0 = value;
    length += 1;
    if (length >= 3) {
      const h3 = Math.imul(r3 ^ (r3 >>> 16), 0x45d9f3b);
      const b3a = (h3 ^ (h3 >>> 16)) & HASH_MASK;
      bits[offset + (b3a >> 3)]! |= 1 << (b3a & 7);
      const b3b = (Math.imul(h3 ^ (h3 >>> 11), 0x27d4eb2d) >>> 12) & HASH_MASK;
      bits[offset + (b3b >> 3)]! |= 1 << (b3b & 7);
      if (length >= 5) {
        const gram5 = r5 + TRIGRAM_SPACE;
        const h5 = Math.imul(gram5 ^ (gram5 >>> 16), 0x45d9f3b);
        const b5a = (h5 ^ (h5 >>> 16)) & HASH_MASK;
        bits[offset + (b5a >> 3)]! |= 1 << (b5a & 7);
        const b5b = (Math.imul(h5 ^ (h5 >>> 11), 0x27d4eb2d) >>> 12) & HASH_MASK;
        bits[offset + (b5b >> 3)]! |= 1 << (b5b & 7);
      }
    }
  }
}

/** The bits describe a superset of the terms present in each message role. */
export function buildSearchPageFilter(rows: TimelineSearchPage["rows"]): Uint8Array {
  const bits = new Uint8Array(ROLE_BYTES * 2);
  for (const { item } of rows) {
    const offset = item.type === "assistant_message" ? ROLE_BYTES : 0;
    markPageGrams(item.text, bits, offset);
  }
  return bits;
}

/** Return undefined when the query needs the regular scan. A true result still needs verification. */
export function compileSearchPageFilter(query: string): SearchPageFilter | undefined {
  const terms = query.trim().toLowerCase().split(/\s+/);
  if (terms.some((term) => !/^[a-z0-9]{3,}$/.test(term))) return;
  const required = new Set<number>();
  for (const term of terms) {
    grams(term, term.length >= 5 ? 5 : 3, (gram) => hashBits(gram, (bit) => required.add(bit)));
  }
  const queryBits = [...required];
  return (bits) => {
    if (bits.length !== ROLE_BYTES * 2) return true;
    const matches = (offset: number) =>
      queryBits.every((bit) => (bits[offset + (bit >> 3)]! & (1 << (bit & 7))) !== 0);
    return matches(0) || matches(ROLE_BYTES);
  };
}
