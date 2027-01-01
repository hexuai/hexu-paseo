import { cp, lstat, mkdir, mkdtemp, readdir, rename, rm, rmdir } from "node:fs/promises";
import path from "node:path";

async function directoryEntries(directory: string): Promise<string[] | undefined> {
  try {
    return (await lstat(directory)).isDirectory() ? await readdir(directory) : undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

export async function restoreLegacyPluginStorage(root: string, pluginId: string): Promise<void> {
  const source = path.join(root, `paseo-${pluginId}`);
  const target = path.join(root, pluginId);
  if ((await directoryEntries(target))?.length !== 0 || !(await directoryEntries(source))?.length)
    return;

  await mkdir(root, { recursive: true });
  const staging = await mkdtemp(path.join(root, ".migrate-stage."));
  const copy = path.join(staging, "storage");
  try {
    await cp(source, copy, {
      recursive: true,
      force: false,
      errorOnExist: true,
      verbatimSymlinks: true,
    });
    // Remove only an empty target so the staged directory can be renamed on Windows too.
    try {
      await rmdir(target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    await rename(copy, target);
  } catch (error) {
    // A concurrently populated destination takes precedence.
    if ((await directoryEntries(target))?.length === 0) throw error;
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
