import { describe, expect, it, vi } from "vitest";
import { readQueuedBody, type QueuedMessageReader } from "../src/domain/seat-messaging/queued-messages.js";

describe("readQueuedBody", () => {
  it("denies before lookup, binds the requested seat and id, and redacts returned text", () => {
    const openBodyFor = vi.fn((_seat: string, id: string) => id === "open" ? `token sk-${"Q".repeat(12)}${"z".repeat(12)}` : null);
    const reader: QueuedMessageReader = { openBodyFor, openRowsFor: () => ({ rows: [], total: 0 }), knownSeat: () => true, bodyOf: () => null, sharesConnectionWith: () => true };
    const input = { actor: "outsider@else", seat: "worker@test", id: "open", operator: "operator@test", sharesRig: () => false };
    expect(readQueuedBody(reader, input)).toEqual({ kind: "forbidden" });
    expect(openBodyFor).not.toHaveBeenCalled();
    expect(readQueuedBody(reader, { ...input, actor: "worker@test" })).toEqual({ kind: "body", body: "token [REDACTED]" });
    expect(openBodyFor).toHaveBeenCalledWith("worker@test", "open");
    expect(readQueuedBody(reader, { ...input, actor: "worker@test", id: "missing" })).toEqual({ kind: "none" });
  });
});
