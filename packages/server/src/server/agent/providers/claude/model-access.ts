import { raceProviderRefreshAbort } from "../../provider-refresh-deadline.js";
import {
  type ClaudeModelDiscoveryOptions,
  type DiscoveredClaudeModel,
  type OpenDiscoveryQuery,
  runClaudeProbe,
} from "./model-discovery.js";
import { type ClaudeModelFamily, parseClaudeFamilyVersion } from "./model-manifest.js";
import { claudeQuery } from "./query.js";

const CHECK_WAIT_MS = 45_000;
// One process checks its models one after another, about a second each.
const MODELS_PER_PROCESS = 6;
// Each check is a billed request of one output token, so answers are kept for a while.
const ANSWERS_TTL_MS = 6 * 60 * 60_000;
const ONE_MILLION_SUFFIX = "[1m]";

/** Where the default goes when its own family has no model left. */
const DEFAULT_FAMILY_ORDER: readonly ClaudeModelFamily[] = ["opus", "sonnet", "haiku", "fable"];

interface Answers {
  key: string;
  checkedAt: number;
  refused: Promise<ReadonlySet<string>>;
}

/** Remembers which models the cloud account refuses. */
export class ClaudeModelAccess {
  private answers: Answers | undefined;

  constructor(
    private readonly openQuery: OpenDiscoveryQuery = claudeQuery,
    private readonly now: () => number = Date.now,
  ) {}

  /** `fingerprint` changes with the settings that can name another project; `force` asks again. */
  async refusedModels(
    modelIds: readonly string[],
    options: ClaudeModelDiscoveryOptions,
    { fingerprint, force }: { fingerprint: string; force: boolean },
  ): Promise<ReadonlySet<string>> {
    const key = JSON.stringify([fingerprint, modelIds]);
    const kept = this.answers;
    if (!force && kept?.key === key && this.now() - kept.checkedAt < ANSWERS_TTL_MS) {
      return kept.refused;
    }
    const answers: Answers = {
      key,
      checkedAt: this.now(),
      refused: findRefusedClaudeModels(modelIds, options, this.openQuery),
    };
    this.answers = answers;
    try {
      return await answers.refused;
    } catch (error) {
      if (this.answers === answers) this.answers = undefined;
      throw error;
    }
  }
}

/**
 * The models the account's project doesn't offer or its organization blocks. Changing the model of
 * a session makes Claude Code check it with a one-token request, signed in as its turns are.
 */
export async function findRefusedClaudeModels(
  modelIds: readonly string[],
  options: ClaudeModelDiscoveryOptions,
  openQuery: OpenDiscoveryQuery = claudeQuery,
): Promise<ReadonlySet<string>> {
  const ids = [...new Set(modelIds.map(withoutOneMillionSuffix))];
  const chunks: string[][] = [];
  for (let start = 0; start < ids.length; start += MODELS_PER_PROCESS) {
    chunks.push(ids.slice(start, start + MODELS_PER_PROCESS));
  }
  // Claude Code accepts its default Opus unchecked, so the check runs with a default that isn't listed.
  const env = { ...options.env, ANTHROPIC_DEFAULT_OPUS_MODEL: "paseo-model-check" };
  const answers = await Promise.all(
    chunks.map((chunk) =>
      runClaudeProbe({ ...options, env }, CHECK_WAIT_MS, openQuery, async (query, signal) => {
        const refused: string[] = [];
        let offered = 0;
        for (const id of chunk) {
          signal.throwIfAborted();
          try {
            await raceProviderRefreshAbort(signal, Promise.resolve(query.setModel?.(id)));
            offered += 1;
          } catch (error) {
            signal.throwIfAborted();
            if (isModelRefusal(error)) refused.push(id);
          }
        }
        return { refused, offered };
      }),
    ),
  );
  // An account that is offered nothing has a problem of its own, which says nothing about a model.
  if (answers.every(({ offered }) => offered === 0)) return new Set();
  const refused = new Set(answers.flatMap((answer) => answer.refused));
  return new Set(modelIds.filter((id) => refused.has(withoutOneMillionSuffix(id))));
}

/**
 * The rows left without `refused`. A refused default moves to the newest model of its family. The
 * `overflow` marks go, since they rank a family by models that may be gone.
 */
export function withoutRefusedModels(
  rows: readonly DiscoveredClaudeModel[],
  refused: ReadonlySet<string>,
): DiscoveredClaudeModel[] {
  if (refused.size === 0) return [...rows];
  const idOf = (row: DiscoveredClaudeModel) => row.resolvedModel ?? row.value;
  const left = rows
    .filter((row) => !refused.has(idOf(row)))
    .map(({ overflow: _overflow, ...row }) => row);
  const refusedDefault = rows.find((row) => row.value === "default" && refused.has(idOf(row)));
  if (!refusedDefault) return left;
  const resolvedModel = newestModel(left.map(idOf), idOf(refusedDefault));
  if (!resolvedModel) return left;
  // Its other fields describe the refused model; the row of the new one supplies them.
  return [{ value: "default", resolvedModel, displayName: "", description: "" }, ...left];
}

function newestModel(ids: readonly string[], replaced: string): string | undefined {
  const versions = ids.flatMap((id) => {
    const parsed = parseClaudeFamilyVersion(id);
    return parsed ? [{ id, ...parsed, minor: parsed.minor ?? 0 }] : [];
  });
  versions.sort((a, b) => b.major - a.major || b.minor - a.minor);
  const family = parseClaudeFamilyVersion(replaced)?.family;
  for (const wanted of family ? [family, ...DEFAULT_FAMILY_ORDER] : DEFAULT_FAMILY_ORDER) {
    const newest = versions.find((version) => version.family === wanted);
    if (newest) return newest.id;
  }
  return undefined;
}

/** Whether the answer is about the model: not found (404), no access (403), or an organization policy. */
function isModelRefusal(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return (
    /^Model '.+' not found\b/.test(message) ||
    /^API error: 403\b/.test(message) ||
    /organization policy|vertexai\.allowedModels/i.test(message)
  );
}

function withoutOneMillionSuffix(id: string): string {
  return id.endsWith(ONE_MILLION_SUFFIX) ? id.slice(0, -ONE_MILLION_SUFFIX.length) : id;
}
