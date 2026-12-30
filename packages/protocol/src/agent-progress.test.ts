import { describe, expect, it } from "vitest";
import {
  AGENT_PROGRESS_METADATA_KEY,
  normalizeAgentProgressPercent,
  normalizeAgentProgressStatus,
  parseAgentProgress,
  toAgentProgressMetadataValue,
} from "./agent-progress.js";

describe("agent progress metadata helpers", () => {
  it("normalizes percentages to whole numbers within 0..=100", () => {
    expect(normalizeAgentProgressPercent(0)).toBe(0);
    expect(normalizeAgentProgressPercent(42.6)).toBe(43);
    expect(normalizeAgentProgressPercent(100)).toBe(100);
    expect(normalizeAgentProgressPercent(-5)).toBe(0);
    expect(normalizeAgentProgressPercent(150)).toBe(100);
    expect(() => normalizeAgentProgressPercent(Number.NaN)).toThrow(RangeError);
  });

  it("normalizes status labels by trimming and collapsing whitespace", () => {
    expect(normalizeAgentProgressStatus("  Indexing\n  workspace  ")).toBe("Indexing workspace");
    expect(normalizeAgentProgressStatus("   ")).toBeUndefined();
    expect(normalizeAgentProgressStatus(null)).toBeUndefined();
    expect(normalizeAgentProgressStatus(undefined)).toBeUndefined();
  });

  it("parses valid metadata entries and ignores missing or malformed ones", () => {
    expect(parseAgentProgress(undefined)).toBeNull();
    expect(parseAgentProgress({})).toBeNull();
    expect(parseAgentProgress({ [AGENT_PROGRESS_METADATA_KEY]: "50%" })).toBeNull();
    expect(parseAgentProgress({ [AGENT_PROGRESS_METADATA_KEY]: { percent: "50" } })).toBeNull();

    const value = toAgentProgressMetadataValue({
      percent: 65,
      status: "Running tests",
      updatedAt: "2026-12-29T03:50:00.000Z",
    });
    expect(parseAgentProgress({ [AGENT_PROGRESS_METADATA_KEY]: value })).toEqual({
      percent: 65,
      status: "Running tests",
      updatedAt: "2026-12-29T03:50:00.000Z",
    });
  });
});
