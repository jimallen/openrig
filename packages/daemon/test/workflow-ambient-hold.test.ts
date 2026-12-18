import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { clockFrom } from "./helpers/clock-from.js";
import { noSeatBindingsDirectory } from "./helpers/outbox-ports.js";
import { NO_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { outboxEntriesSchema } from "../src/db/migrations/027_outbox_entries.js";
import { outboxTargetNodeSchema } from "../src/db/migrations/135_outbox_target_node.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { queueItemsSchema } from "../src/db/migrations/024_queue_items.js";
import { queueTransitionsSchema } from "../src/db/migrations/025_queue_transitions.js";
import { workflowSpecsSchema } from "../src/db/migrations/033_workflow_specs.js";
import { workflowInstancesSchema } from "../src/db/migrations/034_workflow_instances.js";
import { workflowStepTrailsSchema } from "../src/db/migrations/035_workflow_step_trails.js";
import { EventBus } from "../src/domain/event-bus.js";
import { OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import type { WorkflowRuntime } from "../src/domain/workflow/workflow-runtime.js";
import { composeWorkflowRuntime } from "../src/adapters/sqlite-workflow-composition.js";
import { readWorkflowGuidance } from "../src/domain/workflow/workflow-guidance.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteWorkflowSpecs } from "../src/adapters/sqlite-workflow-specs.js";
import { workflowStores } from "./helpers/workflow-stores.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { testHostRegistryPath } from "./helpers/host-environment.js";

// workspaces-egy6.13 (review N1): the runtime's own guidance read is observed through a pass-through spy on the reader.
vi.mock("../src/domain/workflow/workflow-guidance.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/domain/workflow/workflow-guidance.js")>();
  return { ...original, readWorkflowGuidance: vi.fn(original.readWorkflowGuidance) };
});

const SPEC = `workflow:
  id: cross-loop-three-step
  version: 1
  objective: PRD acceptance criteria load-bearing
  entry:
    role: discovery
  roles:
    discovery:
      preferred_targets:
        - discovery@rig-discovery
    productlab:
      preferred_targets:
        - productlab@rig-productlab
    delivery:
      preferred_targets:
        - delivery@rig-delivery
  steps:
    - id: discover
      actor_role: discovery
      allowed_exits:
        - handoff
    - id: shape
      actor_role: productlab
      allowed_exits:
        - handoff
    - id: deliver
      actor_role: delivery
      allowed_exits:
        - done
  invariants:
    allowed_exits:
      - handoff
      - waiting
      - done
`;

/**
 * workspaces-egy6.13: the test-only hold inside the step-advance transaction (OPENRIG_TEST_WF_TXN_HOLD_MS) is read once at the composition root and
 * handed to the runtime as a value; the domain does not read the environment. A step advance holds for exactly the injected time, and not at all without it.
 */
describe("workflow step advance honours the injected transaction hold", () => {
  let db: Database.Database;
  let bus: EventBus;
  let tmp: string;
  let specPath: string;

  beforeEach(() => {
    db = createDb();
    migrate(db, [outboxEntriesSchema, outboxTargetNodeSchema, coreSchema, eventsSchema, queueItemsSchema, queueTransitionsSchema, workflowSpecsSchema, workflowInstancesSchema, workflowStepTrailsSchema]);
    bus = new EventBus(new SqliteRigEventLog(db));
    db.prepare(`INSERT INTO rigs (id, name) VALUES ('r-1', 'rig')`).run();
    tmp = mkdtempSync(join(tmpdir(), "wf-hold-"));
    specPath = join(tmp, "spec.yaml");
    writeFileSync(specPath, SPEC);
  });
  afterEach(() => { vi.restoreAllMocks(); db.close(); rmSync(tmp, { recursive: true, force: true }); });

  async function advanceOnce(ambient?: { txnHoldMs?: number }): Promise<void> {
    const queueRepo = composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
    queueRepo.attachOutbox(new OutboxHandler(db), noSeatBindingsDirectory);
    const runtime = composeWorkflowRuntime({ clock: clockFrom(() => new Date()), ...workflowStores(db), hostRegistryPath: testHostRegistryPath, credentialFiles: NO_CREDENTIAL_FILES, db, inventory: inventoryOver(db), workflowSpecs: new SqliteWorkflowSpecs(db), eventBus: bus, queueRepo, ...(ambient ? { ambient } : {}) });
    const inst = await runtime.instantiate({ specPath, rootObjective: "hold", createdBySession: "orchestrator@rig-orch" });
    await runtime.project({ instanceId: inst.instance.instanceId, currentPacketId: inst.entryQitemId, exit: "handoff", actorSession: "discovery@rig-discovery", resultNote: "n" });
  }

  it("with a hold handed in, the advance waits for exactly that long inside the transaction", async () => {
    const wait = vi.spyOn(Atomics, "wait");
    await advanceOnce({ txnHoldMs: 37 });
    expect(wait.mock.calls.some((c) => c[3] === 37)).toBe(true);
  });

  it("with no hold handed in, the advance does not wait, whatever the process environment names", async () => {
    vi.stubEnv("OPENRIG_TEST_WF_TXN_HOLD_MS", "37");
    const wait = vi.spyOn(Atomics, "wait");
    await advanceOnce();
    vi.unstubAllEnvs();
    expect(wait.mock.calls.some((c) => c[3] === 37)).toBe(false);
  });

  async function runtimeWith(ambient?: { openrigHome?: string }): Promise<{ runtime: WorkflowRuntime; instanceId: string }> {
    const queueRepo = composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
    queueRepo.attachOutbox(new OutboxHandler(db), noSeatBindingsDirectory);
    const runtime = composeWorkflowRuntime({ clock: clockFrom(() => new Date()), ...workflowStores(db), hostRegistryPath: testHostRegistryPath, credentialFiles: NO_CREDENTIAL_FILES, db, inventory: inventoryOver(db), workflowSpecs: new SqliteWorkflowSpecs(db), eventBus: bus, queueRepo, ...(ambient ? { ambient } : {}) });
    const inst = await runtime.instantiate({ specPath, rootObjective: "guidance", createdBySession: "orchestrator@rig-orch" });
    return { runtime, instanceId: inst.instance.instanceId };
  }

  it("the runtime's guidance read hands the reader the OpenRig home it was given, so a $OPENRIG_HOME/ address resolves under it", async () => {
    const { runtime, instanceId } = await runtimeWith({ openrigHome: "/handed/openrig-home" });
    vi.mocked(readWorkflowGuidance).mockClear();
    runtime.guidance(instanceId);
    expect(vi.mocked(readWorkflowGuidance)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(readWorkflowGuidance).mock.calls[0]?.[0]).toMatchObject({ openrigHome: "/handed/openrig-home" });
  });

  it("with no home handed in, the reader gets none (the process environment is not consulted)", async () => {
    vi.stubEnv("OPENRIG_HOME", "/env/openrig-home");
    const { runtime, instanceId } = await runtimeWith();
    vi.mocked(readWorkflowGuidance).mockClear();
    runtime.guidance(instanceId);
    vi.unstubAllEnvs();
    expect(vi.mocked(readWorkflowGuidance).mock.calls[0]?.[0].openrigHome).toBeUndefined();
  });
});
