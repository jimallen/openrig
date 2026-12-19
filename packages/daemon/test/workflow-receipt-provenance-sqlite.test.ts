// workspaces-43k2.81 / workspaces-5w6qr (U5 R231 regression):
// Adapter-level SQLite regression tests pinning receipt identity_provenance resolution
// through SqliteWorkflowInstances + lifecycleObligations on the migrated schema:
//   - invalid non-null workflow_step_trails.identity_provenance (e.g. "bogus", "")
//     must NOT fall back to a matching queue_transitions row (omits identityProvenance);
//   - SQL NULL workflow_step_trails.identity_provenance DOES fall back to the latest
//     matching queue_transitions row;
//   - valid workflow_step_trails.identity_provenance wins over queue_transitions;
//   - SQL NULL trail with latest matching queue_transitions having invalid non-null
//     provenance omits identityProvenance rather than inheriting an older transition;
//   - pre-148 schema (no workflow_step_trails.identity_provenance column) falls back
//     to queue_transitions just like SQL NULL.
import type Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SqliteWorkflowInstances } from "../src/adapters/sqlite-workflow-instances.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { lifecycleObligations } from "../src/domain/lifecycle-obligations.js";
import { instantOf } from "../src/domain/time-values.js";

const AT = new Date("2026-12-19T08:00:00.000Z");

describe("SqliteWorkflowInstances + lifecycleObligations receipt provenance (R231 / workspaces-5w6qr)", () => {
  let db: Database.Database;
  let port: SqliteWorkflowInstances;

  beforeEach(() => {
    db = createDb();
    migrate(db, ALL_MIGRATIONS);
    db.pragma("foreign_keys = OFF");
    port = new SqliteWorkflowInstances(db);
    port.insert({
      instanceId: "inst-r231",
      workflowName: "wf-r231",
      workflowVersion: "1",
      createdBySession: "a@rig",
      createdByProvenance: null,
      createdAt: instantOf(AT),
      initialFrontier: [],
      currentStepId: "s1",
      boundRig: "rig-a",
      lifecycle: null,
    });
  });

  afterEach(() => {
    db.close();
  });

  function insertTrail(trailId: string, stepId: string, priorQitemId: string, rawProvenance: string | null): void {
    db.prepare(
      `INSERT INTO workflow_step_trails (
         trail_id, instance_id, step_id, step_role, closed_at,
         closure_reason, closure_evidence_json, actor_session,
         next_qitem_id, prior_qitem_id, identity_provenance
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      trailId,
      "inst-r231",
      stepId,
      "builder",
      "2026-12-19T08:00:00.000Z",
      "done",
      JSON.stringify({ evidence_ref: "proof/r231.md" }),
      "a@rig",
      null,
      priorQitemId,
      rawProvenance,
    );
  }

  function insertTransition(qitemId: string, state: string, actorSession: string, rawProvenance: string | null): void {
    db.prepare(
      `INSERT INTO queue_transitions (qitem_id, ts, state, transition_note, actor_session, identity_provenance)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(qitemId, "2026-12-19T08:00:00.000Z", state, null, actorSession, rawProvenance);
  }

  it.each(["bogus", ""])(
    "does NOT fall back to queue_transitions when workflow_step_trails.identity_provenance is invalid non-null (%j)",
    (invalidRaw) => {
      const qid = "qitem-20261219-0001";
      insertTrail("trail-invalid", "s1", qid, invalidRaw);
      insertTransition(qid, "done", "a@rig", "transport:v1");

      const [obligation] = lifecycleObligations(
        port,
        "inst-r231",
        { graphSource: { requiredSteps: ["s1"] } },
        [{ id: "s1" }],
        [],
      );
      expect(obligation?.receipt).toEqual({
        evidenceRef: "proof/r231.md",
        actorSession: "a@rig",
        closedAt: "2026-12-19T08:00:00.000Z",
      });
      expect(obligation?.receipt !== null && obligation?.receipt !== undefined && "identityProvenance" in obligation.receipt).toBe(false);
    },
  );

  it("falls back to the matching queue_transitions row when workflow_step_trails.identity_provenance is SQL NULL", () => {
    const qid = "qitem-20261219-0002";
    insertTrail("trail-null", "s1", qid, null);
    insertTransition(qid, "done", "a@rig", "transport:v1");

    const [obligation] = lifecycleObligations(
      port,
      "inst-r231",
      { graphSource: { requiredSteps: ["s1"] } },
      [{ id: "s1" }],
      [],
    );
    expect(obligation?.receipt).toEqual({
      evidenceRef: "proof/r231.md",
      actorSession: "a@rig",
      closedAt: "2026-12-19T08:00:00.000Z",
      identityProvenance: "transport:v1",
    });
  });

  it("prefers valid direct workflow_step_trails.identity_provenance over a matching queue_transitions row", () => {
    const qid = "qitem-20261219-0003";
    insertTrail("trail-valid", "s1", qid, "seat-credential:v1");
    insertTransition(qid, "done", "a@rig", "transport:v1");

    const [obligation] = lifecycleObligations(
      port,
      "inst-r231",
      { graphSource: { requiredSteps: ["s1"] } },
      [{ id: "s1" }],
      [],
    );
    expect(obligation?.receipt).toEqual({
      evidenceRef: "proof/r231.md",
      actorSession: "a@rig",
      closedAt: "2026-12-19T08:00:00.000Z",
      identityProvenance: "seat-credential:v1",
    });
  });

  it("omits identityProvenance when trail is SQL NULL and the latest matching queue_transitions row has invalid non-null provenance", () => {
    const qid = "qitem-20261219-0004";
    insertTrail("trail-null-q-invalid", "s1", qid, null);
    insertTransition(qid, "done", "a@rig", "relay:v1");
    insertTransition(qid, "done", "a@rig", "bogus");

    const [obligation] = lifecycleObligations(
      port,
      "inst-r231",
      { graphSource: { requiredSteps: ["s1"] } },
      [{ id: "s1" }],
      [],
    );
    expect(obligation?.receipt).toEqual({
      evidenceRef: "proof/r231.md",
      actorSession: "a@rig",
      closedAt: "2026-12-19T08:00:00.000Z",
    });
    expect(obligation?.receipt !== null && obligation?.receipt !== undefined && "identityProvenance" in obligation.receipt).toBe(false);
  });

  it("falls back to queue_transitions on a pre-148 schema lacking workflow_step_trails.identity_provenance", () => {
    const legacyDb = createDb();
    try {
      const pre148 = ALL_MIGRATIONS.filter((m) => !m.name.startsWith("148_"));
      migrate(legacyDb, pre148);
      legacyDb.pragma("foreign_keys = OFF");
      const legacyPort = new SqliteWorkflowInstances(legacyDb);
      legacyPort.insert({
        instanceId: "inst-pre148",
        workflowName: "wf-pre148",
        workflowVersion: "1",
        createdBySession: "a@rig",
        createdByProvenance: null,
        createdAt: instantOf(AT),
        initialFrontier: [],
        currentStepId: "s1",
        boundRig: "rig-a",
        lifecycle: null,
      });
      legacyDb.prepare(
        `INSERT INTO workflow_step_trails (
           trail_id, instance_id, step_id, step_role, closed_at,
           closure_reason, closure_evidence_json, actor_session,
           next_qitem_id, prior_qitem_id
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        "trail-pre148",
        "inst-pre148",
        "s1",
        "builder",
        "2026-12-19T08:00:00.000Z",
        "done",
        JSON.stringify({ evidence_ref: "proof/pre148.md" }),
        "a@rig",
        null,
        "qitem-20261219-0005",
      );
      legacyDb.prepare(
        `INSERT INTO queue_transitions (qitem_id, ts, state, transition_note, actor_session, identity_provenance)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run("qitem-20261219-0005", "2026-12-19T08:00:00.000Z", "done", null, "a@rig", "transport:v1");

      const [obligation] = lifecycleObligations(
        legacyPort,
        "inst-pre148",
        { graphSource: { requiredSteps: ["s1"] } },
        [{ id: "s1" }],
        [],
      );
      expect(obligation?.receipt).toEqual({
        evidenceRef: "proof/pre148.md",
        actorSession: "a@rig",
        closedAt: "2026-12-19T08:00:00.000Z",
        identityProvenance: "transport:v1",
      });
    } finally {
      legacyDb.close();
    }
  });
});
