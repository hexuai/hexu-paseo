import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { Boards } from "./board.js";

test("concurrent posts and subscriptions stay ordered across a reload", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "paseo-board-"));
  const boards = new Boards(dir);
  const workspace = "../alpha";
  const input = { agentId: null, author: "User", recipients: [], text: "A" };
  try {
    const ids: number[] = [];
    const [, unsubscribe] = await Promise.all([
      boards.append(workspace, input),
      boards.watch(workspace, async ({ posts }) => {
        ids.push(...posts.map((p) => p.id));
      }),
      boards.append(workspace, { ...input, text: "B" }),
    ]);
    unsubscribe();
    await boards.append(workspace, { ...input, text: "C" });
    expect(ids).toEqual([1, 2]);
    expect((await new Boards(dir).read(workspace)).map((p) => p.text)).toEqual(["A", "B", "C"]);
    expect(await boards.read("alpha")).toEqual([]);
    const files = await readdir(dir);
    expect(files).toHaveLength(1);
    const file = path.join(dir, files[0]);
    if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600);

    const posts = Array.from({ length: 250 }, (_, n) => ({
      ...input,
      id: n + 1,
      time: new Date(0).toISOString(),
    }));
    await writeFile(file, JSON.stringify({ version: 1, workspaceId: workspace, posts }));
    expect((await boards.append(workspace, input)).id).toBe(251);
    const retained = await boards.read(workspace);
    expect(retained).toHaveLength(250);
    expect(retained[0].id).toBe(2);

    const newer = JSON.stringify({ version: 2, workspaceId: workspace, posts: [] });
    await writeFile(file, newer);
    await expect(boards.append(workspace, input)).rejects.toThrow();
    expect(await readFile(file, "utf8")).toBe(newer);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
