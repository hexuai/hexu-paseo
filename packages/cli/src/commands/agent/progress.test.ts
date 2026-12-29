import { afterEach, describe, expect, it, vi } from "vitest";
import type { Command } from "commander";
import { AGENT_PROGRESS_METADATA_KEY } from "@getpaseo/protocol/agent-progress";

const mockClient = {
  fetchAgent: vi.fn(),
  setAgentMetadata: vi.fn(),
  close: vi.fn(),
};

vi.mock("../../utils/client.js", () => ({
  connectToDaemon: vi.fn(async () => mockClient),
  getDaemonHost: vi.fn(() => "localhost:6767"),
}));

import { runProgressCommand } from "./progress.js";

const fakeCommand = {} as Command;
const origAgentId = process.env.PASEO_AGENT_ID;

afterEach(() => {
  vi.clearAllMocks();
  if (origAgentId === undefined) {
    delete process.env.PASEO_AGENT_ID;
  } else {
    process.env.PASEO_AGENT_ID = origAgentId;
  }
});

describe("paseo agent progress", () => {
  it("sets progress using PASEO_AGENT_ID when --agent is omitted", async () => {
    process.env.PASEO_AGENT_ID = "abc1234-full";
    mockClient.fetchAgent.mockResolvedValue({
      agent: { id: "abc1234-full", metadata: {} },
    });
    mockClient.setAgentMetadata.mockResolvedValue({});

    const result = await runProgressCommand("65%", "Indexing workspace", {}, fakeCommand);
    expect(mockClient.fetchAgent).toHaveBeenCalledWith({ agentId: "abc1234-full" });
    expect(mockClient.setAgentMetadata).toHaveBeenCalledWith("abc1234-full", {
      [AGENT_PROGRESS_METADATA_KEY]: expect.objectContaining({
        percent: 65,
        status: "Indexing workspace",
      }),
    });
    expect(result.data).toMatchObject({
      agentId: "abc1234",
      percent: 65,
      status: "Indexing workspace",
    });
  });

  it("preserves existing status when status argument is omitted", async () => {
    mockClient.fetchAgent.mockResolvedValue({
      agent: {
        id: "abc1234-full",
        metadata: {
          [AGENT_PROGRESS_METADATA_KEY]: {
            percent: 25,
            status: "Migrating schema",
            updatedAt: "2026-12-29T00:00:00.000Z",
          },
        },
      },
    });
    mockClient.setAgentMetadata.mockResolvedValue({});

    const result = await runProgressCommand("80", undefined, { agent: "abc1234" }, fakeCommand);
    expect(result.data).toMatchObject({
      agentId: "abc1234",
      percent: 80,
      status: "Migrating schema",
    });
  });

  it("clears progress with --clear", async () => {
    mockClient.fetchAgent.mockResolvedValue({
      agent: { id: "abc1234-full", metadata: {} },
    });
    mockClient.setAgentMetadata.mockResolvedValue({});

    const result = await runProgressCommand(
      undefined,
      undefined,
      { agent: "abc1234", clear: true },
      fakeCommand,
    );
    expect(mockClient.setAgentMetadata).toHaveBeenCalledWith("abc1234-full", {
      [AGENT_PROGRESS_METADATA_KEY]: null,
    });
    expect(result.data).toEqual({
      agentId: "abc1234",
      percent: null,
      status: null,
      updatedAt: null,
    });
  });

  it("rejects out-of-range percentages", async () => {
    await expect(
      runProgressCommand("150", undefined, { agent: "abc1234" }, fakeCommand),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
  });
});
