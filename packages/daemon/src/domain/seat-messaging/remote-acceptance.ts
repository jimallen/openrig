import { isSameMessage, storedIdentityOf, type ClaimedMessageIdentity } from "./message-identity.js";
import type { TargetNode } from "./target-node.js";

/** A previously stored row contains the identity used to decide whether this is a replay. */
type ExistingMessage = Parameters<typeof storedIdentityOf>[0] & { urgency: string };
type SeatResolution =
  | { ok: true; sessions: { sessionName: string }[] }
  | { ok: false; code: "not_found" | "ambiguous" | "unavailable"; error: string };
interface SendOutcome { reason?: string | undefined; error?: string | undefined }

/** Admit one remote message, preserving replay, binding, resolution and target order. */
export async function admitRemoteMessage(input: {
  existing: ExistingMessage | null | undefined;
  bound: boolean;
  targetNodeId: string | undefined;
}, ports: {
  identity: () => ClaimedMessageIdentity;
  resolve: () => Promise<SeatResolution>;
  takes: (seat: string) => boolean;
  targetAtAdmission: (seat: string) => TargetNode;
  send: (seat: string) => Promise<SendOutcome>;
}): Promise<
  | { kind: "replay"; urgency: string }
  | { kind: "identity_conflict" }
  | { kind: "unbound" }
  | { kind: "target_ambiguous" }
  | { kind: "target_replaced" }
  | { kind: "resolution_failed"; code: "not_found" | "ambiguous" | "unavailable"; error: string }
  | { kind: "not_gated"; seat: string }
  | { kind: "sent"; outcome: SendOutcome }
> {
  if (input.existing) {
    const stored = storedIdentityOf(input.existing);
    if (!stored || !isSameMessage(stored, ports.identity())) return { kind: "identity_conflict" };
    return { kind: "replay", urgency: input.existing.urgency };
  }
  if (!input.bound) return { kind: "unbound" };
  const resolved = await ports.resolve();
  if (!resolved.ok) return { kind: "resolution_failed", code: resolved.code, error: resolved.error };
  const firstSession = resolved.sessions[0];
  if (!firstSession) throw new Error("Seat resolution succeeded without any sessions");
  const seat = firstSession.sessionName;
  if (!ports.takes(seat)) return { kind: "not_gated", seat };
  let current: TargetNode;
  try { current = ports.targetAtAdmission(seat); } catch { return { kind: "target_ambiguous" }; }
  if (current.kind !== "node" || current.nodeId !== input.targetNodeId) return { kind: "target_replaced" };
  return { kind: "sent", outcome: await ports.send(seat) };
}
