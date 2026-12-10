/**
 * What the pump needs beyond the two seat ports (ports.ts): which seats have a gate, what became of a seat, whether a typing guard
 * has lifted, and how a message goes back to its sender. Each is a question about the fleet, asked in the Seat Messaging words, so
 * the pump never reads `nodes`, `rigs` or a guard table itself.
 */
import { messageId, type LastHop, type MessageId, type SeatGate, type SeatMessageClass } from "./ports.js";
import type { NodeId } from "../node-id.js";
import type { Instant } from "../time-values.js";
import type { TargetNode } from "./target-node.js";

/** Which seats the pump may serve. For a non-node target, callers ask SeatDirectory.fate before treating null as no gate: a name can be ambiguous. */
export interface SeatMessagingPorts {
  gateFor(seat: string, target?: TargetNode): SeatGate | null;
  hopFor(seat: string, target?: TargetNode): LastHop | null;
}

/** Nothing gated: the daemon's default until a gate is wired, so turning the setting on before then drives nothing. */
export const NO_SEAT_MESSAGING_PORTS: SeatMessagingPorts = { gateFor: () => null, hopFor: () => null };

/** `live` covers a stopped seat: its node still exists and can come back. `gone` is for good (Jim, 2026-12-07 "Return at once",
 *  superseding OF-209's vacant wait: a seat removed from a live rig via `rig remove` or `rig shrink` is `gone` immediately with
 *  `removedFromRig`, alongside archived rigs and seats a live rig never had). `removed` means a replacement node took the seat name
 *  (`target_replaced`). `ambiguous` means more than one live node answers; the pump holds the seat. */
export type SeatFate =
  /** `occupantGeneration` is minted at every launch (lifecycle text is bound to it); `conversation` is the agent's, which a launch that resumes does not change
   *  (ordinary text is bound to it). Absent: the same as the generation. */
  | { readonly kind: "live"; readonly occupantGeneration: string | null; readonly conversation?: string | null; readonly nodeId?: NodeId }
  | { readonly kind: "removed"; readonly reason: string }
  | { readonly kind: "successor"; readonly seat: string }
  | { readonly kind: "gone"; readonly reason: string; readonly removedFromRig?: string }
  | { readonly kind: "ambiguous" };

export interface GenerationNodeLookup {
  nodeOfGeneration(generation: string): NodeId | null;
}

export interface SeatDirectory {
  fate(seat: string, target?: { readonly generation: string | null; readonly acceptedAt: Instant | null; readonly admitted?: TargetNode | undefined; readonly previousOccupant?: string | null; readonly guardNodeId?: NodeId | null }): SeatFate;
}

/** The identity a typing guard captured when it held a message. */
export interface HeldBinding {
  readonly nodeId: NodeId;
  readonly session: string;
  readonly occupant: string | null;
  readonly pane: string | null;
}

/** `occupant_changed`: the guard lifted, but the seat is not the one that held the message (Jim's decision): it goes to the new occupant,
 *  labelled, unless it is lifecycle text, which goes back to its sender. */
export type HoldStatus = "held" | "lifted" | "occupant_changed";

export interface HeldMessages {
  status(binding: HeldBinding | null, seat: string): HoldStatus;
}

/** The row as an obligation check sees it. */
export interface ObligedMessage {
  readonly id: MessageId;
  readonly seat: string;
  readonly messageClass: SeatMessageClass;
  readonly attempts: number;
  readonly occupantGeneration: string | null;
  readonly auditPointer: string | null;
  /** The id of the message this row re-delivers, when it is a relaunch's re-delivery (the persisted column), else null. */
  readonly redeliveryOf: string | null;
}

/** Why nobody should still deliver this message, or null while it is wanted. */
export type ObligationCheck = (message: ObligedMessage) => string | null;

/**
 * What a message stands for, read at every attempt, since it can end after the row committed: a closed queue item ends its wake, a job's new
 * occurrence ends an older row that never went out, a session started after a restore ends that restore's notice. Each owner registers its
 * own id prefix (`DAEMON_OUTBOX_ID_PREFIXES` names the families), so the pump knows none of them. A message no check claims is wanted; so is
 * one whose check throws, because a repeat is free and a dropped message is not. An end here tells nobody: the owner is the one who knows.
 */
export class MessageObligations {
  private readonly checks: Array<{ idPrefix: string; check: ObligationCheck }> = [];

  register(idPrefix: string, check: ObligationCheck): void {
    if (this.checks.some((entry) => entry.idPrefix === idPrefix)) throw new Error(`An obligation check for ${idPrefix} is already registered.`);
    this.checks.push({ idPrefix, check });
  }

  /** A carry row (workspaces-o9o.7) re-delivers its original message to a fresh occupant, so it stands for exactly what the original stood for:
   *  its owner's check reads the original id. Which row is a carry row is the persisted `redeliveryOf` (the carry path writes it, workspaces-ulss),
   *  never the id's shape: a caller may mint any id. Checks parse their own ids (a blocker wake's transition number is its suffix). */
  whyNoLongerWanted(message: ObligedMessage): string | null {
    const asOwned = message.redeliveryOf === null ? message : { ...message, id: messageId(message.redeliveryOf) };
    return this.checks.find((entry) => asOwned.id.startsWith(entry.idPrefix))?.check(asOwned) ?? null;
  }
}

export type SenderReturnResult =
  | { readonly kind: "returned"; readonly qitemId: string }
  /** No queue can reach the sender (it has none, or its rig is gone): the row ends `undeliverable` naming why, keeps its text, and health
   *  names it, since nothing later can change it. */
  | { readonly kind: "no_return_path"; readonly reason: string };

/** Gives the sender a queue item for a message that can never arrive. Repeatable: a crash after it runs repeats it on the same item.
 *  A throw means "not now"; the pump comes back. */
export interface SenderReturn {
  returnToSender(message: { readonly id: MessageId; readonly seat: string; readonly sender: string; readonly body: string; readonly auditPointer?: string | null }, reason: string, evidence?: "seat_gone" | "target_replaced" | "far_unbound"): Promise<SenderReturnResult>;
}
