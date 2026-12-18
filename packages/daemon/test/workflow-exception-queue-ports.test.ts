import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { clockFrom } from "./helpers/clock-from.js";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { SqliteQueueItems } from "../src/adapters/sqlite-queue-items.js";
import { composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteWorkflowSpecs } from "../src/adapters/sqlite-workflow-specs.js";
import { EventBus } from "../src/domain/event-bus.js";
import { composeWorkflowRuntime } from "../src/adapters/sqlite-workflow-composition.js";
import { qitemId } from "../src/domain/qitem-id.js";
import { storedTimeOf } from "../src/domain/time-values.js";
import { workflowStores } from "./helpers/workflow-stores.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { NO_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { testHostRegistryPath } from "./helpers/host-environment.js";

const opened: ReturnType<typeof createDb>[] = [];
afterEach(() => { opened.splice(0).forEach(db => db.close()); });
function fixture() { const db = createDb(); opened.push(db); return { db, items: new SqliteQueueItems(db) }; }
function seed(db: ReturnType<typeof createDb>) {
  db.exec(`CREATE TABLE queue_items (qitem_id TEXT, ts_created TEXT, state TEXT, tags TEXT);
    INSERT INTO queue_items VALUES
    ('z','2026-01-01 10:00:00','pending','["workflow-exception","exception:stuck_overdue","instance:a","occurrence:p"]'),
    ('a',NULL,'blocked','["workflow-exception","exception:stuck_overdue","instance:b","occurrence:p"]'),
    ('c','bad','done','["workflow-exception","exception:stuck_overdue","instance:a","occurrence:p"]'),
    ('d','t','in-progress','["workflow-exception","instance:a","occurrence:p"]'),
    ('e','t','pending','["workflow-exception","instance:a","occurrence:other"]'),
    ('f','t','pending','["workflow-exception","instance:ab","occurrence:p"]'),
    ('g','t','pending','["workflow-exception","instance:a",'),
    ('h','t','pending','{"a":"workflow-exception","b":"exception:stuck_overdue","c":"instance:a","d":"occurrence:p"}');`);
}
describe("workflow exception Queue reads", () => {
  it("returns readable obligations for exactly one instance, in store order and all states", () => {
    const { db, items } = fixture(); seed(db);
    expect(items.workflowExceptionObligationCandidates("a")).toEqual([
      { qitemId: "z", createdAt: storedTimeOf("2026-01-01 10:00:00") }, { qitemId: "c", createdAt: storedTimeOf("bad") },
      { qitemId: "d", createdAt: storedTimeOf("t") }, { qitemId: "e", createdAt: storedTimeOf("t") }, { qitemId: "h", createdAt: storedTimeOf("t") },
    ]);
    expect(items.workflowExceptionObligationCandidates("b")).toEqual([{ qitemId: "a", createdAt: null }]);
  });
  it("returns open stuck candidates across instances or for the exact instance, preserving JSON text and order", () => {
    const { db, items } = fixture(); seed(db);
    expect(items.workflowStuckExceptionCandidates().map(x => x.qitemId)).toEqual(["z", "a", "h"]);
    expect(items.workflowStuckExceptionCandidates("a")).toEqual([
      { qitemId: "z", tags: '["workflow-exception","exception:stuck_overdue","instance:a","occurrence:p"]' },
      { qitemId: "h", tags: '{"a":"workflow-exception","b":"exception:stuck_overdue","c":"instance:a","d":"occurrence:p"}' },
    ]);
    expect(items.workflowStuckExceptionCandidates("")).toEqual([]);
  });
  it("returns only open failure exceptions for the exact instance and occurrence", () => {
    const { db, items } = fixture(); seed(db);
    expect(items.workflowFailureExceptionIds("a", qitemId("p"))).toEqual(["z", "d", "h"]);
    expect(items.workflowFailureExceptionIds("a", qitemId("other"))).toEqual(["e"]);
  });
  it("propagates missing and malformed stores for each scan", () => {
    const { db, items } = fixture();
    for (const call of [() => items.workflowExceptionObligationCandidates("a"), () => items.workflowStuckExceptionCandidates(), () => items.workflowFailureExceptionIds("a", qitemId("p"))]) expect(call).toThrow();
    db.exec("CREATE TABLE queue_items (broken TEXT)");
    for (const call of [() => items.workflowExceptionObligationCandidates("a"), () => items.workflowStuckExceptionCandidates(), () => items.workflowFailureExceptionIds("a", qitemId("p"))]) expect(call).toThrow();
  });
  it("drives obligation, reconciliation and occurrence closure through injected Queue facts", async () => {
    const { db } = fixture(); migrate(db, ALL_MIGRATIONS);
    const bus = new EventBus(new SqliteRigEventLog(db));
    const queueRepo = composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
    const runtime = composeWorkflowRuntime({ clock: clockFrom(() => new Date()), ...workflowStores(db), hostRegistryPath: testHostRegistryPath, credentialFiles: NO_CREDENTIAL_FILES, db, inventory: inventoryOver(db), workflowSpecs: new SqliteWorkflowSpecs(db), eventBus: bus, queueRepo });
    const item = await queueRepo.create({ sourceSession: "source@rig", destinationSession: "owner@rig", body: "injected", nudge: false });
    const obligations = vi.spyOn(queueRepo.itemReads, "workflowExceptionObligationCandidates").mockReturnValue([{ qitemId: item.qitemId, createdAt: storedTimeOf("2026-01-01T10:00:00Z") }]);
    expect(runtime.exceptionObligations("a")).toMatchObject([{ qitemId: item.qitemId, ownerSession: "owner@rig" }]); expect(obligations).toHaveBeenCalledWith("a");
    const stuck = vi.spyOn(queueRepo.itemReads, "workflowStuckExceptionCandidates").mockReturnValue([{ qitemId: item.qitemId, tags: '["workflow-exception","exception:stuck_overdue","instance:missing","occurrence:p"]' }]);
    const instanceRead = vi.spyOn(runtime.instanceStore, "getById");
    expect(runtime.reconcileStuckExceptions("a")).toBe(0); expect(stuck).toHaveBeenCalledWith("a"); expect(instanceRead).toHaveBeenCalledWith("missing");
    const closure = vi.spyOn(queueRepo.itemReads, "workflowFailureExceptionIds").mockReturnValue([item.qitemId]);
    const planned = runtime["planFailureExceptionClosures"]("a", qitemId("p"), "step", { actorSession: "owner@rig" });
    runtime["runtimeCommitter"].commitStuckExceptionClosures(() => ({ closures: planned.map((c) => ({ ...c, actorSession: "owner@rig" })) }));
    expect(planned).toHaveLength(1); expect(closure).toHaveBeenCalledWith("a", "p"); expect(queueRepo.getById(item.qitemId)?.state).toBe("done");
    obligations.mockImplementation(() => { throw new Error("obligation lookup failed"); }); expect(() => runtime.exceptionObligations("a")).toThrow("obligation lookup failed");
    stuck.mockImplementation(() => { throw new Error("stuck lookup failed"); }); expect(() => runtime.reconcileStuckExceptions("a")).toThrow("stuck lookup failed");
    closure.mockImplementation(() => { throw new Error("closure lookup failed"); }); expect(() => runtime["planFailureExceptionClosures"]("a", qitemId("p"), "step", { actorSession: "owner@rig" })).toThrow("closure lookup failed");
  });
  it("removes the three raw workflow exception scans", () => {
    const source = readFileSync(new URL("../src/domain/workflow/workflow-runtime.ts", import.meta.url), "utf8");
    expect(source).not.toContain("SELECT qitem_id, ts_created FROM queue_items WHERE json_valid(tags)");
    expect(source).not.toContain("SELECT qitem_id, tags FROM queue_items\n        WHERE state IN");
    expect(source).not.toContain("SELECT qitem_id FROM queue_items\n       WHERE state IN");
  });
});
