import { expect, test } from "vitest";
import { ProviderStderr } from "./provider-stderr.js";

test("keeps the last 8192 characters across trims, large writes and repeated reads", () => {
  const stderr = new ProviderStderr();
  let expected = "";
  for (const chunk of [
    "a".repeat(8191),
    Buffer.from("é🙂"),
    "b".repeat(2048),
    "c".repeat(8192),
    Buffer.from("🙂".repeat(6000)),
    ...Array.from({ length: 300 }, (_, index) => `line ${index}\n`),
  ]) {
    stderr.append(chunk);
    expected = (expected + chunk.toString()).slice(-8192);
    expect(stderr.read()).toBe(expected);
  }
});
