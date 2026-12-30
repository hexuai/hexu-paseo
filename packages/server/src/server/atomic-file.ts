import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

export interface AtomicFileHandle {
  writeFile: (data: string | Uint8Array, options?: BufferEncoding | null) => Promise<void>;
  sync: () => Promise<void>;
  close: () => Promise<void>;
}

export interface AtomicFileRuntime {
  platform: NodeJS.Platform;
  open: (filePath: string, flags: string) => Promise<AtomicFileHandle>;
  rename: (source: string, destination: string) => Promise<void>;
  rm: (filePath: string, options: { force: boolean }) => Promise<void>;
  now: () => number;
  sleep: (milliseconds: number) => Promise<void>;
}

const runtime: AtomicFileRuntime = {
  platform: process.platform,
  open: fs.open,
  rename: fs.rename,
  rm: fs.rm,
  now: () => performance.now(),
  sleep,
};

async function writeHandlePayload(
  handle: AtomicFileHandle,
  data: string | NodeJS.ArrayBufferView | Iterable<string>,
): Promise<void> {
  if (typeof data === "string") {
    await handle.writeFile(data, "utf8");
    return;
  }
  if (ArrayBuffer.isView(data)) {
    const bytes =
      data instanceof Uint8Array
        ? data
        : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    await handle.writeFile(bytes);
    return;
  }
  for (const chunk of data) {
    if (chunk.length > 0) {
      await handle.writeFile(chunk, "utf8");
    }
  }
}

export async function writeFileAtomic(
  filePath: string,
  data: string | NodeJS.ArrayBufferView | Iterable<string>,
  operations: Partial<AtomicFileRuntime> = runtime,
): Promise<void> {
  const resolved: AtomicFileRuntime =
    operations === runtime ? runtime : { ...runtime, ...operations };
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tempPath = path.join(
    path.dirname(filePath),
    `.${path.basename(filePath)}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`,
  );
  let handle: AtomicFileHandle | null = null;
  let flushed = false;
  try {
    try {
      handle = await resolved.open(tempPath, "w");
      await writeHandlePayload(handle, data);
      await handle.sync();
      flushed = true;
    } finally {
      if (handle) {
        if (flushed) {
          await handle.close();
        } else {
          await handle.close().catch(() => undefined);
        }
      }
    }
    await replaceFile(tempPath, filePath, resolved);
  } catch (error) {
    await resolved.rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

/** Puts a finished file on disk. Porffor's `node:fs` ignores `writeFile`'s `flush` option. */
export async function flushFile(filePath: string): Promise<void> {
  const handle = await fs.open(filePath, "r+");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/**
 * Overwrites a user's file in one step, so a crash or a full disk leaves the old contents. Keeps
 * its mode and a symlink to it. Writes in place where a new file would differ in more than its
 * contents: a device or pipe, a hard link, another owner, or a folder that takes no new files.
 */
export async function overwriteFile(filePath: string, data: string): Promise<void> {
  const stats = await fs.stat(filePath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!stats?.isFile() || stats.nlink > 1) {
    await fs.writeFile(filePath, data, "utf8");
    return;
  }
  // Replacing needs no write permission on the file itself; overwriting does.
  await fs.access(filePath, fs.constants.W_OK);
  const target = await fs.realpath(filePath);
  const temporary = path.join(path.dirname(target), `.paseo-${randomUUID()}.tmp`);
  const handle = await fs
    .open(temporary, "wx", stats.mode)
    .catch((error: NodeJS.ErrnoException) => {
      if (["EACCES", "EPERM", "EROFS"].includes(error.code ?? "")) return null;
      throw error;
    });
  let isReplaced = false;
  try {
    const created = await handle?.stat();
    if (handle && created?.uid === stats.uid && created.gid === stats.gid) {
      if (process.platform !== "win32") await handle.chmod(stats.mode & 0o7777);
      await handle.writeFile(data, "utf8");
      await handle.sync();
      isReplaced = true;
    }
  } finally {
    await handle?.close();
    if (handle && !isReplaced) await fs.rm(temporary, { force: true });
  }
  if (!isReplaced) {
    await fs.writeFile(filePath, data, "utf8");
    return;
  }
  try {
    await replaceFile(temporary, target, runtime);
  } catch (error) {
    await fs.rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

/**
 * Renames, but fails with `EEXIST` if a file took the name since the caller looked: `rename` would
 * replace it. A folder needs no such care, since `rename` refuses one that holds anything.
 */
export async function renameToFreeName(source: string, target: string): Promise<void> {
  if (!(await fs.lstat(source)).isFile()) {
    await fs.rename(source, target);
    return;
  }
  try {
    await fs.link(source, target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw error;
    // No hard links on this file system, or not to this file.
    await fs.rename(source, target);
    return;
  }
  try {
    await fs.unlink(source);
  } catch (error) {
    await fs.unlink(target);
    throw error;
  }
}

export type WindowsRenameRuntime = Pick<AtomicFileRuntime, "platform" | "rename" | "now" | "sleep">;

export async function renameWithWindowsRetry(
  source: string,
  destination: string,
  operations: Partial<WindowsRenameRuntime> = runtime,
): Promise<void> {
  const resolved: WindowsRenameRuntime =
    operations === runtime ? runtime : { ...runtime, ...operations };
  await replaceFile(source, destination, resolved);
}

async function replaceFile(
  source: string,
  destination: string,
  operations: WindowsRenameRuntime,
): Promise<void> {
  // Windows readers/scanners can briefly deny replacement. Yield with backoff,
  // but keep interactive persistence failures bounded to a one-second retry budget.
  const deadline = operations.now() + 1000;
  let delay = 10;
  for (;;) {
    try {
      await operations.rename(source, destination);
      return;
    } catch (error) {
      if (
        operations.platform !== "win32" ||
        !(error instanceof Error) ||
        !("code" in error) ||
        !["EPERM", "EACCES", "EBUSY"].includes(String(error.code))
      ) {
        throw error;
      }
      const remaining = deadline - operations.now();
      if (remaining <= 0) throw error;
      await operations.sleep(Math.min(delay, remaining));
      if (operations.now() >= deadline) throw error;
      delay = Math.min(delay * 2, 100);
    }
  }
}

export async function writeJsonFileAtomic(
  filePath: string,
  value: unknown,
  operations: Partial<AtomicFileRuntime> = runtime,
): Promise<void> {
  await writeFileAtomic(filePath, JSON.stringify(value, null, 2), operations);
}

const JSON_ARRAY_FLUSH_THRESHOLD = 2 * 1024 * 1024;

/** Writes a JSON array without constructing a string the size of the registry. */
export async function writeJsonArrayFileAtomic(
  filePath: string,
  records: readonly unknown[],
): Promise<void> {
  function* chunks(): Iterable<string> {
    let buffered = "[";
    for (let i = 0; i < records.length; i++) {
      const record = JSON.stringify(records[i]) ?? "null";
      buffered += i === 0 ? `\n  ${record}` : `,\n  ${record}`;
      if (buffered.length >= JSON_ARRAY_FLUSH_THRESHOLD) {
        yield buffered;
        buffered = "";
      }
    }
    yield buffered + (records.length ? "\n]" : "]");
  }

  await writeFileAtomic(filePath, chunks());
}
