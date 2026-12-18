import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { clockFrom } from "./helpers/clock-from.js";
import { noSeatRecordsDirectory } from "./helpers/outbox-ports.js";
import { NO_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { queueItemsSchema } from "../src/db/migrations/024_queue_items.js";
import { queueTransitionsSchema } from "../src/db/migrations/025_queue_transitions.js";
import { outboxEntriesSchema } from "../src/db/migrations/027_outbox_entries.js";
import { outboxTargetNodeSchema } from "../src/db/migrations/135_outbox_target_node.js";
import { workflowSpecsSchema } from "../src/db/migrations/033_workflow_specs.js";
import { workflowInstancesSchema } from "../src/db/migrations/034_workflow_instances.js";
import { workflowStepTrailsSchema } from "../src/db/migrations/035_workflow_step_trails.js";
import { queueTargetRepoSchema } from "../src/db/migrations/039_queue_target_repo.js";
import { queueItemSummarySchema } from "../src/db/migrations/044_queue_item_summary.js";
import { queueItemEvidenceRefSchema } from "../src/db/migrations/048_queue_item_evidence_ref.js";
import { workflowLifecycleParallelSchema } from "../src/db/migrations/079_workflow_lifecycle_parallel.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import type { QueueNudgeTransport } from "../src/domain/queue-repository.js";
import type { WorkflowRuntime } from "../src/domain/workflow/workflow-runtime.js";
import { composeWorkflowRuntime } from "../src/adapters/sqlite-workflow-composition.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteWorkflowSpecs } from "../src/adapters/sqlite-workflow-specs.js";
import { workflowStores } from "./helpers/workflow-stores.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { testHostRegistryPath } from "./helpers/host-environment.js";

/** A two-step spec: the entry step hands off, so project(handoff) exercises the
 *  projector's ROUTES branch (:466). */
const SPEC = `workflow:
  id: u9c1-two-step
  version: 1
  objective: P34 terminal-closing writers
  entry:
    role: producer
  roles:
    producer:
      preferred_targets:
        - producer@rig
    reviewer:
      preferred_targets:
        - reviewer@rig
  steps:
    - id: produce
      actor_role: producer
      allowed_exits:
        - handoff
        - failed
    - id: review
      actor_role: reviewer
      allowed_exits:
        - done
  invariants:
    allowed_exits:
      - handoff
      - waiting
      - done
      - failed
`;

interface Harness {
  db: Database.Database;
  bus: EventBus;
  repo: QueueRepository;
  outbox: OutboxHandler;
  runtime: WorkflowRuntime;
  specPath: string;
  tmp: string;
}

function makeHarness(): Harness {
  const db = createDb();
  migrate(db, [
    coreSchema,
    eventsSchema,
    queueItemsSchema,
    queueTransitionsSchema,
    outboxEntriesSchema, outboxTargetNodeSchema,
    workflowSpecsSchema,
    workflowInstancesSchema,
    workflowStepTrailsSchema,
    workflowLifecycleParallelSchema,
    queueTargetRepoSchema,
    queueItemSummarySchema,
    queueItemEvidenceRefSchema,
  ]);
  db.prepare(`INSERT INTO rigs (id, name) VALUES ('r-1', 'rig')`).run();
  const bus = new EventBus(new SqliteRigEventLog(db));
  const outbox = new OutboxHandler(db);
  const transport: QueueNudgeTransport = {
    send() {
      return Promise.resolve({ ok: true, verified: true });
    },
  };
  const repo = composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
  repo.attachTransport(transport);
  // The intent store is ATTACHED on purpose: this suite asks whether the wiring
  // stages an intent, not whether the store exists. A harness without an outbox
  // could not tell "not staged" from "nowhere to stage it".
  repo.attachOutbox(outbox, noSeatRecordsDirectory);
  const runtime = composeWorkflowRuntime({ clock: clockFrom(() => new Date()), ...workflowStores(db), hostRegistryPath: testHostRegistryPath, credentialFiles: NO_CREDENTIAL_FILES,
    db, inventory: inventoryOver(db), workflowSpecs: new SqliteWorkflowSpecs(db), eventBus: bus, queueRepo: repo,
    exceptionDial: { hostDefault: () => null, humanFallbackSeat: "human@host" },
  });
  const tmp = mkdtempSync(join(tmpdir(), "u9c1-damaged-"));
  const specPath = join(tmp, "spec.yaml");
  writeFileSync(specPath, SPEC);
  return { db, bus, repo, outbox, runtime, specPath, tmp };
}


// workspaces-pocg.9 U9c-1 (verify-screen O1): a frontier the read layer marks damaged (valid JSON of the wrong shape, or empty text) reads as [] with
// `unreadable: ["current_frontier_json"]`. A writer of the frontier must refuse it by name and write nothing, never replace the evidence with a rebuilt list.

const DAMAGED: [string, string][] = [["a wrong shape", "{}"], ["empty text", ""]];

describe("the frontier writers refuse a frontier the read layer marked damaged, and write nothing", () => {
  let h: Harness;
  beforeEach(() => { h = makeHarness(); });
  afterEach(() => { h.db.close(); rmSync(h.tmp, { recursive: true, force: true }); });

  const stored = (id: string) => h.db.prepare("SELECT status, current_frontier_json AS f, hop_count FROM workflow_instances WHERE instance_id = ?").get(id);
  const packets = () => h.db.prepare("SELECT qitem_id, state FROM queue_items ORDER BY qitem_id").all();
  const damage = (id: string, text: string) => h.db.prepare("UPDATE workflow_instances SET current_frontier_json = ? WHERE instance_id = ?").run(text, id);

  for (const [name, text] of DAMAGED) {
    it(`abort refuses ${name}`, async () => {
      const inst = await h.runtime.instantiate({ specPath: h.specPath, rootObjective: "x", createdBySession: "ops@rig" });
      const id = inst.instance.instanceId;
      damage(id, text);
      const before = [stored(id), packets()];
      await expect(h.runtime.abort({ instanceId: id, reason: "stop", actorSession: "ops@rig" })).rejects.toMatchObject({ code: "saved_row_unreadable", rowId: id });
      expect([stored(id), packets()]).toEqual(before);
    });

    it(`route refuses ${name}`, async () => {
      const inst = await h.runtime.instantiate({ specPath: h.specPath, rootObjective: "x", createdBySession: "ops@rig" });
      const id = inst.instance.instanceId;
      damage(id, text);
      const before = [stored(id), packets()];
      await expect(h.runtime.route({ instanceId: id, toSession: "reviewer@rig", actorSession: "ops@rig", reason: "swap" })).rejects.toMatchObject({ code: "saved_row_unreadable", rowId: id });
      expect([stored(id), packets()]).toEqual(before);
    });

    it(`resume of a failed instance refuses ${name}`, async () => {
      const inst = await h.runtime.instantiate({ specPath: h.specPath, rootObjective: "x", createdBySession: "ops@rig" });
      const id = inst.instance.instanceId;
      await h.runtime.project({ instanceId: id, currentPacketId: inst.entryQitemId, exit: "failed", actorSession: "producer@rig", resultNote: "blew up" });
      damage(id, text);
      const before = [stored(id), packets()];
      await expect(h.runtime.resume({ instanceId: id, decision: "redrive it", actorSession: "ops@rig" })).rejects.toMatchObject({ code: "saved_row_unreadable", rowId: id });
      expect([stored(id), packets()]).toEqual(before);
    });
  }

  for (const [name, text] of DAMAGED) {
    it(`resume of a failure occurrence refuses ${name}`, async () => {
      const inst = await h.runtime.instantiate({ specPath: h.specPath, rootObjective: "x", createdBySession: "ops@rig" });
      const id = inst.instance.instanceId;
      h.db.prepare("INSERT INTO workflow_failure_occurrences (occurrence_id, instance_id, failed_packet_id, step_id, failure_reason, status, failed_at) VALUES ('occ-1', ?, ?, 'produce', 'boom', 'unresolved', '2031-03-04T00:00:00.000Z')").run(id, inst.entryQitemId);
      damage(id, text);
      const before = [stored(id), packets(), h.db.prepare("SELECT * FROM workflow_failure_occurrences").all()];
      await expect(h.runtime.resume({ instanceId: id, occurrenceId: "occ-1", decision: "again", actorSession: "ops@rig" })).rejects.toMatchObject({ code: "saved_row_unreadable", rowId: id });
      expect([stored(id), packets(), h.db.prepare("SELECT * FROM workflow_failure_occurrences").all()]).toEqual(before);
    });
  }

  it("control: an undamaged frontier still aborts (the guard does not condemn a readable row)", async () => {
    const inst = await h.runtime.instantiate({ specPath: h.specPath, rootObjective: "x", createdBySession: "ops@rig" });
    await expect(h.runtime.abort({ instanceId: inst.instance.instanceId, reason: "stop", actorSession: "ops@rig" })).resolves.toMatchObject({ status: "aborted" });
  });
});
