import { createHash, randomUUID } from "node:crypto";
import { readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";

export const postSchema = z.object({
  id: z.number().int().positive(),
  time: z.string(),
  author: z.string(),
  agentId: z.string().nullable(),
  recipients: z.array(z.string()),
  text: z.string(),
});
export type Post = z.infer<typeof postSchema>;
type Listener = (event: { posts: Post[] }) => Promise<void>;
const fileSchema = z.object({
  version: z.literal(1),
  workspaceId: z.string(),
  posts: z.array(postSchema),
});
const capacity = 250;

export class Boards {
  private readonly pending = new Map<string, Promise<unknown>>();
  private readonly listeners = new Map<string, Set<Listener>>();

  constructor(private readonly directory: string) {}

  private file(workspaceId: string) {
    const name = createHash("sha256").update(workspaceId).digest("hex");
    return path.join(this.directory, `${name}.json`);
  }

  // Serialize snapshot + listener registration with writes so a racing post appears exactly once.
  private async ordered<T>(workspaceId: string, run: () => Promise<T>) {
    const operation = (this.pending.get(workspaceId) ?? Promise.resolve()).then(run, run);
    this.pending.set(workspaceId, operation);
    try {
      return await operation;
    } finally {
      if (this.pending.get(workspaceId) === operation) this.pending.delete(workspaceId);
    }
  }

  async read(workspaceId: string): Promise<Post[]> {
    let raw: string;
    try {
      raw = await readFile(this.file(workspaceId), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const board = fileSchema.parse(JSON.parse(raw));
    if (board.workspaceId !== workspaceId) throw new Error("Board belongs to another workspace");
    return board.posts;
  }

  watch(workspaceId: string, push: Listener) {
    return this.ordered(workspaceId, async () => {
      await push({ posts: await this.read(workspaceId) });
      const listeners = this.listeners.get(workspaceId) ?? new Set<Listener>();
      this.listeners.set(workspaceId, listeners);
      listeners.add(push);
      return () => {
        listeners.delete(push);
        if (!listeners.size) this.listeners.delete(workspaceId);
      };
    });
  }

  append(workspaceId: string, input: Omit<Post, "id" | "time">, signal?: AbortSignal) {
    return this.ordered(workspaceId, async () => {
      const posts = await this.read(workspaceId);
      const post = { ...input, id: (posts.at(-1)?.id ?? 0) + 1, time: new Date().toISOString() };
      posts.push(post);
      if (posts.length > capacity) posts.shift();
      const file = this.file(workspaceId);
      const temp = `${file}.${randomUUID()}.tmp`;
      try {
        await writeFile(temp, JSON.stringify({ version: 1, workspaceId, posts }), {
          flag: "wx",
          mode: 0o600,
          signal,
        });
        await rename(temp, file);
      } catch (error) {
        await unlink(temp).catch(() => {});
        throw error;
      }
      for (const push of this.listeners.get(workspaceId) ?? []) {
        void push({ posts: [post] }).catch((error) => console.error("Board update failed", error));
      }
      return post;
    });
  }
}
