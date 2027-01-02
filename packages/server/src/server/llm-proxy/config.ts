import { z } from "zod";

const envName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/u);
const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/u);
const model = z.string().min(1).max(512);
const target = z.object({ provider: id, model }).strict();

export function chatCompletionUrl(baseUrl: string): string {
  const url = new URL(baseUrl);
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error("Expected an HTTP(S) base URL without credentials, query, or fragment");
  }
  url.pathname = url.pathname.replace(/\/+$/u, "") + "/chat/completions";
  return url.href;
}

export const LlmProxyConfigSchema = z
  .object({
    enabled: z.boolean().optional(),
    port: z.number().int().min(1).max(65535).optional(),
    tokenEnv: envName.optional(),
    providers: z
      .record(
        id,
        z
          .object({
            baseUrl: z.string().refine((value) => {
              try {
                chatCompletionUrl(value);
                return true;
              } catch {
                return false;
              }
            }, "Expected an HTTP(S) base URL without credentials, query, or fragment"),
            apiKeyEnv: envName.optional(),
            models: z.array(model).min(1),
          })
          .strict(),
      )
      .optional(),
    fallbackChain: z.array(target).max(16).optional(),
    aliases: z.record(id, z.array(target).min(1).max(16)).optional(),
  })
  .strict();

export type LlmProxyConfig = z.infer<typeof LlmProxyConfigSchema>;
export const DEFAULT_LLM_PROXY_PORT = 17922;
