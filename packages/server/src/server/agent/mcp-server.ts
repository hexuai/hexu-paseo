import type {
  CallToolResult,
  McpServer,
  ServerContext,
  StandardSchemaWithJSON,
} from "@modelcontextprotocol/server";

import { createPaseoMcpServer } from "./mcp-server-core.js";
import { createPaseoToolCatalog, type PaseoToolHostDependencies } from "./tools/paseo-tools.js";

export type AgentMcpServerOptions = PaseoToolHostDependencies;

export { createPaseoMcpServer };

export async function createAgentMcpServer(
  options: AgentMcpServerOptions,
  registration?: { lazyTools?: boolean },
): Promise<McpServer> {
  return createPaseoMcpServer(
    await createPaseoToolCatalog(options),
    { name: "agent-mcp", version: "2.0.0" },
    registration,
  );
}

/** An MCP server that serves exactly the tools in `catalog`, even when it has none. */
export async function createPaseoMcpServer(
  catalog: PaseoToolCatalog,
  info: { name: string; version: string },
): Promise<McpServer> {
  const { McpServer } = await import("@modelcontextprotocol/server");
  // Declaring the capability up front keeps tools/list answering with an empty list.
  const server = new McpServer(info, { capabilities: { tools: {} } });

  for (const tool of catalog.tools.values()) {
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        // Paseo declares tool schemas through the `zod` root entry; the SDK types
        // its input schema through the `zod/v4` core entry. Both are the same zod
        // runtime, but the two entry points carry distinct type identities, so a
        // single narrowing cast is required at this boundary.
        inputSchema: tool.inputSchema as StandardSchemaWithJSON,
      },
      async (args: unknown, context?: McpToolContext) =>
        toMcpToolResult(
          await catalog.executeTool(tool.name, args, {
            signal: context?.mcpReq?.signal,
            notifyProgress: createProgressNotifier(context),
          }),
        ),
    );
  }

  return server;
}
