import http from "node:http";
import { afterEach, describe, expect, test } from "vitest";
import {
  WasmLoopbackHttpController,
  type LoopbackHttpStep,
  type WasmLoopbackHttpBridge,
} from "./wasm-loopback-http.js";

function httpRequest(options: {
  port: number;
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: options.port,
        method: options.method,
        path: options.path,
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

async function pickFreePort(): Promise<number> {
  const srv = http.createServer();
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
  const addr = srv.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return port;
}

describe("WasmLoopbackHttpController", () => {
  let controller: WasmLoopbackHttpController | undefined;

  afterEach(async () => {
    await controller?.close();
    controller = undefined;
  });

  test("stays unbound when disabled and binds/unbinds on reconcile", async () => {
    const port = await pickFreePort();
    let enabled = false;

    controller = new WasmLoopbackHttpController(
      { configMethod: "http.config", requestMethod: "http.request", continueMethod: "http.continue" },
      async (method) => {
        if (method === "http.config") return { enabled, port, envKeys: [] };
        return {
          head: { status: 200, headers: { "content-type": "application/json" } },
          chunks: ['{"ok":true}'],
          action: { kind: "done" },
        } satisfies LoopbackHttpStep;
      },
      {},
      () => {},
    );

    await controller.reconcile();
    expect(controller.boundPort).toBeNull();

    enabled = true;
    await controller.reconcile();
    expect(controller.boundPort).toBe(port);

    const ok = await httpRequest({ port, method: "GET", path: "/ping" });
    expect(ok.status).toBe(200);
    expect(ok.body).toBe('{"ok":true}');

    enabled = false;
    await controller.reconcile();
    expect(controller.boundPort).toBeNull();
  });

  test("forwards only declared envKeys, streams provider chunks, and retries next provider_turn on error", async () => {
    const port = await pickFreePort();
    let seenEnv: Record<string, string> | undefined;
    const calledProviders: string[] = [];

    const bridge: WasmLoopbackHttpBridge = {
      readEnv: (name) => (name === "ALLOWED_KEY" ? "token-value" : "should-not-leak"),
      listProviders: async () => [{ provider: "alpha", models: [{ id: "m1" }] }],
      runProviderTurn: async (req, onEvent) => {
        calledProviders.push(`${req.provider}/${req.model ?? ""}`);
        if (req.provider === "alpha") {
          await onEvent({ event: "error", status: 429, code: "rate_limit", message: "Quota full" });
          return;
        }
        await onEvent({ event: "delta", text: "hi " });
        await onEvent({ event: "delta", text: "there" });
        await onEvent({ event: "complete", finishReason: "stop" });
      },
    };

    let emittedHead = false;
    controller = new WasmLoopbackHttpController(
      { configMethod: "http.config", requestMethod: "http.request", continueMethod: "http.continue" },
      async (method, input) => {
        const obj = input as Record<string, unknown>;
        if (method === "http.config") {
          return { enabled: true, port, envKeys: ["ALLOWED_KEY"] };
        }
        if (method === "http.request") {
          seenEnv = obj.env as Record<string, string>;
          emittedHead = false;
          return {
            chunks: [],
            action: { kind: "provider_turn", provider: "alpha", model: "m1", prompt: "hello", stream: true },
          } satisfies LoopbackHttpStep;
        }
        if (method === "http.continue") {
          if (obj.event === "error") {
            return {
              chunks: [],
              action: { kind: "provider_turn", provider: "beta", model: "m2", prompt: "hello", stream: true },
            } satisfies LoopbackHttpStep;
          }
          if (obj.event === "delta") {
            const first = !emittedHead;
            emittedHead = true;
            return {
              ...(first
                ? {
                    head: {
                      status: 200,
                      headers: {
                        "content-type": "text/event-stream",
                        "x-trace-provider": "beta/m2",
                      },
                    },
                  }
                : {}),
              chunks: [`data: ${obj.text}\n\n`],
              action: { kind: "continue" },
            } satisfies LoopbackHttpStep;
          }
          return {
            chunks: ["data: [DONE]\n\n"],
            action: { kind: "done" },
          } satisfies LoopbackHttpStep;
        }
        throw new Error(`Unexpected method: ${method}`);
      },
      bridge,
      () => {},
    );

    await controller.reconcile();
    const res = await httpRequest({ port, method: "POST", path: "/stream", body: "{}" });
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("text/event-stream");
    expect(res.headers["x-trace-provider"]).toBe("beta/m2");
    expect(res.body).toBe("data: hi \n\ndata: there\n\ndata: [DONE]\n\n");
    expect(calledProviders).toEqual(["alpha/m1", "beta/m2"]);
    expect(seenEnv).toEqual({ ALLOWED_KEY: "token-value" });
  });

  test("rejects oversized request bodies with 413", async () => {
    const port = await pickFreePort();
    controller = new WasmLoopbackHttpController(
      { configMethod: "http.config", requestMethod: "http.request", continueMethod: "http.continue" },
      async (method) => {
        if (method === "http.config") return { enabled: true, port, envKeys: [] };
        throw new Error("Should not invoke guest on oversized body");
      },
      {},
      () => {},
    );
    await controller.reconcile();
    const res = await httpRequest({
      port,
      method: "POST",
      path: "/large",
      body: "x".repeat(300 * 1024),
    });
    expect(res.status).toBe(413);
  });
});
