import type { AgentTimelineRow } from "./agent-timeline-store-types.js";

export const TIMELINE_PROMPT_PAGE_SIZE = 120;
const PROMPT_PREVIEW_MAX_LENGTH = 120;

export interface TimelinePromptIndexEntry {
  seq: number;
  timestamp: string;
  preview: string;
}

export interface TimelinePromptIndex {
  epoch: string;
  prompts: TimelinePromptIndexEntry[];
}

function promptPreview(text: string): string {
  // Collapse a prefix first. Only scan the rest if whitespace could bring it under the limit.
  const prefixLength = PROMPT_PREVIEW_MAX_LENGTH * 2;
  let collapsed = text.slice(0, prefixLength).replace(/\s+/g, " ").trim();
  if (collapsed.length <= PROMPT_PREVIEW_MAX_LENGTH && text.length > prefixLength) {
    collapsed = text.replace(/\s+/g, " ").trim();
  }
  if (collapsed.length <= PROMPT_PREVIEW_MAX_LENGTH) return collapsed;
  return collapsed.slice(0, PROMPT_PREVIEW_MAX_LENGTH - 1) + "…";
}

export function buildTimelinePromptIndex(
  epoch: string,
  rows: readonly AgentTimelineRow[],
): TimelinePromptIndex {
  const prompts: TimelinePromptIndexEntry[] = [];
  for (const row of rows) {
    if (row.item.type !== "user_message") continue;
    prompts.push({ seq: row.seq, timestamp: row.timestamp, preview: promptPreview(row.item.text) });
  }
  return { epoch, prompts };
}
