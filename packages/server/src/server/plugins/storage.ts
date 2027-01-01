import { constants } from "node:fs";
import { lstat, mkdir, mkdtemp, open, opendir, realpath, rename } from "node:fs/promises";
import path from "node:path";
import type { PluginStorageOperation, PluginStorageResult } from "@getpaseo/protocol/messages";

const scopes = ["settings", "data"] as const;
type Scope = (typeof scopes)[number];
const maxEntries = 500;
const maxDepth = 16;
const maxPreviewBytes = 512 * 1024;

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

function parts(relative: string): string[] {
  const segments = relative.split("/");
  if (
    segments.length > maxDepth ||
    segments.some(
      (segment) =>
        !segment ||
        segment === "." ||
        segment === ".." ||
        /[\\:\x00]/.test(segment) ||
        (process.platform === "win32" && /[. ]$/.test(segment)),
    )
  ) {
    throw new Error("Invalid plugin storage path");
  }
  return segments;
}

async function metadata(target: string) {
  const stat = await lstat(target);
  if (stat.isSymbolicLink()) throw new Error("Plugin storage symlinks are not supported");
  return stat;
}

/** Keep each Linux directory pinned while resolving its children. */
async function inDirectory<T>(directory: string, work: (base: string) => Promise<T>): Promise<T> {
  const stat = await metadata(directory);
  if (!stat.isDirectory()) throw new Error("Expected a plugin storage directory");
  if (process.platform !== "linux") {
    if ((await realpath(directory)) !== directory)
      throw new Error("Unsafe plugin storage directory");
    return work(directory);
  }
  const handle = await open(
    directory,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  try {
    return await work(`/proc/self/fd/${handle.fd}`);
  } finally {
    await handle.close();
  }
}

async function beneath<T>(
  base: string,
  segments: readonly string[],
  work: (target: string) => Promise<T>,
): Promise<T> {
  const [name, ...rest] = segments;
  if (!name) throw new Error("Missing plugin storage path");
  const target = path.join(base, name);
  if (!rest.length) return work(target);
  return inDirectory(target, (directory) => beneath(directory, rest, work));
}

export async function managePluginStorage(
  home: string,
  pluginId: string,
  operation: PluginStorageOperation,
): Promise<PluginStorageResult> {
  if (!/^[a-z][a-z0-9-]*$/.test(pluginId) || pluginId.length > 128) {
    throw new Error("Invalid plugin ID");
  }

  const relative = "path" in operation ? parts(operation.path) : [];
  const canonicalHome = await realpath(home);
  const roots = {
    settings: path.join(canonicalHome, "plugin-settings", pluginId),
    data: path.join(canonicalHome, "plugin-data", pluginId),
  };

  return inDirectory(canonicalHome, async (base): Promise<PluginStorageResult> => {
    if (operation.kind === "list") {
      const entries: Extract<PluginStorageResult, { kind: "list" }>["entries"] = [];
      let totalBytes = 0;
      let truncated = false;
      let scanned = 0;
      async function scan(directory: string, scope: Scope, prefix: string, depth: number) {
        await inDirectory(directory, async (directoryBase) => {
          const children = await opendir(directoryBase);
          for await (const child of children) {
            if (++scanned > maxEntries) {
              truncated = true;
              break;
            }
            if (child.isSymbolicLink()) continue;
            const target = path.join(directoryBase, child.name);
            const relativePath = prefix + child.name;
            let stat;
            try {
              parts(relativePath);
              stat = await lstat(target);
            } catch (error) {
              if (missing(error)) continue;
              if (error instanceof Error && error.message === "Invalid plugin storage path")
                continue;
              throw error;
            }
            if (!stat.isDirectory() && !stat.isFile()) continue;
            const size = stat.isFile() ? stat.size : 0;
            entries.push({
              scope,
              path: relativePath,
              size,
              modifiedAt: stat.mtime.toISOString(),
              directory: stat.isDirectory(),
            });
            totalBytes += size;
            if (stat.isDirectory()) {
              if (depth < maxDepth) await scan(target, scope, relativePath + "/", depth + 1);
              else truncated = true;
            }
          }
        });
      }
      for (const scope of scopes) {
        try {
          await beneath(base, [`plugin-${scope}`, pluginId], (root) => scan(root, scope, "", 1));
        } catch (error) {
          if (!missing(error)) throw error;
        }
      }
      entries.sort((a, b) => a.scope.localeCompare(b.scope) || a.path.localeCompare(b.path));
      return { kind: "list", roots, entries, totalBytes, truncated };
    }

    if (operation.kind === "preview") {
      return beneath(base, [`plugin-${operation.scope}`, pluginId, ...relative], async (target) => {
        const stat = await metadata(target);
        if (!stat.isFile() || stat.nlink !== 1) throw new Error("Expected a regular plugin file");
        const file = await open(
          target,
          constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
        );
        try {
          const opened = await file.stat();
          if (!opened.isFile() || opened.nlink !== 1)
            throw new Error("Expected a regular plugin file");
          const buffer = Buffer.alloc(maxPreviewBytes + 1);
          let length = 0;
          while (length < buffer.length) {
            const { bytesRead } = await file.read(buffer, length, buffer.length - length, length);
            if (!bytesRead) break;
            length += bytesRead;
          }
          const truncated = length > maxPreviewBytes;
          const bytes = buffer.subarray(0, Math.min(length, maxPreviewBytes));
          if (bytes.includes(0)) return { kind: "preview", binary: true, truncated };
          try {
            const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes, {
              stream: truncated,
            });
            return { kind: "preview", text, binary: false, truncated };
          } catch {
            return { kind: "preview", binary: true, truncated };
          }
        } finally {
          await file.close();
        }
      });
    }

    const selected = operation.scope === "all" ? scopes : [operation.scope];
    const backupRoot = path.join(base, "cleanup-backups");
    await mkdir(backupRoot, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
    return inDirectory(backupRoot, async (backupBase) => {
      // Rename is the deletion and backup in one atomic operation. A failed rename leaves the source.
      const backup = await mkdtemp(
        path.join(backupBase, `plugin-storage-${pluginId}-${Date.now()}-`),
      );
      const backupPath = path.join(canonicalHome, "cleanup-backups", path.basename(backup));
      try {
        await inDirectory(backup, async (destination) => {
          for (const scope of selected) {
            try {
              await beneath(base, [`plugin-${scope}`, pluginId, ...relative], async (target) => {
                const stat = await metadata(target);
                if (!stat.isFile() && !stat.isDirectory())
                  throw new Error("Unsupported storage entry");
                if (!relative.length && !stat.isDirectory())
                  throw new Error("Expected a plugin directory");
                const saved = path.join(destination, scope, ...relative);
                if (relative.length)
                  await mkdir(path.dirname(saved), { recursive: true, mode: 0o700 });
                await rename(target, saved);
              });
            } catch (error) {
              if (operation.kind !== "clear" || !missing(error)) throw error;
            }
          }
        });
      } catch (error) {
        throw new Error(`Storage change failed (backup: ${backupPath}): ${String(error)}`);
      }
      return { kind: "changed", backupPath };
    });
  });
}
