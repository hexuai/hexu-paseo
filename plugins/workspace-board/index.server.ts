import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { defineAgentTool, type PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import { Boards, postSchema, type Post } from "./server/board.js";

type Paseo = PluginServerContext["paseo"];
const workspace = z.object({ workspaceId: z.string().min(1) });
const message = z.object({ text: z.string().trim().min(1).max(4000) });
const watch = defineSubscription({
  name: "watch",
  permissions: "workspace.read",
  input: workspace,
  event: z.object({
    posts: z.array(postSchema),
    members: z
      .array(
        z.object({
          id: z.string(),
          name: z.string(),
          handle: z.string(),
          status: z.string(),
        }),
      )
      .optional(),
  }),
});
const post = defineRpc({
  name: "post",
  permissions: "workspace.write",
  input: workspace.extend(message.shape),
  output: z.object({ post: postSchema, failed: z.array(z.string()) }),
});

async function members(paseo: Paseo, workspaceId: string) {
  const roster: { id: string; name: string; status: string; handle: string }[] = [];
  let cursor: string | undefined;
  do {
    const { entries, pageInfo } = await paseo.agents.list({
      scope: "active",
      filter: { workspaceId },
      page: { limit: 200, cursor },
    });
    for (const { agent } of entries) {
      if (agent.workspaceId !== workspaceId || agent.archivedAt || agent.background) continue;
      const name = agent.title?.trim() || agent.id;
      const handle = name
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, "-")
        .replace(/^-+|-+$/g, "");
      roster.push({ id: agent.id, name, status: agent.status, handle });
    }
    cursor = pageInfo.nextCursor ?? undefined;
  } while (cursor);
  const names = new Set<string>();
  const duplicates = new Set(["all", "", ...roster.map((member) => member.id)]);
  for (const { handle } of roster) {
    if (names.has(handle)) duplicates.add(handle);
    names.add(handle);
  }
  for (const member of roster) {
    if (duplicates.has(member.handle)) member.handle = member.id;
  }
  return roster;
}

async function recipients(paseo: Paseo, workspaceId: string, text: string, sender: string | null) {
  // Only a leading address list wakes agents. Quoted messages and code stay inert.
  if (!text.startsWith("@")) return [];
  const addresses: string[] = [];
  for (const word of text.split(/\s+/)) {
    const match = /^@([\w-]+)[,:]?$/.exec(word);
    if (!match) break;
    addresses.push(match[1]);
  }
  if (!addresses.length) return [];
  const roster = await members(paseo, workspaceId);
  const ids = new Set<string>();
  for (const address of addresses) {
    const name = address.toLowerCase();
    const direct = roster.find((m) => m.id === address || m.handle === name);
    let matches = roster;
    if (name !== "all") {
      matches = direct ? [direct] : roster.filter((m) => m.handle.replace(/-\d+$/, "") === name);
    }
    if (!matches.length)
      throw new Error(`Unknown workspace address @${address}. Check the member list.`);
    for (const member of matches) if (member.id !== sender) ids.add(member.id);
  }
  return [...ids];
}

async function checkWorkspace(paseo: Paseo, workspaceId: string) {
  if (!(await paseo.workspaces.ref(workspaceId).refresh()))
    throw new Error("Workspace unavailable");
}

function requireWorkspace(id: string | null) {
  if (!id) throw new Error("This agent has no workspace");
  return id;
}

export default function contribute(server: PluginServerContext) {
  const boards = new Boards(server.dataDir);

  async function publish(
    paseo: Paseo,
    workspaceId: string,
    input: Pick<Post, "agentId" | "author" | "text">,
    signal?: AbortSignal,
  ) {
    const ids = await recipients(paseo, workspaceId, input.text, input.agentId);
    const saved = await boards.append(workspaceId, { ...input, recipients: ids }, signal);
    const delivery = await Promise.allSettled(
      ids.map((id) =>
        paseo.agents
          .ref(id)
          .send(
            `[Workspace board #${saved.id} from ${saved.author}] ${saved.text}\nReply publicly with post_workspace_board if needed. No acknowledgement required.`,
            { activeTurnBehavior: "queue", sourceAgentId: input.agentId ?? undefined },
          ),
      ),
    );
    return { post: saved, failed: ids.filter((_, i) => delivery[i].status === "rejected") };
  }

  server.handle(watch, async ({ workspaceId }, { paseo, push }) => {
    await checkWorkspace(paseo, workspaceId);
    const roster = await members(paseo, workspaceId);
    let initial = true;
    return boards.watch(workspaceId, ({ posts }) => {
      const snapshot = initial;
      initial = false;
      return push(snapshot ? { posts, members: roster } : { posts });
    });
  });
  server.handle(post, async ({ workspaceId, text }, { account, paseo }) => {
    await checkWorkspace(paseo, workspaceId);
    return publish(paseo, workspaceId, { agentId: null, author: account.label, text });
  });

  const readBoard = defineAgentTool({
    name: "read_workspace_board",
    description:
      "Read this workspace's shared posts and agent handles. Returns recent posts, or the next page after a post number.",
    input: z.object({
      after: z.number().int().nonnegative().optional(),
      limit: z.number().int().min(1).max(50).optional(),
    }),
    async execute({ after, limit = 20 }, { agent, paseo }) {
      const workspaceId = requireWorkspace(agent.workspaceId);
      const [posts, roster] = await Promise.all([
        boards.read(workspaceId),
        members(paseo, workspaceId),
      ]);
      const page =
        after === undefined
          ? posts.slice(-limit)
          : posts.filter((p) => p.id > after).slice(0, limit);
      return {
        structuredContent: {
          self: agent.id,
          members: roster,
          posts: page,
          oldest: posts[0]?.id ?? 0,
          latest: posts.at(-1)?.id ?? 0,
        },
      };
    },
  });
  const postBoard = defineAgentTool({
    name: "post_workspace_board",
    description:
      "Share a brief, blocker or result in this workspace. Start with @handle, @group (numbered workers), or @all to queue turns for those agents. Use read_workspace_board for handles. Check failed deliveries before retrying.",
    input: message,
    async execute({ text }, { agent, paseo, signal }) {
      return {
        structuredContent: await publish(
          paseo,
          requireWorkspace(agent.workspaceId),
          { agentId: agent.id, author: agent.title || agent.id, text },
          signal,
        ),
      };
    },
  });
  return server.addHook("agent.open.before", async ({ request }) => {
    const { capabilities } = request;
    if (!request.workspaceId || !capabilities.tools || request.purpose !== "interactive") return;
    const blocked = new Set(capabilities.disabledTools);
    if (blocked.has("list_agents")) return;
    const offered = blocked.has("send_agent_prompt") ? [readBoard] : [readBoard, postBoard];
    const tools = offered.filter((tool) => !blocked.has(tool.name));
    return { ...request, tools: [...request.tools, ...tools] };
  });
}
