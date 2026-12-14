import type { PersistedEvent, RigEvent } from "./rig-event-types.js";
import type { EvidenceEpoch, Instant } from "./time-values.js";
import type { ClassifierLease } from "./classifier-lease-manager.js";
import type { AttemptIdentity, ClassificationAttempt, EligiblePage } from "./classification-attempts.js";
import type { NodeId } from "./node-id.js";
import type { RigId } from "./rig-id.js";
import type { ProjectClassification, ProjectListOptions } from "./project-classifier.js";

// workspaces-pocg.9 U5: what the classification domain asks of its storage, in the domain's words. No driver import. The SQLite side is
// adapters/sqlite-classifier-leases.ts, sqlite-classification-attempts.ts, sqlite-project-classifications.ts and sqlite-classifier-occupants.ts.
//
// The three atomic methods that carry policy (ClassificationAttempts.begin and .finish, ProjectClassifications.record) are DECIDER ports
// (build-arch, 2026-11-23 03:32Z): the adapter owns the write transaction, reads every fact the decision needs inside it, calls the domain's PURE
// decide function over those facts, and applies the decision it returns. A refusal is a value (a `refuse` decision, answered as a `refused` outcome
// that nothing was written for), thrown by the domain; the adapter never throws a refusal from inside its transaction. A decide function does no I/O
// and is deterministic over its facts, so the facts are complete up front: it never asks the adapter for a second read.

/** A lease the manager has decided to issue. The adapter stores it `active`, with `last_heartbeat` = `acquiredAt`. */
export interface NewClassifierLease {
  leaseId: string;
  classifierSession: string;
  acquiredAt: Instant;
  expiresAt: Instant;
}

/** The classifier lease singleton (at most one active lease) and its lifecycle writes; each write persists its event in the same transaction. */
export interface ClassifierLeases {
  findActive(): ClassifierLease | null;
  findById(leaseId: string): ClassifierLease | null;
  /** Newest-acquired first. */
  list(opts: { classifierSession?: string; limit: number }): ClassifierLease[];
  /** Store a new active lease and its acquired event, atomically. */
  issue(lease: NewClassifierLease, acquired: RigEvent): PersistedEvent;
  /** Expire the old lease (only if still active), persist its expired event, then store the new active lease and its acquired event, atomically. */
  replaceExpired(expiredLeaseId: string, expired: RigEvent, lease: NewClassifierLease, acquired: RigEvent): PersistedEvent[];
  /** Expire the lease (only if still active) and persist the events, atomically. */
  expire(leaseId: string, events: RigEvent[]): PersistedEvent[];
  /** Mark the lease reclaimed (only if still active), record who and why, and persist the event, atomically. */
  reclaim(leaseId: string, bySession: string, reason: string, event: RigEvent): PersistedEvent;
  /** Slide the heartbeat and the expiry. */
  extend(leaseId: string, lastHeartbeat: Instant, expiresAt: Instant): void;
}

/** A new attempt for an identity: in flight, first execution, count 1. */
export interface NewClassificationAttempt extends AttemptIdentity {
  attemptId: string;
  executionId: string;
  leaseId: string;
  classifierSession: string;
  at: Instant;
}

/** Everything `begin` decides over, read inside the write transaction. */
export interface BeginFacts {
  activeLease: ClassifierLease | null;
  streamItemExists: boolean;
  /** The project already classified for this stream item, when there is one. */
  classifiedProjectId: string | null;
  existing: ClassificationAttempt | null;
}

export type BeginDecision =
  | { kind: "refuse"; error: Error }
  | { kind: "insert"; attempt: NewClassificationAttempt }
  /** A new execution of the existing attempt under this lease: count + 1, a new execution id, retry cleared. */
  | { kind: "reissue"; attemptId: string; executionId: string; leaseId: string; classifierSession: string; at: Instant }
  /** The retry budget is spent: terminal, committed, refused by the domain after the commit. */
  | { kind: "exhaust"; attemptId: string; at: Instant; reasonIfNone: string };

export type BeginOutcome =
  | { kind: "refused"; error: Error }
  | { kind: "started"; attempt: ClassificationAttempt }
  | { kind: "exhausted"; attemptId: string };

export interface FinishFacts {
  activeLease: ClassifierLease | null;
  attempt: ClassificationAttempt | null;
}

export type FinishDecision =
  | { kind: "refuse"; error: Error }
  /** abstained / exhausted end the identity (no retry); error schedules `retryAfter`. */
  | { kind: "set"; status: "abstained" | "exhausted" | "error"; reason: string; retryAfter: string | null; at: Instant };

export type FinishOutcome =
  | { kind: "refused"; error: Error }
  | { kind: "finished"; attempt: ClassificationAttempt };

/** The question `eligible` asks of the ledger, every time value already computed by the domain. */
export interface EligibleQuery {
  classifierVersion: string;
  taxonomyVersion: string;
  evidenceEpoch: EvidenceEpoch;
  nowIso: Instant;
  inFlightCutoffIso: Instant;
  limit: number;
  afterSortKey?: string;
}

/** The classification attempt ledger. */
export interface ClassificationAttempts {
  /** Atomically: read the facts, let `decide` choose, apply its choice. */
  begin(identity: AttemptIdentity, decide: (facts: BeginFacts) => BeginDecision): BeginOutcome;
  finish(attemptId: string, decide: (facts: FinishFacts) => FinishDecision): FinishOutcome;
  /** One page of the items the occupant may attempt now, in stream order; `unknown_cursor` when `afterSortKey` is not a stream sort key. */
  eligible(query: EligibleQuery): EligiblePage | { kind: "unknown_cursor" };
  getById(attemptId: string): ClassificationAttempt | null;
}

/** Everything `classify` decides over, read inside the write transaction. */
export interface RecordFacts {
  activeLease: ClassifierLease | null;
  streamItemExists: boolean;
  /** Whether the stream item named as the duplicate exists; null when none was named. */
  duplicateOfExists: boolean | null;
  /** The classification already stored for this stream item (first write wins). */
  existing: ProjectClassification | null;
  /** The attempt the result claims to settle; null when none was named or it does not exist. */
  attempt: ClassificationAttempt | null;
}

export type RecordDecision =
  | { kind: "refuse"; error: Error }
  | {
      kind: "insert";
      classification: ProjectClassification;
      /** The attempt to mark `written` in the same transaction, when the result is ledger-bound. */
      settleAttempt: { attemptId: string; at: Instant } | null;
      event: RigEvent;
    };

export type RecordOutcome =
  | { kind: "refused"; error: Error }
  | { kind: "recorded"; classification: ProjectClassification; event: PersistedEvent };

export interface RecordRequest {
  streamItemId: string;
  duplicateOfStreamItemId?: string;
  attemptId?: string;
}

/** The immutable project classifications. */
export interface ProjectClassifications {
  /** Atomically: read the facts, let `decide` choose, store the row, settle the attempt and persist the event. */
  record(request: RecordRequest, decide: (facts: RecordFacts) => RecordDecision): RecordOutcome;
  getById(projectId: string): ProjectClassification | null;
  getByStreamItemId(streamItemId: string): ProjectClassification | null;
  list(opts: ProjectListOptions & { limit: number }): ProjectClassification[];
}

/**
 * Who occupies a session as a classifier. These two reads cross into the topology tables (nodes, bindings, sessions, occupant tenures); until the
 * topology units give the OccupantLookup anchor port (U12b), this narrow question port names what the classifier needs.
 */
export interface ClassifierOccupant { nodeId: NodeId; rigId: RigId; session: string; generation: string }

export interface ClassifierOccupants {
  /** The running occupants of the tmux session (at most two rows: more than one is ambiguous). */
  candidatesFor(session: string): ClassifierOccupant[];
  /** The distinct tmux session names bound in a rig, sorted, at most `limit`. */
  rosterSessions(rigId: string, limit: number): string[];
}
