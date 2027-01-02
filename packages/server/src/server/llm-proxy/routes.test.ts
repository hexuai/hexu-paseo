import { expect, test } from "vitest";
import { LlmProxyConfigSchema } from "./config.js";
import { retryable } from "./events.js";
import { resolveProxyRoutes } from "./routes.js";

test("reuses configured endpoints, disambiguates model IDs, and deduplicates fallback targets", () => {
  const routes = resolveProxyRoutes(
    {
      providers: { local: { baseUrl: "http://127.0.0.1:8000/v1", models: ["shared", "other"] } },
      fallbackChain: [{ provider: "local", model: "shared" }],
      aliases: {
        work: [
          { provider: "remote", model: "shared" },
          { provider: "local", model: "shared" },
        ],
      },
    },
    {
      remote: {
        env: { OPENAI_BASE_URL: "https://models.example/v1/", OPENAI_API_KEY: "remote-key" },
        models: [{ id: "shared", label: "Shared" }],
      },
      disabled: {
        enabled: false,
        env: { OPENAI_BASE_URL: "https://disabled.example/v1" },
        models: [{ id: "disabled", label: "Disabled" }],
      },
    },
    { OPENAI_API_KEY: "unrelated-key" },
  );
  expect(routes.has("shared")).toBe(false);
  expect(routes.has("disabled/disabled")).toBe(false);
  expect(routes.get("work")).toEqual([
    {
      provider: "remote",
      model: "shared",
      url: "https://models.example/v1/chat/completions",
      apiKey: "remote-key",
    },
    {
      provider: "local",
      model: "shared",
      url: "http://127.0.0.1:8000/v1/chat/completions",
    },
  ]);
  expect(routes.get("default")).toEqual(routes.get("local/shared"));
  expect(routes.get("other")?.map(({ model }) => model)).toEqual(["other", "shared"]);
});

test("rejects invalid listener config and unknown routing targets", () => {
  expect(LlmProxyConfigSchema.safeParse({ host: "0.0.0.0" }).success).toBe(false);
  expect(LlmProxyConfigSchema.safeParse({ port: 0 }).success).toBe(false);
  expect(LlmProxyConfigSchema.safeParse({ tokenEnv: "raw token" }).success).toBe(false);
  expect(
    LlmProxyConfigSchema.safeParse({
      providers: { local: { baseUrl: "https://user:secret@example.test/v1", models: ["m"] } },
    }).success,
  ).toBe(false);
  expect(() =>
    resolveProxyRoutes(
      {
        fallbackChain: [{ provider: "missing", model: "m" }],
      },
      undefined,
      {},
    ),
  ).toThrow("unconfigured provider or model");
});

test("recognizes retryable HTTP statuses and explicit API error codes", () => {
  expect(retryable(429)).toBe(true);
  expect(retryable(501)).toBe(true);
  expect(retryable(403, { code: "insufficient_quota" })).toBe(true);
  expect(retryable(401, { code: "invalid_api_key" })).toBe(false);
  expect(retryable(400, { message: "rate limit" })).toBe(false);
});
