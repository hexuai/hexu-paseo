import type { TranscriptionResult } from "../../speech-provider.js";

const WINDOW_MS = 40;
/** Least new speech before the clip is transcribed again. */
const STEP_MS = 240;
/** Speech that must arrive per unit of compute, which keeps live text below a third of the time. */
const STEP_PER_COMPUTE = 3;
/** Quiet that shows that the last word is complete. A fast model can afford to be wrong sooner. */
const MIN_SETTLE_MS = 80;
const MAX_SETTLE_MS = 160;
/** Windows below this part of the loud ones are quiet (-24 dB). */
const QUIET_RATIO = 0.06;
/** RMS of PCM16 samples below which nothing counts as speech. */
const SPEECH_RMS = 150;

interface Run {
  segment: number;
  bytes: number;
  result: Promise<TranscriptionResult | null>;
}

export interface InterimTranscriberOptions {
  sampleRate: number;
  /** Everything heard since the segment began. */
  audio: () => Buffer;
  transcribe: (pcm16: Buffer) => Promise<TranscriptionResult>;
  onText: (text: string) => void;
  onError: (error: unknown) => void;
  now?: () => number;
}

/**
 * Live text from a model that only transcribes whole clips: transcribes the growing segment again
 * while the user speaks, no faster than the model keeps up. A pause is transcribed at once, so the
 * final text is usually ready when the segment is committed.
 */
export class InterimTranscriber {
  private readonly options: InterimTranscriberOptions;
  private readonly bytesPerMs: number;
  private readonly windowBytes: number;
  private readonly now: () => number;
  private loudness: number[] = [];
  private windowEnergy = 0;
  private windowFill = 0;
  private bytes = 0;
  private segment = 0;
  private stepMs = STEP_MS;
  private settleMs = MAX_SETTLE_MS;
  private scheduled = false;
  private stopped = false;
  private running: Run | null = null;
  private latest: { bytes: number; result: TranscriptionResult } | null = null;
  private shown = "";

  constructor(options: InterimTranscriberOptions) {
    this.options = options;
    this.bytesPerMs = (options.sampleRate * 2) / 1000;
    this.windowBytes = WINDOW_MS * this.bytesPerMs;
    this.now = options.now ?? (() => performance.now());
  }

  /** Call after the chunk is part of `audio()`. */
  append(chunk: Buffer): void {
    for (let at = 0; at + 1 < chunk.length; at += 2) {
      const sample = chunk.readInt16LE(at);
      this.windowEnergy += sample * sample;
      this.windowFill += 2;
      if (this.windowFill >= this.windowBytes) {
        this.loudness.push(Math.sqrt((this.windowEnergy * 2) / this.windowFill));
        this.windowEnergy = 0;
        this.windowFill = 0;
      }
    }
    this.bytes += chunk.length;
    this.schedule();
  }

  /** The final text of `pcm16`, the whole segment. Starts the next segment. */
  finish(pcm16: Buffer): Promise<TranscriptionResult> {
    const { latest } = this;
    const running = this.running?.segment === this.segment ? this.running : null;
    const quietFrom = this.quietFrom();
    const isCurrent = (bytes: number) =>
      bytes === pcm16.length || bytes >= quietFrom + MIN_SETTLE_MS * this.bytesPerMs;
    this.reset();
    if (latest && isCurrent(latest.bytes)) return Promise.resolve(latest.result);
    if (!running) return this.options.transcribe(pcm16);
    return running.result.then((result) =>
      result && isCurrent(running.bytes) ? result : this.options.transcribe(pcm16),
    );
  }

  /** Forgets the segment. */
  reset(): void {
    this.segment += 1;
    this.loudness = [];
    this.windowEnergy = 0;
    this.windowFill = 0;
    this.bytes = 0;
    this.latest = null;
    this.shown = "";
  }

  close(): void {
    this.reset();
    this.stopped = true;
  }

  /** Where the quiet at the end of the segment begins, in bytes. */
  private quietFrom(): number {
    const sorted = this.loudness.slice().sort((a, b) => a - b);
    const loud = sorted[Math.floor(sorted.length * 0.9)] ?? 0;
    const limit = loud * QUIET_RATIO;
    let windows = this.loudness.length;
    while (windows > 0 && this.loudness[windows - 1]! < limit) windows -= 1;
    return windows === this.loudness.length ? this.bytes : windows * this.windowBytes;
  }

  private wantsRun(): boolean {
    if (!this.loudness.some((rms) => rms >= SPEECH_RMS)) return false;
    const done = this.latest?.bytes ?? 0;
    const settledAt = this.quietFrom() + this.settleMs * this.bytesPerMs;
    if (done >= settledAt) return false;
    return this.bytes >= settledAt || this.bytes - done >= this.stepMs * this.bytesPerMs;
  }

  // Some models block this thread, so chunks that already wait are taken in first.
  private schedule(): void {
    if (this.stopped || this.scheduled || this.running || !this.wantsRun()) return;
    this.scheduled = true;
    setImmediate(() => {
      this.scheduled = false;
      if (!this.stopped && !this.running && this.wantsRun()) this.run();
    });
  }

  private run(): void {
    const { segment, bytes } = this;
    const started = this.now();
    const result = this.options.transcribe(this.options.audio()).then(
      (value) => {
        this.running = null;
        const computeMs = this.now() - started;
        this.stepMs = Math.max(STEP_MS, computeMs * STEP_PER_COMPUTE);
        this.settleMs = Math.min(MAX_SETTLE_MS, Math.max(MIN_SETTLE_MS, computeMs));
        if (segment === this.segment) {
          this.latest = { bytes, result: value };
          if (value.text && value.text !== this.shown) {
            this.shown = value.text;
            this.options.onText(value.text);
          }
        }
        this.schedule();
        return value;
      },
      (error: unknown) => {
        this.running = null;
        // The final transcription reports a lasting error.
        this.stopped = true;
        this.options.onError(error);
        return null;
      },
    );
    this.running = { segment, bytes, result };
  }
}
