import { randomUUID } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type Server as HttpServer,
  type ServerResponse,
} from "node:http";
import { z } from "zod";
import { isLoopbackRemoteAddress } from "../loopback-agent-endpoint.js";

const MAX_BODY_BYTES = 256 * 1024;
const MAX_TURNS_PER_REQUEST = 16;

const methodNameSchema = z
  .string()
  .max(96)
  .regex(/^[a-z][a-zA-Z0-9_.-]*$/)
  .refine((name) => !name.startsWith("hexu."));

const envKeySchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Z_][A-Z0-9_]*$/);

export const loopbackHttpCapabilitySchema = z.strictObject({
  configMethod: methodNameSchema,
  requestMethod: methodNameSchema,
  continueMethod: methodNameSchema,
});

export type LoopbackHttpCapability = z.infer<typeof loopbackHttpCapabilitySchema>;

export const loopbackHttpConfigSchema = z.strictObject({
  enabled: z.boolean(),
  port: z.number().int().min(1).max(65535),
  envKeys: z.array(envKeySchema).max(4).default([]),
});

export type LoopbackHttpConfig = z.infer<typeof loopbackHttpConfigSchema>;

const headerRecordSchema = z.record(
  z
    .string()
    .min(1)
    .max(64)
    .regex(/^[a-z0-9-]+$/),
  z.string().max(1024),
);

export const loopbackHttpStepSchema = z.strictObject({
  head: z
    .strictObject({
      status: z.number().int().min(100).max(599),
      headers: headerRecordSchema.default({}),
    })
    .optional(),
  chunks: z.array(z.string().max(262_144)).max(32).default([]),
  action: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("done") }),
    z.strictObject({ kind: z.literal("continue") }),
    z.strictObject({
      kind: z.literal("provider_turn"),
      provider: z.string().min(1).max(128),
      model: z.string().min(1).max(256).optional(),
      prompt: z.string().max(262_144),
      systemPrompt: z.string().max(65_536).optional(),
      stream: z.boolean().default(false),
      params: z.record(z.string(), z.unknown()).optional(),
    }),
  ]),
});

export type LoopbackHttpStep = z.infer<typeof loopbackHttpStepSchema>;

export interface WasmProviderModel {
  id: string;
  label?: string;
}

export interface WasmProviderCatalogEntry {
  provider: string;
  models: WasmProviderModel[];
}

export interface WasmProviderTurnRequest {
  provider: string;
  model?: string;
  prompt: string;
  systemPrompt?: string;
  stream: boolean;
  params?: Record<string, unknown>;
}

export type WasmProviderTurnEvent =
  | { event: "delta"; text: string }
  | {
      event: "complete";
      text?: string;
      finishReason?: string;
      usage?: { promptTokens?: number; completionTokens?: number; totalTokens?: number };
    }
  | { event: "error"; status?: number; code?: string; message: string };

export interface WasmLoopbackHttpBridge {
  listProviders?: (signal?: AbortSignal) => Promise<WasmProviderCatalogEntry[]>;
  runProviderTurn?: (
    request: WasmProviderTurnRequest,
    onEvent: (event: WasmProviderTurnEvent) => Promise<void>,
    signal?: AbortSignal,
  ) => Promise<void>;
  readEnv?: (name: string) => string | undefined;
}

type CallGuest = (method: string, input: unknown, signal?: AbortSignal) => Promise<unknown>;
type LogFn = (level: number, message: string) => void;

function extractErrorStatus(error: unknown): number | undefined {
  if (!error || typeof error !== "object") return undefined;
  const candidate = Reflect.get(error, "status") ?? Reflect.get(error, "statusCode");
  if (typeof candidate === "number" && Number.isInteger(candidate) && candidate >= 0 && candidate <= 599) {
    return candidate;
  }
  return undefined;
}

function extractErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return undefined;
  const code = Reflect.get(error, "code");
  return typeof code === "string" && code.length > 0 ? code.slice(0, 64) : undefined;
}

async function readBoundedBody(req: IncomingMessage): Promise<string | null> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) return null;
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function normalizeHeaders(req: IncomingMessage): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    out[key.toLowerCase()] = Array.isArray(value) ? value.join(", ") : value;
  }
  return out;
}

export class WasmLoopbackHttpController {
  private server: HttpServer | null = null;
  private activePort: number | null = null;
  private activeConfig: LoopbackHttpConfig = { enabled: false, port: 0, envKeys: [] };
  private readonly activeControllers = new Set<AbortController>();
  private closed = false;
  private reconcileQueue: Promise<void> = Promise.resolve();

  constructor(
    private readonly capability: LoopbackHttpCapability,
    private readonly callGuest: CallGuest,
    private readonly bridge: WasmLoopbackHttpBridge,
    private readonly log: LogFn,
  ) {}

  get boundPort(): number | null {
    return this.activePort;
  }

  reconcile(): Promise<void> {
    if (this.closed) return Promise.resolve();
    const next = this.reconcileQueue.then(() => this.reconcileNow());
    this.reconcileQueue = next.catch(() => undefined);
    return next;
  }

  private async reconcileNow(): Promise<void> {
    if (this.closed) return;
    const raw = await this.callGuest(this.capability.configMethod, {});
    const config = loopbackHttpConfigSchema.parse(raw);
    this.activeConfig = config;

    if (!config.enabled) {
      await this.stopServer();
      return;
    }

    if (this.server && this.activePort === config.port) {
      return;
    }

    await this.stopServer();
    if (this.closed) return;

    const server = createServer((req, res) => {
      void this.handleRequest(req, res).catch((error: unknown) => {
        this.log(3, `WASM loopback HTTP error: ${error instanceof Error ? error.message : String(error)}`);
        if (!res.headersSent) {
          res.writeHead(500, { "content-type": "application/json" });
        }
        if (!res.writableEnded) {
          res.end('{"error":"Internal plugin HTTP error"}');
        }
      });
    });

    const boundPort = await new Promise<number>((resolve, reject) => {
      const onError = (err: Error) => {
        server.off("listening", onListening);
        reject(err);
      };
      const onListening = () => {
        server.off("error", onError);
        const address = server.address();
        if (!address || typeof address === "string") {
          reject(new Error("Loopback HTTP listener did not expose a TCP port"));
          return;
        }
        resolve(address.port);
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(config.port, "127.0.0.1");
    });

    if (this.closed) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      return;
    }

    this.server = server;
    this.activePort = boundPort;
  }

  private async stopServer(): Promise<void> {
    for (const controller of this.activeControllers) {
      controller.abort(new Error("Loopback HTTP listener stopped"));
    }
    this.activeControllers.clear();

    const server = this.server;
    this.server = null;
    this.activePort = null;
    if (!server) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.reconcileQueue.catch(() => undefined);
    await this.stopServer();
  }

  private applyStep(res: ServerResponse, step: LoopbackHttpStep): void {
    if (step.head && !res.headersSent) {
      res.writeHead(step.head.status, step.head.headers);
    }
    for (const chunk of step.chunks) {
      if (!res.writableEnded) {
        res.write(chunk);
      }
    }
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!isLoopbackRemoteAddress(req.socket.remoteAddress)) {
      res.writeHead(403, { "content-type": "application/json" });
      res.end('{"error":"Forbidden"}');
      return;
    }

    const body = await readBoundedBody(req);
    if (body === null) {
      res.writeHead(413, { "content-type": "application/json" });
      res.end('{"error":"Request body too large"}');
      return;
    }

    const controller = new AbortController();
    this.activeControllers.add(controller);
    const requestId = randomUUID();
    let finished = false;

    const onClose = () => {
      if (!finished && !controller.signal.aborted) {
        controller.abort(new Error("Client disconnected"));
      }
    };
    res.on("close", onClose);

    try {
      const env: Record<string, string> = {};
      if (this.bridge.readEnv) {
        for (const key of this.activeConfig.envKeys) {
          const val = this.bridge.readEnv(key);
          if (typeof val === "string") env[key] = val;
        }
      }

      const providers = this.bridge.listProviders
        ? await this.bridge.listProviders(controller.signal).catch(() => [])
        : [];

      const initialRaw = await this.callGuest(
        this.capability.requestMethod,
        {
          requestId,
          method: (req.method ?? "GET").toUpperCase(),
          path: req.url ?? "/",
          listenPort: this.activePort ?? this.activeConfig.port,
          headers: normalizeHeaders(req),
          body,
          env,
          providers,
        },
        controller.signal,
      );
      let step = loopbackHttpStepSchema.parse(initialRaw);
      this.applyStep(res, step);

      let turns = 0;
      while (step.action.kind === "provider_turn") {
        if (++turns > MAX_TURNS_PER_REQUEST) {
          if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" });
          if (!res.writableEnded) res.end('{"error":"Exceeded maximum provider turns"}');
          finished = true;
          return;
        }

        const turnReq = step.action;
        if (!this.bridge.runProviderTurn) {
          const errStep = loopbackHttpStepSchema.parse(
            await this.callGuest(
              this.capability.continueMethod,
              {
                requestId,
                event: "error",
                status: 503,
                code: "provider_unavailable",
                message: "Host provider bridge is unavailable",
              },
              controller.signal,
            ),
          );
          this.applyStep(res, errStep);
          step = errStep;
          continue;
        }

        let nextStep: LoopbackHttpStep | null = null;
        let sawTerminalEvent = false;
        const turnAbort = new AbortController();
        const abortTurn = () => turnAbort.abort(controller.signal.reason);
        controller.signal.addEventListener("abort", abortTurn, { once: true });

        try {
          await this.bridge.runProviderTurn(
            {
              provider: turnReq.provider,
              ...(turnReq.model !== undefined ? { model: turnReq.model } : {}),
              prompt: turnReq.prompt,
              ...(turnReq.systemPrompt !== undefined ? { systemPrompt: turnReq.systemPrompt } : {}),
              stream: turnReq.stream,
              ...(turnReq.params !== undefined ? { params: turnReq.params } : {}),
            },
            async (turnEvent) => {
              if (turnEvent.event === "complete" || turnEvent.event === "error") {
                sawTerminalEvent = true;
              }
              const replyRaw = await this.callGuest(
                this.capability.continueMethod,
                { requestId, ...turnEvent },
                controller.signal,
              );
              const parsed = loopbackHttpStepSchema.parse(replyRaw);
              this.applyStep(res, parsed);
              if (parsed.action.kind !== "continue") {
                nextStep = parsed;
                turnAbort.abort();
              }
            },
            turnAbort.signal,
          );
        } catch (error) {
          if (!sawTerminalEvent && !nextStep && !controller.signal.aborted) {
            const replyRaw = await this.callGuest(
              this.capability.continueMethod,
              {
                requestId,
                event: "error",
                status: extractErrorStatus(error),
                code: extractErrorCode(error),
                message: error instanceof Error ? error.message : String(error),
              },
              controller.signal,
            );
            const parsed = loopbackHttpStepSchema.parse(replyRaw);
            this.applyStep(res, parsed);
            nextStep = parsed;
          }
        } finally {
          controller.signal.removeEventListener("abort", abortTurn);
        }

        if (controller.signal.aborted) {
          break;
        }

        if (!nextStep) {
          const replyRaw = await this.callGuest(
            this.capability.continueMethod,
            { requestId, event: "complete" },
            controller.signal,
          );
          const parsed = loopbackHttpStepSchema.parse(replyRaw);
          this.applyStep(res, parsed);
          nextStep = parsed;
        }

        step = nextStep;
      }

      if (controller.signal.aborted && !finished) {
        await this.callGuest(this.capability.continueMethod, {
          requestId,
          event: "abort",
        }).catch(() => undefined);
      }

      finished = true;
      if (!res.writableEnded) {
        res.end();
      }
    } finally {
      res.off("close", onClose);
      this.activeControllers.delete(controller);
    }
  }
}
