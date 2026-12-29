import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { resolveNativeWorkerBinary } from "./native-worker-resolution.js";

const dirs: string[] = [];

function makeTempRoot(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "paseo-native-worker-res-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("resolveNativeWorkerBinary", () => {
  test.skipIf(process.platform === "win32")(
    "follows opt/turbopaseo/current symlink when a new release is activated",
    () => {
      const root = makeTempRoot();
      const opt = path.join(root, "opt", "turbopaseo");
      const rel1 = path.join(opt, "paseo-0.23.0-porffor-linux-x64");
      const rel2 = path.join(opt, "paseo-0.23.0-porffor-linux-x64-2");
      mkdirSync(rel1, { recursive: true });
      mkdirSync(rel2, { recursive: true });
      const daemon1 = path.join(rel1, "paseo-daemon");
      const worker1 = path.join(rel1, "paseo-worker");
      const worker2 = path.join(rel2, "paseo-worker");
      writeFileSync(daemon1, "");
      writeFileSync(worker1, "");
      writeFileSync(worker2, "");
      const current = path.join(opt, "current");
      symlinkSync("paseo-0.23.0-porffor-linux-x64", current);

      expect(resolveNativeWorkerBinary({ execPath: daemon1, env: {}, platform: "linux" })).toBe(
        realpathSync(worker1),
      );

      // Flip `current` symlink like `tp update` does.
      rmSync(current);
      symlinkSync("paseo-0.23.0-porffor-linux-x64-2", current);

      expect(resolveNativeWorkerBinary({ execPath: daemon1, env: {}, platform: "linux" })).toBe(
        realpathSync(worker2),
      );
      // Also handles Linux `(deleted)` suffix when the binary was replaced in place.
      expect(
        resolveNativeWorkerBinary({
          execPath: `${daemon1} (deleted)`,
          env: {},
          platform: "linux",
        }),
      ).toBe(realpathSync(worker2));
    },
  );

  test("follows Windows opt/turbopaseo/current pointer file", () => {
    const root = makeTempRoot();
    const opt = path.join(root, "opt", "turbopaseo");
    const rel1 = path.join(opt, "paseo-0.23.0-porffor-windows-x64");
    const rel2 = path.join(opt, "paseo-0.23.0-porffor-windows-x64-2");
    mkdirSync(rel1, { recursive: true });
    mkdirSync(rel2, { recursive: true });
    const daemon1 = path.join(rel1, "paseo-daemon.exe");
    const worker2 = path.join(rel2, "paseo-worker.exe");
    writeFileSync(daemon1, "");
    writeFileSync(worker2, "");
    writeFileSync(path.join(opt, "current"), "paseo-0.23.0-porffor-windows-x64-2\n");

    expect(resolveNativeWorkerBinary({ execPath: daemon1, env: {}, platform: "win32" })).toBe(
      realpathSync(worker2),
    );
  });

  test("prefers PASEO_WORKER_BIN when set and existing", () => {
    const root = makeTempRoot();
    const override = path.join(root, "custom-worker");
    writeFileSync(override, "");
    expect(
      resolveNativeWorkerBinary({
        execPath: path.join(root, "paseo-daemon"),
        env: { PASEO_WORKER_BIN: override },
        platform: "linux",
      }),
    ).toBe(realpathSync(override));
  });

  test("falls back to sibling paseo-worker outside opt/turbopaseo", () => {
    const root = makeTempRoot();
    const daemon = path.join(root, "paseo-daemon");
    const worker = path.join(root, "paseo-worker");
    writeFileSync(daemon, "");
    writeFileSync(worker, "");
    expect(resolveNativeWorkerBinary({ execPath: daemon, env: {}, platform: "linux" })).toBe(
      worker,
    );
  });
});
