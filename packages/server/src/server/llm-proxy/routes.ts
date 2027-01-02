import type { ProviderOverride } from "../agent/provider-launch-config.js";
import { chatCompletionUrl, type LlmProxyConfig } from "./config.js";

export interface ProxyTarget {
  provider: string;
  model: string;
  url: string;
  apiKey?: string;
}

function configuredModels(
  config: LlmProxyConfig,
  overrides: Record<string, ProviderOverride> | undefined,
  env: NodeJS.ProcessEnv,
): Map<string, ProxyTarget> {
  const models = new Map<string, ProxyTarget>();
  const addProvider = (provider: string, baseUrl: string, ids: string[], apiKey?: string) => {
    // Provider IDs appear in HTTP headers and diagnostic logs.
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/u.test(provider)) return;
    const url = chatCompletionUrl(baseUrl);
    for (const model of ids) {
      models.set(`${provider}/${model}`, { provider, model, url, apiKey });
    }
  };

  for (const [provider, override] of Object.entries(overrides ?? {})) {
    if (override.enabled === false || Object.hasOwn(config.providers ?? {}, provider)) continue;
    const baseUrl = override.env?.OPENAI_BASE_URL;
    const ids = [...(override.models ?? []), ...(override.additionalModels ?? [])].map(
      ({ id }) => id,
    );
    if (baseUrl && ids.length) {
      // Reuse only this provider's configured key. A daemon-wide key could belong to another host.
      addProvider(provider, baseUrl, ids, override.env?.OPENAI_API_KEY || undefined);
    }
  }

  for (const [provider, spec] of Object.entries(config.providers ?? {})) {
    const key = spec.apiKeyEnv ? env[spec.apiKeyEnv] : undefined;
    if (spec.apiKeyEnv && !key)
      throw new Error(`Proxy provider ${provider} is missing its API key`);
    addProvider(provider, spec.baseUrl, spec.models, key);
  }

  return models;
}

export function resolveProxyRoutes(
  config: LlmProxyConfig,
  overrides: Record<string, ProviderOverride> | undefined,
  env: NodeJS.ProcessEnv,
): Map<string, ProxyTarget[]> {
  const models = configuredModels(config, overrides, env);
  const resolve = ({ provider, model }: { provider: string; model: string }) => {
    const target = models.get(`${provider}/${model}`);
    if (!target) throw new Error("Proxy route refers to an unconfigured provider or model");
    return target;
  };
  const fallback = (config.fallbackChain ?? []).map(resolve);
  const chain = (targets: ProxyTarget[]) => [...new Set([...targets, ...fallback])];
  const routes = new Map<string, ProxyTarget[]>();
  const byModel = new Map<string, ProxyTarget[]>();
  for (const [id, target] of models) {
    routes.set(id, chain([target]));
    const sameModel = byModel.get(target.model) ?? [];
    sameModel.push(target);
    byModel.set(target.model, sameModel);
  }
  for (const [model, targets] of byModel) {
    if (targets.length === 1 && !routes.has(model)) routes.set(model, chain(targets));
  }
  if (fallback.length) routes.set("default", chain([]));
  for (const [alias, targets] of Object.entries(config.aliases ?? {})) {
    routes.set(alias, chain(targets.map(resolve)));
  }
  return routes;
}
