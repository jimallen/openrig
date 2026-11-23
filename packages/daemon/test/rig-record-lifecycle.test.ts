// workspaces-pocg.8 F3: the rig record transitions, run with in-memory fakes of their ports: no HTTP, no database, no terminal. They answer with a
// typed outcome (no status, no body, no wording); the route's words are pinned by rig-record-transitions.test.ts and the existing route tests.
import { describe, it, expect, vi } from "vitest";
import {
  archivePrecondition, archiveRigRecord, deleteRigRecord, rigRecordDeletion, rigRecordTransitionsOver, rigStateForArchive, unarchiveRigRecord,
  type ArchivedRigReconciler, type Committed, type LifecycleBroadcast, type RigDirectory, type RigRecordTransitions, type RigSeatState, type RigStates, type SeatSimulators,
} from "../src/domain/rig-record-lifecycle.js";
import type { PersistedEvent, RigLifecycleState } from "../src/domain/types.js";
import type { RemovedSeat } from "../src/domain/simulator-lifecycle.js";
import { createFullTestDb } from "./helpers/test-app.js";
import { EventBus } from "../src/domain/event-bus.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { SqliteRigRecords } from "../src/adapters/sqlite-rig-records.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";

const archivedEvent: PersistedEvent = { type: "rig.archived", rigId: mintRigId("r1"), seq: 7, createdAt: "2026-11-22 23:00:00" };
const unarchivedEvent: PersistedEvent = { type: "rig.unarchived", rigId: mintRigId("r1"), seq: 8, createdAt: "t" };
const deletedEvent: PersistedEvent = { type: "rig.deleted", rigId: mintRigId("r1"), seq: 9, createdAt: "t" };
const later = <T,>(value: T): Promise<T> => Promise.resolve(value);

function fakes(opts: { rig?: { name: string } | null; seats?: RigSeatState[]; archive?: Committed; unarchive?: ReturnType<RigRecordTransitions["unarchive"]>; failReconcile?: boolean; failNotify?: boolean; failDelete?: boolean; noReconciler?: boolean } = {}) {
  const order: string[] = [];
  const rigs: RigDirectory = { find: vi.fn(() => opts.rig === undefined ? { name: "my-rig" } : opts.rig) };
  const seatsRead = vi.fn(() => opts.seats ?? []);
  const states: RigStates = { seats: seatsRead };
  const transitions: RigRecordTransitions = {
    archive: vi.fn((): Committed => { order.push("commit:archive"); return opts.archive ?? { changed: true, event: archivedEvent }; }),
    unarchive: vi.fn((): ReturnType<RigRecordTransitions["unarchive"]> => { order.push("commit:unarchive"); return opts.unarchive ?? { ok: true, changed: true, event: unarchivedEvent }; }),
    delete: vi.fn((): PersistedEvent => { order.push("commit:delete"); if (opts.failDelete) throw new Error("event table broken"); return deletedEvent; }),
  };
  const broadcast: LifecycleBroadcast = { sharesConnectionWith: () => true, notify: vi.fn((event: PersistedEvent) => { order.push(`notify:${event.type}`); if (opts.failNotify) throw new Error("fanout broke"); }) };
  const reconciler: ArchivedRigReconciler = { reconcile: vi.fn(() => { order.push("reconcile"); return opts.failReconcile ? Promise.reject(new Error("probe exploded")) : later(undefined); }) };
  const simulators: SeatSimulators = {
    seatsForRemoval: vi.fn(() => { order.push("seats-read"); return [{ nodeId: mintNodeId("n1"), rigId: mintRigId("r1"), logicalId: mintLogicalId("dev.one") }]; }),
    eraseForRemovedSeats: vi.fn((seats: RemovedSeat[], reason: "rig_deleted") => { order.push(`erase:${reason}:${seats.length}`); return later(undefined); }),
  };
  return { order, seatsRead, rigs, states, transitions, broadcast, reconciler, simulators, ports: { rigs, states, transitions, broadcast, ...(opts.noReconciler ? {} : { reconciler }) } };
}

const seat = (lifecycleState: RigSeatState["lifecycleState"], storedSessionStatus?: string, identityVerdict?: RigSeatState["identityVerdict"]): RigSeatState => ({ lifecycleState, storedSessionStatus, identityVerdict });

describe("the archive precondition", () => {
  it("a running or degraded rig is refused unless forced; every other rig state proceeds", () => {
    const table: Array<[RigLifecycleState, boolean, string]> = [
      ["running", false, "live_rig"], ["degraded", false, "live_rig"], ["running", true, "proceed"], ["degraded", true, "proceed"],
      ["stopped", false, "proceed"], ["recoverable", false, "proceed"], ["attention_required", false, "proceed"],
    ];
    for (const [state, force, kind] of table) expect(archivePrecondition(state, force).kind, `${state} force=${force}`).toBe(kind);
    expect(archivePrecondition("degraded", false)).toEqual({ kind: "live_rig", lifecycleState: "degraded" });
  });

  it("a stored running session whose terminal is confirmed gone does not make the rig running", () => {
    expect(rigStateForArchive([seat("running")])).toBe("running");
    expect(rigStateForArchive([seat("running", "running", { verdict: "pane_missing", reason: "session_missing" } as RigSeatState["identityVerdict"])])).toBe("attention_required");
    expect(rigStateForArchive([seat("detached", "detached")])).toBe("stopped");
  });
});

describe("archiving a rig record", () => {
  it("an unknown rig is not_found and nothing is read or written", async () => {
    const f = fakes({ rig: null });
    expect(await archiveRigRecord(f.ports, mintRigId("r1"), { force: false })).toEqual({ kind: "not_found" });
    expect(f.seatsRead).not.toHaveBeenCalled();
    expect(f.order).toEqual([]);
  });

  it("a live rig is refused with its name and state, and nothing is committed or notified", async () => {
    const f = fakes({ seats: [seat("running")] });
    expect(await archiveRigRecord(f.ports, mintRigId("r1"), { force: false })).toEqual({ kind: "live_rig", rigName: "my-rig", lifecycleState: "running" });
    expect(f.order).toEqual([]);
    expect((await archiveRigRecord(f.ports, mintRigId("r1"), { force: true })).kind).toBe("archived");
  });

  it("commits, then reconciles, then notifies, in that order", async () => {
    const f = fakes();
    expect(await archiveRigRecord(f.ports, mintRigId("r1"), { force: false })).toEqual({ kind: "archived", changed: true });
    expect(f.order).toEqual(["commit:archive", "reconcile", "notify:rig.archived"]);
  });

  it("an archive that changed nothing neither reconciles nor notifies", async () => {
    const f = fakes({ archive: { changed: false, event: null } });
    expect(await archiveRigRecord(f.ports, mintRigId("r1"), { force: false })).toEqual({ kind: "archived", changed: false });
    expect(f.order).toEqual(["commit:archive"]);
  });

  it("a reconcile that fails does not fail the archive; no reconciler port is fine", async () => {
    const f = fakes({ failReconcile: true });
    expect(await archiveRigRecord(f.ports, mintRigId("r1"), { force: false })).toEqual({ kind: "archived", changed: true });
    expect(f.order).toEqual(["commit:archive", "reconcile", "notify:rig.archived"]);
    const g = fakes({ noReconciler: true });
    expect(await archiveRigRecord(g.ports, mintRigId("r1"), { force: false })).toEqual({ kind: "archived", changed: true });
    expect(g.order).toEqual(["commit:archive", "notify:rig.archived"]);
  });

  it("a notification that throws after the commit is notify_failed", async () => {
    const f = fakes({ failNotify: true });
    expect(await archiveRigRecord(f.ports, mintRigId("r1"), { force: false })).toEqual({ kind: "notify_failed" });
    expect(f.order).toEqual(["commit:archive", "reconcile", "notify:rig.archived"]);
  });
});

describe("unarchiving a rig record", () => {
  it("an unknown rig is not_found", () => {
    expect(unarchiveRigRecord(fakes({ rig: null }).ports, mintRigId("r1"))).toEqual({ kind: "not_found" });
  });
  it("a pda conflict is reported with the rig's name and the conflicts, and nothing is notified", () => {
    const conflicts = [{ seat: "dev.one" }] as Extract<ReturnType<RigRecordTransitions["unarchive"]>, { ok: false }>["conflicts"];
    const f = fakes({ unarchive: { ok: false, conflicts } });
    expect(unarchiveRigRecord(f.ports, mintRigId("r1"))).toEqual({ kind: "pda_conflict", rigName: "my-rig", conflicts });
    expect(f.order).toEqual(["commit:unarchive"]);
  });
  it("notifies only when the commit changed something", () => {
    const f = fakes();
    expect(unarchiveRigRecord(f.ports, mintRigId("r1"))).toEqual({ kind: "unarchived", changed: true });
    expect(f.order).toEqual(["commit:unarchive", "notify:rig.unarchived"]);
    const g = fakes({ unarchive: { ok: true, changed: false, event: null } });
    expect(unarchiveRigRecord(g.ports, mintRigId("r1"))).toEqual({ kind: "unarchived", changed: false });
    expect(g.order).toEqual(["commit:unarchive"]);
  });
});

describe("deleting a rig record", () => {
  it("reads the seats, commits, notifies, then erases their simulators", () => {
    const f = fakes();
    deleteRigRecord({ transitions: f.transitions, broadcast: f.broadcast, simulators: f.simulators }, mintRigId("r1"));
    expect(f.order).toEqual(["seats-read", "commit:delete", "notify:rig.deleted", "erase:rig_deleted:1"]);
  });
  it("without simulators it commits and notifies", () => {
    const f = fakes();
    deleteRigRecord({ transitions: f.transitions, broadcast: f.broadcast }, mintRigId("r1"));
    expect(f.order).toEqual(["commit:delete", "notify:rig.deleted"]);
  });
  it("a commit that fails notifies nobody and erases nothing, and the error reaches the caller", () => {
    const f = fakes({ failDelete: true });
    expect(() => deleteRigRecord({ transitions: f.transitions, broadcast: f.broadcast, simulators: f.simulators }, mintRigId("r1"))).toThrow("event table broken");
    expect(f.order).toEqual(["seats-read", "commit:delete"]);
  });
});

describe("the commits over the repository and the event bus", () => {
  function real() {
    const db = createFullTestDb();
    const eventBus = new EventBus(db, new SqliteRigEventLog(db));
    const rigRepo = new RigRepository(db);
    return { db, eventBus, rigRepo, transitions: rigRecordTransitionsOver(new SqliteRigRecords(db, rigRepo), rigRecordDeletion({ unitOfWork: db, eventBus, rigRepo })) };
  }
  const events = (db: ReturnType<typeof createFullTestDb>, type: string) => db.prepare("SELECT seq FROM events WHERE type = ?").all(type);

  it("archive writes the flag and the event together, and a second archive writes neither", () => {
    const { db, rigRepo, transitions } = real();
    const rig = rigRepo.createRig("a-rig");
    const first = transitions.archive(rig.id);
    expect(first.changed).toBe(true);
    expect(first.event).toMatchObject({ type: "rig.archived", rigId: rig.id });
    expect(transitions.archive(rig.id)).toEqual({ changed: false, event: null });
    expect(events(db, "rig.archived")).toHaveLength(1);
    db.close();
  });

  it("unarchive and delete each write their event with the change", () => {
    const { db, rigRepo, transitions } = real();
    const rig = rigRepo.createRig("b-rig");
    transitions.archive(rig.id);
    expect(transitions.unarchive(rig.id)).toMatchObject({ ok: true, changed: true, event: { type: "rig.unarchived" } });
    expect(transitions.unarchive(rig.id)).toEqual({ ok: true, changed: false, event: null });
    expect(transitions.delete(rig.id)).toMatchObject({ type: "rig.deleted", rigId: rig.id });
    expect(rigRepo.getRig(rig.id)).toBeNull();
    expect(events(db, "rig.deleted")).toHaveLength(1);
    db.close();
  });

  it("when the event cannot be written the change is rolled back", () => {
    const { db, rigRepo, transitions } = real();
    const rig = rigRepo.createRig("c-rig");
    db.exec("DROP TABLE events");
    db.exec("CREATE TABLE events (seq INTEGER PRIMARY KEY AUTOINCREMENT, rig_id TEXT, node_id TEXT, type TEXT NOT NULL CHECK (type = 'never'), payload TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)");
    expect(() => transitions.delete(rig.id)).toThrow();
    expect(rigRepo.getRig(rig.id)).not.toBeNull();
    expect(() => transitions.archive(rig.id)).toThrow();
    expect(rigRepo.getRigSummaries({ archivedOnly: true })).toEqual([]);
    db.close();
  });
});
