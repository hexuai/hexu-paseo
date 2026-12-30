import { describe, expect, it } from "vitest";
import {
  ClipboardSyncPublishMessageSchema,
  ClipboardSyncUpdateMessageSchema,
  MAX_CLIPBOARD_SYNC_BYTES,
  ServerInfoStatusPayloadSchema,
  SessionEventSubscriptionSchema,
  SessionInboundMessageSchema,
  SessionOutboundMessageSchema,
} from "./messages.js";

describe("clipboard sync protocol schemas", () => {
  it("parses server_info.features.clipboardSync and stays backward compatible when omitted", () => {
    const base = { status: "server_info", serverId: "srv-1" };
    expect(
      ServerInfoStatusPayloadSchema.parse({ ...base, features: {} }).features?.clipboardSync,
    ).toBeUndefined();
    expect(
      ServerInfoStatusPayloadSchema.parse({ ...base, features: { clipboardSync: true } }).features
        ?.clipboardSync,
    ).toBe(true);
  });

  it("validates clipboard.sync.publish, clipboard.sync.update, and event subscription", () => {
    expect(SessionEventSubscriptionSchema.parse("clipboard.sync.update")).toBe(
      "clipboard.sync.update",
    );

    const publish = SessionInboundMessageSchema.parse({
      type: "clipboard.sync.publish",
      originId: "origin-1",
      originLabel: "workstation",
      contentHash: "abc123",
      text: "hello across hosts",
      byteLength: 18,
      sentAtMs: 1_700_000_000_000,
    });
    expect(ClipboardSyncPublishMessageSchema.parse(publish)).toMatchObject({
      type: "clipboard.sync.publish",
      originId: "origin-1",
      contentHash: "abc123",
    });

    const update = SessionOutboundMessageSchema.parse({
      type: "clipboard.sync.update",
      payload: {
        originId: "origin-1",
        originLabel: "workstation",
        contentHash: "abc123",
        text: "hello across hosts",
        byteLength: 18,
        sentAtMs: 1_700_000_000_000,
      },
    });
    expect(ClipboardSyncUpdateMessageSchema.parse(update)).toMatchObject({
      type: "clipboard.sync.update",
      payload: { text: "hello across hosts" },
    });
  });

  it("rejects oversized clipboard.sync.publish payloads", () => {
    const result = ClipboardSyncPublishMessageSchema.safeParse({
      type: "clipboard.sync.publish",
      originId: "origin-1",
      contentHash: "oversized",
      text: "x".repeat(MAX_CLIPBOARD_SYNC_BYTES + 1),
      byteLength: MAX_CLIPBOARD_SYNC_BYTES + 1,
      sentAtMs: 1_700_000_000_000,
    });
    expect(result.success).toBe(false);
  });
});
