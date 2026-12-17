import type Database from "better-sqlite3";
import type { EventBus } from "../domain/event-bus.js";
import type { ClassifierLeases, ProjectClassifications, RecordDecision, RecordFacts, RecordOutcome, RecordRequest } from "../domain/classification-ports.js";
import type { ProjectClassification, ProjectListOptions } from "../domain/project-classifier.js";
import type { IdentityProvenance } from "../domain/identity-provenance.js";
import type { SqliteClassificationAttempts } from "./sqlite-classification-attempts.js";
import { appendEventInTransaction } from "./sqlite-rig-event-log.js";

// workspaces-pocg.9 U5: the SQLite side of the ProjectClassifications port, the project_classifications table (UNIQUE on stream_item_id: first write
// wins). `record` is a DECIDER method: inside one transaction it reads the facts (the active lease through the lease port, the stream items, an existing
// classification, the attempt through the attempts adapter), hands them to the domain's pure `decide`, and applies the decision: it stores the row,
// settles the attempt (composing SqliteClassificationAttempts.markWritten on the same connection) and persists the project.classified event, all or
// nothing. A `refuse` decision writes nothing; the domain notifies subscribers after the commit.

interface ProjectClassificationRow {
  project_id: string;
  stream_item_id: string;
  classification_type: string | null;
  classification_urgency: string | null;
  classification_maturity: string | null;
  classification_confidence: string | null;
  classification_destination: string | null;
  action: string | null;
  area: string | null;
  scope_ref: string | null;
  duplicate_of_stream_item_id: string | null;
  needs_human: number | null;
  lease_id: string | null;
  classifier_version: string | null;
  taxonomy_version: string | null;
  candidate_set_version: string | null;
  classifier_session: string;
  ts_projected: string;
  identity_provenance: IdentityProvenance | null;
}

export class SqliteProjectClassifications implements ProjectClassifications {
  private readonly db: Database.Database;
  private readonly leases: ClassifierLeases;
  private readonly attempts: SqliteClassificationAttempts;
  constructor(
    ...[db, , leases, attempts]: [
      db: Database.Database,
      eventBus: EventBus | undefined,
      leases: ClassifierLeases,
      attempts: SqliteClassificationAttempts,
    ]
  ) {
    this.db = db;
    this.leases = leases;
    this.attempts = attempts;
  }

  record(request: RecordRequest, decide: (facts: RecordFacts) => RecordDecision): RecordOutcome {
    return this.db.transaction((): RecordOutcome => {
      const decision = decide({
        activeLease: this.leases.findActive(),
        streamItemExists: this.streamItemExists(request.streamItemId),
        duplicateOfExists: request.duplicateOfStreamItemId === undefined ? null : this.streamItemExists(request.duplicateOfStreamItemId),
        existing: this.getByStreamItemId(request.streamItemId),
        attempt: request.attemptId === undefined ? null : this.attempts.getById(request.attemptId),
      });
      if (decision.kind === "refuse") return { kind: "refused", error: decision.error };
      if (decision.settleAttempt) this.attempts.markWritten(decision.settleAttempt.attemptId, decision.settleAttempt.at);
      const c = decision.classification;
      this.db
        .prepare(
          `INSERT INTO project_classifications (
            project_id, stream_item_id,
            classification_type, classification_urgency, classification_maturity,
            classification_confidence, classification_destination, action,
            area, scope_ref, duplicate_of_stream_item_id, needs_human,
            lease_id, classifier_version, taxonomy_version, candidate_set_version,
            classifier_session, ts_projected, identity_provenance
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          c.projectId,
          c.streamItemId,
          c.classificationType,
          c.classificationUrgency,
          c.classificationMaturity,
          c.classificationConfidence,
          c.classificationDestination,
          c.action,
          c.area,
          c.scopeRef,
          c.duplicateOfStreamItemId,
          c.needsHuman === true ? 1 : c.needsHuman === false ? 0 : null,
          c.leaseId,
          c.classifierVersion,
          c.taxonomyVersion,
          c.candidateSetVersion,
          c.classifierSession,
          c.tsProjected,
          c.identityProvenance,
        );
      const event = appendEventInTransaction(this.db, decision.event);
      const stored = this.getById(c.projectId);
      if (!stored) throw new Error(`project ${c.projectId} not found after write`);
      return { kind: "recorded", classification: stored, event };
    })();
  }

  getById(projectId: string): ProjectClassification | null {
    const row = this.db
      .prepare<[string], ProjectClassificationRow>(`SELECT * FROM project_classifications WHERE project_id = ?`)
      .get(projectId);
    return row ? toProject(row) : null;
  }

  getByStreamItemId(streamItemId: string): ProjectClassification | null {
    const row = this.db
      .prepare<[string], ProjectClassificationRow>(`SELECT * FROM project_classifications WHERE stream_item_id = ?`)
      .get(streamItemId);
    return row ? toProject(row) : null;
  }

  list(opts: ProjectListOptions & { limit: number }): ProjectClassification[] {
    const conditions: string[] = [];
    const params: unknown[] = [];
    if (opts.classifierSession) {
      conditions.push("classifier_session = ?");
      params.push(opts.classifierSession);
    }
    if (opts.classificationDestination) {
      conditions.push("classification_destination = ?");
      params.push(opts.classificationDestination);
    }
    if (opts.area) {
      conditions.push("area = ?");
      params.push(opts.area);
    }
    if (opts.scopeRef) {
      conditions.push("scope_ref = ?");
      params.push(opts.scopeRef);
    }
    if (opts.needsHuman === "true") conditions.push("needs_human = 1");
    else if (opts.needsHuman === "false") conditions.push("needs_human = 0");
    else if (opts.needsHuman === "unknown") conditions.push("needs_human IS NULL");
    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    params.push(opts.limit);
    const rows = this.db
      .prepare<unknown[], ProjectClassificationRow>(`SELECT * FROM project_classifications ${where} ORDER BY ts_projected DESC LIMIT ?`)
      .all(...params);
    return rows.map(toProject);
  }

  private streamItemExists(streamItemId: string): boolean {
    return this.db.prepare(`SELECT 1 FROM stream_items WHERE stream_item_id = ? LIMIT 1`).get(streamItemId) !== undefined;
  }
}

function toProject(row: ProjectClassificationRow): ProjectClassification {
  return {
    projectId: row.project_id,
    streamItemId: row.stream_item_id,
    classificationType: row.classification_type,
    classificationUrgency: row.classification_urgency,
    classificationMaturity: row.classification_maturity,
    classificationConfidence: row.classification_confidence,
    classificationDestination: row.classification_destination,
    action: row.action,
    area: row.area ?? null,
    scopeRef: row.scope_ref ?? null,
    duplicateOfStreamItemId: row.duplicate_of_stream_item_id ?? null,
    needsHuman: row.needs_human === 1 ? true : row.needs_human === 0 ? false : null,
    leaseId: row.lease_id ?? null,
    classifierVersion: row.classifier_version ?? null,
    taxonomyVersion: row.taxonomy_version ?? null,
    candidateSetVersion: row.candidate_set_version ?? null,
    classifierSession: row.classifier_session,
    tsProjected: row.ts_projected,
    identityProvenance: row.identity_provenance ?? null,
  };
}
