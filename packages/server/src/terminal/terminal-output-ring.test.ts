import { describe, expect, it } from "vitest";
import { TerminalOutputRing } from "./terminal-output-ring.js";

function concatChunks(chunks: Uint8Array[]): string {
  return Buffer.concat(chunks).toString("utf8");
}

describe("TerminalOutputRing", () => {
  it("tracks exact UTF-8 byte offsets and resumes cleanly across chunk boundaries", () => {
    const ring = new TerminalOutputRing(1024, "epoch-1");
    expect(ring.getCursor()).toEqual({ epoch: "epoch-1", offset: 0, baseOffset: 0 });

    const s1 = ring.append("hello ", 1);
    expect(s1).toEqual({ epoch: "epoch-1", startOffset: 0, endOffset: 6, bytes: 6 });
    const s2 = ring.append("w\u00f6rld\n", 2); // 'ö' is 2 UTF-8 bytes -> 7 bytes total
    expect(s2).toEqual({ epoch: "epoch-1", startOffset: 6, endOffset: 13, bytes: 7 });
    const s3 = ring.append("done!", 3);
    expect(s3).toEqual({ epoch: "epoch-1", startOffset: 13, endOffset: 18, bytes: 5 });

    // Resume from exact boundary
    const from6 = ring.readSince("epoch-1", 6);
    expect(from6).not.toBeNull();
    expect(from6!.endOffset).toBe(18);
    expect(concatChunks(from6!.chunks)).toBe("w\u00f6rld\ndone!");

    // Resume from mid-chunk offset
    const from3 = ring.readSince("epoch-1", 3);
    expect(from3).not.toBeNull();
    expect(concatChunks(from3!.chunks)).toBe("lo w\u00f6rld\ndone!");

    // Resume at current tip returns zero chunks
    const atTip = ring.readSince("epoch-1", 18);
    expect(atTip).toEqual({ epoch: "epoch-1", startOffset: 18, endOffset: 18, chunks: [] });

    // Revision offsets match snapshot cut
    expect(ring.offsetAtRevision(0)).toBe(0);
    expect(ring.offsetAtRevision(1)).toBe(6);
    expect(ring.offsetAtRevision(2)).toBe(13);
    expect(ring.offsetAtRevision(3)).toBe(18);
    expect(ring.offsetAtRevision(99)).toBe(18);
  });

  it("evicts oldest chunks when exceeding maxBytes and rejects stale offsets or epochs", () => {
    const ring = new TerminalOutputRing(10, "epoch-a");
    ring.append("12345", 1); // [0, 5)
    ring.append("67890", 2); // [5, 10)
    ring.append("abcde", 3); // [10, 15) -> evicts [0, 5), baseOffset = 5

    expect(ring.getCursor()).toEqual({ epoch: "epoch-a", offset: 15, baseOffset: 5 });
    expect(ring.readSince("epoch-a", 0)).toBeNull();
    expect(ring.readSince("epoch-a", 4)).toBeNull();
    expect(ring.readSince("epoch-b", 5)).toBeNull();
    expect(ring.readSince("epoch-a", 16)).toBeNull();
    expect(ring.readSince("epoch-a", -1)).toBeNull();

    const resumed = ring.readSince("epoch-a", 5);
    expect(resumed).not.toBeNull();
    expect(concatChunks(resumed!.chunks)).toBe("67890abcde");
  });

  it("handles single chunks larger than maxBytes without exceeding the bound", () => {
    const ring = new TerminalOutputRing(4, "epoch-big");
    ring.append("abcdefgh", 1); // [0, 8), retains tail [4, 8) = "efgh"
    expect(ring.getCursor()).toEqual({ epoch: "epoch-big", offset: 8, baseOffset: 4 });
    expect(ring.readSince("epoch-big", 3)).toBeNull();
    const tail = ring.readSince("epoch-big", 4);
    expect(tail).not.toBeNull();
    expect(concatChunks(tail!.chunks)).toBe("efgh");
  });

  it("rotates epoch on reset so prior cursors fall back to full snapshot", () => {
    const ring = new TerminalOutputRing(64, "epoch-old");
    ring.append("abc", 1);
    ring.reset();
    expect(ring.getEpoch()).not.toBe("epoch-old");
    expect(ring.getCursor().offset).toBe(0);
    expect(ring.readSince("epoch-old", 3)).toBeNull();
  });
});
