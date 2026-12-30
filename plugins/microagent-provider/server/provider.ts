import {
  runAcpProvider,
  type AcpModeMetadata,
  type AcpTransformer,
} from "@getpaseo/plugin/server/acp";
import type { ProviderEvent, ProviderRegistration } from "@getpaseo/plugin/server/provider";
import { microagentConfigFingerprint } from "./config.js";
import {
  MICROAGENT_DOCS_URL,
  checkMicroagentStatus,
  mapMicroagentProviderError,
} from "./health.js";
import { createMicroagentInstallation } from "./installation.js";
import { mapMicroagentToolCall, mapMicroagentToolCallTimeline } from "./tool-calls.js";

// Microagent executes configured tools without ACP permission prompts in both modes.
// Marking `auto` unattended lets scheduled and unattended Paseo tasks run cleanly.
const modeMetadata: Readonly<Record<string, AcpModeMetadata>> = {
  auto: {
    label: "Auto",
    permissionTier: "dangerous",
    colorTier: "dangerous",
    isUnattended: true,
    icon: "ShieldOff",
  },
  code: {
    label: "Code",
    permissionTier: "dangerous",
    colorTier: "dangerous",
    isUnattended: true,
    icon: "ShieldOff",
  },
};

const microagentTransformer: AcpTransformer = {
  toolCall: mapMicroagentToolCall,
  toolCallTimeline: mapMicroagentToolCallTimeline,
};

function mapProviderEventError(event: ProviderEvent): ProviderEvent {
  switch (event.type) {
    case "request.failed":
    case "session.runtime_failed":
      return { ...event, error: mapMicroagentProviderError(event.error) };
    case "session.closed":
    case "session.turn":
      return event.error ? { ...event, error: mapMicroagentProviderError(event.error) } : event;
    case "session.prompt_result":
      return event.result.type === "failed"
        ? {
            ...event,
            result: { type: "failed", error: mapMicroagentProviderError(event.result.error) },
          }
        : event;
    default:
      return event;
  }
}

export function createMicroagentProvider(): ProviderRegistration {
  const provider = runAcpProvider({
    id: "microagent",
    label: "Microagent",
    description: "Tiny OpenAI-compatible coding agent via `microagent acp`",
    icon: "icon.svg",
    command: ["microagent", "acp"],
    acpOptions: {
      modeMetadata,
    },
    transformers: [microagentTransformer],
  });

  return {
    ...provider,
    docsUrl: MICROAGENT_DOCS_URL,
    installation: createMicroagentInstallation(),
    status: (request) => checkMicroagentStatus(request),
    async getCatalogCacheKey(options) {
      const key = await provider.getCatalogCacheKey?.(options);
      if (key === undefined || !options.launch) return key;
      const configFingerprint = await microagentConfigFingerprint(options.launch);
      return `microagent-config:${configFingerprint}:${key}`;
    },
    async connect(request) {
      const connection = await provider.connect(request);
      // Microagent holds ACP sessions in memory per process (`loadSession: false`), so listing
      // sessions on a fresh process always returns []. Avoid spawning a probe process during
      // Import Sessions unless a future Microagent release advertises persistent sessions.
      const capabilities = connection.capabilities.includes("session.persistence")
        ? connection.capabilities
        : connection.capabilities.filter((capability) => capability !== "session.list");
      const allowed = new Set(capabilities);
      return {
        version: connection.version,
        capabilities,
        send: (input) => connection.send(input),
        onEvent(listener) {
          return connection.onEvent((event) => {
            const mapped = mapProviderEventError(event);
            if (
              mapped.type === "session.opened" &&
              mapped.capabilities.some((capability) => !allowed.has(capability))
            ) {
              listener({
                ...mapped,
                capabilities: mapped.capabilities.filter((capability) => allowed.has(capability)),
              });
              return;
            }
            listener(mapped);
          });
        },
        close: () => connection.close(),
      };
    },
  };
}
