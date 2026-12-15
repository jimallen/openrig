import { ulid } from "ulid";
import { InvalidTimeValueError, instantOf, mintEvidenceEpoch, type EvidenceEpoch, type StoredTime } from "./time-values.js";
import type { ClassifierLeaseManager } from "./classifier-lease-manager.js";
import type { BeginDecision, BeginFacts, ClassificationAttempts, FinishDecision, FinishFacts } from "./classification-ports.js";

/**
 * Classification attempt ledger (0.6.0 S02 P1).
 *
 * Holds everything a classifier occupant must remember that does NOT belong in
 * the immutable `project_classifications` row: in-flight work, abstentions and
 * errors. It is a ledger, not a scheduler — the occupant is woken by the
 * existing watchdog/wake cadence and asks `eligible()` what to do next.
 *
 * Identity: (stream_item_id, classifier_version, taxonomy_version, evidence_epoch).
 * - abstained: terminal for that identity only. A new classifier/taxonomy
 *   version or an owner-authorized evidence epoch is a new identity.
 * - error / abandoned in_flight: retried after a bounded, doubling delay until
 *   the retry budget is spent, then `exhausted` (terminal, visible).
 * - written: set by ProjectClassifier in the same transaction as the row.
 *
 * Every state change validates the lease (active, same session, same lease id,
 * not expired) inside its write transaction.
 *
 * Execution fence: each begin — first try, timeout reissue or error retry —
 * mints a new executionId. abstain / fail / the classify attempt binding must
 * present the CURRENT executionId; an older execution is refused
 * (`attempt_superseded`) without touching the current one. A lease can be
 * renewed indefinitely, so lease validity never proves an older execution is
 * dead; only the fence does.
 */

export const ATTEMPT_STATUSES = ["in_flight", "abstained", "written", "error", "exhausted"] as const;
export type AttemptStatus = (typeof ATTEMPT_STATUSES)[number];
const TERMINAL: readonly AttemptStatus[] = ["abstained", "written", "exhausted"];

/**
 * Retry defaults, chosen against the existing cadence rather than a new
 * scheduler:
 * - budget 3 attempts per identity: one try plus two retries is enough to ride
 *   out a transient provider or daemon blip without looping on a poison item;
 * - backoff 5 min, doubling, capped at 60 min: coarser than the occupant's own
 *   wake so a failing item never spins, and bounded so a recovered provider is
 *   retried within the hour;
 * - in-flight timeout 15 min: after this long without a finish, the attempt
 *   may be reissued as a new execution (a crash is the common cause). This is
 *   NOT proof the older execution is dead — leases are renewable — which is why
 *   the reissue mints a new executionId and the old one can no longer finish.
 *   Reissues count against the budget.
 * All are constructor options; tests inject time instead of sleeping.
 */
export const DEFAULT_RETRY_BUDGET = 3;
export const DEFAULT_BASE_BACKOFF_MS: number = 5 * 60 * 1000;
export const DEFAULT_MAX_BACKOFF_MS: number = 60 * 60 * 1000;
export const DEFAULT_IN_FLIGHT_TIMEOUT_MS: number = 15 * 60 * 1000;
export const MAX_ELIGIBLE_PAGE = 100;

export interface AttemptIdentity {
  streamItemId: string;
  classifierVersion: string;
  taxonomyVersion: string;
  /** Owner-authorized retry epoch bound to changed evidence; "0" when unused. */
  evidenceEpoch: EvidenceEpoch;
}

/** Unvalidated attempt identity accepted at domain service entry points before minting EvidenceEpoch. */
export type AttemptIdentityInput = Omit<AttemptIdentity, "evidenceEpoch"> & { evidenceEpoch: string };

export interface ClassificationAttempt extends AttemptIdentity {
  attemptId: string;
  /** Current execution; only this value may finish the attempt. */
  executionId: string;
  status: AttemptStatus;
  attemptCount: number | { kind: "unavailable"; reason: "stored attempt count is not a safe integer" };
  leaseId: string;
  classifierSession: string;
  retryAfter: string | null;
  reason: string | null;
  /** workspaces-pocg.15: stored times, minted by the adapter's row mapping; every served form reads `text`. */
  createdAt: StoredTime;
  updatedAt: StoredTime;
}

type CountedClassificationAttempt = ClassificationAttempt & { attemptCount: number };

/** workspaces-pocg.15: an attempt as it is served (every route response, and the worker's port over HTTP): each stored time is the text
 *  the store holds, byte for byte, in the field's own position. */
export type ClassificationAttemptView = Omit<ClassificationAttempt, "createdAt" | "updatedAt"> & { createdAt: string; updatedAt: string };

export function classificationAttemptView(attempt: ClassificationAttempt): ClassificationAttemptView {
  return { ...attempt, createdAt: attempt.createdAt.text, updatedAt: attempt.updatedAt.text };
}

export interface EligibleItem {
  streamItemId: string;
  tsEmitted: string;
  streamSortKey: string;
  sourceSession: string;
}

export interface EligiblePage {
  items: EligibleItem[];
  /** Pass as `afterSortKey` to read the next page of THIS pass; null when done. */
  nextAfterSortKey: string | null;
}

export class ClassificationAttemptError extends Error {
  readonly code: string;
  readonly meta: Record<string, unknown> | undefined;
  constructor(code: string, message: string, meta?: Record<string, unknown>) {
    super(message);
    this.code = code;
    this.meta = meta;
  }
}

export interface ClassificationAttemptLedgerOptions {
  now?: () => Date;
  retryBudget?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  inFlightTimeoutMs?: number;
}

export class ClassificationAttemptLedger {
  private readonly attempts: ClassificationAttempts;
  private readonly leaseManager: ClassifierLeaseManager;
  private readonly now: () => Date;
  private readonly retryBudget: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly inFlightTimeoutMs: number;

  constructor(attempts: ClassificationAttempts, leaseManager: ClassifierLeaseManager, opts?: ClassificationAttemptLedgerOptions) {
    this.attempts = attempts;
    this.leaseManager = leaseManager;
    this.now = opts?.now ?? (() => new Date());
    this.retryBudget = opts?.retryBudget ?? DEFAULT_RETRY_BUDGET;
    this.baseBackoffMs = opts?.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS;
    this.maxBackoffMs = opts?.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
    this.inFlightTimeoutMs = opts?.inFlightTimeoutMs ?? DEFAULT_IN_FLIGHT_TIMEOUT_MS;
  }

  /**
   * Start (or legitimately resume) an attempt for one identity under the
   * caller's lease. Refuses terminal identities, fresh in-flight attempts and
   * errors that are not yet due. An in-flight attempt older than the in-flight
   * timeout, or owned by a replaced lease, counts as an abandoned crash.
   */
  begin(input: AttemptIdentityInput & { leaseId: string; classifierSession: string; expectedOccupant?: string }): ClassificationAttempt {
    const identity = requireIdentity(input);
    requireStringFields(input, ["leaseId", "classifierSession"]);
    const resolved = { ...input, ...identity };
    const outcome = this.attempts.begin(identity, (facts) => this.decideBegin(resolved, facts));
    if (outcome.kind === "refused") throw outcome.error;
    if (outcome.kind === "exhausted") {
      throw new ClassificationAttemptError("attempt_exhausted", `retry budget of ${String(this.retryBudget)} is spent`, {
        attemptId: outcome.attemptId,
      });
    }
    return outcome.attempt;
  }

  /**
   * The begin policy, pure over the facts the store read inside its write transaction. A refusal is returned as a value (the store writes nothing for
   * it); the ledger throws it. Fresh ids are minted here so a retried decision is not needed and the decision stays deterministic over its inputs.
   */
  private decideBegin(input: AttemptIdentity & { leaseId: string; classifierSession: string; expectedOccupant?: string }, facts: BeginFacts): BeginDecision {
    try {
      this.leaseManager.requireHolder(facts.activeLease, input.classifierSession, input.leaseId, input.expectedOccupant);
    } catch (error) {
      return { kind: "refuse", error: error instanceof Error ? error : new Error(String(error)) };
    }
    if (!facts.streamItemExists) {
      return {
        kind: "refuse",
        error: new ClassificationAttemptError("unknown_stream_item", `stream_item_id ${input.streamItemId} does not exist`, {
          streamItemId: input.streamItemId,
        }),
      };
    }
    if (facts.classifiedProjectId !== null) {
      return {
        kind: "refuse",
        error: new ClassificationAttemptError("already_classified", `stream_item_id ${input.streamItemId} is already classified`, {
          existingProjectId: facts.classifiedProjectId,
        }),
      };
    }

    const nowIso = instantOf(this.now());
    const existing = facts.existing;
    if (!existing) {
      return {
        kind: "insert",
        attempt: {
          attemptId: ulid(),
          streamItemId: input.streamItemId,
          classifierVersion: input.classifierVersion,
          taxonomyVersion: input.taxonomyVersion,
          evidenceEpoch: input.evidenceEpoch,
          executionId: ulid(),
          leaseId: input.leaseId,
          classifierSession: input.classifierSession,
          at: nowIso,
        },
      };
    }

    const status = existing.status;
    if (TERMINAL.includes(status)) {
      return {
        kind: "refuse",
        error: new ClassificationAttemptError("attempt_terminal", `attempt for this identity is ${status}`, {
          attemptId: existing.attemptId,
          status,
        }),
      };
    }
    if (typeof existing.attemptCount !== "number") {
      return { kind: "refuse", error: new ClassificationAttemptError("attempt_count_unavailable", "stored attempt count is unavailable", { attemptId: existing.attemptId }) };
    }
    if (status === "in_flight") {
      const abandoned =
        existing.leaseId !== input.leaseId ||
        Date.parse(existing.updatedAt.text) + this.inFlightTimeoutMs <= this.now().getTime();
      if (!abandoned) {
        return {
          kind: "refuse",
          error: new ClassificationAttemptError("attempt_in_flight", "an attempt for this identity is already in flight", {
            attemptId: existing.attemptId,
          }),
        };
      }
    }
    if (status === "error" && existing.retryAfter !== null && existing.retryAfter > nowIso) {
      return {
        kind: "refuse",
        error: new ClassificationAttemptError("attempt_not_due", `retry is not due until ${existing.retryAfter}`, {
          attemptId: existing.attemptId,
          retryAfter: existing.retryAfter,
        }),
      };
    }
    if (existing.attemptCount >= this.retryBudget) {
      // Commit the terminal transition; the refusal is raised after commit.
      return { kind: "exhaust", attemptId: existing.attemptId, at: nowIso, reasonIfNone: "retry budget spent" };
    }
    return {
      kind: "reissue",
      attemptId: existing.attemptId,
      executionId: ulid(),
      leaseId: input.leaseId,
      classifierSession: input.classifierSession,
      at: nowIso,
    };
  }

  /** Terminal abstention for this identity (below threshold / INDETERMINATE). */
  abstain(input: FinishInput): ClassificationAttempt {
    return this.finish(input, () => ({
      kind: "set", status: "abstained", reason: input.reason, retryAfter: null, at: instantOf(this.now()),
    }));
  }

  /** Transient failure: schedule a bounded retry, or exhaust the budget. */
  fail(input: FinishInput): ClassificationAttempt {
    return this.finish(input, (attempt) => {
      const at = instantOf(this.now());
      if (attempt.attemptCount >= this.retryBudget) {
        return { kind: "set", status: "exhausted", reason: input.reason, retryAfter: null, at };
      }
      const retryAfter = new Date(this.now().getTime() + this.backoffMs(attempt.attemptCount)).toISOString();
      return { kind: "set", status: "error", reason: input.reason, retryAfter, at };
    });
  }

  /**
   * One bounded page of items the occupant may attempt now for the given
   * versions and epoch, in stream order. Derived by anti-join every call, so a
   * later-due retry reappears on the next pass without any stored cursor
   * skipping it. `afterSortKey` pages within a single pass only.
   */
  eligible(opts: {
    classifierVersion: string;
    taxonomyVersion: string;
    evidenceEpoch: string;
    classifierSession?: string | undefined;
    expectedOccupant?: string | undefined;
    limit?: number | undefined;
    afterSortKey?: string | undefined;
  }): EligiblePage {
    if (opts.expectedOccupant !== undefined) {
      requireStringFields(opts, ["classifierSession"]);
      this.leaseManager.requireOccupant(opts.classifierSession ?? "", opts.expectedOccupant);
    }
    const identity = requireIdentity({ streamItemId: "-", ...opts });
    const limit = Math.max(1, Math.min(opts.limit ?? MAX_ELIGIBLE_PAGE, MAX_ELIGIBLE_PAGE));
    const now = this.now();
    const nowIso = instantOf(now);
    const inFlightCutoffIso = instantOf(new Date(now.getTime() - this.inFlightTimeoutMs));
    const page = this.attempts.eligible({
      classifierVersion: opts.classifierVersion,
      taxonomyVersion: opts.taxonomyVersion,
      evidenceEpoch: identity.evidenceEpoch,
      nowIso,
      inFlightCutoffIso,
      limit,
      ...(opts.afterSortKey ? { afterSortKey: opts.afterSortKey } : {}),
    });
    if ("kind" in page) {
      throw new ClassificationAttemptError("unknown_cursor", `afterSortKey ${opts.afterSortKey ?? "(unavailable)"} is not a stream sort key`);
    }
    return page;
  }

  getById(attemptId: string): ClassificationAttempt | null {
    return this.attempts.getById(attemptId);
  }

  /**
   * The finish policy, pure over the facts the store read inside its write transaction: the lease still holds, the attempt exists, this is its CURRENT
   * execution and it is in flight under this lease; then `choose` says how it ends.
   */
  private finish(input: FinishInput, choose: (attempt: CountedClassificationAttempt) => FinishDecision): ClassificationAttempt {
    requireStringFields(input, ["attemptId", "executionId", "leaseId", "classifierSession", "reason"]);
    const outcome = this.attempts.finish(input.attemptId, (facts) => this.decideFinish(input, facts, choose));
    if (outcome.kind === "refused") throw outcome.error;
    return outcome.attempt;
  }

  private decideFinish(input: FinishInput, facts: FinishFacts, choose: (attempt: CountedClassificationAttempt) => FinishDecision): FinishDecision {
    try {
      this.leaseManager.requireHolder(facts.activeLease, input.classifierSession, input.leaseId, input.expectedOccupant);
    } catch (error) {
      return { kind: "refuse", error: error instanceof Error ? error : new Error(String(error)) };
    }
    const row = facts.attempt;
    if (!row) return { kind: "refuse", error: new ClassificationAttemptError("attempt_not_found", `attempt ${input.attemptId} not found`) };
    if (row.executionId !== input.executionId) {
      return {
        kind: "refuse",
        error: new ClassificationAttemptError("attempt_superseded", "this execution was superseded by a newer execution of the attempt", {
          attemptId: row.attemptId,
        }),
      };
    }
    if (row.status !== "in_flight" || row.leaseId !== input.leaseId) {
      return {
        kind: "refuse",
        error: new ClassificationAttemptError("attempt_mismatch", "attempt is not in flight under this lease", {
          attemptId: row.attemptId,
          status: row.status,
          attemptLeaseId: row.leaseId,
        }),
      };
    }
    if (typeof row.attemptCount !== "number") {
      return { kind: "refuse", error: new ClassificationAttemptError("attempt_count_unavailable", "stored attempt count is unavailable", { attemptId: row.attemptId }) };
    }
    return choose({ ...row, attemptCount: row.attemptCount });
  }

  private backoffMs(attemptCount: number): number {
    return Math.min(this.baseBackoffMs * 2 ** Math.max(0, attemptCount - 1), this.maxBackoffMs);
  }
}

export interface FinishInput {
  attemptId: string;
  /** The executionId returned by the begin() that started THIS execution. */
  executionId: string;
  leaseId: string;
  classifierSession: string;
  expectedOccupant?: string;
  reason: string;
}

/** Shape check for code-consumed string fields: present, a string, not blank. */
function requireStringFields(input: object, fields: readonly string[]): void {
  for (const field of fields) {
    const value = (input as Record<string, unknown>)[field];
    if (typeof value !== "string" || value.trim() === "") {
      throw new ClassificationAttemptError("invalid_field", `${field} must be a non-empty string`, { field });
    }
  }
}

function requireIdentity(id: AttemptIdentityInput): AttemptIdentity {
  for (const key of ["streamItemId", "classifierVersion", "taxonomyVersion", "evidenceEpoch"] as const) {
    if (typeof id[key] !== "string" || id[key].trim() === "") {
      throw new ClassificationAttemptError("invalid_attempt_identity", `${key} is required`, { field: key });
    }
  }
  try {
    return {
      streamItemId: id.streamItemId,
      classifierVersion: id.classifierVersion,
      taxonomyVersion: id.taxonomyVersion,
      evidenceEpoch: mintEvidenceEpoch(id.evidenceEpoch, "AttemptIdentity.evidenceEpoch"),
    };
  } catch (err) {
    if (err instanceof InvalidTimeValueError) {
      throw new ClassificationAttemptError("invalid_attempt_identity", err.message, { field: "evidenceEpoch" });
    }
    throw err;
  }
}
