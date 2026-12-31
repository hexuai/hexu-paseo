import { describe, expect, it } from "vitest";

import type { TranscriptionResult } from "../../speech-provider.js";
import { InterimTranscriber } from "./interim-transcriber.js";

const RATE = 16_000;
const CHUNK_MS = 80;

function pcm(ms: number, amplitude: number): Buffer {
  const samples = new Int16Array((RATE * ms) / 1000);
  for (let i = 0; i < samples.length; i += 1) samples[i] = i % 2 ? amplitude : -amplitude;
  return Buffer.from(samples.buffer);
}

/** Feeds audio in real order while each transcription takes `computeMs` of that audio's time. */
function harness(computeMs: number) {
  let now = 0;
  const chunks: Buffer[] = [];
  const clipsMs: number[] = [];
  const texts: string[] = [];
  const errors: unknown[] = [];
  const pending: Array<{ due: number; settle: () => void }> = [];
  let failure: Error | null = null;
  const settled = () => new Promise<void>((resolve) => setImmediate(() => setImmediate(resolve)));
  const transcribe = (audio: Buffer) => {
    const ms = audio.length / ((RATE * 2) / 1000);
    clipsMs.push(ms);
    return new Promise<TranscriptionResult>((resolve, reject) => {
      const failed = failure;
      pending.push({
        due: now + computeMs,
        settle: () => {
          if (failed) {
            reject(failed);
            return;
          }
          resolve({ text: `text of ${ms} ms` });
        },
      });
    });
  };
  const interim = new InterimTranscriber({
    sampleRate: RATE,
    audio: () => Buffer.concat(chunks),
    transcribe,
    onText: (text) => texts.push(text),
    onError: (error) => errors.push(error),
    now: () => now,
  });
  async function advance(ms: number) {
    now += ms;
    for (const run of pending.splice(0)) {
      if (run.due <= now) run.settle();
      else pending.push(run);
    }
    await settled();
  }
  return {
    interim,
    clipsMs,
    texts,
    errors,
    advance,
    fail: (error: Error) => {
      failure = error;
    },
    async hear(ms: number, amplitude: number) {
      for (let at = 0; at < ms; at += CHUNK_MS) {
        const chunk = pcm(CHUNK_MS, amplitude);
        chunks.push(chunk);
        interim.append(chunk);
        await advance(CHUNK_MS);
      }
    },
    finish: () => interim.finish(Buffer.concat(chunks.splice(0))),
  };
}

const SPEECH = 8_000;
const QUIET = 20;

describe("InterimTranscriber", () => {
  it("emits text while the user speaks", async () => {
    const h = harness(20);
    await h.hear(960, SPEECH);
    await h.advance(20);
    expect(h.texts).toEqual([
      "text of 240 ms",
      "text of 480 ms",
      "text of 720 ms",
      "text of 960 ms",
    ]);
  });

  it.each([
    { computeMs: 20, heardMs: 880 },
    { computeMs: 160, heardMs: 960 },
  ])(
    "transcribes a pause once and reuses the text ($computeMs ms of compute)",
    async ({ computeMs, heardMs }) => {
      const h = harness(computeMs);
      await h.hear(800, SPEECH);
      await h.hear(400, QUIET);
      const runs = h.clipsMs.length;
      // Enough quiet to hold the end of the last word, and more of it for a slow model.
      expect(h.clipsMs.at(-1)).toBe(heardMs);
      expect(await h.finish()).toEqual({ text: `text of ${heardMs} ms` });
      expect(h.clipsMs).toHaveLength(runs);
    },
  );

  it("transcribes speech that no live run has heard", async () => {
    const h = harness(20);
    await h.hear(400, SPEECH);
    await h.hear(400, QUIET);
    await h.hear(80, SPEECH);
    const final = h.finish();
    await h.advance(20);
    await h.advance(20);
    expect(await final).toEqual({ text: "text of 880 ms" });
  });

  it("waits for a run that already hears the whole phrase", async () => {
    const h = harness(200);
    await h.hear(240, SPEECH);
    await h.advance(200);
    await h.hear(240, QUIET);
    const runs = h.clipsMs.length;
    const final = h.finish();
    await h.advance(200);
    expect(await final).toEqual({ text: `text of ${h.clipsMs.at(-1)} ms` });
    expect(h.clipsMs).toHaveLength(runs);
  });

  it("leaves a slow model two thirds of the time", async () => {
    const h = harness(800);
    await h.hear(9_600, SPEECH);
    expect(h.clipsMs.length * 800).toBeLessThanOrEqual(9_600 / 3 + 800);
    expect(h.texts.length).toBeGreaterThan(1);
  });

  it("does not transcribe silence", async () => {
    const h = harness(20);
    await h.hear(2_000, QUIET);
    expect(h.clipsMs).toEqual([]);
  });

  it("keeps the text of an earlier segment out of the next one", async () => {
    const h = harness(200);
    await h.hear(240, SPEECH);
    const first = h.finish();
    await h.hear(240, SPEECH);
    const second = h.finish();
    for (let i = 0; i < 4; i += 1) await h.advance(200);
    expect(await first).toEqual({ text: "text of 240 ms" });
    expect(await second).toEqual({ text: "text of 240 ms" });
    expect(h.texts).toEqual([]);
    // Each segment was transcribed on its own.
    expect(h.clipsMs).toEqual([240, 240]);
  });

  it("stops after an error and leaves the report to the final transcription", async () => {
    const h = harness(20);
    h.fail(new Error("no memory"));
    await h.hear(960, SPEECH);
    expect(h.clipsMs).toHaveLength(1);
    expect(h.errors).toHaveLength(1);
    const final = h.finish();
    const failed = expect(final).rejects.toThrow("no memory");
    await h.advance(20);
    await failed;
  });
});
