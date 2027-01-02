import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { pipeline } from "node:stream/promises";
import type { Logger } from "pino";
import type { ProviderOverride } from "../agent/provider-launch-config.js";
import { DEFAULT_LLM_PROXY_PORT, type LlmProxyConfig } from "./config.js";
import { completionEvents, retryable, UpstreamFailure } from "./events.js";
import { resolveProxyRoutes, type ProxyTarget } from "./routes.js";

const LOOPBACK = "127.0.0.1";
const MAX_REQUEST = 4 * 1024 * 1024;
const MAX_COMPLETION = 32 * 1024 * 1024;
const ATTEMPT_TIMEOUT_MS = 5 * 60 * 1000;
type ProxyLogger = Pick<Logger, "debug" | "info">;

function json(response: ServerResponse, status: number, body: unknown) {
  response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  response.end(JSON.stringify(body));
}

function reject(response: ServerResponse, status: number, message: string, type: string) {
  json(response, status, { error: { message, type, code: type } });
}

function authorized(request: IncomingMessage, expected?: Buffer) {
  if (!expected) return true;
  const values = request.headersDistinct.authorization;
  if (values?.length !== 1) return false;
  const actual = Buffer.from(values[0]);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

async function parseRequest(request: IncomingMessage, response: ServerResponse) {
  if (request.headers["content-type"]?.split(";")[0].trim().toLowerCase() !== "application/json") {
    reject(response, 415, "Expected application/json", "invalid_request_error");
    return;
  }
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > MAX_REQUEST) {
      response.setHeader("Connection", "close");
      reject(response, 413, "Request is too large", "invalid_request_error");
      return;
    }
    chunks.push(chunk);
  }
  try {
    const input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (
      typeof input?.model === "string" &&
      Array.isArray(input.messages) &&
      (input.stream === undefined || typeof input.stream === "boolean")
    ) {
      return input as Record<string, unknown> & { model: string; stream?: boolean };
    }
  } catch {
    // Send the same error for invalid JSON and invalid fields.
  }
  reject(
    response,
    400,
    "Expected model, messages, and optional boolean stream",
    "invalid_request_error",
  );
}

async function readUpstreamJson(response: Response, limit: number): Promise<unknown> {
  if (!response.body) throw new UpstreamFailure(502);
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.length;
      if (length > limit) throw new UpstreamFailure(502);
      chunks.push(Buffer.from(value));
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } finally {
    void reader.cancel().catch(() => undefined);
  }
}

async function forward(
  input: Record<string, unknown>,
  target: ProxyTarget,
  index: number,
  response: ServerResponse,
  signal: AbortSignal,
  logger: ProxyLogger,
) {
  const upstream = await fetch(target.url, {
    method: "POST",
    redirect: "error",
    headers: {
      "Content-Type": "application/json",
      Accept: input.stream ? "text/event-stream" : "application/json",
      ...(target.apiKey ? { Authorization: `Bearer ${target.apiKey}` } : {}),
    },
    body: JSON.stringify({ ...input, model: target.model }),
    signal,
  });
  if (!upstream.ok) {
    const status = upstream.status;
    const details = retryable(status)
      ? undefined
      : await readUpstreamJson(upstream, 64 * 1024).catch(() => undefined);
    const error = (details as { error?: unknown } | undefined)?.error;
    throw new UpstreamFailure(status, retryable(status, error));
  }
  const chosen = () => {
    response.setHeader("X-Hexu-Provider", target.provider);
    response.setHeader("X-Hexu-Fallback-Count", index);
    logger.debug({ provider: target.provider, fallbackCount: index }, "Proxy backend selected");
  };
  if (!input.stream) {
    const body = (await readUpstreamJson(upstream, MAX_COMPLETION)) as {
      choices?: unknown;
      error?: unknown;
    } | null;
    if (body?.error) throw new UpstreamFailure(502, retryable(0, body.error));
    if (!Array.isArray(body?.choices)) throw new UpstreamFailure(502);
    chosen();
    json(response, 200, body);
    return;
  }
  if (
    !upstream.body ||
    upstream.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "text/event-stream"
  ) {
    throw new UpstreamFailure(502);
  }
  const events = completionEvents(upstream.body);
  try {
    const buffered: string[] = [];
    let bufferedBytes = 0;
    while (true) {
      const { value, done } = await events.next();
      if (done) throw new UpstreamFailure(502);
      bufferedBytes += Buffer.byteLength(value.raw);
      if (bufferedBytes > 1024 * 1024) throw new UpstreamFailure(502);
      buffered.push(value.raw);
      if (value.output) break;
    }
    chosen();
    response.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store" });
    await pipeline(
      (async function* () {
        yield* buffered;
        for await (const event of events) yield event.raw;
      })(),
      response,
      { signal },
    );
  } finally {
    await events.return(undefined);
  }
}

async function handleChatRequest(
  request: IncomingMessage,
  response: ServerResponse,
  routes: ReadonlyMap<string, ProxyTarget[]>,
  logger: ProxyLogger,
) {
  const client = new AbortController();
  response.once("close", () => client.abort());
  const input = await parseRequest(request, response);
  if (!input) return;
  const chain = routes.get(input.model);
  if (!chain) {
    reject(response, 404, "Model is not configured", "model_not_found");
    return;
  }
  for (const [index, target] of chain.entries()) {
    if (client.signal.aborted) return;
    const attempt = new AbortController();
    const signal = AbortSignal.any([
      client.signal,
      attempt.signal,
      AbortSignal.timeout(ATTEMPT_TIMEOUT_MS),
    ]);
    try {
      await forward(input, target, index, response, signal, logger);
      return;
    } catch (error) {
      if (client.signal.aborted) return;
      const failure = error instanceof UpstreamFailure ? error : new UpstreamFailure(502);
      const fallback = !response.headersSent && failure.canFallback && index + 1 < chain.length;
      logger.debug(
        {
          provider: target.provider,
          fallbackCount: index,
          status: failure.status,
          fallback,
          streamStarted: response.headersSent,
        },
        "Proxy backend failed",
      );
      if (response.headersSent) {
        response.destroy();
        return;
      }
      if (!fallback) {
        reject(response, failure.status, "Upstream request failed", "upstream_error");
        return;
      }
    } finally {
      attempt.abort();
    }
  }
}

export async function startLlmProxy(
  config: LlmProxyConfig | undefined,
  overrides: Record<string, ProviderOverride> | undefined,
  env: NodeJS.ProcessEnv,
  logger: ProxyLogger,
): Promise<{ stop(): Promise<void> } | undefined> {
  if (!config?.enabled) return undefined;
  const port = config.port ?? DEFAULT_LLM_PROXY_PORT;
  const host = `${LOOPBACK}:${port}`;
  const token = config.tokenEnv ? env[config.tokenEnv] : undefined;
  if (config.tokenEnv && !token?.trim()) throw new Error("Proxy bearer token is missing");
  const expected = token ? Buffer.from(`Bearer ${token}`) : undefined;
  const routes = resolveProxyRoutes(config, overrides, env);
  const handle = async (request: IncomingMessage, response: ServerResponse) => {
    const hosts = request.headersDistinct.host;
    const validHost =
      hosts?.length === 1 && (hosts[0] === host || (port === 80 && hosts[0] === LOOPBACK));
    if (!validHost || request.headers.origin !== undefined) {
      reject(response, 403, "Request origin is not allowed", "forbidden");
      return;
    }
    if (!authorized(request, expected)) {
      response.setHeader("WWW-Authenticate", "Bearer");
      reject(response, 401, "Bearer authentication required", "unauthorized");
      return;
    }
    const path = request.url;
    if (path !== "/v1/models" && path !== "/v1/chat/completions") {
      reject(response, 404, "Unknown endpoint", "not_found");
      return;
    }
    const method = path === "/v1/models" ? "GET" : "POST";
    if (request.method !== method) {
      response.setHeader("Allow", method);
      reject(response, 405, "Method not allowed", "method_not_allowed");
      return;
    }
    if (path === "/v1/models") {
      json(response, 200, {
        object: "list",
        data: Array.from(routes, ([id, targets]) => ({
          id,
          object: "model",
          created: 0,
          owned_by: targets[0].provider,
        })),
      });
      return;
    }
    await handleChatRequest(request, response, routes, logger);
  };

  const server = createServer(
    { requestTimeout: 30_000, headersTimeout: 10_000 },
    (request, response) => {
      void handle(request, response).catch(() => {
        if (response.destroyed) return;
        if (response.headersSent) response.destroy();
        else reject(response, 500, "Proxy request failed", "internal_error");
      });
    },
  );
  await new Promise<void>((resolve, rejectListen) => {
    server.once("error", rejectListen);
    server.listen({ host: LOOPBACK, port }, () => {
      server.off("error", rejectListen);
      resolve();
    });
  });
  logger.info({ port }, "Loopback LLM proxy listening");
  return {
    stop: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
