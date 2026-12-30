import {
  parseMcpToolName,
  type AcpToolCallSnapshot,
  type AcpTransformer,
} from "@getpaseo/plugin/server/acp";
import type {
  ProviderTimelineItem,
  ProviderToolCallDetail,
} from "@getpaseo/plugin/server/provider";
import type { JsonValue } from "@getpaseo/protocol/agent-types";

type JsonRecord = Readonly<Record<string, JsonValue>>;

interface ToolDetailContext {
  input: JsonRecord;
  text: string | undefined;
  status: AcpToolCallSnapshot["status"];
}

type ToolDetailBuilder = (ctx: ToolDetailContext) => ProviderToolCallDetail | undefined;

function asRecord(value: JsonValue | undefined): JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value : {};
}

function readString(record: JsonRecord, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const entry = record[key];
    if (typeof entry === "string" && entry.trim().length > 0) return entry;
  }
  return undefined;
}

/** Preserves whitespace and empty strings for file content / replacement strings. */
function readRawString(record: JsonRecord, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const entry = record[key];
    if (typeof entry === "string") return entry;
  }
  return undefined;
}

function readNumber(record: JsonRecord, ...keys: string[]): number | undefined {
  for (const key of keys) {
    const entry = record[key];
    if (typeof entry === "number" && Number.isFinite(entry)) return entry;
  }
  return undefined;
}

function extractContentText(content: JsonValue | undefined): string | undefined {
  if (!Array.isArray(content)) return undefined;
  const parts: string[] = [];
  for (const block of content) {
    const item = asRecord(block);
    if (item.type !== "content") continue;
    const inner = asRecord(item.content);
    if (inner.type === "text" && typeof inner.text === "string" && inner.text.length > 0) {
      parts.push(inner.text);
    }
  }
  return parts.length > 0 ? parts.join("\n") : undefined;
}

/**
 * Extracts exit code from Microagent's bash tool output trailers:
 * `(no output, exited N)` or `<stdout>\n\n(exit: exited N)`.
 */
function parseBashExitCode(text: string | undefined): number | undefined {
  if (!text) return undefined;
  const noOutput = /^\(no output, exited (-?\d+)\)$/.exec(text.trim());
  if (noOutput) return Number(noOutput[1]);
  const trailer = /\n\n\(exit: exited (-?\d+)\)$/.exec(text);
  if (trailer) return Number(trailer[1]);
  return undefined;
}

function extractPatchFilePath(patch: string): string {
  for (const line of patch.split(/\r?\n/)) {
    if (!line.startsWith("+++ ")) continue;
    const candidate = line.slice(4).trim().split("\t")[0]?.trim() ?? "";
    if (candidate && candidate !== "/dev/null") {
      return candidate.startsWith("b/") ? candidate.slice(2) : candidate;
    }
  }
  for (const line of patch.split(/\r?\n/)) {
    if (!line.startsWith("--- ")) continue;
    const candidate = line.slice(4).trim().split("\t")[0]?.trim() ?? "";
    if (candidate && candidate !== "/dev/null") {
      return candidate.startsWith("a/") ? candidate.slice(2) : candidate;
    }
  }
  return "";
}

function synthesizeMultiEditDiff(
  edits: ReadonlyArray<{ path: string; oldString: string; newString: string }>,
): string {
  const chunks: string[] = [];
  for (const edit of edits) {
    const lines = [`--- a/${edit.path}`, `+++ b/${edit.path}`, "@@"];
    if (edit.oldString.length > 0) {
      for (const line of edit.oldString.split("\n")) lines.push(`-${line}`);
    }
    if (edit.newString.length > 0) {
      for (const line of edit.newString.split("\n")) lines.push(`+${line}`);
    }
    chunks.push(lines.join("\n"));
  }
  return chunks.join("\n");
}

function summarizePaths(paths: readonly string[], fallback: string): string {
  if (paths.length === 0) return fallback;
  if (paths.length === 1) return paths[0];
  return `${paths[0]} (+${paths.length - 1} more)`;
}

function mapMultiEditDetail({ input, text }: ToolDetailContext): ProviderToolCallDetail {
  const rawEdits = Array.isArray(input.edits) ? input.edits : [];
  const edits: Array<{ path: string; oldString: string; newString: string }> = [];
  for (const entry of rawEdits) {
    const rec = asRecord(entry);
    const path = readString(rec, "path");
    const oldString = readRawString(rec, "old_string", "oldString");
    const newString = readRawString(rec, "new_string", "newString");
    if (path && oldString !== undefined && newString !== undefined) {
      edits.push({ path, oldString, newString });
    }
  }
  if (edits.length === 1) {
    const [only] = edits;
    return {
      type: "edit",
      filePath: only.path,
      oldString: only.oldString,
      newString: only.newString,
    };
  }
  if (edits.length > 1) {
    const uniquePaths = [...new Set(edits.map((edit) => edit.path))];
    return {
      type: "edit",
      filePath: summarizePaths(uniquePaths, ""),
      unifiedDiff: synthesizeMultiEditDiff(edits),
    };
  }
  return { type: "edit", filePath: "", unifiedDiff: text };
}

function mapReadManyDetail({ input, text }: ToolDetailContext): ProviderToolCallDetail {
  const files = Array.isArray(input.files) ? input.files : [];
  const paths = files
    .map((entry) => readString(asRecord(entry), "path"))
    .filter((entry): entry is string => entry !== undefined);
  return {
    type: "read",
    filePath: summarizePaths(paths, "read_many"),
    content: text,
  };
}

function mapGitDetail({ input, text }: ToolDetailContext): ProviderToolCallDetail {
  const cmd = readString(input, "cmd");
  const rev = readString(input, "rev");
  const filePath = readString(input, "path");
  const parts = ["git", cmd ?? "status"];
  if (rev) parts.push(rev);
  if (filePath) parts.push("--", filePath);
  return {
    type: "shell",
    command: parts.join(" "),
    output: text,
  };
}

function mapBashDetail({
  input,
  text,
  status,
}: ToolDetailContext): ProviderToolCallDetail | undefined {
  const command = readString(input, "command");
  if (!command) return undefined;
  let exitCode = parseBashExitCode(text);
  if (exitCode === undefined && status === "completed") {
    exitCode = 0;
  }
  return {
    type: "shell",
    command,
    output: text,
    ...(exitCode !== undefined ? { exitCode } : {}),
  };
}

function mapTodoStatus(status: string | undefined): "pending" | "in_progress" | "completed" {
  if (status === "done") return "completed";
  if (status === "doing") return "in_progress";
  return "pending";
}

function mapTodoItems(
  input: JsonValue,
): Extract<ProviderTimelineItem, { type: "todo" }>["items"] | undefined {
  const rec = asRecord(input);
  if (!Array.isArray(rec.items)) return undefined;
  const items: Extract<ProviderTimelineItem, { type: "todo" }>["items"] = [];
  for (const entry of rec.items) {
    const item = asRecord(entry);
    const text = readString(item, "text");
    if (!text) continue;
    const mappedStatus = mapTodoStatus(readString(item, "status"));
    items.push({
      text,
      completed: mappedStatus === "completed",
      status: mappedStatus,
    });
  }
  return items;
}

const TOOL_DETAIL_BUILDERS = new Map<string, ToolDetailBuilder>(
  Object.entries({
    bash: mapBashDetail,
    read: ({ input, text }) => {
      const filePath = readString(input, "path");
      if (!filePath) return undefined;
      return {
        type: "read",
        filePath,
        offset: readNumber(input, "offset"),
        limit: readNumber(input, "limit"),
        content: text,
      };
    },
    read_many: mapReadManyDetail,
    stat: ({ input, text }) => {
      const filePath = readString(input, "path");
      return filePath ? { type: "read", filePath, content: text } : undefined;
    },
    write: ({ input }) => {
      const filePath = readString(input, "path");
      return filePath
        ? { type: "write", filePath, content: readRawString(input, "content") }
        : undefined;
    },
    edit: ({ input }) => {
      const filePath = readString(input, "path");
      if (!filePath) return undefined;
      return {
        type: "edit",
        filePath,
        oldString: readRawString(input, "old_string", "oldString"),
        newString: readRawString(input, "new_string", "newString"),
      };
    },
    multi_edit: mapMultiEditDetail,
    apply_patch: ({ input }) => {
      const patch = readRawString(input, "patch");
      return patch
        ? { type: "edit", filePath: extractPatchFilePath(patch), unifiedDiff: patch }
        : undefined;
    },
    json_edit: ({ input, text }) => {
      const parts = [
        readString(input, "op") ?? "edit",
        readString(input, "path") ?? "",
        readString(input, "pointer") ?? "",
      ].filter(Boolean);
      return { type: "plain_text", label: `json ${parts.join(" ")}`, icon: "pencil", text };
    },
    file_ops: ({ input, text }) => {
      const op = readString(input, "op") ?? "file_ops";
      const filePath = readString(input, "path") ?? "";
      const dest = readString(input, "dest");
      const label = dest ? `${op} ${filePath} -> ${dest}` : `${op} ${filePath}`.trim();
      return { type: "plain_text", label, icon: "pencil", text };
    },
    search: ({ input, text }) => {
      const pattern = readString(input, "pattern");
      if (!pattern) return undefined;
      const scope = [readString(input, "path"), readString(input, "glob")].filter(
        (v): v is string => v !== undefined,
      );
      return {
        type: "search",
        toolName: "grep",
        query: pattern,
        content: text,
        ...(scope.length > 0 ? { annotations: scope } : {}),
      };
    },
    glob: ({ input, text }) => {
      const pattern = readString(input, "pattern");
      if (!pattern) return undefined;
      const pathScope = readString(input, "path");
      return {
        type: "search",
        toolName: "glob",
        query: pattern,
        content: text,
        ...(pathScope ? { annotations: [pathScope] } : {}),
      };
    },
    find_symbol: ({ input, text }) => {
      const query = readString(input, "query");
      if (!query) return undefined;
      const pathScope = readString(input, "path");
      return {
        type: "search",
        toolName: "search",
        query,
        content: text,
        ...(pathScope ? { annotations: [pathScope] } : {}),
      };
    },
    ast: ({ input, text }) => {
      const pattern = readString(input, "pattern");
      if (!pattern) return undefined;
      const lang = readString(input, "lang");
      const rewrite = readRawString(input, "rewrite");
      const query = lang ? `${pattern} (${lang})` : pattern;
      return {
        type: "search",
        toolName: "search",
        query: rewrite !== undefined ? `${query} -> ${rewrite}` : query,
        content: text,
      };
    },
    outline: ({ input, text }) => {
      const filePath = readString(input, "path");
      return filePath
        ? { type: "search", toolName: "search", query: `outline ${filePath}`, content: text }
        : undefined;
    },
    tree: ({ input, text }) => {
      const dirPath = readString(input, "path");
      return dirPath
        ? { type: "search", toolName: "glob", query: `tree ${dirPath}`, content: text }
        : undefined;
    },
    diff: ({ input, text }) => {
      const a = readString(input, "a");
      const b = readString(input, "b");
      const label = a && b ? `diff ${a} ${b}` : "diff";
      return { type: "plain_text", label, icon: "search", text };
    },
    git: mapGitDetail,
    think: ({ input, text }) => ({
      type: "plain_text",
      label: "Thought",
      icon: "brain",
      text: readRawString(input, "thought") ?? text,
    }),
    memory: ({ input, text }) => {
      const op = readString(input, "op") ?? "memory";
      const key = readString(input, "key");
      return {
        type: "plain_text",
        label: key ? `memory ${op} ${key}` : `memory ${op}`,
        icon: "brain",
        text: text ?? readRawString(input, "value"),
      };
    },
    fetch: ({ input, text }) => {
      const url = readString(input, "url");
      return url ? { type: "fetch", url, result: text } : undefined;
    },
    http: ({ input, text }) => {
      const url = readString(input, "url");
      if (!url) return undefined;
      return { type: "fetch", url, prompt: readString(input, "method") ?? "GET", result: text };
    },
    bg_process: ({ input, text }) => {
      const op = readString(input, "op") ?? "list";
      const command = readString(input, "command");
      if (op === "start" && command) {
        return { type: "shell", command, output: text };
      }
      const id = readNumber(input, "id");
      const label = id !== undefined ? `bg_process ${op} #${id}` : `bg_process ${op}`;
      return { type: "plain_text", label, icon: "square_terminal", text };
    },
    lsp: ({ input, text }) => {
      const filePath = readString(input, "path") ?? "";
      return {
        type: "plain_text",
        label: filePath ? `lsp ${filePath}` : "lsp",
        icon: "search",
        text,
      };
    },
    subagent: ({ input, text }) => ({
      type: "sub_agent",
      description: readString(input, "prompt"),
      log: text ?? "",
    }),
  } satisfies Record<string, ToolDetailBuilder>),
);

export const mapMicroagentToolCallTimeline: NonNullable<AcpTransformer["toolCallTimeline"]> = (
  call,
) => {
  if (call.name !== "todo" || call.status === "failed") return undefined;
  if (call.status === "pending" || call.status === "in_progress") return { items: [] };
  const items = mapTodoItems(call.input);
  if (!items) return undefined;
  return {
    items: [
      {
        id: call.id,
        type: "todo",
        items,
      },
    ],
  };
};

export const mapMicroagentToolCall: NonNullable<AcpTransformer["toolCall"]> = (call, context) => {
  const name = call.name;
  if (!name) return call;

  if (name.startsWith("mcp__")) {
    const mcp = call.mcp ?? parseMcpToolName(name, context.mcpServerNames ?? []);
    return mcp ? { ...call, mcp } : call;
  }

  const builder = TOOL_DETAIL_BUILDERS.get(name);
  if (!builder) return call;
  const detail = builder({
    input: asRecord(call.input),
    text: extractContentText(call.content),
    status: call.status,
  });
  return detail ? { ...call, detail } : call;
};
