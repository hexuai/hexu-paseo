export interface TerminalOutputCoalescerTimers {
  setTimeout: typeof setTimeout;
  clearTimeout: typeof clearTimeout;
}

export interface TerminalOutputCoalescerFlush {
  payload: Buffer;
  chars: number;
  bytes: number;
}

export interface TerminalOutputCoalescerOptions {
  timers: TerminalOutputCoalescerTimers;
  flushDelayMs?: number;
  now?: () => number;
  onFlush: (payload: TerminalOutputCoalescerFlush) => void;
}

const DEFAULT_FLUSH_DELAY_MS = 5;

export class TerminalOutputCoalescer {
  private readonly timers: TerminalOutputCoalescerTimers;
  private readonly flushDelayMs: number;
  private readonly now: () => number;
  private readonly onFlush: (payload: TerminalOutputCoalescerFlush) => void;
  private chunks: string[] = [];
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private lastFlushAt: number | null = null;

  constructor(options: TerminalOutputCoalescerOptions) {
    this.timers = options.timers;
    this.flushDelayMs = options.flushDelayMs ?? DEFAULT_FLUSH_DELAY_MS;
    this.now = options.now ?? (() => performance.now());
    this.onFlush = options.onFlush;
  }

  handle(data: string): void {
    if (data.length === 0) {
      return;
    }

    // Leading edge: if nothing is pending and no flush happened within the last
    // flushDelayMs, flush immediately so interactive echo isn't delayed a full
    // window. Otherwise flush at the end of the current window.
    if (!this.flushTimer) {
      const elapsed =
        this.lastFlushAt === null ? Number.POSITIVE_INFINITY : this.now() - this.lastFlushAt;
      if (elapsed >= this.flushDelayMs) {
        this.emit(data);
        return;
      }
      this.flushTimer = this.timers.setTimeout(
        () => {
          this.flushTimer = null;
          this.flush();
        },
        Math.ceil(this.flushDelayMs - elapsed),
      );
    }

    // Preserve per-chunk UTF-8 replacement if a surrogate pair straddles two writes.
    const last = data.charCodeAt(data.length - 1);
    this.chunks.push(last >= 0xd800 && last <= 0xdbff ? data.slice(0, -1) + "\uFFFD" : data);
  }

  flush(): void {
    this.clearTimer();

    if (this.chunks.length === 0) {
      return;
    }

    const text = this.chunks.length === 1 ? this.chunks[0] : this.chunks.join("");
    this.clearPending();
    this.emit(text);
  }

  private emit(text: string): void {
    const payload = Buffer.from(text, "utf8");
    this.lastFlushAt = this.now();

    this.onFlush({ payload, bytes: payload.length, chars: text.length });
  }

  // Record that a frame was emitted out-of-band on this stream (e.g. a snapshot
  // frame sent directly, bypassing the coalescer). This keeps the next handled
  // chunk on the trailing path instead of leading-edge flushing it back-to-back
  // with that frame, preserving the small gap consumers rely on after a snapshot.
  markFlushed(): void {
    this.lastFlushAt = this.now();
  }

  dispose(): void {
    this.clearTimer();
    this.clearPending();
  }

  private clearTimer(): void {
    if (!this.flushTimer) {
      return;
    }
    this.timers.clearTimeout(this.flushTimer);
    this.flushTimer = null;
  }

  private clearPending(): void {
    this.chunks = [];
  }
}
