import { describe, expect, it } from "vitest";

import { transcribeCppThreads } from "./transcribe-cpp-stt.js";

describe("transcribeCppThreads", () => {
  it.each([
    { cores: 1, load: 0, threads: 1 },
    { cores: 4, load: 0, threads: 2 },
    { cores: 30, load: 0, threads: 6 },
    { cores: 30, load: 26.5, threads: 3 },
    { cores: 30, load: 60, threads: 2 },
  ])("uses $threads of $cores cores at load $load", ({ cores, load, threads }) => {
    expect(transcribeCppThreads(cores, load)).toBe(threads);
  });
});
