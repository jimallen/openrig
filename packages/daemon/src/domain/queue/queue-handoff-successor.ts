// The handoff successor: what a handoff's new qitem takes from the row it replaces, and the cross-host custody decision.
// One rule for every handoff path (workspaces-egy6.11): the local QueueRepository.handoff and handoffAndComplete, and the
// cross-host handoff, whose successor is created on another daemon. Pure: no database, no transport.

import { createHash } from "node:crypto";
import { qitemId as mintQitemId, type QitemId } from "../qitem-id.js";
import { isTerminalState, type QueueState } from "./queue-states.js";

/** A handoff's priority word, as the queue stores it. */
export type HandoffPriority = string;

/** The fields of the source a successor can inherit. */
export interface HandoffSuccessorSource<P extends HandoffPriority = HandoffPriority> {
  qitemId: QitemId;
  body: string;
  priority: P;
  tier: string | null;
  tags: string[] | null;
  chainOfRecord: string[] | null;
  targetRepo: string | null;
}

/** What the handoff request says about the successor; an absent field is inherited. */
export interface HandoffSuccessorOverrides<P extends HandoffPriority = HandoffPriority> {
  body?: string | undefined;
  priority?: P | undefined;
  tier?: string | undefined;
  tags?: string[] | undefined;
  /** Undefined inherits the source's; null clears it. */
  targetRepo?: string | null | undefined;
}

/** The successor's inherited fields. Summary and evidence ref are never inherited: a handoff authors its own. */
export interface HandoffSuccessorFields<P extends HandoffPriority = HandoffPriority> {
  body: string;
  priority: P;
  tier: string | null;
  tags: string[] | null;
  chainOfRecord: string[];
  targetRepo: string | null;
}

/**
 * The successor's fields: the request's value where it gives one, else the source's. The chain of record continues
 * through the source. An empty tier is a value and is kept (`??`), on every path.
 */
export function inheritHandoffSuccessor<P extends HandoffPriority>(
  source: HandoffSuccessorSource<P>,
  overrides: HandoffSuccessorOverrides<P>,
): HandoffSuccessorFields<P> {
  return {
    body: overrides.body ?? source.body,
    priority: overrides.priority ?? source.priority,
    tier: overrides.tier ?? source.tier,
    tags: overrides.tags ? overrides.tags : source.tags,
    chainOfRecord: [...(source.chainOfRecord ?? []), source.qitemId],
    targetRepo: overrides.targetRepo === undefined ? source.targetRepo : overrides.targetRepo,
  };
}

/**
 * OPR.0.4.6.MH3 D-1 (FR-4/FR-5): the deterministic cross-host SUCCESSOR id.
 *
 * A cross-host handoff exposes no caller `--id`, so the successor's dedup
 * identity must come from the operation itself: the id is a PURE, STATELESS
 * function of (source qitemId, destination session, destination host). Same
 * arguments → same id on every re-drive, across daemon restarts, with zero
 * local state — so the origin-side PRIMARY KEY absorb (Q-a) converges every
 * interrupted-close re-drive. Source→successor is 1:1 by construction (a
 * closed source is terminal; nothing re-opens it). The `qitem-xh-` namespace
 * makes collision with organic `qitem-<ts>-<hex>` ids structurally impossible
 * (plan R-2). The compound key is JSON-encoded — no hand-rolled separators.
 *
 * n1 residual (arch-named, inherent to the ratified at-least-once/no-2PC
 * fence — NOT a dedup bug): a re-drive naming a DIFFERENT destination before
 * the source close lands is a NEW handoff decision and derives a DIFFERENT
 * id, so it cannot absorb the earlier successor — that earlier successor can
 * remain live on the target host. The chain_of_record + cross-host provenance
 * tags keep such an orphan visible/traceable; the source-close conflict check
 * surfaces the disagreement rather than overwriting it.
 */
export function deriveCrossHostSuccessorId(
  sourceQitemId: QitemId,
  destinationSession: string,
  hostId: string,
): QitemId {
  const digest = createHash("sha256")
    .update(JSON.stringify([sourceQitemId, destinationSession, hostId]))
    .digest("hex")
    .slice(0, 16);
  return mintQitemId(`qitem-xh-${digest}`);
}

/** The source of a cross-host handoff, as the custody decision reads it. */
export interface CrossHostHandoffSource<P extends HandoffPriority = HandoffPriority> extends HandoffSuccessorSource<P> {
  state: QueueState;
  closureTarget: string | null;
}

/** The cross-host handoff decision, before anything is forwarded. */
export type CrossHostHandoffPlan<P extends HandoffPriority = HandoffPriority> =
  | {
    /** The source is already closed toward another target: surfaced, never overwritten, nothing forwarded. */
    kind: "conflict";
    existingClosureTarget: string | null;
    attemptedClosureTarget: string;
  }
  | {
    kind: "forward";
    successorId: QitemId;
    /** The local custody key the source closes toward. */
    closureTarget: string;
    successor: HandoffSuccessorFields<P>;
  };

/**
 * OPR.0.4.6.MH3 FR-4 (C2): the cross-host handoff decision. The successor id is derived first, because it is also the
 * local custody key: the source closes toward `<successor-id>@<host>`. A source that is already terminal toward the
 * pre-convention `member@rig@host` target keeps that target on re-drive (the new key is prospective; historical custody
 * is never rewritten). A terminal source closed toward anything else is a conflict, decided BEFORE any forward, so a
 * re-drive that cannot complete never mints an orphan on the target host.
 */
export function planCrossHostHandoff<P extends HandoffPriority>(
  source: CrossHostHandoffSource<P>,
  request: { toSession: string; hostId: string; overrides: HandoffSuccessorOverrides<P> },
): CrossHostHandoffPlan<P> {
  const successorId = deriveCrossHostSuccessorId(source.qitemId, request.toSession, request.hostId);
  const closureTarget = `${successorId}@${request.hostId}`;
  const legacyClosureTarget = `${request.toSession}@${request.hostId}`;
  const sourceTerminal = isTerminalState(source.state);
  const closeTarget = sourceTerminal && source.closureTarget === legacyClosureTarget ? legacyClosureTarget : closureTarget;
  if (sourceTerminal && source.closureTarget !== closeTarget) {
    return { kind: "conflict", existingClosureTarget: source.closureTarget, attemptedClosureTarget: closureTarget };
  }
  return { kind: "forward", successorId, closureTarget: closeTarget, successor: inheritHandoffSuccessor(source, request.overrides) };
}
