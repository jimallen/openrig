import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { clockFrom } from "./helpers/clock-from.js";
// workspaces-oi4t.23.98: corrupt-but-valid JSON shape pins for every RowColumnReader site
// that dropped an unchecked `<T>` generic in favour of typed domain decoders.
// Each test inserts syntactically valid JSON of the WRONG shape and verifies that the
// reader routes it to the existing unreadable-row refusal (`UnreadableRowError`) or
// listing `unreadable` mark rather than silently returning a mis-typed value.
import { systemClock } from "../src/adapters/system-clock.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { RowColumnReader, UnreadableRowError } from "../src/domain/unreadable-row.js";
import { SqliteCeremonyEvidence } from "../src/adapters/sqlite-ceremony-evidence.js";
import { OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { SqliteRigModeBindingStore } from "../src/adapters/sqlite-rig-mode-binding-store.js";
import { SqliteWatchdogHistory } from "../src/adapters/sqlite-watchdog-history.js";
import { SqliteWatchdogJobs } from "../src/adapters/sqlite-watchdog-jobs.js";
import { timeTextOf } from "../src/domain/time-values.js";
import { SqliteWorkflowInstances } from "../src/adapters/sqlite-workflow-instances.js";
import { SqliteWorkflowStepTrails } from "../src/adapters/sqlite-workflow-step-trails.js";
import { SqliteWorkflowSpecs } from "../src/adapters/sqlite-workflow-specs.js";
import { WorkflowSpecCache } from "../src/domain/workflow/workflow-spec-cache.js";
import { nodeLifecycleFiles } from "../src/adapters/node-lifecycle-files.js";
import { composeQueueRepository, sqliteQueuePorts, type ComposedQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { OperatingPostureService } from "../src/domain/rig-mode/operating-posture.js";
import { RigModeStore } from "../src/domain/rig-mode/rig-mode-store.js";
import { SqliteOperatingPostureRecords } from "../src/adapters/sqlite-operating-posture-records.js";
import { SqliteSessionNameLookup } from "../src/adapters/sqlite-session-name-lookup.js";
import { nodeOperatingPostureFiles } from "../src/adapters/node-operating-posture-files.js";
import { createNodeFileIo } from "../src/adapters/node-file-io.js";
import { qitemId as mintQitemId } from "../src/domain/qitem-id.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { targetNodeAtAdmission } from "../src/domain/seat-messaging/target-node.js";
import { DbSeatDirectory } from "../src/adapters/sqlite-seat-directory-repository.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { must } from "./helpers/must.js";

describe("workspaces-oi4t.23.98: typed stored-row decoders reject corrupt JSON shapes", () => {
  let db: Database.Database;
  let queue: ComposedQueueRepository;

  beforeEach(() => {
    db = createDb();
    migrate(db, ALL_MIGRATIONS);
    queue = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
  });

  afterEach(() => {
    db.close();
  });

  it("RowColumnReader.object, decoded, and requiredDecoded mark shape mismatches as damaged", () => {
    const reader = new RowColumnReader("demo_table", "row-1");
    expect(reader.object("obj_ok", '{"a":1}')).toEqual({ a: 1 });
    expect(reader.object("obj_arr", "[1,2]")).toBeNull();
    expect(reader.decoded("dec_bad", '{"n":"wrong"}', (v) => (typeof v === "number" ? v : null))).toBeNull();
    expect(reader.requiredDecoded("req_bad", "null", (v) => (typeof v === "string" ? v : null))).toBeNull();
    expect(reader.unreadable).toEqual(["obj_arr", "dec_bad", "req_bad"]);
    expect(() => { reader.refuseIfDamaged(); }).toThrow(UnreadableRowError);
  });

  it("sqlite-ceremony-evidence.ts:20 refuses non-string-array tags via RowColumnReader.strings", async () => {
    const item = await queue.create({ sourceSession: "a@rig", destinationSession: "b@rig", body: "work", summary: "s", nudge: false });
    db.prepare("UPDATE queue_items SET tags = ? WHERE qitem_id = ?").run('{"not":"an-array"}', item.qitemId);
    const evidence = new SqliteCeremonyEvidence(db);
    expect(() => evidence.lineageMember(mintQitemId(item.qitemId))).toThrow(
      expect.objectContaining({ table: "queue_items", rowId: item.qitemId, columns: ["tags"] }),
    );
  });

  it("sqlite-outbox-entries.ts:1002 refuses malformed guard_binding shape on by-id read and marks it on retire", () => {
    const outbox = new OutboxHandler(db);
    outbox.record(
      { messageClass: "content", outboxId: "ob-bad-shape", senderSession: "a@rig", destinationSession: "b@rig", body: "hi" },
      targetNodeAtAdmission(new DbSeatDirectory(db, new SqliteSessionRecords(db)), "b@rig"),
    );
    db.prepare("UPDATE outbox_entries SET delivery_state = 'retained', guard_binding = ? WHERE outbox_id = 'ob-bad-shape'")
      .run(JSON.stringify({ session: "b@rig", occupant: null, pane: null }));

    expect(() => outbox.getById("ob-bad-shape")).toThrow(
      expect.objectContaining({ table: "outbox_entries", rowId: "ob-bad-shape", columns: ["guard_binding"] }),
    );
    const retired = outbox.retire("ob-bad-shape", mintNodeId("n1"), "ops@rig", "clear");
    expect(retired.guardBinding).toBeNull();
    expect(retired.unreadable).toEqual(["guard_binding"]);
  });

  it("sqlite-rig-mode-binding-store.ts:30 refuses invalid OperatorContextModeRecord shape via validateRecord", () => {
    db.prepare(
      "INSERT INTO operator_context_mode_bindings (id, scope, qualifier, mode, record_json, set_at, set_by) VALUES ('rig:r1', 'rig', 'r1', 'focus', ?, '2026-12-01T00:00:00.000Z', 'operator')",
    ).run(JSON.stringify({ autonomy_scope: "bogus" }));
    const store = new SqliteRigModeBindingStore(db);
    expect(() => store.get("rig:r1")).toThrow(
      expect.objectContaining({ table: "operator_context_mode_bindings", rowId: "rig:r1", columns: ["record_json"] }),
    );
  });

  it("sqlite-watchdog-history.ts:96 refuses non-object evaluation_notes on refuse reads and marks them in listings", () => {
    const jobs = new SqliteWatchdogJobs(db, systemClock);
    const job = jobs.register({ policy: "periodic-reminder", specYaml: "message: m\n", targetSession: "impl@rig", registeredBySession: "cos@rig", intervalSeconds: 600 });
    const history = new SqliteWatchdogHistory(db);
    const row = history.record({ jobId: job.jobId, evaluatedAt: timeTextOf("2026-12-01T00:00:00.000Z"), outcome: "skipped", evaluationNotes: { n: 1 } });
    db.prepare("UPDATE watchdog_history SET evaluation_notes = ? WHERE history_id = ?").run('["not-an-object"]', row.historyId);
    const listed = history.listForJob(job.jobId, 10, "mark");
    const entry = must(listed.find((e) => e.historyId === row.historyId));
    expect(entry.evaluationNotes).toBeNull();
    expect(entry.unreadable).toEqual(["evaluation_notes"]);
    expect(() => history.listForJob(job.jobId, 10, "refuse")).toThrow(
      expect.objectContaining({ table: "watchdog_history", rowId: row.historyId, columns: ["evaluation_notes"] }),
    );
  });

  it("sqlite-workflow-instances.ts:589,590 refuses non-object last_continuation_decision_json and lifecycle_binding_json", () => {
    db.prepare(
      `INSERT INTO workflow_instances (instance_id, workflow_name, workflow_version, created_by_session, created_at, status, current_frontier_json, hop_count, last_continuation_decision_json, lifecycle_binding_json)
       VALUES ('wf-bad', 'demo', '1', 'orch@rig', '2026-12-01T00:00:00.000Z', 'active', '[]', 0, '"str"', '[]')`,
    ).run();
    const instances = new SqliteWorkflowInstances(db);
    expect(() => instances.findById("wf-bad")).toThrow(
      expect.objectContaining({
        table: "workflow_instances",
        rowId: "wf-bad",
        columns: ["last_continuation_decision_json", "lifecycle_binding_json"],
      }),
    );
    const listed = instances.listAll("mark");
    const row = must(listed.find((r) => r.instanceId === "wf-bad"));
    expect(row.lastContinuationDecision).toBeNull();
    expect(row.unreadable).toEqual(["last_continuation_decision_json", "lifecycle_binding_json"]);
  });

  it("sqlite-workflow-step-trails.ts:122 refuses non-object closure_evidence_json", async () => {
    const item = await queue.create({ sourceSession: "a@rig", destinationSession: "b@rig", body: "work", summary: "s", nudge: false });
    db.prepare(
      `INSERT INTO workflow_instances (instance_id, workflow_name, workflow_version, created_by_session, created_at, status, current_frontier_json, hop_count)
       VALUES ('wf-t1', 'demo', '1', 'orch@rig', '2026-12-01T00:00:00.000Z', 'active', '[]', 0)`,
    ).run();
    db.prepare(
      `INSERT INTO workflow_step_trails (instance_id, step_id, step_role, closed_at, closure_reason, closure_evidence_json, actor_session, prior_qitem_id)
       VALUES ('wf-t1', 's1', 'impl', '2026-12-01T00:00:00.000Z', 'done', '42', 'impl@rig', ?)`,
    ).run(item.qitemId);
    const trails = new SqliteWorkflowStepTrails(db);
    expect(() => trails.listInAppendOrder("wf-t1")).toThrow(
      expect.objectContaining({ table: "workflow_step_trails", columns: ["closure_evidence_json"] }),
    );
  });

  it("queue-repository.ts:4339,4340 refuses malformed human_questions and human_answers shapes on getById and marks them in list", async () => {
    const item = await queue.create({ sourceSession: "a@rig", destinationSession: "b@rig", body: "ask", summary: "s", nudge: false });
    db.prepare("UPDATE queue_items SET human_questions = ?, human_answers = ? WHERE qitem_id = ?")
      .run('{"not":"array"}', '{"q1":{"kind":"bogus"}}', item.qitemId);

    expect(() => queue.getById(mintQitemId(item.qitemId))).toThrow(
      expect.objectContaining({
        table: "queue_items",
        rowId: item.qitemId,
        columns: ["human_questions", "human_answers"],
      }),
    );
    const listed = queue.list({});
    const row = must(listed.find((r) => r.qitemId === item.qitemId));
    expect(row.humanQuestions).toBeNull();
    expect(row.humanAnswers).toBeNull();
    expect(row.unreadable).toEqual(["human_questions", "human_answers"]);
  });

  it("operating-posture.ts:159 refuses non-object lifecycle_binding_json via RowColumnReader.object", async () => {
    const item = await queue.create({
      sourceSession: "a@rig",
      destinationSession: "b@rig",
      body: "work",
      summary: "s",
      tags: ["project:p1"],
      nudge: false,
    });
    db.prepare(
      `INSERT INTO workflow_instances (instance_id, workflow_name, workflow_version, created_by_session, created_at, status, current_frontier_json, current_step_id, hop_count, lifecycle_binding_json)
       VALUES ('wf-op', 'demo', '1', 'orch@rig', '2026-12-01T00:00:00.000Z', 'active', '[]', 'step1', 0, '["not-an-object"]')`,
    ).run();
    db.prepare(
      `INSERT INTO workflow_frontier_bindings (instance_id, packet_id, step_id, created_at)
       VALUES ('wf-op', ?, 'step1', '2026-12-01T00:00:00.000Z')`,
    ).run(item.qitemId);
    const modeStore = new RigModeStore(new SqliteRigModeBindingStore(db), systemClock);
    const service = new OperatingPostureService(
      new SqliteOperatingPostureRecords(db),
      new SqliteWorkflowInstances(db),
      sqliteQueuePorts(db).items,
      modeStore,
      createNodeFileIo().reader,
      () => "/nonexistent",
      new SqliteSessionNameLookup(db),
      nodeOperatingPostureFiles,
    );
    const resolved = service.resolve({ qitemId: item.qitemId });
    expect(resolved.posture).toBe("unknown");
    expect(resolved.reason).toContain("lifecycle_binding_json");
  });

  it("workflow-spec-cache.ts:1005,1031,1032 refuses malformed spec_json, roles_json, and steps_json shapes", () => {
    const specs = new SqliteWorkflowSpecs(db);
    const cache = new WorkflowSpecCache(specs, nodeLifecycleFiles, clockFrom(() => new Date()));
    db.prepare(
      `INSERT INTO workflow_specs (spec_id, name, version, purpose, target_rig, roles_json, steps_json, coordination_terminal_turn_rule, source_path, source_hash, cached_at, spec_json)
       VALUES ('sp-bad-spec', 'bad-spec', '1', NULL, NULL, '{}', '[]', 'hot_potato', '/x/bad-spec.yaml', 'h', '2026-12-01T00:00:00.000Z', '{"not":"a-spec"}')`,
    ).run();
    db.prepare(
      `INSERT INTO workflow_specs (spec_id, name, version, purpose, target_rig, roles_json, steps_json, coordination_terminal_turn_rule, source_path, source_hash, cached_at, spec_json)
       VALUES ('sp-bad-legacy', 'bad-legacy', '1', NULL, NULL, '"bad"', '{"not":"array"}', 'hot_potato', '/x/bad-legacy.yaml', 'h', '2026-12-01T00:00:00.000Z', NULL)`,
    ).run();

    expect(() => cache.getByNameVersion("bad-spec", "1")).toThrow(
      expect.objectContaining({ table: "workflow_specs", rowId: "sp-bad-spec", columns: ["spec_json"] }),
    );
    expect(() => cache.getByNameVersion("bad-legacy", "1")).toThrow(
      expect.objectContaining({ table: "workflow_specs", rowId: "sp-bad-legacy", columns: ["roles_json", "steps_json"] }),
    );
    const listed = cache.listAll();
    expect(must(listed.find((r) => r.specId === "sp-bad-spec")).unreadable).toEqual(["spec_json"]);
    expect(must(listed.find((r) => r.specId === "sp-bad-legacy")).unreadable).toEqual(["roles_json", "steps_json"]);
  });

  it("workflow-spec-cache.ts round-trips persisted guarded_exec specs with normalized step/maxBytes guards", () => {
    const specs = new SqliteWorkflowSpecs(db);
    const cache = new WorkflowSpecCache(specs, nodeLifecycleFiles, clockFrom(() => new Date()));
    const storedSpec = {
      id: "ge-roundtrip",
      version: "1",
      roles: { impl: { preferred_targets: ["impl@openrig"] } },
      steps: [
        {
          id: "gate",
          executor: "guarded_exec",
          guarded_exec: {
            argv: ["/bin/true"],
            outcomes: [
              {
                guard: {
                  op: "and",
                  guards: [
                    { op: "exit_code", step: "self", eq: 0 },
                    { op: "stdout_matches", step: "self", regex: "PASS", maxBytes: 4096 },
                  ],
                },
                exit: "done",
                summary: "passed",
              },
            ],
            default_exit: "failed",
          },
          allowed_exits: ["done", "failed"],
        },
      ],
    };
    db.prepare(
      `INSERT INTO workflow_specs (spec_id, name, version, purpose, target_rig, roles_json, steps_json, coordination_terminal_turn_rule, source_path, source_hash, cached_at, spec_json)
       VALUES ('sp-ge-ok', 'ge-roundtrip', '1', NULL, NULL, ?, ?, 'hot_potato', '/x/ge.yaml', 'h', '2026-12-01T00:00:00.000Z', ?)`,
    ).run(JSON.stringify(storedSpec.roles), JSON.stringify(storedSpec.steps), JSON.stringify(storedSpec));

    const loaded = must(cache.getByNameVersion("ge-roundtrip", "1"));
    expect(loaded.unreadable).toBeUndefined();
    expect(loaded.spec.steps[0]?.guarded_exec?.outcomes[0]?.guard).toEqual({
      op: "and",
      guards: [
        { op: "exit_code", step: "self", eq: 0 },
        { op: "stdout_matches", step: "self", regex: "PASS", maxBytes: 4096 },
      ],
    });
  });
});
