import { describe, expect, it, vi } from "vitest";
import { nodeId } from "../src/domain/node-id.js";
import { admitRemoteMessage } from "../src/domain/seat-messaging/ports.js";
import type { TargetNode } from "../src/domain/seat-messaging/target-node.js";

const node = nodeId("node-1");
const input = { existing: null, bound: true, targetNodeId: node };
const existing = { senderSession: "sender@rig", destinationSession: "seat@rig", body: "text", messageClass: "content" as const,
  targetNode: { kind: "node" as const, nodeId: node }, urgency: "urgent" };
function ports() {
  return {
    identity: vi.fn(() => ({ sender: "sender@rig", destination: { kind: "seat" as const, seat: "seat@rig" }, body: "text", messageClass: "content" as const,
      targetNode: { nodeId: node, required: true } })),
    resolve: vi.fn((): Promise<{ ok: true; sessions: Array<{ sessionName: string }> } | { ok: false; code: "not_found" | "ambiguous" | "unavailable"; error: string }> => Promise.resolve({ ok: true, sessions: [{ sessionName: "seat@rig" }] })),
    takes: vi.fn(() => true),
    targetAtAdmission: vi.fn((): TargetNode => ({ kind: "node", nodeId: node })),
    send: vi.fn(() => Promise.resolve({ reason: "handed_to_pump" })),
  };
}

describe("remote message admission", () => {
  it("replays a matching stored identity before considering an unbound route or seat state", async () => {
    const p = ports();
    expect(await admitRemoteMessage({ existing, bound: false, targetNodeId: undefined }, p)).toEqual({ kind: "replay", urgency: "urgent" });
    expect(p.resolve).not.toHaveBeenCalled();
    expect(p.send).not.toHaveBeenCalled();
  });
  it("refuses a conflicting existing identity before resolution", async () => {
    const p = ports();
    expect(await admitRemoteMessage({ ...input, existing: { ...existing, body: "changed" } }, p)).toEqual({ kind: "identity_conflict" });
    expect(p.resolve).not.toHaveBeenCalled();
  });
  it("refuses a first unbound message before resolving a seat", async () => {
    const p = ports();
    expect(await admitRemoteMessage({ ...input, bound: false }, p)).toEqual({ kind: "unbound" });
    expect(p.resolve).not.toHaveBeenCalled();
  });
  it.each(["unavailable", "ambiguous", "not_found"] as const)("preserves the %s resolution refusal", async (code) => {
    const p = ports();
    p.resolve.mockResolvedValue({ ok: false, code, error: "resolution failed" });
    expect(await admitRemoteMessage(input, p)).toEqual({ kind: "resolution_failed", code, error: "resolution failed" });
    expect(p.takes).not.toHaveBeenCalled();
  });
  it("refuses an ungated seat before reading its target", async () => {
    const p = ports(); p.takes.mockReturnValue(false);
    expect(await admitRemoteMessage(input, p)).toEqual({ kind: "not_gated", seat: "seat@rig" });
    expect(p.targetAtAdmission).not.toHaveBeenCalled();
  });
  it("refuses ambiguous and replaced target identities without sending", async () => {
    const p = ports(); p.targetAtAdmission.mockImplementation(() => { throw new Error("ambiguous"); });
    expect(await admitRemoteMessage(input, p)).toEqual({ kind: "target_ambiguous" });
    p.targetAtAdmission.mockReturnValue({ kind: "node", nodeId: nodeId("replacement") });
    expect(await admitRemoteMessage(input, p)).toEqual({ kind: "target_replaced" });
    expect(p.send).not.toHaveBeenCalled();
  });
  it("sends exactly once to the resolved matching seat", async () => {
    const p = ports();
    expect(await admitRemoteMessage(input, p)).toEqual({ kind: "sent", outcome: { reason: "handed_to_pump" } });
    expect(p.send).toHaveBeenCalledExactlyOnceWith("seat@rig");
  });
});
