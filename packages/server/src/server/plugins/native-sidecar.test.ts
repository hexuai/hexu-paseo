import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveNativeCompilerBinary } from "./native-sidecar.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "paseo-native-sidecar-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("resolveNativeCompilerBinary", () => {
  it("prefers hexu-paseo-plugin-compiler when present", () => {
    const dir = makeTempDir();
    writeFileSync(path.join(dir, "paseo-plugin-compiler"), "legacy");
    writeFileSync(path.join(dir, "hexu-paseo-plugin-compiler"), "hexu");
    expect(resolveNativeCompilerBinary(dir, "linux")).toBe(
      path.join(dir, "hexu-paseo-plugin-compiler"),
    );
  });

  it("falls back to legacy paseo-plugin-compiler when preferred is absent", () => {
    const dir = makeTempDir();
    writeFileSync(path.join(dir, "paseo-plugin-compiler.exe"), "legacy");
    expect(resolveNativeCompilerBinary(dir, "win32")).toBe(
      path.join(dir, "paseo-plugin-compiler.exe"),
    );
  });

  it("defaults to hexu-paseo-plugin-compiler when neither exists", () => {
    const dir = makeTempDir();
    expect(resolveNativeCompilerBinary(dir, "linux")).toBe(
      path.join(dir, "hexu-paseo-plugin-compiler"),
    );
  });
});
