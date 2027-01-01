import { open, mkdir, stat } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import type { BeforeImportPublish } from "../agent/agent-manager.js";

interface Message {
  role: "user" | "assistant";
  text: string;
}

// Read the native turn boundaries independently of the provider's history replay.
// Codex writes both event_msg and response_item for the same message.
export function parseHistory(data: Buffer) {
  const messages: Message[] = [];
  const events: Message[] = [];
  let pending = false;
  let task = false;
  let partial = false;
  const lines = data.toString("utf8").split("\n");
  for (const [index, line] of lines.entries()) {
    if (!line.trim()) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      if (index !== lines.length - 1)
        throw new Error("Unreadable history. Check the session log before importing.");
      partial = true;
      break;
    }
    if (entry.type === "event_msg") {
      const { type, message } = entry.payload;
      if (type === "task_started") task = true;
      if (type === "task_complete" || type === "turn_aborted") task = pending = false;
      if (type === "user_message" || type === "agent_message") {
        pending = type === "user_message" || entry.payload.phase === "commentary";
        if (typeof message === "string")
          events.push({ role: type === "user_message" ? "user" : "assistant", text: message });
      }
      continue;
    }
    const msg = entry.type === "response_item" ? entry.payload : (entry.message ?? entry);
    if (
      [
        "function_call",
        "custom_tool_call",
        "function_call_output",
        "custom_tool_call_output",
        "tool_use",
        "tool_result",
      ].includes(msg.type) ||
      ["tool", "toolResult"].includes(msg.role)
    )
      pending = true;
    const role = msg.role ?? entry.type;
    if (role !== "user" && role !== "assistant") continue;
    const blocks: { type: string; text?: string }[] = Array.isArray(msg.content) ? msg.content : [];
    const text =
      typeof msg.content === "string"
        ? msg.content
        : blocks
            .map((b) => b.text ?? "")
            .join("")
            .trim() || (typeof msg.text === "string" ? msg.text : "");
    pending =
      role === "user" ||
      !text ||
      msg.phase === "commentary" ||
      msg.stop_reason === "tool_use" ||
      msg.stopReason === "toolUse" ||
      blocks.some((b) => b.type === "tool_use");
    if (text && !entry.isMeta) messages.push({ role, text });
  }
  // Event rows exclude the initial developer instructions and environment context.
  const turns = events.some((e) => e.role === "user") ? events : messages;
  return { messages: turns, active: pending || task, partial };
}

export async function snapshot(file: string) {
  const fd = await open(file, "r");
  try {
    const before = await fd.stat({ bigint: true });
    if (!before.isFile() || before.size > 128n * 1024n * 1024n)
      throw new Error(
        "Session log is too large or is not a regular file. Close the terminal and import from history.",
      );
    const data = await fd.readFile();
    const after = await stat(file, { bigint: true });
    if (
      before.ino !== after.ino ||
      before.dev !== after.dev ||
      before.mtimeNs !== after.mtimeNs ||
      BigInt(data.length) !== after.size
    )
      throw new Error("Session changed during import. Wait for it to finish and retry.");
    return { data, modified: after.mtimeNs, ...parseHistory(data) };
  } finally {
    await fd.close();
  }
}

export async function backup(home: string, data: Buffer) {
  const folder = path.join(home, "handoff-backups");
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const file = path.join(folder, randomUUID() + ".jsonl");
  const handle = await open(file, "wx", 0o600);
  try {
    await handle.writeFile(data);
    await handle.sync();
  } finally {
    await handle.close();
  }
  return file;
}

export function verifyHistory(expected: Message[], entries: Parameters<BeforeImportPublish>[1]) {
  // Check ordered contents as well as counts. An extra reply must never mask
  // a missing prompt, or two repeated prompts collapse into one.
  let index = 0;
  for (const { item } of entries) {
    const message = expected[index];
    if (!message) break;
    if (
      (item.type === "user_message" || item.type === "assistant_message") &&
      item.type === message.role + "_message" &&
      item.text.trim() === message.text.trim()
    )
      index++;
  }
  if (!expected.length || index !== expected.length)
    throw new Error(
      "Only " +
        index +
        " of " +
        expected.length +
        " saved messages verified. Import rolled back. Check the session log and retry.",
    );
}
