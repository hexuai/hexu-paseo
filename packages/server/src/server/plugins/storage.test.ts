import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { beforeEach, expect, test } from "vitest";
import { createTempDir } from "../../test-utils/temp-dir.js";
import { managePluginStorage } from "./storage.js";

let home: string;
const pluginId = "retained-plugin";
const settings = "plugin-settings/retained-plugin";
const data = "plugin-data/retained-plugin";

beforeEach(async () => {
  home = await createTempDir("plugin-storage-test-");
  await mkdir(path.join(home, data, "nested"), { recursive: true });
  await mkdir(path.join(home, settings), { recursive: true });
  await writeFile(path.join(home, settings, "config.json"), "{}");
  await writeFile(path.join(home, data, "nested/file.txt"), "hello");
});

test("lists both scopes and previews bounded UTF-8", async () => {
  expect(await managePluginStorage(home, pluginId, { kind: "list" })).toMatchObject({
    kind: "list",
    totalBytes: 7,
    entries: [
      { scope: "data", path: "nested", directory: true },
      { scope: "data", path: "nested/file.txt", size: 5 },
      { scope: "settings", path: "config.json", size: 2 },
    ],
  });
  const preview = (relative: string) =>
    managePluginStorage(home, pluginId, { kind: "preview", scope: "data", path: relative });
  expect(await preview("nested/file.txt")).toEqual({
    kind: "preview",
    binary: false,
    truncated: false,
    text: "hello",
  });
  await writeFile(path.join(home, data, "binary"), Buffer.from([0, 255]));
  expect(await preview("binary")).toMatchObject({ binary: true });
  await writeFile(path.join(home, data, "large"), "é".repeat(512 * 1024));
  const result = await preview("large");
  expect(result).toMatchObject({ kind: "preview", binary: false, truncated: true });
  if (result.kind === "preview") expect(Buffer.byteLength(result.text ?? "")).toBe(512 * 1024);
});

test("rejects traversal and symlink parents", async () => {
  const preview = (relative: string) =>
    managePluginStorage(home, pluginId, { kind: "preview", scope: "data", path: relative });
  await expect(preview("../retained-plugin/nested/file.txt")).rejects.toThrow("Invalid");
  await expect(managePluginStorage(home, "..", { kind: "list" })).rejects.toThrow("Invalid");
  await symlink(path.join(home, settings), path.join(home, data, "linked"), "junction");
  await expect(preview("linked/config.json")).rejects.toThrow("symlink");
  await expect(
    managePluginStorage(home, pluginId, {
      kind: "delete",
      scope: "data",
      path: "linked",
    }),
  ).rejects.toThrow("symlink");
  expect(await readFile(path.join(home, settings, "config.json"), "utf8")).toBe("{}");
});

test("backs up a deleted subpath and both cleared scopes", async () => {
  const deleted = await managePluginStorage(home, pluginId, {
    kind: "delete",
    scope: "data",
    path: "nested/file.txt",
  });
  if (deleted.kind !== "changed") throw new Error("Expected a backup");
  expect(await readFile(path.join(deleted.backupPath, "data/nested/file.txt"), "utf8")).toBe(
    "hello",
  );
  await expect(readFile(path.join(home, data, "nested/file.txt"))).rejects.toMatchObject({
    code: "ENOENT",
  });

  await writeFile(path.join(home, data, "remaining"), "data");
  const cleared = await managePluginStorage(home, pluginId, { kind: "clear", scope: "all" });
  if (cleared.kind !== "changed") throw new Error("Expected a backup");
  expect(await readFile(path.join(cleared.backupPath, "settings/config.json"), "utf8")).toBe("{}");
  expect(await readFile(path.join(cleared.backupPath, "data/remaining"), "utf8")).toBe("data");
  expect(await managePluginStorage(home, pluginId, { kind: "list" })).toMatchObject({
    entries: [],
  });
});

test("preserves the source when the backup directory is a symlink", async () => {
  const destination = await createTempDir("plugin-storage-target-");
  await symlink(destination, path.join(home, "cleanup-backups"), "junction");
  await expect(
    managePluginStorage(home, pluginId, {
      kind: "clear",
      scope: "settings",
    }),
  ).rejects.toThrow("symlink");
  expect(await readFile(path.join(home, settings, "config.json"), "utf8")).toBe("{}");
});
