import { describe, expect, test } from "vitest";
import {
  DEFAULT_NORMALIZATION_MAX_GAIN,
  DEFAULT_NORMALIZATION_TARGET_PEAK,
  DEFAULT_SILENCE_PEAK_THRESHOLD,
  chunkBuffer,
  computePeakGain,
  float32ToPcm16le,
  normalizePcm16lePeakGain,
  parsePcm16MonoWav,
  pcm16lePeakAbs,
  pcm16leToFloat32,
} from "./audio.js";

function makePcm16(samples: number[]): Buffer {
  const int16 = Int16Array.from(samples);
  return Buffer.from(int16.buffer, int16.byteOffset, int16.byteLength);
}

function readPcm16(buffer: Buffer): number[] {
  const int16 = new Int16Array(buffer.buffer, buffer.byteOffset, buffer.byteLength / 2);
  return Array.from(int16);
}

describe("pcm16leToFloat32 gain", () => {
  test("non-finite gain falls back to unity instead of poisoning samples with NaN", () => {
    const pcm = Buffer.from(new Int16Array([16384, -16384]).buffer);
    expect(Array.from(pcm16leToFloat32(pcm, Number.NaN))).toEqual([0.5, -0.5]);
    expect(Array.from(pcm16leToFloat32(pcm, Number.POSITIVE_INFINITY))).toEqual([0.5, -0.5]);
  });
});

describe("chunkBuffer size", () => {
  test("fractional or NaN chunk size returns the whole buffer instead of drifting offsets", () => {
    const buf = Buffer.alloc(5);
    expect(chunkBuffer(buf, 2.5)).toEqual([buf]);
    expect(chunkBuffer(buf, Number.NaN)).toEqual([buf]);
    expect(chunkBuffer(buf, 2).map((c) => c.length)).toEqual([2, 2, 1]);
  });
});

describe("float32ToPcm16le endpoints", () => {
  test("-1 maps to -32768 and non-finite maps to 0", () => {
    const out = float32ToPcm16le(new Float32Array([-1, 1, Number.NaN]));
    expect(Array.from(new Int16Array(out.buffer, out.byteOffset, out.length / 2))).toEqual([
      -32768, 32767, 0,
    ]);
  });
});

describe("parsePcm16MonoWav chunk padding", () => {
  test("odd-sized chunk is skipped with its pad byte so the data chunk is found", () => {
    const fmt = Buffer.alloc(16);
    fmt.writeUInt16LE(1, 0);
    fmt.writeUInt16LE(1, 2);
    fmt.writeUInt32LE(16000, 4);
    fmt.writeUInt16LE(16, 14);
    const junk = Buffer.from([1, 2, 3]); // odd size, one pad byte follows
    const header = Buffer.alloc(12);
    header.write("RIFF", 0, "ascii");
    header.write("WAVE", 8, "ascii");
    const chunk = (id: string, payload: Buffer) => {
      const h = Buffer.alloc(8);
      h.write(id, 0, "ascii");
      h.writeUInt32LE(payload.length, 4);
      return Buffer.concat([h, payload, payload.length % 2 ? Buffer.from([0]) : Buffer.alloc(0)]);
    };
    const wav = Buffer.concat([
      header,
      chunk("fmt ", fmt),
      chunk("JUNK", junk),
      chunk("data", Buffer.from(new Int16Array([100, -100]).buffer)),
    ]);
    const parsed = parsePcm16MonoWav(wav);
    expect(parsed.sampleRate).toBe(16000);
    expect(
      Array.from(
        new Int16Array(parsed.pcm16.buffer, parsed.pcm16.byteOffset, parsed.pcm16.length / 2),
      ),
    ).toEqual([100, -100]);
  });
});

describe("peak-gain normalization", () => {
  test("matches Sherpa defaults", () => {
    expect(DEFAULT_NORMALIZATION_TARGET_PEAK).toBe(0.6);
    expect(DEFAULT_NORMALIZATION_MAX_GAIN).toBe(50);
    expect(DEFAULT_SILENCE_PEAK_THRESHOLD).toBe(300);
  });

  test("boosts quiet speech toward target peak without clipping", () => {
    const quiet = makePcm16([0, 600, -300, 150]);
    const normalized = normalizePcm16lePeakGain(quiet);
    const samples = readPcm16(normalized);
    const expectedPeak = Math.round(DEFAULT_NORMALIZATION_TARGET_PEAK * 32768);

    expect(pcm16lePeakAbs(normalized)).toBeGreaterThanOrEqual(expectedPeak - 1);
    expect(pcm16lePeakAbs(normalized)).toBeLessThanOrEqual(expectedPeak + 1);
    expect(samples[0]).toBe(0);
    expect(samples[2]).toBeLessThan(0);
  });

  test("caps gain at maxGain for very quiet above-floor speech", () => {
    const veryQuiet = makePcm16([350, -350]);
    const gain = computePeakGain(veryQuiet);
    expect(gain).toBe(DEFAULT_NORMALIZATION_MAX_GAIN);

    const normalized = normalizePcm16lePeakGain(veryQuiet);
    expect(readPcm16(normalized)).toEqual([
      350 * DEFAULT_NORMALIZATION_MAX_GAIN,
      -350 * DEFAULT_NORMALIZATION_MAX_GAIN,
    ]);
  });

  test("leaves silence and below-threshold background noise untouched", () => {
    const silence = makePcm16([0, 0, 0, 0]);
    expect(normalizePcm16lePeakGain(silence)).toBe(silence);

    const quietNoise = makePcm16([1, 2, -50, 299]);
    expect(computePeakGain(quietNoise)).toBe(1);
    expect(normalizePcm16lePeakGain(quietNoise)).toBe(quietNoise);
  });

  test("leaves audio already at or above target peak untouched", () => {
    const loud = makePcm16([20000, -25000, 1000]);
    expect(computePeakGain(loud)).toBe(1);
    expect(normalizePcm16lePeakGain(loud)).toBe(loud);
  });

  test("returns empty buffer unchanged and rejects odd byte lengths", () => {
    const empty = Buffer.alloc(0);
    expect(normalizePcm16lePeakGain(empty)).toBe(empty);
    expect(() => normalizePcm16lePeakGain(Buffer.from([1, 2, 3]))).toThrow(/even/i);
  });
});
