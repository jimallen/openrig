import { setOff } from "./active-occupant.js";
import { isIdentityProvenance, type IdentityProvenance } from "./identity-provenance.js";
import { ulid } from "ulid";
import type { EventNotifier } from "./classifier-lease-manager.js";
import type { ClassifierLeaseManager } from "./classifier-lease-manager.js";
import type { ClassificationAttempt } from "./classification-attempts.js";
import type { ProjectClassifications, RecordDecision, RecordFacts } from "./classification-ports.js";
import { instantOf, type Instant } from "./time-values.js";

/**
 * Project classifier (PL-004 Phase B; L2 Project / Classifier — write path).
 * 0.6.0 S02 P1: results bind to a lease id and are validated inside the write
 * transaction; four nullable label fields and version bindings (migration 086).
 *
 * Per PRD § L2 + slice IMPL § Guard Checkpoint Focus item 1+2+4:
 * - Lease validation via classifier-lease-manager (single-writer contract).
 * - Idempotency via UNIQUE constraint on stream_item_id (re-projection → 409).
 * - Daemon does NOT enforce taxonomies on classification fields — those are
 *   agent-authoritative. Daemon only owns the
 *   contract (lease + idempotency + reclaim).
 * - Emits project.classified event after the row is committed.
 *
 * Pattern mirrors Phase A's stream-store.ts shape (single class, atomic
 * transactions, persist-event-then-notify). No Hono.
 */

export interface ProjectClassification {
  projectId: string;
  streamItemId: string;
  classificationType: string | null;
  classificationUrgency: string | null;
  classificationMaturity: string | null;
  classificationConfidence: string | null;
  classificationDestination: string | null;
  action: string | null;
  /** 0.6.0 S02 fields (migration 086). NULL = unknown; rows before 086 are NULL. */
  area: string | null;
  scopeRef: string | null;
  duplicateOfStreamItemId: string | null;
  /** true / false only when the classifier stated it; null = unknown, never false. */
  needsHuman: boolean | null;
  /** Result binding (086): the lease and versions the label was produced under. */
  leaseId: string | null;
  classifierVersion: string | null;
  taxonomyVersion: string | null;
  candidateSetVersion: string | null;
  classifierSession: string;
  tsProjected: string;
  identityProvenance: IdentityProvenance | null;
}

export interface ProjectClassifyInput {
  identityProvenance?: IdentityProvenance;
  streamItemId: string;
  classifierSession: string;
  expectedOccupant?: string;
  /** Required (S02 P1): the lease this result was computed under. */
  leaseId: string;
  /**
   * Optional attempt-ledger binding; marked `written` in the same transaction.
   * Omit it for a manual classification (not ledger-bound).
   */
  attemptId?: string | undefined;
  /** Required with attemptId: the executionId from the begin() that produced this result. */
  executionId?: string | undefined;
  classificationType?: string | undefined;
  classificationUrgency?: string | undefined;
  classificationMaturity?: string | undefined;
  classificationConfidence?: string | undefined;
  classificationDestination?: string | undefined;
  action?: string | undefined;
  area?: string | undefined;
  scopeRef?: string | undefined;
  duplicateOfStreamItemId?: string | undefined;
  needsHuman?: boolean | null | undefined;
  classifierVersion?: string | undefined;
  taxonomyVersion?: string | undefined;
  candidateSetVersion?: string | undefined;
}

export interface ProjectListOptions {
  classifierSession?: string | undefined;
  classificationDestination?: string | undefined;
  area?: string | undefined;
  scopeRef?: string | undefined;
  /** "true" | "false" | "unknown" (NULL). */
  needsHuman?: "true" | "false" | "unknown" | undefined;
  limit?: number | undefined;
}

export class ProjectClassifierError extends Error {
  readonly code: string;
  readonly meta: Record<string, unknown> | undefined;
  constructor(code: string, message: string, meta?: Record<string, unknown>) {
    super(message);
    this.code = code;
    this.meta = meta;
  }
}

export class ProjectClassifier {
  private readonly classifications: ProjectClassifications;
  private readonly eventBus: EventNotifier;
  private readonly leaseManager: ClassifierLeaseManager;
  private readonly now: () => Date;

  constructor(
    classifications: ProjectClassifications,
    eventBus: EventNotifier,
    leaseManager: ClassifierLeaseManager,
    opts?: { now?: () => Date },
  ) {
    this.classifications = classifications;
    this.eventBus = eventBus;
    this.leaseManager = leaseManager;
    this.now = opts?.now ?? (() => new Date());
  }

  /**
   * Project a stream item — agent-authored classification, daemon-enforced
   * idempotency + lease.
   *
   * 1. Verify the caller holds the active lease (delegates to leaseManager).
   * 2. Store the project_classifications row (the stream item is UNIQUE, so a
   *    re-projection is refused as `idempotency_violation`).
   * 3. Emit project.classified event.
   */
  classify(input: ProjectClassifyInput): ProjectClassification {
    validateClassifyInput(input);
    const projectId = ulid();
    const tsProjected = this.now().toISOString();

    // S02 P1: every check that decides whether this result may be written runs
    // INSIDE the write transaction, so a lease replaced or expired between the
    // check and the insert cannot let a late result through. The store reads the
    // facts inside that transaction and applies the decision below; a refusal
    // writes nothing and is thrown here.
    const outcome = this.classifications.record(
      {
        streamItemId: input.streamItemId,
        ...(input.duplicateOfStreamItemId !== undefined ? { duplicateOfStreamItemId: input.duplicateOfStreamItemId } : {}),
        ...(input.attemptId !== undefined ? { attemptId: input.attemptId } : {}),
      },
      (facts) => this.decideRecord(input, projectId, tsProjected, facts),
    );
    if (outcome.kind === "refused") throw outcome.error;
    this.eventBus.notifySubscribers(outcome.event);
    return outcome.classification;
  }

  /** The classify policy, pure over the facts read inside the write transaction. */
  private decideRecord(input: ProjectClassifyInput, projectId: string, tsProjected: string, facts: RecordFacts): RecordDecision {
    // Lease: active, same session, same lease id, not expired.
    try {
      this.leaseManager.requireHolder(facts.activeLease, input.classifierSession, input.leaseId, input.expectedOccupant);
    } catch (error) {
      return { kind: "refuse", error: error instanceof Error ? error : new Error(String(error)) };
    }

    // R1 fix (BLOCKER 1): existence check on stream_item_id. The L1→L2
    // FK in migration 028 is a defense-in-depth safety net, but the SQLite
    // FK violation would surface as an opaque error string. Pre-checking
    // here gives a clean structured error (`unknown_stream_item`) that
    // routes can map to a 400-class status.
    if (!facts.streamItemExists) {
      return {
        kind: "refuse",
        error: new ProjectClassifierError(
          "unknown_stream_item",
          `stream_item_id ${input.streamItemId} does not exist in stream_items; emit it first via 'rig stream emit' or check the id`,
          { streamItemId: input.streamItemId },
        ),
      };
    }
    if (input.duplicateOfStreamItemId !== undefined && facts.duplicateOfExists !== true) {
      return {
        kind: "refuse",
        error: new ProjectClassifierError(
          "invalid_duplicate_of",
          `duplicateOfStreamItemId ${input.duplicateOfStreamItemId} does not exist in stream_items`,
          { duplicateOfStreamItemId: input.duplicateOfStreamItemId },
        ),
      };
    }

    // First-write-wins (unchanged): a second classify is a clean 409.
    if (facts.existing) {
      return {
        kind: "refuse",
        error: new ProjectClassifierError(
          "idempotency_violation",
          `stream_item_id ${input.streamItemId} is already projected as project_id ${facts.existing.projectId} by ${facts.existing.classifierSession}`,
          { existingProjectId: facts.existing.projectId, existingClassifier: facts.existing.classifierSession },
        ),
      };
    }

    let settleAttempt: { attemptId: string; at: Instant } | null = null;
    if (input.attemptId !== undefined) {
      const refusal = this.attemptBindingRefusal(input, facts.attempt);
      if (refusal) return { kind: "refuse", error: refusal };
      settleAttempt = { attemptId: input.attemptId, at: instantOf(this.now()) };
    }

    return {
      kind: "insert",
      classification: {
        projectId,
        streamItemId: input.streamItemId,
        classificationType: input.classificationType ?? null,
        classificationUrgency: input.classificationUrgency ?? null,
        classificationMaturity: input.classificationMaturity ?? null,
        classificationConfidence: input.classificationConfidence ?? null,
        classificationDestination: input.classificationDestination ?? null,
        action: input.action ?? null,
        area: input.area ?? null,
        scopeRef: input.scopeRef ?? null,
        duplicateOfStreamItemId: input.duplicateOfStreamItemId ?? null,
        needsHuman: input.needsHuman === true ? true : input.needsHuman === false ? false : null,
        leaseId: input.leaseId,
        classifierVersion: input.classifierVersion ?? null,
        taxonomyVersion: input.taxonomyVersion ?? null,
        candidateSetVersion: input.candidateSetVersion ?? null,
        classifierSession: input.classifierSession,
        tsProjected,
        identityProvenance: input.identityProvenance ?? null,
      },
      settleAttempt,
      event: {
        type: "project.classified",
        projectId,
        streamItemId: input.streamItemId,
        classifierSession: input.classifierSession,
        classificationType: input.classificationType ?? null,
        classificationDestination: input.classificationDestination ?? null,
      },
    };
  }

  /**
   * The attempt must be in flight under THIS lease, for THIS item and the same
   * classifier/taxonomy versions the result claims. It is marked `written` in the
   * classify transaction, so the ledger and the row can never disagree.
   */
  private attemptBindingRefusal(input: ProjectClassifyInput, attempt: ClassificationAttempt | null): ProjectClassifierError | null {
    if (attempt && attempt.executionId !== input.executionId) {
      return new ProjectClassifierError("attempt_superseded", "this execution was superseded by a newer execution of the attempt", {
        attemptId: input.attemptId,
      });
    }
    if (
      !attempt ||
      attempt.status !== "in_flight" ||
      attempt.leaseId !== input.leaseId ||
      attempt.streamItemId !== input.streamItemId ||
      attempt.classifierVersion !== input.classifierVersion ||
      attempt.taxonomyVersion !== input.taxonomyVersion
    ) {
      return new ProjectClassifierError("attempt_mismatch", "attemptId is not in flight for this item, lease and versions", {
        attemptId: input.attemptId,
        attemptStatus: attempt?.status ?? null,
      });
    }
    if (typeof attempt.attemptCount !== "number") {
      return new ProjectClassifierError("attempt_count_unavailable", "stored attempt count is unavailable", { attemptId: attempt.attemptId });
    }
    return null;
  }

  getById(projectId: string): ProjectClassification | null {
    return this.classifications.getById(projectId);
  }

  getByStreamItemId(streamItemId: string): ProjectClassification | null {
    return this.classifications.getByStreamItemId(streamItemId);
  }

  list(opts?: ProjectListOptions): ProjectClassification[] {
    return this.classifications.list({ ...opts, limit: opts?.limit ?? 100 });
  }
}

/** Consumed optional string fields: a string when supplied, never null/number/object. */
const OPTIONAL_STRING_FIELDS = [
  "attemptId", "executionId",
  "classificationType", "classificationUrgency", "classificationMaturity",
  "classificationConfidence", "classificationDestination", "action",
  "area", "scopeRef", "duplicateOfStreamItemId",
  "classifierVersion", "taxonomyVersion", "candidateSetVersion",
] as const;
/** IDs and versions must also be non-blank; free-text label fields may be any string. */
const NON_BLANK_FIELDS: Set<string> = new Set([
  "attemptId", "executionId", "scopeRef", "duplicateOfStreamItemId",
  "classifierVersion", "taxonomyVersion", "candidateSetVersion",
]);

/**
 * Shape checks for consumed fields only (S02 P1). Label VALUES stay
 * agent-authoritative; the daemon checks what code relies on, before any SQL.
 * String-or-omitted everywhere except needsHuman (boolean, null = unknown, or omitted).
 */
function validateClassifyInput(input: ProjectClassifyInput): void {
  if (input.identityProvenance !== undefined && !isIdentityProvenance(input.identityProvenance)) {
    throw new ProjectClassifierError("invalid_field", "unknown identity provenance", { field: "identityProvenance" });
  }
  for (const field of ["streamItemId", "classifierSession"] as const) {
    const val: unknown = input[field];
    if (typeof val !== "string" || val.trim() === "") {
      throw new ProjectClassifierError("invalid_field", `${field} must be a non-empty string`, { field });
    }
  }
  if (typeof input.leaseId !== "string" || input.leaseId.trim() === "") {
    throw new ProjectClassifierError(
      "lease_id_required",
      `leaseId is required: bind the result to the lease it was computed under (${setOff("rig project lease-acquire")} returns it)`,
    );
  }
  for (const field of OPTIONAL_STRING_FIELDS) {
    const value: unknown = input[field];
    if (value === undefined) continue;
    if (typeof value !== "string" || (NON_BLANK_FIELDS.has(field) && value.trim() === "")) {
      throw new ProjectClassifierError(
        "invalid_field",
        `${field} must be ${NON_BLANK_FIELDS.has(field) ? "a non-empty string" : "a string"} when supplied`,
        { field },
      );
    }
  }
  if (input.needsHuman !== undefined && input.needsHuman !== null && typeof input.needsHuman !== "boolean") {
    throw new ProjectClassifierError("invalid_needs_human", "needsHuman must be true, false or null (unknown)");
  }
  if (input.duplicateOfStreamItemId !== undefined && input.duplicateOfStreamItemId === input.streamItemId) {
    throw new ProjectClassifierError("invalid_duplicate_of", "an item cannot be a duplicate of itself");
  }
  if (input.scopeRef !== undefined && !input.candidateSetVersion) {
    throw new ProjectClassifierError(
      "candidate_set_version_required",
      "scopeRef must be bound to the scope candidate-set version it was chosen from",
    );
  }
  if (input.attemptId !== undefined && (!input.classifierVersion || !input.taxonomyVersion)) {
    throw new ProjectClassifierError(
      "attempt_versions_required",
      "a result bound to an attemptId must carry classifierVersion and taxonomyVersion",
    );
  }
  if (input.attemptId !== undefined && input.executionId === undefined) {
    throw new ProjectClassifierError(
      "execution_id_required",
      "a result bound to an attemptId must carry the executionId returned by its begin()",
    );
  }
}
