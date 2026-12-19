import { nodeId as mintNodeId } from "../node-id.js";
import { admitCallerOutboxId, daemonOutboxIdAuthority, type DaemonOutboxIdAuthority } from "../outbox-handler.js";
import { crossHostMessageId } from "./far-daemon.js";
import { isSameMessage, storedIdentityOf, type ClaimedMessageIdentity } from "./message-identity.js";
import { admitRemoteEnvelope, isMessageWithinByteLimit, isPumpableMessageText } from "./message-admission.js";
import { frameRemoteAcceptance, type HostDirectory } from "./reply-path.js";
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

export interface AdmitRemoteArrivalInput {
  readonly remoteId: string;
  readonly seat: string;
  readonly body: string;
  readonly messageClass: unknown;
  readonly origin: { readonly host?: unknown; readonly sender?: unknown; readonly label?: unknown } | null | undefined;
  readonly existing: ExistingMessage | null | undefined;
  readonly bound: boolean;
  readonly targetNodeId: string | undefined;
  readonly hosts?: HostDirectory | undefined;
  readonly isKnownSeat?: ((name: string) => boolean) | undefined;
}

export interface FramedRemoteDelivery {
  readonly id: string;
  readonly daemonIdAuthority: DaemonOutboxIdAuthority;
  readonly body: string;
  readonly actorSession: string | null;
  readonly senderDisplay: string | null;
}

export type AdmitRemoteArrivalDecision =
  | { readonly kind: "reserved_id" }
  | { readonly kind: "text_unpumpable" }
  | { readonly kind: "message_too_large" }
  | { readonly kind: "invalid_envelope"; readonly reason: "invalid_class" | "invalid_origin_host" | "invalid_origin_sender" }
  | Awaited<ReturnType<typeof admitRemoteMessage>>;

/** workspaces-43k2.77 (U1, F226 & F232): Domain entry point for cross-host remote acceptance.
 *  Enforces remote reserved-prefix admission (`admitCallerOutboxId(..., "remote")`), pumpable text,
 *  envelope validity, cross-host `arrivalBody` + `arrivalSender` framing, and delegates replay/binding/target
 *  admission to `admitRemoteMessage`. */
export async function admitRemoteMessageArrival(
  input: AdmitRemoteArrivalInput,
  ports: {
    readonly resolve: () => Promise<SeatResolution>;
    readonly takes: (seat: string) => boolean;
    readonly targetAtAdmission: (seat: string) => TargetNode;
    readonly send: (seat: string, framed: FramedRemoteDelivery) => Promise<SendOutcome>;
  },
): Promise<AdmitRemoteArrivalDecision> {
  if (admitCallerOutboxId(input.remoteId, "remote") === "reserved") {
    return { kind: "reserved_id" };
  }
  if (!isPumpableMessageText(input.body)) {
    return { kind: "text_unpumpable" };
  }
  if (!isMessageWithinByteLimit(input.body)) {
    return { kind: "message_too_large" };
  }
  const envRefusal = admitRemoteEnvelope({
    messageClass: input.messageClass,
    originHost: input.origin?.host,
    originSender: input.origin?.sender,
  });
  if (envRefusal !== null) {
    return { kind: "invalid_envelope", reason: envRefusal };
  }
  const messageClass = input.messageClass === "nudge" ? "nudge" : "content";
  const originHost = typeof input.origin?.host === "string" ? input.origin.host : "";
  const originSender = typeof input.origin?.sender === "string" ? input.origin.sender : "";
  const derivedId = crossHostMessageId(originHost, input.remoteId);
  const framed = frameRemoteAcceptance({
    body: input.body,
    messageClass,
    origin: { host: originHost, sender: originSender, label: input.origin?.label },
    hosts: input.hosts,
    priorBody: input.existing?.body,
    priorSender: input.existing?.senderSession,
    isKnownSeat: input.isKnownSeat,
  });
  return admitRemoteMessage(
    {
      existing: input.existing,
      bound: input.bound,
      targetNodeId: input.targetNodeId,
    },
    {
      identity: () => ({
        sender: framed.resolvedSender,
        destination: { kind: "seat", seat: input.seat },
        body: framed.body,
        messageClass,
        ...(input.bound && input.targetNodeId !== undefined
          ? { targetNode: { nodeId: mintNodeId(input.targetNodeId), required: true } }
          : {}),
      }),
      resolve: ports.resolve,
      takes: ports.takes,
      targetAtAdmission: ports.targetAtAdmission,
      send: (seat) => ports.send(seat, {
        id: derivedId,
        daemonIdAuthority: daemonOutboxIdAuthority(derivedId),
        body: framed.body,
        actorSession: framed.isNonSeat ? null : originSender,
        senderDisplay: framed.isNonSeat ? framed.resolvedSender : null,
      }),
    },
  );
}
