import { expect, it } from "vitest";
import { postReplyFallback } from "./post-reply";

const speed = {
  pluginId: "turn-speed",
  itemKind: "turn-speed",
  version: 1,
  data: { tokensPerSecond: 8.31, outputTokens: 19 },
};
const idle = {
  pluginId: "next-input",
  itemKind: "next-input",
  version: 1,
  data: { agentId: "a", token: "t", status: "idle", text: "" },
};

it("shows saved throughput without a renderer", () => {
  expect(postReplyFallback(speed, "a")).toEqual({ text: "8.3 tok/s · 19 output tokens" });
});
it("skips only the empty prediction for the current agent", () => {
  expect(postReplyFallback(idle, "a")).toBe("empty");
  expect(postReplyFallback(idle, "b")).toBeUndefined();
  expect(
    postReplyFallback({ ...idle, data: { ...idle.data, status: "ready", text: "draft" } }, "a"),
  ).toBeUndefined();
});
it("keeps the original warning for unsupported or invalid data", () => {
  for (const row of [
    { ...speed, version: 2 },
    { ...speed, pluginId: "other" },
    { ...idle, itemKind: "other" },
    { ...speed, data: null },
    { ...speed, data: { ...speed.data, outputTokens: -1 } },
  ]) {
    expect(postReplyFallback(row, "a")).toBeUndefined();
  }
});
