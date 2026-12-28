export function parsePcm16MonoWav(buffer: Buffer): { sampleRate: number; pcm16: Buffer } {
  if (buffer.toString("ascii", 0, 4) !== "RIFF" || buffer.toString("ascii", 8, 12) !== "WAVE") {
    throw new Error("Invalid WAV header");
  }

  let offset = 12;
  let fmt: {
    audioFormat: number;
    channels: number;
    sampleRate: number;
    bitsPerSample: number;
  } | null = null;
  let dataChunk: Buffer | null = null;

  while (offset + 8 <= buffer.length) {
    const id = buffer.toString("ascii", offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    const payloadStart = offset + 8;
    const payloadEnd = payloadStart + size;
    if (payloadEnd > buffer.length) {
      break;
    }

    if (id === "fmt ") {
      const audioFormat = buffer.readUInt16LE(payloadStart);
      const channels = buffer.readUInt16LE(payloadStart + 2);
      const sampleRate = buffer.readUInt32LE(payloadStart + 4);
      const bitsPerSample = buffer.readUInt16LE(payloadStart + 14);
      fmt = { audioFormat, channels, sampleRate, bitsPerSample };
    } else if (id === "data") {
      dataChunk = buffer.subarray(payloadStart, payloadEnd);
    }

    offset = payloadEnd + (size % 2);
  }

  if (!fmt || !dataChunk) {
    throw new Error("Missing WAV fmt/data chunks");
  }
  if (fmt.audioFormat !== 1) {
    throw new Error(`Unsupported WAV encoding (audioFormat=${fmt.audioFormat})`);
  }
  if (fmt.channels !== 1 || fmt.bitsPerSample !== 16) {
    throw new Error(
      `Unexpected WAV format: channels=${fmt.channels} rate=${fmt.sampleRate} bits=${fmt.bitsPerSample}`,
    );
  }
  if (dataChunk.length % 2 !== 0) {
    throw new Error("WAV PCM16 data length must be even");
  }
  return { sampleRate: fmt.sampleRate, pcm16: dataChunk };
}

export function parsePcmRateFromFormat(
  format: string,
  fallback: number | null = null,
): number | null {
  const match = /(?:^|[;,\s])rate\s*=\s*(\d+)(?:$|[;,\s])/i.exec(format);
  if (!match) {
    return fallback;
  }
  const rate = Number.parseInt(match[1], 10);
  return Number.isFinite(rate) && rate > 0 ? rate : fallback;
}

export function decodePcm16AudioInput(
  audioBuffer: Buffer,
  format: string,
  defaultSampleRate: number,
): { sampleRate: number; pcm16: Buffer } {
  const lower = format.toLowerCase();
  if (lower.includes("audio/wav")) {
    return parsePcm16MonoWav(audioBuffer);
  }
  if (lower.includes("audio/pcm")) {
    const sampleRate = parsePcmRateFromFormat(format, defaultSampleRate) ?? defaultSampleRate;
    return { sampleRate, pcm16: audioBuffer };
  }
  throw new Error(`Unsupported audio format: ${format}`);
}

export function pcm16lePeakAbs(pcm16le: Buffer): number {
  if (pcm16le.length === 0) {
    return 0;
  }
  if (pcm16le.length % 2 !== 0) {
    throw new Error(`PCM16 chunk byteLength must be even, got ${pcm16le.length}`);
  }
  const samples = new Int16Array(pcm16le.buffer, pcm16le.byteOffset, pcm16le.byteLength / 2);
  let peak = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const v = samples[i];
    const abs = v < 0 ? -v : v;
    if (abs > peak) {
      peak = abs;
      if (peak >= 32767) {
        break;
      }
    }
  }
  return peak;
}

export const DEFAULT_SILENCE_PEAK_THRESHOLD = 300;
export const DEFAULT_NORMALIZATION_TARGET_PEAK = 0.6;
export const DEFAULT_NORMALIZATION_MAX_GAIN = 50;

export interface PeakGainOptions {
  targetPeak?: number;
  maxGain?: number;
  silencePeakThreshold?: number;
}

export function computePeakGain(pcm16le: Buffer, options?: PeakGainOptions): number {
  const peak = pcm16lePeakAbs(pcm16le);
  const silencePeakThreshold = options?.silencePeakThreshold ?? DEFAULT_SILENCE_PEAK_THRESHOLD;
  if (peak <= 0 || peak < silencePeakThreshold) {
    return 1;
  }
  const peakFloat = peak / 32768.0;
  const targetPeak = options?.targetPeak ?? DEFAULT_NORMALIZATION_TARGET_PEAK;
  const maxGain = options?.maxGain ?? DEFAULT_NORMALIZATION_MAX_GAIN;
  if (peakFloat >= targetPeak) {
    return 1;
  }
  return Math.min(maxGain, targetPeak / peakFloat);
}

export function normalizePcm16lePeakGain(pcm16le: Buffer, options?: PeakGainOptions): Buffer {
  if (pcm16le.length === 0) {
    return pcm16le;
  }
  const gain = computePeakGain(pcm16le, options);
  if (gain === 1) {
    return pcm16le;
  }
  const samples = new Int16Array(pcm16le.buffer, pcm16le.byteOffset, pcm16le.byteLength / 2);
  const out = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i += 1) {
    const scaled = Math.round(samples[i] * gain);
    out[i] = Math.max(-32768, Math.min(32767, scaled));
  }
  return Buffer.from(out.buffer, out.byteOffset, out.byteLength);
}

export function pcm16leToFloat32(pcm16le: Buffer, gain: number = 1): Float32Array {
  if (pcm16le.length % 2 !== 0) {
    throw new Error(`PCM16 chunk byteLength must be even, got ${pcm16le.length}`);
  }
  // A non-finite gain (NaN/Infinity from a peak computation) would poison every sample;
  // fall back to unity and let the clamp below bound the result.
  const safeGain = Number.isFinite(gain) ? gain : 1;
  const int16 = new Int16Array(pcm16le.buffer, pcm16le.byteOffset, pcm16le.byteLength / 2);
  const len = int16.length;
  const out = new Float32Array(len);
  const scale = safeGain / 32768.0;
  if (safeGain >= -1 && safeGain <= 1) {
    for (let i = 0; i < len; i += 1) {
      out[i] = int16[i] * scale;
    }
  } else if (safeGain >= -1e200 && safeGain <= 1e200) {
    for (let i = 0; i < len; i += 1) {
      const v = int16[i] * scale;
      if (v < -1) {
        out[i] = -1;
      } else if (v > 1) {
        out[i] = 1;
      } else {
        out[i] = v;
      }
    }
  } else {
    for (let i = 0; i < len; i += 1) {
      const v = int16[i] * scale;
      if (v >= -1 && v <= 1) {
        out[i] = v;
      } else if (Number.isFinite(v)) {
        out[i] = v > 1 ? 1 : -1;
      } else {
        out[i] = 0;
      }
    }
  }
  return out;
}

export function float32ToPcm16le(samples: Float32Array): Buffer {
  const len = samples.length;
  const out = new Int16Array(len);
  for (let i = 0; i < len; i += 1) {
    const s = samples[i];
    const v = Number.isFinite(s) ? s : 0;
    let clamped = v;
    if (clamped < -1) clamped = -1;
    else if (clamped > 1) clamped = 1;
    // 32768 scale (same as pcm16leToFloat32 inverse) so -1 maps to -32768,
    // preserving the full-range asymmetry of signed 16-bit PCM.
    const scaled = Math.round(clamped * 32768);
    out[i] = scaled === 32768 ? 32767 : scaled;
  }
  return Buffer.from(out.buffer, out.byteOffset, out.byteLength);
}

export function chunkBuffer(buffer: Buffer, chunkBytes: number): Buffer[] {
  // Fractional/NaN sizes make subarray offsets drift (2.5 splits 5 bytes as 2+3, NaN never
  // advances); only a positive integer is a usable chunk size.
  if (!Number.isSafeInteger(chunkBytes) || chunkBytes <= 0) {
    return [buffer];
  }
  const out: Buffer[] = [];
  for (let offset = 0; offset < buffer.length; offset += chunkBytes) {
    out.push(buffer.subarray(offset, Math.min(buffer.length, offset + chunkBytes)));
  }
  return out;
}
