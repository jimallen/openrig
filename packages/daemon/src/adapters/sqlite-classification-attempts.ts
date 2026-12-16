import type Database from "better-sqlite3";
import type {
  BeginDecision, BeginFacts, BeginOutcome, ClassificationAttempts, ClassifierLeases, EligibleQuery, FinishDecision, FinishFacts, FinishOutcome,
} from "../domain/classification-ports.js";
import type { AttemptIdentity, AttemptStatus, ClassificationAttempt, EligiblePage } from "../domain/classification-attempts.js";
import { mintEvidenceEpoch, storedTimeOf, type Instant } from "../domain/time-values.js";

// workspaces-pocg.9 U5: the SQLite side of the ClassificationAttempts port, the classification_attempts table. begin and finish are DECIDER methods: this
// adapter opens the write transaction, reads every fact the decision needs inside it (the active lease through the lease port on the same connection, the
// stream item and any classification through the read-only SQL below, the attempt), hands the facts to the domain's pure `decide`, and applies the decision.
// A `refuse` decision writes nothing. The stream_items and project_classifications reads stay here until U7 (event log and streams) and the classification
// port consumers adopt their own question ports (build-arch, 2026-11-23 03:04Z rule 4).

interface AttemptRow {
  attempt_id: string;
  stream_item_id: string;
  classifier_version: string;
  taxonomy_version: string;
  evidence_epoch: string;
  status: string;
  attempt_count: number;
  execution_id: string;
  lease_id: string;
  classifier_session: string;
  retry_after: string | null;
  reason: string | null;
  created_at: string;
  updated_at: string;
}

export class SqliteClassificationAttempts implements ClassificationAttempts {
  private readonly db: Database.Database;
  private readonly leases: ClassifierLeases;
  constructor(
    db: Database.Database,
    leases: ClassifierLeases,
  ) {
    this.db = db;
    this.leases = leases;
  }

  begin(identity: AttemptIdentity, decide: (facts: BeginFacts) => BeginDecision): BeginOutcome {
    return this.db.transaction((): BeginOutcome => {
      const classified = this.db
        .prepare(`SELECT project_id FROM project_classifications WHERE stream_item_id = ?`)
        .get(identity.streamItemId) as { project_id: string } | undefined;
      const row = this.db
        .prepare(
          `SELECT * FROM classification_attempts
            WHERE stream_item_id = ? AND classifier_version = ? AND taxonomy_version = ? AND evidence_epoch = ?`,
        )
        .get(identity.streamItemId, identity.classifierVersion, identity.taxonomyVersion, identity.evidenceEpoch) as AttemptRow | undefined;
      const decision = decide({
        activeLease: this.leases.findActive(),
        streamItemExists: this.streamItemExists(identity.streamItemId),
        classifiedProjectId: classified?.project_id ?? null,
        existing: row ? toAttempt(row) : null,
      });
      switch (decision.kind) {
        case "refuse":
          return { kind: "refused", error: decision.error };
        case "insert": {
          const a = decision.attempt;
          this.db
            .prepare(
              `INSERT INTO classification_attempts (
                attempt_id, stream_item_id, classifier_version, taxonomy_version, evidence_epoch,
                status, attempt_count, execution_id, lease_id, classifier_session, retry_after, reason, created_at, updated_at
              ) VALUES (?, ?, ?, ?, ?, 'in_flight', 1, ?, ?, ?, NULL, NULL, ?, ?)`,
            )
            .run(a.attemptId, a.streamItemId, a.classifierVersion, a.taxonomyVersion, a.evidenceEpoch, a.executionId, a.leaseId, a.classifierSession, a.at, a.at);
          return { kind: "started", attempt: this.requireAttempt(a.attemptId) };
        }
        case "exhaust":
          this.db
            .prepare(
              `UPDATE classification_attempts
                 SET status = 'exhausted', retry_after = NULL, updated_at = ?,
                     reason = COALESCE(reason, ?)
               WHERE attempt_id = ?`,
            )
            .run(decision.at, decision.reasonIfNone, decision.attemptId);
          return { kind: "exhausted", attemptId: decision.attemptId };
        case "reissue":
          this.db
            .prepare(
              `UPDATE classification_attempts
                 SET status = 'in_flight', attempt_count = attempt_count + 1, execution_id = ?,
                     lease_id = ?, classifier_session = ?, retry_after = NULL, updated_at = ?
               WHERE attempt_id = ?`,
            )
            .run(decision.executionId, decision.leaseId, decision.classifierSession, decision.at, decision.attemptId);
          return { kind: "started", attempt: this.requireAttempt(decision.attemptId) };
      }
    })();
  }

  finish(attemptId: string, decide: (facts: FinishFacts) => FinishDecision): FinishOutcome {
    return this.db.transaction((): FinishOutcome => {
      const decision = decide({ activeLease: this.leases.findActive(), attempt: this.getById(attemptId) });
      if (decision.kind === "refuse") return { kind: "refused", error: decision.error };
      this.db
        .prepare(`UPDATE classification_attempts SET status = ?, reason = ?, retry_after = ?, updated_at = ? WHERE attempt_id = ?`)
        .run(decision.status, decision.reason, decision.retryAfter, decision.at, attemptId);
      return { kind: "finished", attempt: this.requireAttempt(attemptId) };
    })();
  }

  eligible(query: EligibleQuery): EligiblePage | { kind: "unknown_cursor" } {
    const params: unknown[] = [query.classifierVersion, query.taxonomyVersion, query.evidenceEpoch, query.nowIso, query.inFlightCutoffIso];
    let cursorClause = "";
    if (query.afterSortKey) {
      const cursor = this.db
        .prepare(`SELECT ts_emitted, stream_sort_key FROM stream_items WHERE stream_sort_key = ?`)
        .get(query.afterSortKey) as { ts_emitted: string; stream_sort_key: string } | undefined;
      if (!cursor) return { kind: "unknown_cursor" };
      cursorClause = "AND (s.ts_emitted, s.stream_sort_key) > (?, ?)";
      params.push(cursor.ts_emitted, cursor.stream_sort_key);
    }
    params.push(query.limit + 1);
    const rows = this.db
      .prepare(
        `SELECT s.stream_item_id, s.ts_emitted, s.stream_sort_key, s.source_session
           FROM stream_items s
           LEFT JOIN project_classifications p ON p.stream_item_id = s.stream_item_id
           LEFT JOIN classification_attempts a
             ON a.stream_item_id = s.stream_item_id
            AND a.classifier_version = ? AND a.taxonomy_version = ? AND a.evidence_epoch = ?
          WHERE s.archived_at IS NULL
            AND p.stream_item_id IS NULL
            AND (
              a.attempt_id IS NULL
              OR (a.status = 'error' AND (a.retry_after IS NULL OR a.retry_after <= ?))
              OR (a.status = 'in_flight' AND a.updated_at <= ?)
            )
            ${cursorClause}
          ORDER BY s.ts_emitted, s.stream_sort_key
          LIMIT ?`,
      )
      .all(...params) as { stream_item_id: string; ts_emitted: string; stream_sort_key: string; source_session: string }[];
    const more = rows.length > query.limit;
    const page = rows.slice(0, query.limit).map((r) => ({
      streamItemId: r.stream_item_id,
      tsEmitted: r.ts_emitted,
      streamSortKey: r.stream_sort_key,
      sourceSession: r.source_session,
    }));
    let nextAfterSortKey: string | null = null;
    if (more) {
      const last = page[page.length - 1];
      if (last === undefined) throw new Error("eligible page has more rows but no last item");
      nextAfterSortKey = last.streamSortKey;
    }
    return { items: page, nextAfterSortKey };
  }

  getById(attemptId: string): ClassificationAttempt | null {
    const row = this.db.prepare(`SELECT * FROM classification_attempts WHERE attempt_id = ?`).get(attemptId) as AttemptRow | undefined;
    return row ? toAttempt(row) : null;
  }

  /**
   * Mark an attempt `written` (a classification was stored for it). NOT a domain port method: ProjectClassifications' adapter calls it inside its own
   * transaction on this same connection (build-arch rule 1: the owning adapter composes the other aggregate's persistence, whose SQL stays in its adapter).
   */
  markWritten(attemptId: string, at: Instant): void {
    this.db
      .prepare(`UPDATE classification_attempts SET status = 'written', retry_after = NULL, updated_at = ? WHERE attempt_id = ?`)
      .run(at, attemptId);
  }

  private streamItemExists(streamItemId: string): boolean {
    return this.db.prepare(`SELECT 1 FROM stream_items WHERE stream_item_id = ?`).get(streamItemId) !== undefined;
  }

  private requireAttempt(attemptId: string): ClassificationAttempt {
    const attempt = this.getById(attemptId);
    if (!attempt) throw new Error(`classification attempt ${attemptId} not found after write`);
    return attempt;
  }
}

function toAttempt(row: AttemptRow): ClassificationAttempt {
  return {
    attemptId: row.attempt_id,
    streamItemId: row.stream_item_id,
    classifierVersion: row.classifier_version,
    taxonomyVersion: row.taxonomy_version,
    evidenceEpoch: mintEvidenceEpoch(row.evidence_epoch, "classification_attempts.evidence_epoch"),
    status: row.status as AttemptStatus,
    attemptCount: Number.isSafeInteger(row.attempt_count) ? row.attempt_count
      : { kind: "unavailable", reason: "stored attempt count is not a safe integer" },
    executionId: row.execution_id,
    leaseId: row.lease_id,
    classifierSession: row.classifier_session,
    retryAfter: row.retry_after,
    reason: row.reason,
    createdAt: storedTimeOf(row.created_at),
    updatedAt: storedTimeOf(row.updated_at),
  };
}
