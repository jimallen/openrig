// workspaces-pocg.18: the mission-control write contract's RULES, as pure decisions over facts (the decider pattern, pocg.9 rules).
// The owning adapter (adapters/sqlite-mission-control-write-store.ts) reads the facts (the source qitem) INSIDE its own transaction, asks `decide*`
// for the decision or the refusal, and applies the plan on that same connection; notification stays after commit. So the facts a decision is made
// on are the facts the write is made on: nothing can move between them. Nothing in this file touches a database or the event bus; the clock arrives
// as a function the adapter hands in.
//
// A refusal is a returned value (code, message, details), never an exception thrown from the adapter; the contract throws it as
// MissionControlWriteContractError, with the same codes, texts and details the contract used before the move.

import type { Instant } from "../time-values.js";
import { isTerminalState, type QueueItem, type QueueRepository } from "../queue-repository.js";
import { isHumanSeatSession } from "../human-route-enforcer.js";
import { isHumanSeatSessionRef } from "../session-name.js";
import type { QitemId } from "../qitem-id.js";
import type { MissionControlActionRecordInput, MissionControlVerb } from "./mission-control-action-log.js";

/** The input the contract takes (re-exported by mission-control-write-contract.ts). */
export interface MissionControlActionInput {
  verb: MissionControlVerb;
  qitemId: QitemId;
  actorSession: string;
  /** P21 era-stamp: how actorSession was established. The route passes `transport:v1` (derived from
   *  the transport chokepoint); omitted/null ⇒ claimed-era, never re-labeled. Recorded on the audit row. */
  identityProvenance?: string | null;
  /** Required for `route` and `handoff`. */
  destinationSession?: string | undefined;
  /** Body for the new packet on `route`/`handoff`; defaults to source body. */
  body?: string | undefined;
  /** Required for `annotate`. */
  annotation?: string | undefined;
  /** Required for `hold` and `drop`; optional advisory text otherwise. */
  reason?: string | undefined;
  /** workspaces-h5yos.3: for `route`/`handoff`/`hold` to a human-class session, what the human is asked (else the source's own;
   *  never derived) and where the evidence is (else the source's own, else `rig queue show <source>`). */
  summary?: string | undefined;
  evidenceRef?: string | undefined;
  /** OPR.0.4.4.19 FR-7 — required for `resolve`: the human's non-empty
   *  decision text. Lands durably in queue_transitions.transition_note. */
  decision?: string | undefined;
  /** Operator-supplied audit context. */
  auditNotes?: Record<string, unknown> | undefined;
  /**
   * For handoff: opt-in best-effort wake. Default true (PL-004 Phase A R1
   * pattern: durable + waking by default; operators opt out for cold queues).
   * notify failure does NOT roll back durable state.
   */
  notify?: boolean | undefined;
}

/** A refusal, as data. */
export interface MissionControlRefusal {
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

export type MissionControlDecision<Plan> = { ok: true; plan: Plan } | { ok: false; refusal: MissionControlRefusal };

/** What the queue's own close and create primitives take (the owning aggregate defines them). */
export type QueueCloseInput = Parameters<QueueRepository["updateWithinTransaction"]>[0];
export type QueueSuccessorInput = Parameters<QueueRepository["createWithinTransaction"]>[0];

/** The one event every executed verb persists, in the same transaction as its audit row. */
export interface MissionControlExecutedEvent {
  type: "mission_control.action_executed";
  actionId: string;
  actionVerb: MissionControlVerb;
  qitemId: QitemId;
  actorSession: string;
}

/** close / route / handoff / hold / drop / approve / deny: close the source, maybe create the successor, append the audit row, persist the event. */
export interface ClosurePlan {
  qitemId: QitemId;
  actorSession: string;
  close: QueueCloseInput;
  /** Route and handoff: the successor packet, created in the same transaction with its wake intent staged (P34). */
  successor: null | { create: QueueSuccessorInput; actorSession: string; identityProvenance: string | null };
  /** The audit row, built from the closed qitem as the transaction read it back (null when it is gone). */
  record(closed: QueueItem | null): MissionControlActionRecordInput;
  executed(actionId: string): MissionControlExecutedEvent;
}

/** annotate: no queue mutation, an audit row and its event. */
export interface AnnotationPlan {
  record: MissionControlActionRecordInput;
  executed(actionId: string): MissionControlExecutedEvent;
}

/** resolve: blocked -> in-progress with the decision as the transition note, the audit row, the event. */
export interface ResolutionPlan {
  qitemId: QitemId;
  actorSession: string;
  unpark: QueueCloseInput;
  record(resolved: QueueItem | null): MissionControlActionRecordInput;
  executed(actionId: string): MissionControlExecutedEvent;
}

const refuse = (code: string, message: string, details?: Record<string, unknown>): { ok: false; refusal: MissionControlRefusal } => ({
  ok: false,
  refusal: details === undefined ? { code, message } : { code, message, details },
});

/** The source must exist and not be terminal (the queue owns the terminal set; this asks it, it does not re-type it, workspaces-pocg.4 D3). */
function mutableSource(source: QueueItem | null, qitemId: QitemId): { ok: true; source: QueueItem } | { ok: false; refusal: MissionControlRefusal } {
  if (!source) return refuse("qitem_not_found", `qitem ${qitemId} not found`, { qitemId });
  if (isTerminalState(source.state)) {
    return refuse(
      "qitem_already_terminal",
      `qitem ${qitemId} is already terminal (state=${source.state}); Mission Control cannot mutate terminal items`,
      { qitemId, state: source.state },
    );
  }
  return { ok: true, source };
}

export function decideClosure(facts: {
  input: MissionControlActionInput;
  source: QueueItem | null;
  /** Read after the refusals, as the contract read the clock after them. */
  /** The time the adapter read, once, inside its transaction: a value among the facts. A decision calls nothing. */
  evaluatedAt: Instant;
}): MissionControlDecision<ClosurePlan & { evaluatedAt: Instant }> {
  const { input } = facts;
  const found = mutableSource(facts.source, input.qitemId);
  if (!found.ok) return found;
  const source = found.source;
  if ((input.verb === "route" || input.verb === "handoff") && !input.destinationSession) {
    return refuse("destination_required", `verb=${input.verb} requires destinationSession`, { verb: input.verb });
  }
  const evaluatedAt = facts.evaluatedAt;
  const closure = verbToClosure(input);
  if (!closure.ok) return closure;
  const fields = humanFacingFields(input, source);
  if (!fields.ok) return fields;
  const beforeSnapshot = snapshotQitem(source);
  const successor = (input.verb === "route" || input.verb === "handoff") && input.destinationSession
    ? {
        create: {
          sourceSession: input.actorSession,
          destinationSession: input.destinationSession,
          body: input.body ?? source.body,
          priority: source.priority,
          tier: source.tier ?? undefined,
          summary: fields.summary,
          evidenceRef: fields.evidenceRef,
          tags: source.tags ? [...source.tags, `mission-control:${input.verb}`] : [`mission-control:${input.verb}`],
          chainOfRecord: [...(source.chainOfRecord ?? []), input.qitemId],
          // Default nudge handled post-commit per Phase D pattern.
          nudge: input.notify,
          identityProvenance: input.identityProvenance ?? null, // P21/ztzw: stamp successor 'created' transition
        },
        actorSession: input.actorSession,
        identityProvenance: input.identityProvenance ?? null,
      }
    : null;
  return {
    ok: true,
    plan: {
      evaluatedAt,
      qitemId: input.qitemId,
      actorSession: input.actorSession,
      close: {
        qitemId: input.qitemId,
        actorSession: input.actorSession,
        state: closure.closure.state,
        closureReason: closure.closure.closureReason,
        closureTarget: closure.closure.closureTarget ?? undefined,
        handedOffTo: closure.closure.handedOffTo,
        blockedOn: closure.closure.blockedOn,
        ...(input.verb === "hold" ? { summary: fields.summary ?? undefined, evidenceRef: fields.evidenceRef ?? undefined } : {}),
        transitionNote: `mission-control:${input.verb}${input.reason ? ` (${input.reason})` : ""}`,
        identityProvenance: input.identityProvenance ?? null, // P21/ztzw: stamp source transition alongside audit row
      },
      successor,
      record: (closed) => ({
        actionVerb: input.verb,
        qitemId: input.qitemId,
        actorSession: input.actorSession,
        actedAt: evaluatedAt,
        beforeState: beforeSnapshot,
        afterState: closed ? snapshotQitem(closed) : null,
        reason: input.reason ?? null,
        annotation: input.annotation ?? null,
        notifyAttempted: false,
        notifyResult: null,
        auditNotes: input.auditNotes ?? null,
        identityProvenance: input.identityProvenance ?? null, // P21 era-stamp on the audit row
      }),
      executed: (actionId) => executedEvent(actionId, input.verb, input),
    },
  };
}

export function decideAnnotation(facts: {
  input: MissionControlActionInput;
  source: QueueItem | null;
  /** The time the adapter read, once, inside its transaction: a value among the facts. A decision calls nothing. */
  evaluatedAt: Instant;
}): MissionControlDecision<AnnotationPlan & { evaluatedAt: Instant }> {
  const { input } = facts;
  if (!input.annotation) return refuse("annotation_required", `verb=annotate requires annotation`, { verb: input.verb });
  const found = mutableSource(facts.source, input.qitemId);
  if (!found.ok) return found;
  const snapshot = snapshotQitem(found.source);
  const evaluatedAt = facts.evaluatedAt;
  return {
    ok: true,
    plan: {
      evaluatedAt,
      record: {
        actionVerb: "annotate",
        qitemId: input.qitemId,
        actorSession: input.actorSession,
        actedAt: evaluatedAt,
        beforeState: snapshot,
        afterState: snapshot,
        annotation: input.annotation,
        auditNotes: input.auditNotes ?? null,
        identityProvenance: input.identityProvenance ?? null, // P21 era-stamp on the audit row
      },
      executed: (actionId) => executedEvent(actionId, "annotate", input),
    },
  };
}

export function decideResolution(facts: {
  input: MissionControlActionInput;
  source: QueueItem | null;
  /** The time the adapter read, once, inside its transaction: a value among the facts. A decision calls nothing. */
  evaluatedAt: Instant;
}): MissionControlDecision<ResolutionPlan & { evaluatedAt: Instant; decision: string; source: QueueItem }> {
  const { input } = facts;
  const decision = input.decision?.trim();
  if (!decision) {
    return refuse(
      "decision_required",
      "verb=resolve requires non-empty decision text — a park without a recorded decision is exactly what this primitive exists to kill",
      { verb: input.verb },
    );
  }
  const source = facts.source;
  if (!source) return refuse("qitem_not_found", `qitem ${input.qitemId} not found`, { qitemId: input.qitemId });
  if (source.state !== "blocked" || !isHumanSeatSession(source.blockedOn)) {
    return refuse(
      "qitem_not_leg1_parked",
      `verb=resolve requires a leg-1 parked qitem (state=blocked with a human-seat blocked_on); ` +
        `qitem ${input.qitemId} is state=${source.state}, blocked_on=${source.blockedOn ?? "null"}. ` +
        `Re-resolving an already-resolved item is a no-op error, not a double transition.`,
      { qitemId: input.qitemId, state: source.state, blockedOn: source.blockedOn },
    );
  }
  const evaluatedAt = facts.evaluatedAt;
  const beforeSnapshot = snapshotQitem(source);
  return {
    ok: true,
    plan: {
      evaluatedAt,
      decision,
      source,
      qitemId: input.qitemId,
      actorSession: input.actorSession,
      // Rail 2+3: blocked → in-progress; decision text = transition_note; actor_session = the resolving human/relay session. Emits queue.updated
      // (the P2 refresh-after-action contract). blocked_on is deliberately retained as provenance of whom it was parked on.
      unpark: {
        qitemId: input.qitemId,
        actorSession: input.actorSession,
        state: "in-progress",
        transitionNote: decision,
        ownerNotificationKind: "human-decision-resolved",
        identityProvenance: input.identityProvenance ?? null, // P21/ztzw: stamp unpark transition alongside audit row
      },
      record: (resolved) => ({
        actionVerb: "resolve",
        qitemId: input.qitemId,
        actorSession: input.actorSession,
        actedAt: evaluatedAt,
        beforeState: beforeSnapshot,
        afterState: resolved ? snapshotQitem(resolved) : null,
        reason: decision,
        auditNotes: input.auditNotes ?? null,
        identityProvenance: input.identityProvenance ?? null, // P21 era-stamp on the audit row
      }),
      executed: (actionId) => executedEvent(actionId, "resolve", input),
    },
  };
}

function executedEvent(actionId: string, actionVerb: MissionControlVerb, input: MissionControlActionInput): MissionControlExecutedEvent {
  return { type: "mission_control.action_executed", actionId, actionVerb, qitemId: input.qitemId, actorSession: input.actorSession };
}

const nonBlank = (value: string | null | undefined): string | null =>
  typeof value === "string" && value.trim().length > 0 ? value : null;

/**
 * workspaces-h5yos.3: the summary and evidence a route, handoff or hold carries: the caller's, else the source's. When the item goes
 * to, or parks on, a human-class session (human@kernel, human@host, *@external) the summary is required and never derived, and the
 * evidence falls back to the source item itself (`rig queue show <source>`), a pointer that always resolves.
 */
function humanFacingFields(
  input: MissionControlActionInput,
  source: QueueItem,
): { ok: true; summary: string | null; evidenceRef: string | null } | { ok: false; refusal: MissionControlRefusal } {
  const summary = nonBlank(input.summary) ?? nonBlank(source.summary);
  const evidenceRef = nonBlank(input.evidenceRef) ?? nonBlank(source.evidenceRef);
  const target = input.verb === "route" || input.verb === "handoff" ? input.destinationSession : input.verb === "hold" ? input.reason : undefined;
  if (!target || !isHumanSeatSessionRef(target)) return { ok: true, summary, evidenceRef };
  if (!summary) {
    return refuse(
      "human_route_fields_required",
      `verb=${input.verb} to ${target} puts qitem ${input.qitemId} in front of a human, who needs a summary of what is asked of them; pass summary`,
      { qitemId: input.qitemId, verb: input.verb, target, missingFields: ["summary"] },
    );
  }
  return { ok: true, summary, evidenceRef: evidenceRef ?? `rig queue show ${input.qitemId}` };
}

interface ClosureMapping {
  state: "handed-off" | "blocked" | "done";
  closureReason: string;
  closureTarget: string | null;
  handedOffTo?: string;
  blockedOn?: string;
}

function verbToClosure(input: MissionControlActionInput): { ok: true; closure: ClosureMapping } | { ok: false; refusal: MissionControlRefusal } {
  switch (input.verb) {
    case "approve":
      return { ok: true, closure: { state: "done", closureReason: "no-follow-on", closureTarget: input.reason ?? null } };
    case "deny":
      return { ok: true, closure: { state: "done", closureReason: "denied", closureTarget: input.reason ?? "operator denied" } };
    case "route":
      return { ok: true, closure: { state: "handed-off", closureReason: "handed_off_to", closureTarget: input.destinationSession!, handedOffTo: input.destinationSession! } };
    case "hold":
      return { ok: true, closure: { state: "blocked", closureReason: "blocked_on", closureTarget: input.reason!, blockedOn: input.reason! } };
    case "drop":
      return { ok: true, closure: { state: "done", closureReason: "canceled", closureTarget: input.reason! } };
    case "handoff":
      return { ok: true, closure: { state: "handed-off", closureReason: "handed_off_to", closureTarget: input.destinationSession!, handedOffTo: input.destinationSession! } };
    case "annotate":
      // Should never reach here — annotate is decided by decideAnnotation().
      return refuse("internal_invariant", "annotate verb should have been routed to annotateOnly");
    case "resolve":
      // OPR.0.4.4.19 FR-7 — resolve deliberately has NO closure mapping (a resolved qitem is state=in-progress, closure_reason null).
      // Decided by decideResolution(); reaching here is a contract violation.
      return refuse("internal_invariant", "resolve verb is non-closure and should have been routed to resolveParked");
  }
}

export function snapshotQitem(q: QueueItem): Record<string, unknown> {
  return {
    qitemId: q.qitemId,
    state: q.state,
    sourceSession: q.sourceSession,
    destinationSession: q.destinationSession,
    priority: q.priority,
    tier: q.tier,
    closureReason: q.closureReason,
    closureTarget: q.closureTarget,
    handedOffTo: q.handedOffTo,
    blockedOn: q.blockedOn,
    tsUpdated: q.tsUpdated,
  };
}
