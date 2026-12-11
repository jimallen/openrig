// workspaces-865n (nzmp F009): the Message aggregate's idempotency rule, written once. A message id that is offered again names the
// same message only when this predicate says so; every entry path (the ledger, the pump's accept, retention, the cross-host accept
// routes, the far-send readback, the transport's held-row readbacks) asks it instead of comparing its own field set.
import type { NodeId } from "../node-id.js";
import type { OutboxEntry, SeatMessageClass } from "../outbox-handler.js";
import { parseFarSeat } from "./far-seat.js";
import { senderMatchesPrior } from "./non-seat-sender.js";

/** A stored message as the rule reads it. `messageClass` is always present: the outbox adapter reads a stored NULL class as
 *  "content" (its anti-corruption step), so the rule itself never defaults one. */
export interface StoredMessageIdentity {
  sender: string;
  destination: string;
  body: string;
  messageClass: SeatMessageClass;
  targetNodeId: NodeId | null;
  farRequestedSeat: string | null;
  farBindingMode: string | null;
  /** The serialized typing-guard binding, or null when the row has none. */
  guardBinding: string | null;
}

/** Where a re-offered message says it goes: a local seat, or a far send named by host and the seat asked for there (the far side
 *  picks the bound seat, so the stored destination may be another name on that host). */
export type ClaimedDestination =
  | { readonly kind: "seat"; readonly seat: string }
  | { readonly kind: "far"; readonly host: string; readonly requestedSeat: string };

/** The message an entry path offers again under an existing id. The optional parts are compared only when the path supplies them. */
export interface ClaimedMessageIdentity {
  sender: string;
  destination: ClaimedDestination;
  body: string;
  messageClass: SeatMessageClass;
  /** A frozen message names one occurrence (a watchdog fire, a model-monitor alert): its text may be rebuilt and it may have been
   *  carried to a successor seat (moveToSuccessor), so body and destination are not its identity. Sender and class still are. */
  frozen?: boolean;
  /** The node the path admits to. `required`: the stored row must be bound to exactly this node (a null `nodeId` then never matches). */
  targetNode?: { readonly nodeId: NodeId | null; readonly required: boolean };
  /** A far send's recorded request: the seat asked for and the binding mode. */
  farBinding?: { readonly requestedSeat: string; readonly bindingMode: string | null };
  /** The serialized guard binding a retention carries; compared when the stored row has one. */
  guardBinding?: string;
}

function sameDestination(stored: StoredMessageIdentity, claimed: ClaimedDestination): boolean {
  if (claimed.kind === "seat") return stored.destination === claimed.seat;
  const address = parseFarSeat(stored.destination);
  return address !== null && address.hostId === claimed.host && (stored.farRequestedSeat ?? address.seat) === claimed.requestedSeat;
}

function sameTargetNode(stored: StoredMessageIdentity, claimed: NonNullable<ClaimedMessageIdentity["targetNode"]>): boolean {
  if (claimed.required) return claimed.nodeId !== null && stored.targetNodeId === claimed.nodeId;
  return claimed.nodeId === null || stored.targetNodeId === null || stored.targetNodeId === claimed.nodeId;
}

/** True when `claimed`, offered under an id `stored` already holds, is the same message (a replay that changes nothing); false is a
 *  delivery identity conflict. Sender and class always count. Destination and body count unless the message is frozen. */
export function isSameMessage(stored: StoredMessageIdentity, claimed: ClaimedMessageIdentity): boolean {
  if (!senderMatchesPrior(stored.sender, claimed.sender)) return false;
  if (stored.messageClass !== claimed.messageClass) return false;
  if (!claimed.frozen && (stored.body !== claimed.body || !sameDestination(stored, claimed.destination))) return false;
  if (claimed.targetNode && !sameTargetNode(stored, claimed.targetNode)) return false;
  if (claimed.farBinding && (stored.farRequestedSeat !== claimed.farBinding.requestedSeat || stored.farBindingMode !== claimed.farBinding.bindingMode)) return false;
  if (claimed.guardBinding !== undefined && stored.guardBinding !== null && stored.guardBinding !== claimed.guardBinding) return false;
  return true;
}

/** A stored outbox row as the rule reads it, or null when its class could not be read (an unreadable stored value): a caller treats
 *  that as a conflict, never as a match. The NULL-class-is-content step happens before this, in the outbox adapter's row mapping. */
export function storedIdentityOf(entry: Pick<OutboxEntry, "senderSession" | "destinationSession" | "body" | "messageClass">
  & Partial<Pick<OutboxEntry, "targetNode" | "farRequestedSeat" | "farBindingMode" | "guardBinding">>): StoredMessageIdentity | null {
  if (!entry.messageClass) return null;
  return {
    sender: entry.senderSession, destination: entry.destinationSession, body: entry.body, messageClass: entry.messageClass,
    targetNodeId: entry.targetNode?.kind === "node" ? entry.targetNode.nodeId : null,
    farRequestedSeat: entry.farRequestedSeat ?? null, farBindingMode: entry.farBindingMode ?? null,
    guardBinding: entry.guardBinding ? JSON.stringify(entry.guardBinding) : null,
  };
}
