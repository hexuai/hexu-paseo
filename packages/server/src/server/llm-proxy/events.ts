const RETRYABLE_CODES = new Set([
  "billing_hard_limit_reached",
  "insufficient_quota",
  "internal_server_error",
  "overloaded_error",
  "quota_exceeded",
  "rate_limit_error",
  "rate_limit_exceeded",
  "server_error",
  "service_unavailable",
]);

export function retryable(status: number, error?: unknown): boolean {
  if (status === 429 || (status >= 500 && status <= 599)) return true;
  if (typeof error !== "object" || error === null) return false;
  const { code, type } = error as { code?: unknown; type?: unknown };
  return [code, type].some((value) => typeof value === "string" && RETRYABLE_CODES.has(value));
}

export class UpstreamFailure extends Error {
  constructor(
    readonly status: number,
    readonly canFallback = retryable(status),
  ) {
    super("Upstream request failed");
  }
}

export async function* completionEvents(body: ReadableStream<Uint8Array>) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) throw new UpstreamFailure(502);
      pending += decoder.decode(value, { stream: true });
      let delimiter: RegExpExecArray | null;
      while ((delimiter = /\r?\n\r?\n/u.exec(pending))) {
        const raw = pending.slice(0, delimiter.index + delimiter[0].length);
        pending = pending.slice(raw.length);
        if (raw.length > 1024 * 1024) throw new UpstreamFailure(502);
        const lines = raw.split(/\r?\n/u);
        const data = lines
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).replace(/^ /u, ""))
          .join("\n");
        if (data === "[DONE]") {
          yield { raw, output: true };
          return;
        }
        if (!data) {
          yield { raw, output: false };
          continue;
        }
        const event = JSON.parse(data);
        if (event?.error || lines.some((line) => /^event: ?error$/u.test(line))) {
          const canFallback = retryable(0, event?.error ?? event);
          throw new UpstreamFailure(canFallback ? 503 : 502, canFallback);
        }
        if (!Array.isArray(event?.choices)) throw new UpstreamFailure(502);
        const output = event.choices.some(
          (choice: { delta?: Record<string, unknown>; finish_reason?: unknown }) =>
            choice.finish_reason != null ||
            Object.entries(choice.delta ?? {}).some(
              ([key, value]) =>
                key !== "role" &&
                value != null &&
                (Array.isArray(value) ? value.length > 0 : value !== ""),
            ),
        );
        yield { raw, output };
      }
      if (pending.length > 1024 * 1024) throw new UpstreamFailure(502);
    }
  } finally {
    void reader.cancel().catch(() => undefined);
  }
}
