import { createServer, request, type RequestListener } from "node:http";
import { networkInterfaces } from "node:os";
import type { AddressInfo as SocketAddress } from "node:net";
import { afterEach, expect, test, vi } from "vitest";
import { DEFAULT_LLM_PROXY_PORT, type LlmProxyConfig } from "./config.js";
import { startLlmProxy } from "./server.js";

const LOOPBACK = "127.0.0.1";
const cleanups: Array<() => Promise<void>> = [];
const logger = { debug: vi.fn(), info: vi.fn() };
const messages = [{ role: "user", content: "Hello" }];
const role =
  'data: {"choices":[{"delta":{"role":"assistant","content":"","tool_calls":[]}}]}\r\n\r\n';
const token = 'data: {"choices":[{"delta":{"content":"Hello"}}]}\n\n';
const doneEvent = "data: [DONE]\n\n";

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
  vi.clearAllMocks();
});

async function origin(handler?: RequestListener) {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, LOOPBACK, resolve));
  const port = (server.address() as SocketAddress).port;
  const close = () =>
    new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  cleanups.push(close);
  return { port, baseUrl: `http://${LOOPBACK}:${port}/v1`, close };
}

async function freePort() {
  const reservation = await origin();
  await reservation.close();
  return reservation.port;
}

async function running(config: LlmProxyConfig, env: NodeJS.ProcessEnv = {}) {
  const port = await freePort();
  const proxy = await startLlmProxy({ ...config, enabled: true, port }, undefined, env, logger);
  if (!proxy) throw new Error("Proxy did not start");
  const stop = proxy.stop;
  cleanups.push(stop);
  return { url: `http://${LOOPBACK}:${port}/v1`, port, stop };
}

function getStatus(port: number, host: string | string[], hostname = LOOPBACK): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        port,
        hostname,
        path: "/v1/models",
        headers: [host].flat().flatMap((value) => ["Host", value]),
        setHost: false,
        agent: false,
      },
      (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      },
    );
    req.on("error", reject);
    req.end();
  });
}

function chat(url: string, input: Record<string, unknown> = {}, bearer?: string) {
  return fetch(`${url}/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
    },
    body: JSON.stringify({ model: "chat", messages, ...input }),
  });
}

function modelConfig(baseUrl: string): LlmProxyConfig {
  return {
    providers: { primary: { baseUrl, models: ["preferred"] } },
    aliases: { chat: [{ provider: "primary", model: "preferred" }] },
  };
}

test("an absent or disabled proxy leaves its configured port closed", async () => {
  const port = await freePort();
  expect(await startLlmProxy(undefined, undefined, {}, logger)).toBeUndefined();
  expect(await startLlmProxy({ port }, undefined, {}, logger)).toBeUndefined();
  expect(await startLlmProxy({ enabled: false, port }, undefined, {}, logger)).toBeUndefined();
  expect(DEFAULT_LLM_PROXY_PORT).toBe(17922);
  await expect(getStatus(port, `${LOOPBACK}:${port}`)).rejects.toMatchObject({
    code: "ECONNREFUSED",
  });
});

test("listens only on IPv4 loopback and closes cleanly", async () => {
  const { port, stop } = await running({});
  const host = `${LOOPBACK}:${port}`;
  expect(await getStatus(port, host)).toBe(200);
  const addresses = Object.values(networkInterfaces())
    .flat()
    .filter((address) => !!address && !address.internal && address.family === "IPv4");
  for (const address of addresses) {
    await expect(getStatus(port, host, address.address)).rejects.toMatchObject({
      code: "ECONNREFUSED",
    });
  }
  await stop();
  await expect(getStatus(port, host)).rejects.toMatchObject({ code: "ECONNREFUSED" });
});

test("validates address and bearer headers on both routes and lists model aliases", async () => {
  const { url, port } = await running(
    {
      ...modelConfig("http://127.0.0.1:1/v1"),
      tokenEnv: "LOCAL_TOKEN",
    },
    { LOCAL_TOKEN: "local-secret" },
  );
  expect(await getStatus(port, `rebound.invalid:${port}`)).toBe(403);
  expect(await getStatus(port, LOOPBACK)).toBe(403);
  expect(await getStatus(port, [`${LOOPBACK}:${port}`, "wrong.invalid"])).toBe(403);
  expect((await fetch(`${url}/models`)).status).toBe(401);
  expect((await chat(url, {}, "wrong-secret")).status).toBe(401);
  const headers = { Authorization: "Bearer local-secret" };
  expect((await fetch(`${url}/models`, { headers })).status).toBe(200);
  expect(await (await fetch(`${url}/models`, { headers })).json()).toMatchObject({
    object: "list",
    data: ["primary/preferred", "preferred", "chat"].map((id) => ({
      id,
      object: "model",
      owned_by: "primary",
    })),
  });
  expect(
    (await fetch(`${url}/models`, { headers: { ...headers, Origin: "https://foreign.invalid" } }))
      .status,
  ).toBe(403);
  expect((await chat(url, { model: "unknown" }, "local-secret")).status).toBe(404);
});

test("fails closed if the configured bearer environment variable is missing", async () => {
  const port = await freePort();
  await expect(
    startLlmProxy({ enabled: true, port, tokenEnv: "MISSING" }, undefined, {}, logger),
  ).rejects.toThrow("Proxy bearer token is missing");
  await expect(getStatus(port, `${LOOPBACK}:${port}`)).rejects.toMatchObject({
    code: "ECONNREFUSED",
  });
});

test("nonstreaming requests keep payload fields and pass only the selected provider key", async () => {
  const captured = vi.fn();
  const upstream = await origin(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    captured(req.url, req.headers.authorization, JSON.parse(Buffer.concat(chunks).toString()));
    res.end(JSON.stringify({ choices: [{ message: { content: "Hello" } }] }));
  });
  const config = modelConfig(upstream.baseUrl);
  config.providers!.primary.apiKeyEnv = "BACKEND_TOKEN";
  const { url } = await running(
    { ...config, tokenEnv: "LOCAL_TOKEN" },
    {
      BACKEND_TOKEN: "backend-secret",
      LOCAL_TOKEN: "local-secret",
    },
  );
  const response = await chat(url, { temperature: 0.25 }, "local-secret");
  expect(response.status).toBe(200);
  expect(response.headers.get("X-Hexu-Provider")).toBe("primary");
  expect(response.headers.get("X-Hexu-Fallback-Count")).toBe("0");
  expect(await response.json()).toEqual({ choices: [{ message: { content: "Hello" } }] });
  expect(captured).toHaveBeenCalledWith("/v1/chat/completions", "Bearer backend-secret", {
    model: "preferred",
    messages,
    temperature: 0.25,
  });
  expect(JSON.stringify(logger.debug.mock.calls)).not.toMatch(/backend-secret|local-secret/u);
});

test.each([429, 503, 402, 0])("tries ordered fallbacks for upstream status %s", async (status) => {
  const order: string[] = [];
  const primary =
    status === 0
      ? null
      : await origin((_req, res) => {
          order.push("primary");
          res.writeHead(status);
          res.end(
            JSON.stringify({
              error: { code: status === 402 ? "insufficient_quota" : "overloaded" },
            }),
          );
        });
  const unavailablePort = primary ? undefined : await freePort();
  const secondary = await origin((_req, res) => {
    order.push("secondary");
    res.writeHead(500).end();
  });
  const tertiary = await origin((_req, res) => {
    order.push("tertiary");
    res.end(JSON.stringify({ choices: [] }));
  });
  const config = modelConfig(primary?.baseUrl ?? `http://${LOOPBACK}:${unavailablePort}/v1`);
  const { url } = await running({
    ...config,
    providers: {
      ...config.providers,
      secondary: { baseUrl: secondary.baseUrl, models: ["second"] },
      tertiary: { baseUrl: tertiary.baseUrl, models: ["third"] },
    },
    fallbackChain: [
      { provider: "secondary", model: "second" },
      { provider: "tertiary", model: "third" },
    ],
  });
  const response = await chat(url);
  expect(response.status).toBe(200);
  expect(response.headers.get("X-Hexu-Provider")).toBe("tertiary");
  expect(response.headers.get("X-Hexu-Fallback-Count")).toBe("2");
  await response.json();
  expect(order).toEqual([...(primary ? ["primary"] : []), "secondary", "tertiary"]);
});

test("a nonretryable upstream error ends the chain and hides upstream error bodies", async () => {
  const upstream = await origin((_req, res) => {
    res.writeHead(401).end('{"error":{"message":"private backend details"}}');
  });
  const usedBackup = vi.fn();
  const backup = await origin((_req, res) => {
    usedBackup();
    res.end(JSON.stringify({ choices: [] }));
  });
  const config = modelConfig(upstream.baseUrl);
  const { url } = await running({
    ...config,
    providers: { ...config.providers, backup: { baseUrl: backup.baseUrl, models: ["backup"] } },
    fallbackChain: [{ provider: "backup", model: "backup" }],
  });
  const response = await chat(url);
  expect(response.status).toBe(401);
  expect(usedBackup).not.toHaveBeenCalled();
  expect(await response.text()).not.toContain("private backend details");
});

test.each(["early close", "quota error", "late close", "success"])(
  "streams with the correct fallback boundary for %s",
  async (scenario) => {
    const disconnect = Promise.withResolvers<void>();
    const upstream = await origin(async (_req, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(role.slice(0, 12));
      res.write(role.slice(12));
      if (scenario === "success") res.end(token + doneEvent);
      else if (scenario === "early close") res.end();
      else if (scenario === "quota error")
        res.end('data: {"error":{"code":"insufficient_quota"}}\n\n');
      else {
        res.write(token);
        await disconnect.promise;
        res.end();
      }
    });
    const switched = vi.fn();
    const fallback = await origin((_req, res) => {
      switched();
      res.writeHead(200, { "Content-Type": "text/event-stream" }).end(token + doneEvent);
    });
    const config = modelConfig(upstream.baseUrl);
    const { url } = await running({
      ...config,
      providers: {
        ...config.providers,
        fallback: { baseUrl: fallback.baseUrl, models: ["backup"] },
      },
      aliases: {
        chat: [
          { provider: "primary", model: "preferred" },
          { provider: "fallback", model: "backup" },
        ],
      },
    });
    const response = await chat(url, { stream: true });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    if (scenario === "early close" || scenario === "quota error") {
      expect(response.headers.get("X-Hexu-Provider")).toBe("fallback");
      expect(response.headers.get("X-Hexu-Fallback-Count")).toBe("1");
      expect(await response.text()).toBe(token + doneEvent);
      expect(switched).toHaveBeenCalledTimes(1);
    } else {
      expect(response.headers.get("X-Hexu-Provider")).toBe("primary");
      expect(response.headers.get("X-Hexu-Fallback-Count")).toBe("0");
      if (scenario === "late close") {
        const reader = response.body!.getReader();
        const decoder = new TextDecoder();
        let received = "";
        while (!received.includes(token)) {
          const { done, value } = await reader.read();
          if (done) throw new Error("Stream ended before the token");
          received += decoder.decode(value, { stream: true });
        }
        disconnect.resolve();
        await expect(reader.read()).rejects.toThrow();
      } else expect(await response.text()).toBe(role + token + doneEvent);
      expect(switched).not.toHaveBeenCalled();
    }
  },
);
