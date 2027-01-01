import { expect, test } from "vitest";
import { DiffOpcode, encodeDiffFrame } from "@getpaseo/protocol/binary-frames/index";
import { packBodies, sharedBodyEncoder } from "./batches.js";

test("one-file encodings stay with their batch across overflow, replay and revision changes", async () => {
  const bodies = ["a", "x".repeat(256 * 1024), "b", "c"].map((path) => ({ path, hunks: [] }));
  for (const revision of [127, 127, 128]) {
    const lengths: number[] = [];
    for await (const { files, encoded } of packBodies(bodies, revision)) {
      lengths.push(files.length);
      const frame = { opcode: DiffOpcode.Bodies, slot: 0, revision, files } as const;
      const encode = sharedBodyEncoder(frame, encoded);
      for (const slot of [0, 255]) {
        const expected = encodeDiffFrame({ ...frame, slot });
        expect(Buffer.from(encode(slot)).equals(expected)).toBe(true);
      }
    }
    expect(lengths).toEqual([1, 1, 2]);
  }
});
