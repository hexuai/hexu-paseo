import { expect, test, vi } from "vitest";
import { claudeQuery } from "./query.js";

vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  query: () => ({ close() {}, interrupt: async () => "interrupted" }),
}));

test("a query created before the SDK has loaded can be returned from an async function", async () => {
  const query = claudeQuery({ prompt: "", options: {} }, {});
  const returned = await (async () => query)();
  expect(returned).toBe(query);
  expect(await returned.interrupt()).toBe("interrupted");
  returned.close();
});
