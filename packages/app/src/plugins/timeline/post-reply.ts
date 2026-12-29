import type { PluginTimelineStreamItem } from "@/types/stream";

// Never execute plugin code here. These two v1 rows can be displayed from saved data alone.
export function postReplyFallback(
  item: Pick<PluginTimelineStreamItem, "pluginId" | "itemKind" | "version" | "data">,
  agentId: string,
): "empty" | { text: string } | undefined {
  const { pluginId, itemKind, version, data } = item;
  if (
    version !== 1 ||
    itemKind !== pluginId ||
    !data ||
    typeof data !== "object" ||
    Array.isArray(data)
  )
    return;
  if (
    pluginId === "next-input" &&
    data.agentId === agentId &&
    typeof data.token === "string" &&
    data.token.length > 0 &&
    data.status === "idle" &&
    data.text === ""
  ) {
    // The plugin only fills this placeholder after a live prediction request.
    return "empty";
  }
  if (pluginId !== "turn-speed") return;
  const { tokensPerSecond, outputTokens } = data;
  if (
    typeof tokensPerSecond !== "number" ||
    !Number.isFinite(tokensPerSecond) ||
    tokensPerSecond < 0 ||
    typeof outputTokens !== "number" ||
    !Number.isSafeInteger(outputTokens) ||
    outputTokens < 0
  )
    return;
  return {
    text: `${tokensPerSecond.toFixed(1)} tok/s · ${outputTokens} output ${outputTokens === 1 ? "token" : "tokens"}`,
  };
}
