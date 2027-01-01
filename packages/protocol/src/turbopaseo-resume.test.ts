import { expect, it } from "vitest";
import { TurbopaseoResumeJournal } from "./turbopaseo.js";

it("replays the retained suffix after repeated entry and byte evictions", () => {
  const journal = new TurbopaseoResumeJournal({ epoch: "e", maxEntries: 4, maxBytes: 8 });
  for (let i = 1; i <= 200; i++) journal.recordMessage(i, 1);
  expect(journal.oldestSeq).toBe(197);
  journal.recordBinary(new Uint8Array(6));
  expect(journal.oldestSeq).toBe(199);
  expect(journal.replaySince("e", 197).resumed).toBe(false);
  const replay = journal.replaySince("e", 198);
  expect(replay.resumed && replay.entries.map((entry) => entry.seq)).toEqual([199, 200, 201]);

  journal.recordBinary(new Uint8Array(9));
  expect(journal.oldestSeq).toBe(202);
  const latest = journal.replaySince("e", 201);
  expect(latest.resumed && latest.entries.map((entry) => entry.seq)).toEqual([202]);
});
