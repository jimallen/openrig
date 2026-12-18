import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { requirePresent } from "./helpers/require-present.js";
import { storedTimeOf } from "../src/domain/time-values.js";
const fixtureSeatDirectory = { fate: () => ({ kind: "gone" as const, reason: "fixture has no seat bindings" }) };
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { queueItemsSchema } from "../src/db/migrations/024_queue_items.js";
import { queueTransitionsSchema } from "../src/db/migrations/025_queue_transitions.js";
import { queueItemSummarySchema } from "../src/db/migrations/044_queue_item_summary.js";
import { queueItemEvidenceRefSchema } from "../src/db/migrations/048_queue_item_evidence_ref.js";
import { watchdogJobsSchema } from "../src/db/migrations/031_watchdog_jobs.js";
import { occupantGenerationStampsSchema } from "../src/db/migrations/063_occupant_generation_stamps.js";
import { outboxEntriesSchema } from "../src/db/migrations/027_outbox_entries.js";
import { outboxTargetNodeSchema } from "../src/db/migrations/135_outbox_target_node.js";
import { EventBus } from "../src/domain/event-bus.js";
import { OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { QueueRepositoryError } from "../src/domain/queue-repository.js";
import { storedClassForNudgeResult } from "../src/domain/nudge-failure-class.js";
import { assertSqliteQueuePortsShare, sqliteQueuePorts, composeQueueRepository, composeQueueRepositoryFromPorts, type ComposedQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { SqliteQueueItems } from "../src/adapters/sqlite-queue-items.js";
import { SqliteQueueTransitions } from "../src/adapters/sqlite-queue-transitions.js";
import { CLOSURE_REASONS } from "../src/domain/hot-potato-enforcer.js";
import type { PersistedEvent } from "../src/domain/rig-event-types.js";
import { qitemId as mintQitemId } from "../src/domain/qitem-id.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SYSTEM_FALLBACK_ACTOR } from "../src/domain/queue/fallback-actor.js";

describe("QueueRepository", () => {
  let db: Database.Database;
  let bus: EventBus;
  let repo: ComposedQueueRepository;
  let captured: PersistedEvent[];

  beforeEach(() => {
    db = createDb();
    migrate(db, [coreSchema, eventsSchema, queueItemsSchema, queueTransitionsSchema, outboxEntriesSchema, outboxTargetNodeSchema]);
    bus = new EventBus(new SqliteRigEventLog(db));
    repo = composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock });
    // W1 MF2: a nudge-intended terminal handoff now requires an attached wake-intent
    // store (production always wires one at startup) — mirror that in the harness.
    repo.attachOutbox(new OutboxHandler(db), fixtureSeatDirectory);
    captured = [];
    bus.subscribe((e) => captured.push(e));
  });

  afterEach(() => db.close());

  it("leaves a pending wake untouched when its destination becomes ambiguous", async () => {
    const outbox = new OutboxHandler(db);
    repo.attachOutbox(outbox, fixtureSeatDirectory);
    const item = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "work" });
    const send = vi.fn(() => Promise.resolve({ ok: true, verified: true }));
    repo.attachOutbox(outbox, { fate: () => ({ kind: "ambiguous" }) });
    repo.attachTransport({ send });
    const result = await repo.drainPendingWakeIntents();
    expect(send).not.toHaveBeenCalled();
    expect(result).toMatchObject({ delivered: 0, failed: 0, indeterminate: 0 });
    expect(repo.getById(item.qitemId)).not.toBeNull();
  });

  it.each(["create", "caller transaction"] as const)("delegates %s insertion and rolls back a persisted writer failure", async (path) => {
    const id = mintQitemId(`create-writer-${path}`);
    const original = repo["items"].insertCreatedItem.bind(repo["items"]);
    const writer = vi.spyOn(repo["items"], "insertCreatedItem");
    writer.mockImplementation((...args) => { original(...args); throw new Error("create writer failed"); });
    const input = { qitemId: id, sourceSession: "alice@rig", destinationSession: "bob@rig", body: "work", nudge: false };
    if (path === "create") await expect(repo.create(input)).rejects.toThrow("create writer failed");
    else expect(() => db.transaction(() => repo.createWithinTransaction(input))()).toThrow("create writer failed");
    expect(writer).toHaveBeenCalledOnce();
    expect(requirePresent(writer.mock.calls[0])[0]).toMatchObject({ id, source: "alice@rig", destination: "bob@rig", body: "work" });
    expect(requirePresent(writer.mock.calls[0])[0]).not.toHaveProperty("hasTargetRepo");
    expect(db.prepare("SELECT count(*) AS n FROM queue_items WHERE qitem_id = ?").get(id)).toEqual({ n: 0 });
    expect(repo.transitionLog.listForQitem(id)).toHaveLength(0);
    expect(captured.filter((event) => "qitemId" in event && event.qitemId === id)).toHaveLength(0);
  });

  it("writes create summary inside the transaction and rolls back when summary persistence fails (workspaces-39r49 L159)", async () => {
    const summaryDb = createDb();
    try {
      migrate(summaryDb, [coreSchema, eventsSchema, queueItemsSchema, queueTransitionsSchema, queueItemSummarySchema, outboxEntriesSchema, outboxTargetNodeSchema]);
      const summaryBus = new EventBus(new SqliteRigEventLog(summaryDb));
      const ports = sqliteQueuePorts(summaryDb);
      const originalSetSummary = ports.items.setSummary.bind(ports.items);
      const subject = composeQueueRepositoryFromPorts(summaryDb, summaryBus, ports, { clock: systemClock, monotonicClock: nodeMonotonicClock });
      subject.attachOutbox(new OutboxHandler(summaryDb), fixtureSeatDirectory);

      const inTx = summaryDb.transaction(() => subject.createWithinTransaction({
        sourceSession: "alice@rig", destinationSession: "bob@rig", body: "work", summary: "tx summary", nudge: false,
      }))();
      expect(subject.getById(inTx.qitemId)?.summary).toBe("tx summary");

      const summarySpy = vi.spyOn(ports.items, "setSummary").mockImplementation((qitemId, value) => {
        originalSetSummary(qitemId, value);
        throw new Error("summary write failed");
      });
      await expect(subject.create({
        sourceSession: "alice@rig", destinationSession: "bob@rig", body: "work 2", summary: "rolled back", nudge: false,
      })).rejects.toThrow("summary write failed");
      expect(summarySpy).toHaveBeenCalledOnce();
      expect(summaryDb.prepare("SELECT count(*) AS n FROM queue_items").get()).toEqual({ n: 1 });
      expect(summaryDb.prepare("SELECT count(*) AS n FROM queue_transitions").get()).toEqual({ n: 1 });
    } finally {
      summaryDb.close();
    }
  });

  it("refuses an invalid destination before the writer and retains idempotent and conflicting retries", async () => {
    const strict = composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => false });
    const writer = vi.spyOn(strict["items"], "insertCreatedItem");
    await expect(strict.create({ sourceSession: "alice@rig", destinationSession: "bad@rig", body: "x", nudge: false })).rejects.toThrow();
    expect(writer).not.toHaveBeenCalled();
    const input = { qitemId: mintQitemId("duplicate-create"), sourceSession: "alice@rig", destinationSession: "bob@rig", body: "x", nudge: false };
    const created = await repo.create(input);
    expect((await repo.create(input)).qitemId).toBe(created.qitemId);
    await expect(repo.create({ ...input, destinationSession: "other@rig" })).rejects.toMatchObject({ code: "qitem_id_reuse" });
  });

  it("asks for human exchange features when needed, never at construction", async () => {
    const ports = sqliteQueuePorts(db);
    const reader = vi.spyOn(ports.items, "offers");
    const subject = composeQueueRepositoryFromPorts(db, bus, ports, { clock: systemClock, monotonicClock: nodeMonotonicClock });
    expect(reader).not.toHaveBeenCalled();
    await expect(subject.create({ sourceSession: "alice@rig", destinationSession: "human-founder@external", body: "work", humanIntent: "decision", summary: "Choose", evidenceRef: "proof.md", nudge: false })).rejects.toMatchObject({ code: "invalid_human_notification" });
    expect(reader).toHaveBeenCalledWith("notification");
    const otherDb = createDb();
    try {
      const foreignItems = new SqliteQueueItems(otherDb);
      const foreignReader = vi.spyOn(foreignItems, "offers");
      expect(() => composeQueueRepositoryFromPorts(db, bus, { ...ports, items: foreignItems }, { clock: systemClock, monotonicClock: nodeMonotonicClock })).toThrow();
      expect(foreignReader).not.toHaveBeenCalled();
    } finally {
      otherDb.close();
    }
  });

  it("does not read an item before refusing unavailable human answers", () => {
    const ports = sqliteQueuePorts(db);
    const item = vi.spyOn(ports.items, "itemById");
    const subject = composeQueueRepositoryFromPorts(db, bus, ports, { clock: systemClock, monotonicClock: nodeMonotonicClock });
    expect(subject.recordHumanAnswer({ qitemId: mintQitemId("missing"), actorSession: "human-founder@external", questionId: "q", optionId: "a" }))
      .toEqual({ status: "not-applicable", reason: "schema" });
    expect(item).not.toHaveBeenCalled();
  });

  it("asks for transition-history from the injected same-connection port when needed, never at construction", () => {
    const ports = sqliteQueuePorts(db);
    const read = vi.spyOn(ports.transitions, "offers");
    const subject = composeQueueRepositoryFromPorts(db, bus, ports, { clock: systemClock, monotonicClock: nodeMonotonicClock });
    expect(read).not.toHaveBeenCalled();
    expect(subject.deliveryOutcomeFor(mintQitemId("missing"))).toBeNull();
    expect(read).toHaveBeenCalledWith("transition-history");
    const otherDb = createDb();
    try {
      const foreignTransitions = new SqliteQueueTransitions(otherDb);
      const foreignRead = vi.spyOn(foreignTransitions, "offers");
      expect(() => composeQueueRepositoryFromPorts(db, bus, { ...ports, transitions: foreignTransitions }, { clock: systemClock, monotonicClock: nodeMonotonicClock })).toThrow();
      expect(foreignRead).not.toHaveBeenCalled();
    } finally {
      otherDb.close();
    }
  });

  it("whoami consumes the recent destination order from QueueItems and propagates reader errors", async () => {
    const first = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "first", nudge: false });
    const second = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "second", nudge: false });
    const snapshot = vi.spyOn(repo["items"], "withReadSnapshot");
    const reader = vi.spyOn(repo["items"], "recentActiveIdsForDestination").mockImplementation(() => {
      expect(db.inTransaction).toBe(true);
      return [second.qitemId, first.qitemId];
    });
    const view = repo.whoami("bob@rig", { recentLimit: 2 });
    expect(reader).toHaveBeenCalledWith("bob@rig", 2);
    expect(snapshot).toHaveBeenCalledOnce();
    expect(view.asDestination.recent.map((item) => [item.qitemId, item.body])).toEqual([[second.qitemId, "second"], [first.qitemId, "first"]]);
    reader.mockImplementation(() => { throw new Error("recent destination failed"); });
    expect(() => repo.whoami("bob@rig")).toThrow("recent destination failed");
  });

  it("delegates fallback routing and rolls back a persisted writer failure", async () => {
    const item = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "work", nudge: false });
    const before = repo.transitionLog.listForQitem(item.qitemId).length;
    const original = repo["items"].recordFallbackRoute.bind(repo["items"]);
    const writer = vi.spyOn(repo["items"], "recordFallbackRoute");
    vi.useFakeTimers(); vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    try {
      expect(() => repo.routeToFallback(mintQitemId("missing"), "next@rig", "why", SYSTEM_FALLBACK_ACTOR)).toThrow();
      expect(writer).not.toHaveBeenCalled();
      writer.mockImplementation((...args) => { original(...args); throw new Error("fallback writer failed"); });
      expect(() => repo.routeToFallback(item.qitemId, "next@rig", "why", SYSTEM_FALLBACK_ACTOR)).toThrow("fallback writer failed");
      expect(writer).toHaveBeenCalledWith(item.qitemId, "next@rig", "2026-01-01T00:00:00.000Z", '["fallback-from:bob@rig"]', "fallback: why", { kind: "noLocalNode" });
      expect(repo.getById(item.qitemId)?.destinationSession).toBe("bob@rig");
      expect(repo.transitionLog.listForQitem(item.qitemId)).toHaveLength(before);
    } finally { vi.useRealTimers(); }
  });

  it("delegates claim and unclaim and rolls back persisted writer failures", async () => {
    const item = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "work", nudge: false });
    const before = repo.transitionLog.listForQitem(item.qitemId).length;
    const claimOriginal = repo["items"].recordClaim.bind(repo["items"]);
    const unclaimOriginal = repo["items"].recordUnclaim.bind(repo["items"]);
    const claim = vi.spyOn(repo["items"], "recordClaim");
    const unclaim = vi.spyOn(repo["items"], "recordUnclaim");
    vi.useFakeTimers(); vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    try {
      expect(() => repo.claim({ qitemId: item.qitemId, destinationSession: "wrong@rig" })).toThrow();
      expect(claim).not.toHaveBeenCalled();
      claim.mockImplementation((...args) => { claimOriginal(...args); throw new Error("claim writer failed"); });
      expect(() => repo.claim({ qitemId: item.qitemId, destinationSession: "bob@rig" })).toThrow("claim writer failed");
      expect(claim).toHaveBeenCalledWith(item.qitemId, "2026-01-01T00:00:00.000Z", null, expect.any(Function));
      expect(repo.getById(item.qitemId)?.state).toBe("pending");
      expect(repo.transitionLog.listForQitem(item.qitemId)).toHaveLength(before);
      claim.mockImplementation(claimOriginal);
      repo.claim({ qitemId: item.qitemId, destinationSession: "bob@rig" });
      const afterClaim = repo.transitionLog.listForQitem(item.qitemId).length;
      unclaim.mockImplementation((...args) => { unclaimOriginal(...args); throw new Error("unclaim writer failed"); });
      expect(() => repo.unclaim(item.qitemId, "bob@rig", "why")).toThrow("unclaim writer failed");
      expect(unclaim).toHaveBeenCalledWith(item.qitemId, "2026-01-01T00:00:00.000Z");
      expect(repo.getById(item.qitemId)?.state).toBe("in-progress");
      expect(repo.transitionLog.listForQitem(item.qitemId)).toHaveLength(afterClaim);
    } finally { vi.useRealTimers(); }
  });

  it("delegates a blocked claim and clears its blocker", async () => {
    const blocker = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "blocker", nudge: false });
    const item = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "work", nudge: false });
    repo.update({ qitemId: item.qitemId, actorSession: "bob@rig", state: "blocked", blockedOn: blocker.qitemId });
    const writer = vi.spyOn(repo["items"], "recordClaim");
    expect(repo.claim({ qitemId: item.qitemId, destinationSession: "bob@rig" }).blockedOn).toBeNull();
    expect(writer).toHaveBeenCalledOnce();
  });

  it.each(["handoff", "complete", "cross-host"] as const)("handoff closure %s delegates and rolls back a failing write", async (kind) => {
    const item = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "work", nudge: false });
    const before = repo.transitionLog.listForQitem(item.qitemId).length;
    const original = repo["items"].recordHandoff.bind(repo["items"]);
    const writer = vi.spyOn(repo["items"], "recordHandoff").mockImplementation((...args) => { original(...args); throw new Error("handoff writer failed"); });
    const perform = async () => {
      if (kind === "handoff") return repo.handoff({ qitemId: item.qitemId, fromSession: "bob@rig", toSession: "carol@rig", nudge: false });
      if (kind === "complete") return repo.handoffAndComplete({ qitemId: item.qitemId, fromSession: "bob@rig", toSession: "carol@rig", nudge: false });
      return repo.closeCrossHostHandoffSource({ qitemId: item.qitemId, fromSession: "bob@rig", toSession: "carol@rig", terminalState: "done", closureTarget: "qitem@remote" });
    };
    await expect(perform()).rejects.toThrow("handoff writer failed");
    expect(writer).toHaveBeenCalledWith(item.qitemId, kind === "handoff" ? "handed-off" : "done", expect.any(String), "carol@rig", kind === "cross-host" ? "qitem@remote" : "carol@rig");
    expect(repo.getById(item.qitemId)).toMatchObject({ state: "pending", closureReason: null, closureTarget: null });
    expect(repo.transitionLog.listForQitem(item.qitemId)).toHaveLength(before);
  });

  it.each(["handoff", "complete"] as const)("delegates the %s successor and rolls back a persisted failure", async (kind) => {
    const item = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "work", nudge: false });
    const before = repo.transitionLog.listForQitem(item.qitemId).length;
    const original = repo["items"].insertHandoffSuccessor.bind(repo["items"]);
    const writer = vi.spyOn(repo["items"], "insertHandoffSuccessor").mockImplementation((...args) => { original(...args); throw new Error("successor failed"); });
    const input = { qitemId: item.qitemId, fromSession: "bob@rig", toSession: "carol@rig", nudge: false };
    await expect(kind === "handoff" ? repo.handoff({ ...input, qitemId: mintQitemId("missing") }) : repo.handoffAndComplete({ ...input, qitemId: mintQitemId("missing") })).rejects.toThrow();
    expect(writer).not.toHaveBeenCalled();
    await expect(kind === "handoff" ? repo.handoff(input) : repo.handoffAndComplete(input)).rejects.toThrow("successor failed");
    expect(writer).toHaveBeenCalledWith(expect.objectContaining({ source: "bob@rig", destination: "carol@rig", handedOffFrom: item.qitemId, body: "work" }));
    expect(repo.getById(item.qitemId)?.state).toBe("pending");
    expect(repo.transitionLog.listForQitem(item.qitemId)).toHaveLength(before);
    expect(db.prepare("SELECT COUNT(*) AS n FROM queue_items").get()).toEqual({ n: 1 });
  });

  it("does not write the source closure again on an absorbed cross-host handoff", async () => {
    const item = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "work", nudge: false });
    const writer = vi.spyOn(repo["items"], "recordHandoff");
    const request = { qitemId: item.qitemId, fromSession: "bob@rig", toSession: "carol@rig", terminalState: "done" as const, closureTarget: "qitem@remote" };
    expect(repo.closeCrossHostHandoffSource(request).absorbed).toBe(false);
    expect(repo.closeCrossHostHandoffSource(request).absorbed).toBe(true);
    expect(writer).toHaveBeenCalledOnce();
  });

  it.each([false, true])("delegates the state writer and rolls back a persisted failure (reopen: %s)", async (reopen) => {
    const item = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "work", nudge: false });
    if (reopen) repo.update({ qitemId: item.qitemId, actorSession: "bob@rig", state: "canceled" });
    const before = repo.transitionLog.listForQitem(item.qitemId).length;
    const original = repo["items"].updateStateAndClosure.bind(repo["items"]);
    const write = vi.spyOn(repo["items"], "updateStateAndClosure").mockImplementation((...args) => { original(...args); throw new Error("state writer failed"); });
    expect(() => repo.update({ qitemId: item.qitemId, actorSession: "bob@rig", state: "in-progress", ...(reopen ? { reopen: true, transitionNote: "resume" } : {}) })).toThrow("state writer failed");
    expect(write).toHaveBeenCalledWith(item.qitemId, expect.objectContaining({ state: "in-progress", reopen, blockedOn: null }));
    expect(requirePresent(repo.getById(item.qitemId)).state).toBe(reopen ? "canceled" : "pending");
    expect(repo.transitionLog.listForQitem(item.qitemId)).toHaveLength(before);
  });

  it("rejects an invalid closure before calling the state writer", async () => {
    const item = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "work", nudge: false });
    const write = vi.spyOn(repo["items"], "updateStateAndClosure");
    expect(() => repo.update({ qitemId: item.qitemId, actorSession: "bob@rig", state: "pending", closureReason: "no-follow-on" })).toThrow();
    expect(write).not.toHaveBeenCalled();
  });

  it("delegates the nudge attempt with the clock value and rolls back a failing write", async () => {
    const item = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "work", nudge: false });
    const original = repo["items"].recordNudgeAttempt.bind(repo["items"]);
    const writer = vi.spyOn(repo["items"], "recordNudgeAttempt");
    vi.useFakeTimers(); vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    try {
      repo.recordNudgeAttempt(item.qitemId, "");
      expect(writer).toHaveBeenCalledWith(item.qitemId, "2026-01-01T00:00:00.000Z", "", null);
      expect(repo.getById(item.qitemId)).toMatchObject({ lastNudgeAttempt: "2026-01-01T00:00:00.000Z", lastNudgeWireResult: "" });
      writer.mockImplementation((...args) => { original(...args); throw new Error("nudge writer failed"); });
      expect(() => { db.transaction(() => { repo.recordNudgeAttempt(item.qitemId, "changed"); })(); }).toThrow("nudge writer failed");
      expect(requirePresent(repo.getById(item.qitemId)).lastNudgeWireResult).toBe("");
    } finally { vi.useRealTimers(); }
  });

  it("delegates closure clearing only for active states", () => {
    const clear = vi.spyOn(repo["items"], "clearActiveClosure").mockImplementation(() => { return; });
    const id = mintQitemId("fixture");
    repo["clearActiveClosure"](id, "pending");
    repo["clearActiveClosure"](id, "in-progress");
    repo["clearActiveClosure"](id, "blocked");
    repo["clearActiveClosure"](id, "done");
    expect(clear.mock.calls).toEqual([[id], [id]]);
  });

  it("rolls a claim back if closure clearing persists and then fails", async () => {
    const item = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "work", nudge: false });
    db.prepare("UPDATE queue_items SET closure_reason = ?, closure_target = ? WHERE qitem_id = ?").run("old", "target", item.qitemId);
    const before = repo.transitionLog.listForQitem(item.qitemId).length;
    const original = repo["items"].clearActiveClosure.bind(repo["items"]);
    vi.spyOn(repo["items"], "clearActiveClosure").mockImplementation((id) => { original(id); throw new Error("closure write failed"); });
    expect(() => repo.claim({ qitemId: item.qitemId, destinationSession: "bob@rig" })).toThrow("closure write failed");
    expect(repo.getById(item.qitemId)).toMatchObject({ state: "pending", closureReason: "old", closureTarget: "target" });
    expect(repo.transitionLog.listForQitem(item.qitemId)).toHaveLength(before);
  });

  it("does not write human creation metadata on a legacy schema", async () => {
    const ports = sqliteQueuePorts(db);
    const intent = vi.spyOn(ports.items, "setHumanIntent");
    const reply = vi.spyOn(ports.items, "setReplyTo");
    const questions = vi.spyOn(ports.items, "setHumanQuestions");
    const subject = composeQueueRepositoryFromPorts(db, bus, ports, { clock: systemClock, monotonicClock: nodeMonotonicClock });
    await subject.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "work", nudge: false });
    expect(intent).toHaveBeenCalledWith(expect.any(String), null, null);
    expect(reply).not.toHaveBeenCalled();
    expect(questions).not.toHaveBeenCalled();
  });

  it("delegates metadata and resolves generations only when retained", () => {
    const ports = sqliteQueuePorts(db);
    const resolve = vi.fn((name: string) => name === "alice@rig" ? "generation" : name === "empty@rig" ? "" : null);
    const legacy = composeQueueRepositoryFromPorts(db, bus, ports, { clock: systemClock, monotonicClock: nodeMonotonicClock, resolveOccupantGeneration: resolve });
    legacy["persistSummary"](mintQitemId("a"), "text");
    legacy["persistEvidenceRef"](mintQitemId("a"), "proof");
    legacy["persistMintingGeneration"](mintQitemId("a"), "alice@rig");
    expect(resolve).not.toHaveBeenCalled();
    db.exec("ALTER TABLE queue_items ADD COLUMN summary TEXT; ALTER TABLE queue_items ADD COLUMN evidence_ref TEXT; ALTER TABLE queue_items ADD COLUMN minting_generation_uuid TEXT");
    const current = sqliteQueuePorts(db);
    const summary = vi.spyOn(current.items, "setSummary");
    const evidence = vi.spyOn(current.items, "setEvidenceRef");
    const mint = vi.spyOn(current.items, "setMintingGeneration");
    const subject = composeQueueRepositoryFromPorts(db, bus, current, { clock: systemClock, monotonicClock: nodeMonotonicClock, resolveOccupantGeneration: resolve });
    subject["persistSummary"](mintQitemId("a"), null);
    subject["persistEvidenceRef"](mintQitemId("a"), null);
    subject["persistMintingGeneration"](mintQitemId("a"), "unknown@rig");
    expect(summary).not.toHaveBeenCalled(); expect(evidence).not.toHaveBeenCalled(); expect(mint).toHaveBeenCalledOnce();
    expect(resolve).toHaveBeenCalledWith("unknown@rig");
    subject["persistSummary"](mintQitemId("a"), "");
    subject["persistEvidenceRef"](mintQitemId("a"), "proof");
    subject["persistMintingGeneration"](mintQitemId("a"), "alice@rig");
    expect(summary).toHaveBeenCalledWith(mintQitemId("a"), "");
    expect(evidence).toHaveBeenCalledWith(mintQitemId("a"), "proof");
    expect(mint).toHaveBeenCalledWith(mintQitemId("a"), expect.any(Function));
    expect(resolve).toHaveBeenCalledWith("alice@rig");
    subject["persistEvidenceRef"](mintQitemId("a"), "");
    subject["persistMintingGeneration"](mintQitemId("a"), "empty@rig");
    expect(evidence).toHaveBeenLastCalledWith(mintQitemId("a"), "");
    expect(mint).toHaveBeenLastCalledWith(mintQitemId("a"), expect.any(Function));
    expect(resolve).toHaveBeenLastCalledWith("empty@rig");
  });

  it("rolls a handoff back when an injected metadata writer fails", async () => {
    db.exec("ALTER TABLE queue_items ADD COLUMN summary TEXT");
    const ports = sqliteQueuePorts(db);
    const subject = composeQueueRepositoryFromPorts(db, bus, ports, { clock: systemClock, monotonicClock: nodeMonotonicClock });
    const source = await subject.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "work" });
    vi.spyOn(ports.items, "setSummary").mockImplementation(() => { throw new Error("metadata write failed"); });
    await expect(subject.handoff({ qitemId: source.qitemId, fromSession: "bob@rig", toSession: "carol@rig", summary: "next", nudge: false })).rejects.toThrow("metadata write failed");
    expect(subject.getById(source.qitemId)?.state).toBe("pending");
    expect((db.prepare("SELECT count(*) AS n FROM queue_items").get() as { n: number }).n).toBe(1);
  });

  it("uses injected Queue count facts for whoami and open work, and propagates errors", () => {
    const ports = sqliteQueuePorts(db);
    // 43k2.65: whoami's counts are the seat's own open work, per state, through the same port and rule countOpenFor uses.
    const perState: Record<string, number> = { pending: 11, "in-progress": 12, blocked: 13 };
    const source = vi.spyOn(ports.items, "countSource").mockReturnValue(14);
    const open = vi.spyOn(ports.items, "countDestinationStates").mockImplementation((_session, states) => states.length === 1 ? perState[requirePresent(states[0])] ?? 0 : 15);
    const subject = composeQueueRepositoryFromPorts(db, bus, ports, { clock: systemClock, monotonicClock: nodeMonotonicClock });
    expect(subject.whoami("bob@r")).toMatchObject({ asDestination: { pending: 11, inProgress: 12, blocked: 13, recent: [] }, asSource: { total: 14 } });
    expect(open.mock.calls.map((call) => [call[0], call[1]])).toEqual([["bob@r", ["pending"]], ["bob@r", ["in-progress"]], ["bob@r", ["blocked"]]]);
    expect(source).toHaveBeenCalledWith("bob@r");
    open.mockClear();
    expect(subject.countOpenFor("bob@r")).toBe(15);
    expect(open).toHaveBeenCalledWith("bob@r", ["pending", "in-progress", "blocked"]);
    source.mockImplementation(() => { throw new Error("source count failed"); });
    expect(() => subject.whoami("bob@r")).toThrow("source count failed");
    open.mockImplementation(() => { throw new Error("open count failed"); });
    expect(() => subject.countOpenFor("bob@r")).toThrow("open count failed");
  });

  it("uses injected transition facts for wake freshness and reply choices", async () => {
    const row = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "work" });
    const latest = vi.spyOn(repo.transitionLog, "latestPendingEntryOf").mockReturnValue(42);
    expect(repo["whyWakeNotWanted"]("wake-intent-blocker-42", row.qitemId)).toBeNull();
    expect(repo["whyWakeNotWanted"]("wake-intent-blocker-41", row.qitemId)).toBe(`queue item ${row.qitemId} left the transition this wake was for`);
    latest.mockImplementation(() => { throw new Error("pending read failed"); });
    expect(() => repo["whyWakeNotWanted"]("wake-intent-blocker-42", row.qitemId)).toThrow("pending read failed");
    const choice = vi.spyOn(repo.transitionLog, "hasReplyThreadChoice").mockReturnValue(true);
    expect(repo.isReplyToThread("1.2")).toBe(true);
    expect(choice).toHaveBeenCalledWith("slack-reply-to-choice kind=thread thread_ts=1.2", "daemon@kernel");
    choice.mockImplementation(() => { throw new Error("choice read failed"); });
    expect(() => repo.isReplyToThread("1.2")).toThrow("choice read failed");
  });

  it("uses the archive presence port for delivered human updates", () => {
    db.exec("ALTER TABLE queue_items ADD COLUMN human_intent TEXT; CREATE TABLE queue_transitions_archive (qitem_id TEXT, ts TEXT, transition_note TEXT)");
    const subject = composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock });
    const item = { qitemId: mintQitemId("archive-update") };
    db.prepare(`INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, priority, body, human_intent)
      VALUES (?, ?, ?, 'alice@rig', 'human@kernel', 'pending', 'routine', 'archive', 'update')`).run(item.qitemId, "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z");
    db.prepare("INSERT INTO queue_transitions_archive VALUES (?, ?, ?)").run(item.qitemId, "2026-01-02T00:00:00.000Z", "slack-owner-notification-posted archived");
    const present = vi.spyOn(subject.transitionLog, "archivePresent").mockReturnValue(false);
    expect(subject.listDeliveredHumanUpdates()).toEqual([]);
    present.mockReturnValue(true);
    expect(subject.listDeliveredHumanUpdates()).toMatchObject([{ qitemId: item.qitemId, deliveryReceipt: "slack-owner-notification-posted archived" }]);
    expect(present).toHaveBeenCalledTimes(2);
  });

  it("uses the archive presence port before closure-overdue deduplication", async () => {
    db.exec("CREATE TABLE queue_transitions_archive (qitem_id TEXT, ts TEXT, transition_note TEXT)");
    const row = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "work", nudge: false });
    repo.claim({ qitemId: row.qitemId, destinationSession: "bob@rig" });
    db.prepare("UPDATE queue_items SET claimed_at = ?, closure_required_at = ? WHERE qitem_id = ?").run("2026-01-02T00:00:00Z", "2026-01-03T00:00:00Z", row.qitemId);
    db.prepare("INSERT INTO queue_transitions_archive VALUES (?, ?, ?)").run(row.qitemId, "2026-01-02T00:00:00Z", "closure-overdue");
    const present = vi.spyOn(repo.transitionLog, "archivePresent").mockReturnValue(true);
    expect(repo.recordClosureOverdue(row.qitemId, { now: "2026-01-04T00:00:00Z" })).toBeNull();
    expect(present).toHaveBeenCalledOnce();
    present.mockReturnValue(false);
    expect(repo.recordClosureOverdue(row.qitemId, { now: "2026-01-04T00:00:00Z" })).not.toBeNull();
    expect(present).toHaveBeenCalledTimes(2);
  });

  it("uses injected live and archive overdue history, fails closed on unreadable facts and propagates errors", async () => {
    db.exec("CREATE TABLE queue_transitions_archive (qitem_id TEXT, ts TEXT, transition_note TEXT)");
    const row = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "work" });
    repo.claim({ qitemId: row.qitemId, destinationSession: "bob@rig" });
    db.prepare("UPDATE queue_items SET claimed_at = ?, closure_required_at = ? WHERE qitem_id = ?").run("2026-01-02T00:00:00Z", "2026-01-03T00:00:00Z", row.qitemId);
    const read = vi.spyOn(repo.transitionLog, "closureOverdueTimesOf").mockImplementation((_id, source) => source === "live" ? [storedTimeOf("2026-01-01T00:00:00Z")] : [storedTimeOf("2026-01-02T00:00:00Z")]);
    expect(repo.recordClosureOverdue(row.qitemId, { now: "2026-01-04T00:00:00Z" })).toBeNull();
    expect(read.mock.calls).toEqual([[row.qitemId, "live"], [row.qitemId, "archive"]]);
    read.mockReturnValue([storedTimeOf("bad")]); expect(repo.recordClosureOverdue(row.qitemId, { now: "2026-01-04T00:00:00Z" })).toBeNull();
    read.mockReturnValue([null]); expect(repo.recordClosureOverdue(row.qitemId, { now: "2026-01-04T00:00:00Z" })).toBeNull();
    read.mockImplementation(() => { throw new Error("overdue history read failed"); });
    expect(() => repo.recordClosureOverdue(row.qitemId, { now: "2026-01-04T00:00:00Z" })).toThrow("overdue history read failed");
  });

  it("uses injected successor facts for the optional handoff advisory and swallows lookup failures", async () => {
    const item = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "x" });
    db.prepare("UPDATE queue_items SET state = 'done', closure_reason = 'handed_off_to', closure_target = ? WHERE qitem_id = ?").run("next@rig", item.qitemId);
    const read = vi.spyOn(repo["items"], "hasHandoffAdvisorySuccessor").mockReturnValue(false);
    expect(repo.getById(item.qitemId)?.handoffAdvisory).toMatchObject({ status: "unverified", target: "next@rig" });
    expect(read).toHaveBeenCalledWith(item.qitemId, "next@rig");
    read.mockReturnValue(true); expect(repo.getById(item.qitemId)?.handoffAdvisory).toBeUndefined();
    read.mockImplementation(() => { throw new Error("successor lookup failed"); });
    expect(repo.getById(item.qitemId)?.handoffAdvisory).toBeUndefined();
  });

  it("create stamps qitem_id + transition + queue.created event", async () => {
    const item = await repo.create({
      sourceSession: "alice@rig-a",
      destinationSession: "bob@rig-b",
      body: "do the thing",
    });
    expect(item.qitemId).toMatch(/^qitem-\d{14}-[a-f0-9]{8}$/);
    expect(item.state).toBe("pending");
    expect(item.priority).toBe("routine");
    expect(captured.some((e) => e.type === "queue.created")).toBe(true);
    const transitions = repo.transitionLog.listForQitem(item.qitemId);
    expect(transitions).toHaveLength(1);
    expect(requirePresent(transitions[0]).state).toBe("pending");
  });

  // 0.5.1-54 DR-1 — surface create-path failed-nudge strands. last_nudge_result is written but never
  // queried, so a create whose nudge FAILED (`failed:<msg>`) is invisible (the sender believes delivery
  // succeeded; the destination was never woken). findUndelivered surfaces exactly that class:
  // state='pending' AND last_nudge_result LIKE 'failed:%'. V1-ONLY, no false-positive mode — a delivered
  // row and a never-attempted (NULL) cold-park are both excluded; the never-attempted class stays deferred
  // behind a forward create-time intent bit (FP-dominated). DR-1 only READS (no retry, no unwind).
  it("DR-1 findUndelivered: surfaces pending failed:% strands, excludes delivered + never-attempted", async () => {
    const failed = await repo.create({ sourceSession: "a@rig", destinationSession: "b@rig", body: "failed nudge" });
    repo.recordNudgeAttempt(failed.qitemId, "failed:Session 'b@rig' not found");
    const delivered = await repo.create({ sourceSession: "a@rig", destinationSession: "b@rig", body: "delivered" });
    repo.recordNudgeAttempt(delivered.qitemId, "verified");
    // never-attempted: this harness has no transport → maybeNudge no-ops → last_nudge_result stays NULL.
    const neverAttempted = await repo.create({ sourceSession: "a@rig", destinationSession: "b@rig", body: "cold park" });
    const ids = repo.findUndelivered().map((s) => s.qitemId);
    expect(ids, "(a) the failed-nudge strand is surfaced").toContain(failed.qitemId);
    expect(ids, "(b) V1-only: a delivered row is NOT surfaced").not.toContain(delivered.qitemId);
    expect(ids, "(b) never-attempted (NULL) cold-park is NOT surfaced").not.toContain(neverAttempted.qitemId);
    // (c) the nudge-does-NOT-unwind invariant: DR-1 only READS — surfacing a strand must not mutate it.
    const after = requirePresent(repo.getById(failed.qitemId));
    expect(after.state, "(c) surfacing does not unwind/close the durable row").toBe("pending");
    expect(after.lastNudgeResult, "(c) the failure record is untouched by the read").toContain("failed:");
  });

  // 0.5.1-54 DR-1 classifier fold (PM ruling) — label a strand transient vs permanent-topology so the
  // count is actionable. permanent-topology = the destination is not resolvable on THIS daemon ("not
  // found"), route to the addressing family, NOT retry. transient = a live seat refused this attempt.
  it("DR-1 (workspaces-tb12y): three POSITIVE classes + null, decided from typed evidence; an unrecognized failure is UNKNOWN, never a silent transient", () => {
    expect(storedClassForNudgeResult("failed:Session 'operator-agent@kernel' not found.", { transportReason: "session_missing" }), "an unresolvable destination is permanent-topology").toBe("permanent-topology");
    expect(storedClassForNudgeResult("failed:Refused: 'orch-advisor@v-openrig-build' is at an interactive prompt", { transportReason: "target_needs_input" }), "a live seat refusing this attempt is transient").toBe("transient");
    expect(storedClassForNudgeResult("failed:Target was still busy", { transportReason: "wait_for_idle_timeout" }), "a wait that ended busy is transient").toBe("transient");
    // The ship-block assertion (PM ruling): an unrecognized failure is NEITHER known class. It must NOT collapse into transient.
    // If someone later re-defaults the unmatched case to a known class, THIS fires.
    expect(storedClassForNudgeResult("failed:ECONNRESET writing to socket", { transportReason: "send_failed" }), "an unrecognized reason is unknown, not a silent transient").toBe("unknown");
    expect(storedClassForNudgeResult("failed:", undefined), "a failure with no evidence is unknown, not transient").toBe("unknown");
    expect(storedClassForNudgeResult("failed:timed out, not found", {}), "words in the text decide nothing").toBe("unknown");
    expect(storedClassForNudgeResult("verified", { transportReason: "session_missing" }), "a delivered result is not a failure").toBeNull();
  });

  // exec-cos condition 3: a watchdog history row written before transportReason existed has only its delivery text; it keeps
  // the old text rule, and only it does. A typed reason beside the same text still wins.
  it.each([
    ["transport timeout after 5000ms", "transient"],
    ["Refused: 'b@r' is at an interactive prompt (selection)", "transient"],
    ["Session 'b@r' not found", "permanent-topology"],
    ["socket closed while it timed out, session not found", "permanent-topology"],
    ["ECONNRESET writing to socket", "unknown"],
  ] as const)("a legacy history row with no typed reason keeps the old text rule: %j is %s", (text, expected) => {
    expect(storedClassForNudgeResult(`failed: parked-owner wake delivery — ${text}`, { legacyText: text })).toBe(expected);
    expect(storedClassForNudgeResult(`failed: parked-owner wake delivery — ${text}`, { transportReason: "send_failed", legacyText: text }),
      "a typed reason is never overridden by legacy text").toBe("unknown");
  });


  it("create rejects unknown rig when validateRig denies", async () => {
    const strictRepo = composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock,
      validateRig: (s) => s.endsWith("@known-rig"),
    });
    await expect(
      strictRepo.create({
        sourceSession: "alice@known-rig",
        destinationSession: "bob@phantom-rig",
        body: "x",
      })
    ).rejects.toThrow(/unknown rig/);
  });

  it("claim transitions pending → in-progress and computes closure_required_at from tier", async () => {
    const item = await repo.create({
      sourceSession: "alice@rig",
      destinationSession: "bob@rig",
      body: "x",
      tier: "fast",
    });
    const claimed = repo.claim({ qitemId: item.qitemId, destinationSession: "bob@rig" });
    expect(claimed.state).toBe("in-progress");
    expect(claimed.claimedAt).toBeTruthy();
    expect(claimed.closureRequiredAt).toBeTruthy();
    expect(captured.some((e) => e.type === "queue.claimed")).toBe(true);
  });

  describe("lastNudgeResult presents a claim over an unconfirmed wake (#165)", () => {
    const createRow = () => repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "x" });
    const storedResult = (qitemId: string) =>
      (db.prepare("SELECT last_nudge_result FROM queue_items WHERE qitem_id = ?").get(qitemId) as { last_nudge_result: string | null }).last_nudge_result;

    it("wake then claim: an unconfirmed result reads claimed, definite ones are kept, the wire result is stored", async () => {
      const results: [string, string][] = [
        ["delivered-ack-pending", "claimed"],
        ["indeterminate:send timed out", "claimed"],
        ["verified", "verified"],
        ["failed:Session 'bob@rig' not found", "failed:Session 'bob@rig' not found"],
        ["retained:typing_guard", "retained:typing_guard"],
        ["gateway-owned:slack", "gateway-owned:slack"],
      ];
      for (const [recorded, expected] of results) {
        const item = await createRow();
        repo.recordNudgeAttempt(item.qitemId, recorded);
        expect(requirePresent(repo.getById(item.qitemId)).lastNudgeResult).toBe(recorded);
        const claimed = repo.claim({ qitemId: item.qitemId, destinationSession: "bob@rig" });
        expect(claimed.lastNudgeResult).toBe(expected);
        expect(claimed.lastNudgeWireResult).toBe(recorded);
        expect(storedResult(item.qitemId)).toBe(recorded);
      }
      const unnudged = await createRow();
      db.prepare("UPDATE queue_items SET last_nudge_result = NULL WHERE qitem_id = ?").run(unnudged.qitemId);
      expect(repo.claim({ qitemId: unnudged.qitemId, destinationSession: "bob@rig" }).lastNudgeResult).toBeNull();
    });

    it("claim then wake: a wake recorded on a claimed row reads claimed", async () => {
      const item = await createRow();
      repo.claim({ qitemId: item.qitemId, destinationSession: "bob@rig" });
      repo.recordNudgeAttempt(item.qitemId, "delivered-ack-pending");
      const row = requirePresent(repo.getById(item.qitemId));
      expect(row.lastNudgeResult).toBe("claimed");
      expect(row.lastNudgeWireResult).toBe("delivered-ack-pending");
    });

    it("a re-wake after the claim is stored as sent and still presented against the claim", async () => {
      const item = await createRow();
      repo.recordNudgeAttempt(item.qitemId, "delivered-ack-pending");
      repo.claim({ qitemId: item.qitemId, destinationSession: "bob@rig" });
      repo.recordNudgeAttempt(item.qitemId, "indeterminate:pane render unconfirmed");
      expect(storedResult(item.qitemId)).toBe("indeterminate:pane render unconfirmed");
      expect(requirePresent(repo.getById(item.qitemId)).lastNudgeResult).toBe("claimed");
      repo.recordNudgeAttempt(item.qitemId, "failed:Session 'bob@rig' not found");
      expect(requirePresent(repo.getById(item.qitemId)).lastNudgeResult).toBe("failed:Session 'bob@rig' not found");
    });

    it("unclaim returns the row to its wire result", async () => {
      const item = await createRow();
      repo.recordNudgeAttempt(item.qitemId, "delivered-ack-pending");
      repo.claim({ qitemId: item.qitemId, destinationSession: "bob@rig" });
      const unclaimed = repo.unclaim(item.qitemId, "bob@rig", "handing back");
      expect(unclaimed.lastNudgeResult).toBe("delivered-ack-pending");
      expect(unclaimed.lastNudgeWireResult).toBe("delivered-ack-pending");
    });
  });

  it("claim rejects mismatched destination", async () => {
    const item = await repo.create({
      sourceSession: "alice@rig",
      destinationSession: "bob@rig",
      body: "x",
    });
    expect(() => repo.claim({ qitemId: item.qitemId, destinationSession: "carol@rig" })).toThrow(
      /destination/
    );
  });

  it("R2: update emits queue.updated event with fromState + toState + closure metadata", async () => {
    const item = await repo.create({
      sourceSession: "alice@rig",
      destinationSession: "bob@rig",
      body: "x",
    });
    repo.claim({ qitemId: item.qitemId, destinationSession: "bob@rig" });
    captured.length = 0;
    repo.update({
      qitemId: item.qitemId,
      actorSession: "bob@rig",
      state: "done",
      closureReason: "no-follow-on",
      transitionNote: "wrapping up",
    });
    const updateEvents = captured.filter((e) => e.type === "queue.updated");
    expect(updateEvents).toHaveLength(1);
    const evt = requirePresent(updateEvents[0]) as {
      qitemId: string;
      fromState: string;
      toState: string;
      closureReason: string | null;
      closureTarget: string | null;
      actorSession: string;
    };
    expect(evt.qitemId).toBe(item.qitemId);
    expect(evt.fromState).toBe("in-progress");
    expect(evt.toState).toBe("done");
    expect(evt.closureReason).toBe("no-follow-on");
    expect(evt.actorSession).toBe("bob@rig");
  });

  it("R2: update emits queue.updated for blocked transition (fromState=pending, toState=blocked)", async () => {
    const item = await repo.create({
      sourceSession: "alice@rig",
      destinationSession: "bob@rig",
      body: "x",
    });
    captured.length = 0;
    repo.update({
      qitemId: item.qitemId,
      actorSession: "bob@rig",
      state: "blocked",
      transitionNote: "blocked on dep",
    });
    const evt = captured.find((e) => e.type === "queue.updated") as { fromState: string; toState: string } | undefined;
    expect(evt).toBeDefined();
    expect(requirePresent(evt).fromState).toBe("pending");
    expect(requirePresent(evt).toState).toBe("blocked");
  });

  // 0.5.1-53 Atom 1b(i) — clear-on-exit. ROOT CAUSE: the update SET writes
  // `blocked_on = COALESCE(?, blocked_on)`, so exiting `blocked` (input.blockedOn=null)
  // PRESERVES the old blocker. A non-blocked row must NEVER carry a blocker — a stale
  // blocked_on is a dead-blocker strand (nothing audits it; the desk sat on one for hours).
  it("Atom 1b(i): exiting blocked CLEARS blocked_on (no stale dead-blocker)", async () => {
    const blocker = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "blocker" });
    const item = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "work" });
    // Park it on the blocker qitem.
    repo.update({ qitemId: item.qitemId, actorSession: "bob@rig", state: "blocked", blockedOn: blocker.qitemId });
    expect(requirePresent(repo.getById(item.qitemId)).blockedOn).toBe(blocker.qitemId);
    // Exit blocked (unpark). RED at base: blocked_on still reads the blocker (COALESCE preserved it).
    repo.update({ qitemId: item.qitemId, actorSession: "bob@rig", state: "in-progress" });
    expect(requirePresent(repo.getById(item.qitemId)).blockedOn, "a non-blocked row must not carry a blocker").toBeNull();
  });

  // 0.5.1-53 Atom 1b(ii) — validate-at-park. A park on a QITEM-reference blocker must name a real,
  // LIVE blocker; a nonexistent or terminal blocker is a dead-blocker park that can never self-clear
  // (the exact 21-22 day strands). Scoped to qitem-refs ("qitem-…"): human-seat blockers (member@rig)
  // and bare gate-names ("external-gate", handled by Atom 1a) are NOT validated here.
  it("Atom 1b(ii): parking on a NONEXISTENT qitem blocker is refused loud", async () => {
    const item = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "work" });
    try {
      repo.update({ qitemId: item.qitemId, actorSession: "bob@rig", state: "blocked", blockedOn: "qitem-19990101000000-deadbeef" });
      throw new Error("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(QueueRepositoryError);
      expect((err as QueueRepositoryError).code).toBe("blocker_not_found");
    }
  });

  it("Atom 1b(ii): parking on a TERMINAL (done) qitem blocker is refused loud", async () => {
    const blocker = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "blocker" });
    repo.claim({ qitemId: blocker.qitemId, destinationSession: "bob@rig" });
    repo.update({ qitemId: blocker.qitemId, actorSession: "bob@rig", state: "done", closureReason: "no-follow-on" });
    const item = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "work" });
    try {
      repo.update({ qitemId: item.qitemId, actorSession: "bob@rig", state: "blocked", blockedOn: blocker.qitemId });
      throw new Error("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(QueueRepositoryError);
      expect((err as QueueRepositoryError).code).toBe("blocker_not_live");
    }
  });

  // 0.5.1-53 Atom 1b(iii) — propagate-completion. blocked_on PROMISES "A waits until B completes";
  // that promise never fired (the desk sat on a done blocker for hours). When B reaches a terminal
  // state, the rows blocked ON it must auto-unpark — the semantic blocked_on always owed.
  it("Atom 1b(iii): terminalizing a blocker auto-unparks the rows blocked on it", async () => {
    const blocker = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "blocker" });
    const item = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "work" });
    repo.update({ qitemId: item.qitemId, actorSession: "bob@rig", state: "blocked", blockedOn: blocker.qitemId });
    expect(requirePresent(repo.getById(item.qitemId)).state).toBe("blocked");
    // Complete the blocker.
    repo.claim({ qitemId: blocker.qitemId, destinationSession: "bob@rig" });
    repo.update({ qitemId: blocker.qitemId, actorSession: "bob@rig", state: "done", closureReason: "no-follow-on" });
    // RED at 1b(ii): the blocked row stays blocked forever (completion never propagated).
    const after = requirePresent(repo.getById(item.qitemId));
    expect(after.state, "a row blocked on a now-terminal blocker must auto-unpark").toBe("pending");
    expect(after.blockedOn, "auto-unpark clears the (now-resolved) blocker").toBeNull();
  });

  // 0.5.1-53 Atom 1a — typed non-qitem blocker contract. A park gated on a fold/auth/external
  // condition (not a qitem, not a human seat) is a first-class blocker: `fold:<what>` etc. It is
  // compact-visible (blocked_on is carried in the compact projection), settable at the PARK moment,
  // and the ruling detail rides a transition. A well-formed typed blocker is ACCEPTED; a malformed
  // one (a bare prefix with no gate body) is refused loud so a typo cannot masquerade as a gate.
  it("Atom 1a: a well-formed typed non-qitem blocker (fold:) is accepted and legible", async () => {
    const item = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "gated work" });
    repo.update({ qitemId: item.qitemId, actorSession: "bob@rig", state: "blocked", blockedOn: "fold:one-home+attestation" });
    const row = requirePresent(repo.getById(item.qitemId));
    expect(row.state).toBe("blocked");
    expect(row.blockedOn, "the typed gate is legible on the row (compact-carried)").toBe("fold:one-home+attestation");
  });

  it("Atom 1a: a malformed typed blocker (bare prefix, empty body) is refused loud", async () => {
    const item = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "gated work" });
    try {
      repo.update({ qitemId: item.qitemId, actorSession: "bob@rig", state: "blocked", blockedOn: "fold:" });
      throw new Error("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(QueueRepositoryError);
      expect((err as QueueRepositoryError).code).toBe("blocker_malformed");
    }
  });

  // 0.5.1-53 Atom 2a — supersession-cancel is an ADMITTED FORM. A row corrected by cancel-and-replace
  // must record that it was SUPERSEDED (reason=superseded + target=successor), not read as abandoned.
  // Today the closure-coherence whitelist admits reason/target only on done / park-record / handoff-close,
  // so state=canceled + a reason is refused (closure_fields_not_admitted) — which is exactly why a
  // superseded row is indistinguishable from an abandoned one (both closureReason=null).
  it("Atom 2a: a supersession-cancel (canceled + reason=superseded + target) is admitted and recorded", async () => {
    const successor = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "successor" });
    const item = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "original" });
    repo.claim({ qitemId: item.qitemId, destinationSession: "bob@rig" });
    repo.update({
      qitemId: item.qitemId, actorSession: "bob@rig", state: "canceled",
      closureReason: "superseded", closureTarget: successor.qitemId,
    });
    const row = requirePresent(repo.getById(item.qitemId));
    expect(row.state).toBe("canceled");
    expect(row.closureReason, "a superseded row records it (not null = distinguishable from abandoned)").toBe("superseded");
    expect(row.closureTarget).toBe(successor.qitemId);
  });

  it("Atom 2a: a plain cancel (no reason) stays abandoned — closureReason null", async () => {
    const item = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "abandon me" });
    repo.claim({ qitemId: item.qitemId, destinationSession: "bob@rig" });
    repo.update({ qitemId: item.qitemId, actorSession: "bob@rig", state: "canceled" });
    expect(requirePresent(repo.getById(item.qitemId)).closureReason, "abandoned = no supersession reason").toBeNull();
  });

  it("Atom 2a: superseded WITHOUT a successor target is refused loud (no silent no-op)", async () => {
    const item = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "orig" });
    repo.claim({ qitemId: item.qitemId, destinationSession: "bob@rig" });
    try {
      repo.update({ qitemId: item.qitemId, actorSession: "bob@rig", state: "canceled", closureReason: "superseded" });
      throw new Error("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(QueueRepositoryError);
      expect((err as QueueRepositoryError).code).toBe("missing_closure_target");
    }
    // the loud rejection must NOT have half-applied: the row stays as it was (in-progress), not canceled.
    expect(requirePresent(repo.getById(item.qitemId)).state, "a rejected close must not silently mutate the row").toBe("in-progress");
  });

  // 0.5.1-53 Atom 2b — the supersession back-link. A cancel-and-replace must NOT produce an unlinked
  // orphan pair: the successor records handedOffFrom = the original, so a reader can traverse from the
  // successor back to what it replaced (proof e). Combined with 2a's forward link (original.closureTarget
  // = successor), a supersession is fully traversable in both directions and never reads as abandonment.
  it("Atom 2b: a supersession successor records handedOffFrom = the original (both links present)", async () => {
    const original = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "original (metadata wrong)" });
    const successor = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "corrected", handedOffFrom: original.qitemId });
    expect(successor.handedOffFrom, "successor -> original back-link").toBe(original.qitemId);
    // supersede the original toward the successor (2a forward link).
    repo.claim({ qitemId: original.qitemId, destinationSession: "bob@rig" });
    repo.update({ qitemId: original.qitemId, actorSession: "bob@rig", state: "canceled", closureReason: "superseded", closureTarget: successor.qitemId });
    const orig = requirePresent(repo.getById(original.qitemId));
    expect(orig.closureReason, "superseded, not abandoned").toBe("superseded");
    expect(orig.closureTarget, "original -> successor forward link").toBe(successor.qitemId);
    expect(requirePresent(repo.getById(successor.qitemId)).handedOffFrom, "successor -> original back link").toBe(original.qitemId);
  });

  it("update state=done WITHOUT closure_reason rejected with missing_closure_reason", async () => {
    const item = await repo.create({
      sourceSession: "alice@rig",
      destinationSession: "bob@rig",
      body: "x",
    });
    repo.claim({ qitemId: item.qitemId, destinationSession: "bob@rig" });
    try {
      repo.update({ qitemId: item.qitemId, actorSession: "bob@rig", state: "done" });
      throw new Error("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(QueueRepositoryError);
      const e = err as QueueRepositoryError;
      expect(e.code).toBe("missing_closure_reason");
      expect((e.meta?.["validReasons"] as readonly string[])).toEqual(CLOSURE_REASONS);
    }
  });

  it("update accepts each of the 6 valid closure reasons", async () => {
    for (const reason of CLOSURE_REASONS) {
      const item = await repo.create({
        sourceSession: "alice@rig",
        destinationSession: "bob@rig",
        body: `for ${reason}`,
      });
      repo.claim({ qitemId: item.qitemId, destinationSession: "bob@rig" });
      const requiresTarget = reason === "handed_off_to" || reason === "blocked_on" || reason === "escalation";
      const closed = repo.update({
        qitemId: item.qitemId,
        actorSession: "bob@rig",
        state: "done",
        closureReason: reason,
        closureTarget: requiresTarget ? "downstream-target" : undefined,
      });
      expect(closed.state).toBe("done");
      expect(closed.closureReason).toBe(reason);
    }
  });

  it("handoff is transactional: closes source as handed-off + creates new qitem", async () => {
    const item = await repo.create({
      sourceSession: "alice@rig",
      destinationSession: "bob@rig",
      body: "do it",
    });
    const result = await repo.handoff({
      qitemId: item.qitemId,
      fromSession: "bob@rig",
      toSession: "carol@rig",
      transitionNote: "specialty needed",
    });
    expect(result.closed.state).toBe("handed-off");
    expect(result.closed.closureReason).toBe("handed_off_to");
    expect(result.closed.handedOffTo).toBe("carol@rig");
    expect(result.created.state).toBe("pending");
    expect(result.created.handedOffFrom).toBe(item.qitemId);
    expect(result.created.destinationSession).toBe("carol@rig");
    expect(result.created.chainOfRecord).toEqual([item.qitemId]);

    expect(captured.filter((e) => e.type === "queue.handed_off")).toHaveLength(1);
    expect(captured.filter((e) => e.type === "queue.created")).toHaveLength(2); // create + handoff-create
  });

  it("handoff refuses on already-terminal qitem", async () => {
    const item = await repo.create({
      sourceSession: "alice@rig",
      destinationSession: "bob@rig",
      body: "x",
    });
    repo.claim({ qitemId: item.qitemId, destinationSession: "bob@rig" });
    repo.update({
      qitemId: item.qitemId,
      actorSession: "bob@rig",
      state: "done",
      closureReason: "no-follow-on",
    });
    await expect(
      repo.handoff({
        qitemId: item.qitemId,
        fromSession: "bob@rig",
        toSession: "carol@rig",
      })
    ).rejects.toThrow(/terminal/);
  });

  it("transitions are append-only — every state change adds a row", async () => {
    const item = await repo.create({
      sourceSession: "alice@rig",
      destinationSession: "bob@rig",
      body: "x",
    });
    repo.claim({ qitemId: item.qitemId, destinationSession: "bob@rig" });
    repo.unclaim(item.qitemId, "bob@rig", "lunch");
    repo.claim({ qitemId: item.qitemId, destinationSession: "bob@rig" });
    repo.update({
      qitemId: item.qitemId,
      actorSession: "bob@rig",
      state: "done",
      closureReason: "no-follow-on",
    });
    const transitions = repo.transitionLog.listForQitem(item.qitemId);
    expect(transitions.map((t) => t.state)).toEqual([
      "pending",
      "in-progress",
      "pending",
      "in-progress",
      "done",
    ]);
  });

  it("findOverdue surfaces in-progress qitems past closure_required_at", async () => {
    const item = await repo.create({
      sourceSession: "alice@rig",
      destinationSession: "bob@rig",
      body: "x",
      tier: "fast",
    });
    repo.claim({ qitemId: item.qitemId, destinationSession: "bob@rig" });
    // Slice-15 contract: findOverdue takes an OPTIONS OBJECT (the shape the
    // runtime caller routes/queue.ts uses) — the old positional timestamp is
    // not a supported API (broad-suite-residue atom 1).
    const future = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const overdue = repo.findOverdue({ now: future });
    expect(overdue.map((q) => q.qitemId)).toContain(item.qitemId);
    // scoped/bounded discriminator: a rig scope that matches nothing returns
    // empty, and limit bounds the result — the options are honored, not ignored
    expect(repo.findOverdue({ now: future, rig: "no-such-rig" })).toEqual([]);
    expect(repo.findOverdue({ now: future, limit: 1 }).length).toBeLessThanOrEqual(1);
  });

  it.each([
    { destination: "human-founder@external", summary: undefined, evidenceRef: undefined, missing: ["summary", "evidence_ref"] },
    { destination: "human-founder@external", summary: "Choose a fix", evidenceRef: undefined, missing: ["evidence_ref"] },
    { destination: "human@kernel", summary: undefined, evidenceRef: "proof.md", missing: ["summary"] },
    { destination: "human-founder@external", summary: "  ", evidenceRef: "proof.md", missing: ["summary"] },
  ])("refuses fallback to $destination with missing human fields before any write", async ({ destination, summary, evidenceRef, missing }) => {
    migrate(db, [queueItemSummarySchema, queueItemEvidenceRefSchema]);
    const queue = composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock });
    queue.attachOutbox(new OutboxHandler(db), fixtureSeatDirectory);
    const item = await queue.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "work", nudge: false,
      ...(summary === undefined ? {} : { summary }), ...(evidenceRef === undefined ? {} : { evidenceRef }) });
    const before = db.prepare("SELECT * FROM queue_items WHERE qitem_id = ?").get(item.qitemId);
    const transitions = queue.transitionLog.listForQitem(item.qitemId);
    const events = captured.length;
    const outbox = db.prepare("SELECT * FROM outbox_entries ORDER BY rowid").all();
    let error: unknown;
    try { queue.routeToFallback(item.qitemId, destination, "needs decision", SYSTEM_FALLBACK_ACTOR); } catch (caught) { error = caught; }
    expect(error).toMatchObject({ code: "human_route_fields_required", meta: { missingFields: missing } });
    expect(db.prepare("SELECT * FROM queue_items WHERE qitem_id = ?").get(item.qitemId)).toEqual(before);
    expect(queue.transitionLog.listForQitem(item.qitemId)).toEqual(transitions);
    expect(db.prepare("SELECT * FROM outbox_entries ORDER BY rowid").all()).toEqual(outbox);
    expect(captured).toHaveLength(events);
  });

  it("allows fallback to a human when the item already has both human-route fields", async () => {
    migrate(db, [queueItemSummarySchema, queueItemEvidenceRefSchema]);
    const queue = composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock });
    queue.attachOutbox(new OutboxHandler(db), fixtureSeatDirectory);
    const item = await queue.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "work", summary: "Choose a fix", evidenceRef: "proof.md", nudge: false });
    expect(queue.routeToFallback(item.qitemId, "human-founder@external", "needs decision", SYSTEM_FALLBACK_ACTOR))
      .toMatchObject({ destinationSession: "human-founder@external", summary: "Choose a fix", evidenceRef: "proof.md" });
  });

  it("routeToFallback emits qitem.fallback_routed and rewrites destination", async () => {
    const item = await repo.create({
      sourceSession: "alice@rig",
      destinationSession: "bob@rig",
      body: "x",
    });
    const rerouted = repo.routeToFallback(item.qitemId, "pod-fallback@rig", "seat-unreachable", SYSTEM_FALLBACK_ACTOR);
    expect(rerouted.destinationSession).toBe("pod-fallback@rig");
    expect(rerouted.chainOfRecord).toEqual(["fallback-from:bob@rig"]);
    expect(captured.some((e) => e.type === "qitem.fallback_routed")).toBe(true);
  });

  it("list filters by destination + state", async () => {
    const a = await repo.create({ sourceSession: "x@r", destinationSession: "bob@r", body: "1" });
    await repo.create({ sourceSession: "x@r", destinationSession: "carol@r", body: "2" });
    await repo.create({ sourceSession: "x@r", destinationSession: "bob@r", body: "3" });
    repo.claim({ qitemId: a.qitemId, destinationSession: "bob@r" });

    expect(repo.list({ destinationSession: "bob@r" })).toHaveLength(2);
    expect(repo.list({ destinationSession: "bob@r", state: "in-progress" })).toHaveLength(1);
    expect(repo.list({ destinationSession: "bob@r", state: ["pending", "in-progress"] })).toHaveLength(2);
  });

  // ---- PL-004 Phase A revision (R1) tests ----

  describe("R1 default-nudge wiring", () => {
    it("create nudges destination by default and persists last_nudge_attempt + last_nudge_result", async () => {
      const sends: { session: string; text: string }[] = [];
      const stubTransport = {
        send: (sessionName: string, text: string) => {
          sends.push({ session: sessionName, text });
          return Promise.resolve({ ok: true, verified: true });
        },
      };
      const nudgingRepo = composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock, transport: stubTransport });
      const item = await nudgingRepo.create({
        sourceSession: "alice@rig",
        destinationSession: "bob@rig",
        body: "ping me",
      });
      expect(sends).toHaveLength(1);
      expect(requirePresent(sends[0]).session).toBe("bob@rig");
      expect(requirePresent(sends[0]).text).toContain(item.qitemId);
      const fresh = requirePresent(nudgingRepo.getById(item.qitemId));
      expect(fresh.lastNudgeAttempt).not.toBeNull();
      expect(fresh.lastNudgeResult).toBe("verified");
    });

    it("(h) HG-5 baseline: the handoff nudge now carries a Sent: stamp + the source's gen suffix, and threads stampISO to send", async () => {
      const sends: { session: string; text: string; opts?: { verify?: boolean; stampISO?: string } | undefined }[] = [];
      const stubTransport = {
        send: (session: string, text: string, opts?: { verify?: boolean; stampISO?: string }) => {
          sends.push({ session, text, opts });
          return Promise.resolve({ ok: true, verified: true });
        },
      };
      const nudgingRepo = composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock,
        transport: stubTransport,
        resolveOccupantGeneration: (s) => (s === "alice@rig" ? "a1b2c3d4-e5f6-7890-abcd-ef0123456789" : null),
      });
      await nudgingRepo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "ping" });
      expect(sends).toHaveLength(1);
      const { text, opts } = requirePresent(sends[0]);
      expect(text).toContain("\nSent: "); // now stamped (was absent — the deferred HG-5 change lands here)
      expect(text).toContain(" · gen a1b2c3d4"); // the source seat's generation rides g's render
      expect(opts?.stampISO).toBeDefined(); // threaded so the transport's delivered-latency flag works
    });

    it("(h) absent resolver ⇒ the nudge stamps but OMITS the gen suffix (UNKNOWN, never forged)", async () => {
      const sends: string[] = [];
      const stubTransport = {
        send: (_s: string, text: string) => { sends.push(text); return Promise.resolve({ ok: true, verified: true }); },
      };
      const nudgingRepo = composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock, transport: stubTransport }); // no resolver wired
      await nudgingRepo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "ping" });
      expect(sends[0]).toContain("\nSent: ");
      expect(sends[0]).not.toContain(" · gen ");
    });

    it("create with nudge:false does NOT call transport (cold-queue opt-out)", async () => {
      const sends: { session: string; text: string }[] = [];
      const stubTransport = {
        send: (sessionName: string, text: string) => {
          sends.push({ session: sessionName, text });
          return Promise.resolve({ ok: true });
        },
      };
      const nudgingRepo = composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock, transport: stubTransport });
      const item = await nudgingRepo.create({
        sourceSession: "alice@rig",
        destinationSession: "bob@rig",
        body: "cold",
        nudge: false,
      });
      expect(sends).toHaveLength(0);
      const fresh = requirePresent(nudgingRepo.getById(item.qitemId));
      expect(fresh.lastNudgeAttempt).toBeNull();
      expect(fresh.lastNudgeResult).toBeNull();
    });

    it("nudge failure is recorded as failed:<reason>; create still succeeds", async () => {
      const stubTransport = {
        send: () => Promise.resolve({ ok: false, error: "tmux pane not found" }),
      };
      const nudgingRepo = composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock, transport: stubTransport });
      const item = await nudgingRepo.create({
        sourceSession: "alice@rig",
        destinationSession: "bob@rig",
        body: "x",
      });
      const fresh = requirePresent(nudgingRepo.getById(item.qitemId));
      expect(fresh.lastNudgeResult).toMatch(/^failed:/);
      // Item itself created normally — nudge failures don't unwind the create.
      expect(fresh.state).toBe("pending");
    });

    // OPR.0.3.2.21.FR-4(c) — wording rename for the delivered-but-ack-expired
    // case. Prior literal "sent-unverified" read as a partial-failure even
    // when the underlying delivery was fine; "delivered-ack-pending" reads
    // as the healthy-and-expected case (codex seats mid-task commonly miss
    // the synchronous ack window).
    it("ok-but-unverified nudge records lastNudgeResult as 'delivered-ack-pending' (was 'sent-unverified')", async () => {
      const stubTransport = {
        send: () => Promise.resolve({ ok: true, verified: false }),
      };
      const nudgingRepo = composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock, transport: stubTransport });
      const item = await nudgingRepo.create({
        sourceSession: "alice@rig",
        destinationSession: "bob@rig",
        body: "delivered but ack window expired",
      });
      const fresh = requirePresent(nudgingRepo.getById(item.qitemId));
      expect(fresh.lastNudgeResult).toBe("delivered-ack-pending");
      // Discriminator: the old wording must NOT appear anywhere on
      // the freshly-read row (proves the literal was renamed end-to-end,
      // not just shadowed).
      expect(fresh.lastNudgeResult).not.toBe("sent-unverified");
    });

    it("handoff nudges new destination by default", async () => {
      const sends: { session: string }[] = [];
      const stubTransport = {
        send: (sessionName: string) => {
          sends.push({ session: sessionName });
          return Promise.resolve({ ok: true, verified: true });
        },
      };
      const nudgingRepo = composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock, transport: stubTransport });
      nudgingRepo.attachOutbox(new OutboxHandler(db), fixtureSeatDirectory); // W1 MF2: handoff needs a wake-intent store
      const original = await nudgingRepo.create({
        sourceSession: "alice@rig",
        destinationSession: "bob@rig",
        body: "x",
        nudge: false, // suppress create-time nudge so we count only handoff
      });
      const result = await nudgingRepo.handoff({
        qitemId: original.qitemId,
        fromSession: "bob@rig",
        toSession: "carol@rig",
      });
      expect(sends).toHaveLength(1);
      expect(requirePresent(sends[0]).session).toBe("carol@rig");
      await vi.waitFor(() => { expect(requirePresent(nudgingRepo.getById(result.created.qitemId)).lastNudgeResult).toBe("verified"); });
    });

    it("attachTransport() works after construction (post-hoc wiring path)", async () => {
      const repoNoTransport = composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock });
      const sends: { session: string }[] = [];
      const stubTransport = {
        send: (s: string) => { sends.push({ session: s }); return Promise.resolve({ ok: true, verified: true }); },
      };
      // First create: no transport, no nudge
      await repoNoTransport.create({
        sourceSession: "alice@rig",
        destinationSession: "bob@rig",
        body: "before",
      });
      expect(sends).toHaveLength(0);
      // Attach + create again
      repoNoTransport.attachTransport(stubTransport);
      await repoNoTransport.create({
        sourceSession: "alice@rig",
        destinationSession: "bob@rig",
        body: "after",
      });
      expect(sends).toHaveLength(1);
    });
  });

  describe("R1 handoff-and-complete", () => {
    it("closes source as state=done with closure_reason=handed_off_to (terminal) and creates new qitem", async () => {
      const original = await repo.create({
        sourceSession: "alice@rig",
        destinationSession: "bob@rig",
        body: "review then route",
      });
      const result = await repo.handoffAndComplete({
        qitemId: original.qitemId,
        fromSession: "bob@rig",
        toSession: "carol@rig",
        body: "carol's follow-on",
      });
      expect(result.closed.state).toBe("done"); // not "handed-off"
      expect(result.closed.closureReason).toBe("handed_off_to");
      expect(result.closed.handedOffTo).toBe("carol@rig");
      expect(result.created.state).toBe("pending");
      expect(result.created.handedOffFrom).toBe(original.qitemId);
      expect(result.created.destinationSession).toBe("carol@rig");
      expect(result.created.body).toBe("carol's follow-on");
      expect(result.created.chainOfRecord).toEqual([original.qitemId]);
    });

    it("refuses on already-terminal qitem", async () => {
      const item = await repo.create({
        sourceSession: "alice@rig",
        destinationSession: "bob@rig",
        body: "x",
      });
      repo.claim({ qitemId: item.qitemId, destinationSession: "bob@rig" });
      repo.update({
        qitemId: item.qitemId,
        actorSession: "bob@rig",
        state: "done",
        closureReason: "no-follow-on",
      });
      await expect(
        repo.handoffAndComplete({
          qitemId: item.qitemId,
          fromSession: "bob@rig",
          toSession: "carol@rig",
        })
      ).rejects.toThrow(/terminal/);
    });

    it("respects validateRig (rejects unknown destination rig)", async () => {
      const strictRepo = composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock,
        validateRig: (s) => s.endsWith("@known-rig"),
      });
      const original = await strictRepo.create({
        sourceSession: "alice@known-rig",
        destinationSession: "bob@known-rig",
        body: "x",
      });
      await expect(
        strictRepo.handoffAndComplete({
          qitemId: original.qitemId,
          fromSession: "bob@known-rig",
          toSession: "carol@phantom-rig",
        })
      ).rejects.toThrow(/unknown rig/);
    });
  });

  describe("R1 whoami", () => {
    it("caps recent results at 200 even when more are requested", async () => {
      for (let i = 0; i < 201; i++) {
        await repo.create({ sourceSession: "x@r", destinationSession: "bob@r", body: `item-${String(i)}`, nudge: false });
      }
      expect(repo.whoami("bob@r", { recentLimit: 250 }).asDestination.recent).toHaveLength(200);
    });
    it("keeps recent projection and binary tie order with the clamped limit", async () => {
      const a = await repo.create({ sourceSession: "x@r", destinationSession: "bob@r", body: "alpha", nudge: false });
      const b = await repo.create({ sourceSession: "x@r", destinationSession: "bob@r", body: "beta", nudge: false });
      db.prepare("UPDATE queue_items SET ts_updated = ? WHERE qitem_id IN (?, ?)").run("2026-01-01T00:00:00.000Z", a.qitemId, b.qitemId);
      const expected = [a, b].sort((x, y) => Buffer.compare(Buffer.from(y.qitemId), Buffer.from(x.qitemId)));
      expect(repo.whoami("bob@r", { recentLimit: 0 }).asDestination.recent.map((item) => [item.qitemId, item.body]))
        .toEqual([[requirePresent(expected[0]).qitemId, requirePresent(expected[0]).body]]);
      expect(repo.whoami("bob@r", { recentLimit: 999 }).asDestination.recent.map((item) => item.qitemId))
        .toEqual(expected.map((item) => item.qitemId));
    });
    it("returns counts + recent active qitems for the destination session", async () => {
      const a = await repo.create({ sourceSession: "x@r", destinationSession: "bob@r", body: "1" });
      await repo.create({ sourceSession: "x@r", destinationSession: "bob@r", body: "2" });
      await repo.create({ sourceSession: "x@r", destinationSession: "carol@r", body: "3" });
      repo.claim({ qitemId: a.qitemId, destinationSession: "bob@r" });
      const whoami = repo.whoami("bob@r");
      expect(whoami.session).toBe("bob@r");
      expect(whoami.asDestination.pending).toBe(1);
      expect(whoami.asDestination.inProgress).toBe(1);
      expect(whoami.asDestination.recent).toHaveLength(2);
    });

    it("recent excludes terminal-state qitems", async () => {
      const a = await repo.create({ sourceSession: "x@r", destinationSession: "bob@r", body: "1" });
      repo.claim({ qitemId: a.qitemId, destinationSession: "bob@r" });
      repo.update({ qitemId: a.qitemId, actorSession: "bob@r", state: "done", closureReason: "no-follow-on" });
      const whoami = repo.whoami("bob@r");
      expect(whoami.asDestination.pending).toBe(0);
      expect(whoami.asDestination.inProgress).toBe(0);
      expect(whoami.asDestination.recent).toHaveLength(0);
    });

    it("asSource.total counts all source-side qitems regardless of state", async () => {
      await repo.create({ sourceSession: "alice@r", destinationSession: "bob@r", body: "1" });
      await repo.create({ sourceSession: "alice@r", destinationSession: "carol@r", body: "2" });
      const item = await repo.create({ sourceSession: "alice@r", destinationSession: "dan@r", body: "3" });
      repo.claim({ qitemId: item.qitemId, destinationSession: "dan@r" });
      repo.update({ qitemId: item.qitemId, actorSession: "dan@r", state: "done", closureReason: "no-follow-on" });
      const whoami = repo.whoami("alice@r");
      expect(whoami.asSource.total).toBe(3);
    });
  });
});

describe("QueueRepository summary column (OPR.0.4.1.18)", () => {
  let db: Database.Database;
  let repo: ComposedQueueRepository;

  beforeEach(() => {
    db = createDb();
    // Includes migration 044 so the summary column exists. (The main suite
    // deliberately omits it, proving the pre-044 degrade path via the guard.)
    migrate(db, [coreSchema, eventsSchema, queueItemsSchema, queueTransitionsSchema, queueItemSummarySchema]);
    repo = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock });
  });

  afterEach(() => db.close());

  it("persists --summary on create and round-trips it through getById", async () => {
    const item = await repo.create({
      sourceSession: "alice@rig",
      destinationSession: "bob@rig",
      body: "agent-speak body that is long and detailed",
      summary: "Wire the dashboard version row to the real daemon version.",
      nudge: false,
    });
    expect(item.summary).toBe("Wire the dashboard version row to the real daemon version.");
    expect(repo.getById(item.qitemId)?.summary).toBe(
      "Wire the dashboard version row to the real daemon version."
    );
  });

  it("summary is null when --summary is omitted (degrade contract)", async () => {
    const item = await repo.create({
      sourceSession: "alice@rig",
      destinationSession: "bob@rig",
      body: "no summary here",
      nudge: false,
    });
    expect(item.summary).toBeNull();
    expect(repo.getById(item.qitemId)?.summary).toBeNull();
  });

  it("handoff persists the new qitem's own summary, not inherited from source", async () => {
    const src = await repo.create({
      sourceSession: "alice@rig",
      destinationSession: "bob@rig",
      body: "source body",
      summary: "Source summary.",
      nudge: false,
    });
    const result = await repo.handoff({
      qitemId: src.qitemId,
      fromSession: "bob@rig",
      toSession: "carol@rig",
      summary: "Handoff summary for the new owner.",
      nudge: false,
    });
    expect(result.created.summary).toBe("Handoff summary for the new owner.");
    // Omitted on the next handoff → null (degrade), NOT inherited from source.
    const result2 = await repo.handoff({
      qitemId: result.created.qitemId,
      fromSession: "carol@rig",
      toSession: "dan@rig",
      nudge: false,
    });
    expect(result2.created.summary).toBeNull();
  });
});

describe("queue.* event payloads carry summary (OPR.0.4.4.19 FR-1)", () => {
  let db: Database.Database;
  let bus: EventBus;
  let repo: ComposedQueueRepository;
  let captured: PersistedEvent[];

  beforeEach(() => {
    db = createDb();
    migrate(db, [coreSchema, eventsSchema, queueItemsSchema, queueTransitionsSchema, queueItemSummarySchema]);
    bus = new EventBus(new SqliteRigEventLog(db));
    repo = composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock });
    captured = [];
    bus.subscribe((e) => captured.push(e));
  });

  afterEach(() => db.close());

  const eventOf = (type: string) =>
    captured.find((e) => e.type === type) as Record<string, unknown> | undefined;

  it("queue.created carries the provided summary", async () => {
    await repo.create({
      sourceSession: "alice@rig",
      destinationSession: "bob@rig",
      body: "body",
      summary: "Approve the 0.4.4 cut",
      nudge: false,
    });
    const ev = eventOf("queue.created");
    expect(ev).toBeDefined();
    expect(requirePresent(ev)["summary"]).toBe("Approve the 0.4.4 cut");
  });

  it("every queue.* event carries summary: null when omitted — present, never absent", async () => {
    const item = await repo.create({
      sourceSession: "alice@rig",
      destinationSession: "bob@rig",
      body: "no summary",
      nudge: false,
    });
    repo.claim({ qitemId: item.qitemId, destinationSession: "bob@rig" });
    repo.unclaim(item.qitemId, "bob@rig", "requeue");
    repo.update({
      qitemId: item.qitemId,
      actorSession: "bob@rig",
      state: "in-progress",
    });
    await repo.handoff({
      qitemId: item.qitemId,
      fromSession: "bob@rig",
      toSession: "carol@rig",
      nudge: false,
    });
    for (const type of [
      "queue.created",
      "queue.claimed",
      "queue.unclaimed",
      "queue.updated",
      "queue.handed_off",
    ]) {
      const ev = eventOf(type);
      expect(ev, `${type} emitted`).toBeDefined();
      expect("summary" in requirePresent(ev), `${type} payload has summary key`).toBe(true);
      expect(requirePresent(ev)["summary"], `${type} summary is null`).toBeNull();
    }
  });

  it("claim/unclaim/updated events carry the row's persisted summary; handed_off carries the SOURCE summary and the handoff's queue.created carries the NEW summary", async () => {
    const item = await repo.create({
      sourceSession: "alice@rig",
      destinationSession: "bob@rig",
      body: "body",
      summary: "Source summary.",
      nudge: false,
    });
    repo.claim({ qitemId: item.qitemId, destinationSession: "bob@rig" });
    expect(requirePresent(eventOf("queue.claimed"))["summary"]).toBe("Source summary.");
    repo.unclaim(item.qitemId, "bob@rig", "requeue");
    expect(requirePresent(eventOf("queue.unclaimed"))["summary"]).toBe("Source summary.");
    repo.update({ qitemId: item.qitemId, actorSession: "bob@rig", state: "in-progress" });
    expect(requirePresent(eventOf("queue.updated"))["summary"]).toBe("Source summary.");
    captured.length = 0;
    await repo.handoff({
      qitemId: item.qitemId,
      fromSession: "bob@rig",
      toSession: "carol@rig",
      summary: "New owner summary.",
      nudge: false,
    });
    expect(requirePresent(eventOf("queue.handed_off"))["summary"]).toBe("Source summary.");
    expect(requirePresent(eventOf("queue.created"))["summary"]).toBe("New owner summary.");
  });

  it("legacy pre-044 schema (no summary column): events still carry summary key with null", async () => {
    const legacyDb = createDb();
    migrate(legacyDb, [coreSchema, eventsSchema, queueItemsSchema, queueTransitionsSchema]);
    const legacyBus = new EventBus(new SqliteRigEventLog(legacyDb));
    const legacyRepo = composeQueueRepository(legacyDb, legacyBus, { clock: systemClock, monotonicClock: nodeMonotonicClock });
    const legacyCaptured: PersistedEvent[] = [];
    legacyBus.subscribe((e) => legacyCaptured.push(e));
    await legacyRepo.create({
      sourceSession: "alice@rig",
      destinationSession: "bob@rig",
      body: "legacy",
      nudge: false,
    });
    const ev = legacyCaptured.find((e) => e.type === "queue.created") as Record<string, unknown>;
    expect("summary" in ev).toBe(true);
    expect(ev["summary"]).toBeNull();
    legacyDb.close();
  });
});

describe("queue_items.evidence_ref column (OPR.0.4.4.19 FR-5 storage)", () => {
  let db: Database.Database;
  let repo: ComposedQueueRepository;

  beforeEach(() => {
    db = createDb();
    migrate(db, [coreSchema, eventsSchema, queueItemsSchema, queueTransitionsSchema, queueItemSummarySchema, queueItemEvidenceRefSchema]);
    repo = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock });
  });

  afterEach(() => db.close());

  it("persists --evidence-ref on create and round-trips it through getById", async () => {
    const item = await repo.create({
      sourceSession: "pm@rig",
      destinationSession: "human-review@kernel",
      body: "please judge",
      summary: "Approve the 0.4.4 cut",
      evidenceRef: "missions/release-0.4.4/slices/19/PROOF.md",
      nudge: false,
    });
    expect(item.evidenceRef).toBe("missions/release-0.4.4/slices/19/PROOF.md");
    expect(repo.getById(item.qitemId)?.evidenceRef).toBe("missions/release-0.4.4/slices/19/PROOF.md");
  });

  it("evidence_ref is null when omitted (BR-1: ordinary items never require it)", async () => {
    const item = await repo.create({
      sourceSession: "a@rig",
      destinationSession: "b@rig",
      body: "ordinary agent-to-agent work",
      nudge: false,
    });
    expect(item.evidenceRef).toBeNull();
  });

  it("handoff authors its OWN evidence_ref; not inherited from source (summary semantics)", async () => {
    const src = await repo.create({
      sourceSession: "a@rig",
      destinationSession: "b@rig",
      body: "src",
      evidenceRef: "proof/source.md",
      nudge: false,
    });
    const result = await repo.handoff({
      qitemId: src.qitemId,
      fromSession: "b@rig",
      toSession: "c@rig",
      nudge: false,
    });
    expect(result.created.evidenceRef).toBeNull();
    const result2 = await repo.handoff({
      qitemId: result.created.qitemId,
      fromSession: "c@rig",
      toSession: "d@rig",
      evidenceRef: "proof/new.md",
      nudge: false,
    });
    expect(result2.created.evidenceRef).toBe("proof/new.md");
  });

  it("listAttention JSON carries evidence_ref for human-routed items (FR-5 read-path AC)", async () => {
    await repo.create({
      sourceSession: "pm@rig",
      destinationSession: "human-review@kernel",
      body: "judge me",
      summary: "s",
      evidenceRef: "proof/PROOF.md",
      nudge: false,
    });
    const attention = repo.listAttention();
    expect(attention).toHaveLength(1);
    expect(requirePresent(attention[0]).evidenceRef).toBe("proof/PROOF.md");
  });

  it("legacy pre-048 schema: evidenceRef input degrades silently; reads are null", async () => {
    const legacyDb = createDb();
    migrate(legacyDb, [coreSchema, eventsSchema, queueItemsSchema, queueTransitionsSchema]);
    const legacyRepo = composeQueueRepository(legacyDb, new EventBus(new SqliteRigEventLog(legacyDb)), { clock: systemClock, monotonicClock: nodeMonotonicClock });
    const item = await legacyRepo.create({
      sourceSession: "a@rig",
      destinationSession: "b@rig",
      body: "legacy",
      evidenceRef: "proof/x.md",
      nudge: false,
    });
    expect(item.evidenceRef).toBeNull();
    legacyDb.close();
  });
});

// ── GHOST-STAGE (e/Class-B): queue_items generation stamps + release-to-pending at swap ──
describe("QueueRepository — generation stamps (Class-B)", () => {
  let db: Database.Database;
  let bus: EventBus;
  let repo: ComposedQueueRepository;
  let genBySession: Map<string, string | null>;

  beforeEach(() => {
    db = createDb();
    // 063 ALTERs BOTH queue_items + watchdog_jobs (one migration), so watchdog_jobs must exist too.
    migrate(db, [coreSchema, eventsSchema, queueItemsSchema, queueTransitionsSchema, watchdogJobsSchema, occupantGenerationStampsSchema]);
    bus = new EventBus(new SqliteRigEventLog(db));
    genBySession = new Map();
    repo = composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock, resolveOccupantGeneration: (s) => genBySession.get(s) ?? null });
  });
  afterEach(() => db.close());

  const col = (qitemId: string, name: string): string | null =>
    (db.prepare(`SELECT ${name} AS v FROM queue_items WHERE qitem_id = ?`).get(qitemId) as { v: string | null }).v;

  it("delegates generation releases in selected order and rolls back all rows on writer failure", async () => {
    const first = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "first", nudge: false });
    const second = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "second", nudge: false });
    genBySession.set("bob@rig", "gen-retired");
    repo.claim({ qitemId: first.qitemId, destinationSession: "bob@rig" });
    repo.claim({ qitemId: second.qitemId, destinationSession: "bob@rig" });
    const firstTransitions = repo.transitionLog.listForQitem(first.qitemId).length;
    const secondTransitions = repo.transitionLog.listForQitem(second.qitemId).length;
    const selection = vi.spyOn(repo["items"], "claimsOfGeneration").mockReturnValue([second.qitemId, first.qitemId]);
    const original = repo["items"].releaseGenerationClaim.bind(repo["items"]);
    const writer = vi.spyOn(repo["items"], "releaseGenerationClaim");
    vi.useFakeTimers(); vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    try {
      expect(repo.releaseClaimsByGeneration("")).toBe(0); expect(selection).not.toHaveBeenCalled(); expect(writer).not.toHaveBeenCalled();
      writer.mockImplementation((...args) => { original(...args); if (args[0] === first.qitemId) throw new Error("release writer failed"); });
      expect(() => repo.releaseClaimsByGeneration("gen-retired")).toThrow("release writer failed");
      expect(writer.mock.calls).toEqual([[second.qitemId, "2026-01-01T00:00:00.000Z"], [first.qitemId, "2026-01-01T00:00:00.000Z"]]);
      expect(repo.getById(first.qitemId)?.state).toBe("in-progress"); expect(repo.getById(second.qitemId)?.state).toBe("in-progress");
      expect(repo.transitionLog.listForQitem(first.qitemId)).toHaveLength(firstTransitions);
      expect(repo.transitionLog.listForQitem(second.qitemId)).toHaveLength(secondTransitions);
    } finally { vi.useRealTimers(); }
  });

  it("uses injected retiring-generation claims and propagates lookup errors", async () => {
    const item = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "x" });
    genBySession.set("bob@rig", "gen-retired"); repo.claim({ qitemId: item.qitemId, destinationSession: "bob@rig" });
    const read = vi.spyOn(repo["items"], "claimsOfGeneration").mockReturnValue([]);
    expect(repo.releaseClaimsByGeneration("")).toBe(0); expect(read).not.toHaveBeenCalled();
    expect(repo.releaseClaimsByGeneration("gen-retired")).toBe(0); expect(requirePresent(repo.getById(item.qitemId)).state).toBe("in-progress");
    read.mockImplementation(() => { throw new Error("generation read failed"); });
    expect(() => repo.releaseClaimsByGeneration("gen-retired")).toThrow("generation read failed");
    expect(requirePresent(repo.getById(item.qitemId)).state).toBe("in-progress");
    read.mockReturnValue([item.qitemId]); expect(repo.releaseClaimsByGeneration("gen-retired")).toBe(1);
    expect(requirePresent(repo.getById(item.qitemId)).state).toBe("pending");
    expect(repo.transitionLog.listForQitem(item.qitemId).some(t => (t.transitionNote ?? "").includes("claimant generation retired"))).toBe(true);
  });

  it("stamps minting_generation_uuid from the SOURCE occupant at create", async () => {
    genBySession.set("alice@rig", "gen-src");
    const item = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "x" });
    expect(col(item.qitemId, "minting_generation_uuid")).toBe("gen-src");
  });

  it("stamps claimed_by_generation_uuid from the CLAIMANT at claim, and clears it on unclaim", async () => {
    const item = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "x" });
    genBySession.set("bob@rig", "gen-claimant");
    repo.claim({ qitemId: item.qitemId, destinationSession: "bob@rig" });
    expect(col(item.qitemId, "claimed_by_generation_uuid")).toBe("gen-claimant");
    repo.unclaim(item.qitemId, "bob@rig", "stepping away");
    expect(col(item.qitemId, "claimed_by_generation_uuid")).toBeNull();
  });

  it("RELEASES retired-gen in-progress items to pending (never drops), clears the claim, and audits", async () => {
    const item = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "x" });
    genBySession.set("bob@rig", "gen-retired");
    repo.claim({ qitemId: item.qitemId, destinationSession: "bob@rig" });

    const released = repo.releaseClaimsByGeneration("gen-retired");
    expect(released).toBe(1);
    const after = requirePresent(repo.getById(item.qitemId));
    expect(after.state).toBe("pending"); // RELEASED, not dropped — the item survives
    expect(col(item.qitemId, "claimed_by_generation_uuid")).toBeNull();
    const notes = repo.transitionLog.listForQitem(item.qitemId).map((t) => t.transitionNote ?? "");
    expect(notes.some((n) => n.includes('claimant generation retired'))).toBe(true);
  });

  it("does NOT release the SUCCESSOR's own claim (same seat name, live gen) — gen-scoped, not name-scoped", async () => {
    const item = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "x" });
    genBySession.set("bob@rig", "gen-live"); // the successor claims under the SAME name, a new generation
    repo.claim({ qitemId: item.qitemId, destinationSession: "bob@rig" });
    expect(repo.releaseClaimsByGeneration("gen-retired")).toBe(0);
    expect(requirePresent(repo.getById(item.qitemId)).state).toBe("in-progress"); // untouched
  });

  it("an empty generation is a no-op (never a catch-all release)", async () => {
    const item = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "x" });
    genBySession.set("bob@rig", "gen-1");
    repo.claim({ qitemId: item.qitemId, destinationSession: "bob@rig" });
    expect(repo.releaseClaimsByGeneration("")).toBe(0);
    expect(requirePresent(repo.getById(item.qitemId)).state).toBe("in-progress");
  });

  it("a PENDING (never-claimed) item is never released — claimed_by is NULL (UNKNOWN != retired)", async () => {
    const pending = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "y" });
    genBySession.set("bob@rig", "gen-retired");
    expect(repo.releaseClaimsByGeneration("gen-retired")).toBe(0);
    expect(requirePresent(repo.getById(pending.qitemId)).state).toBe("pending");
  });
});

describe("QueueRepository — S26 blocker-actuation unification (OPR.0.5.6.26)", () => {
  let db: Database.Database;
  let bus: EventBus;
  let repo: ComposedQueueRepository;
  let captured: PersistedEvent[];

  beforeEach(() => {
    db = createDb();
    migrate(db, [coreSchema, eventsSchema, queueItemsSchema, queueTransitionsSchema, outboxEntriesSchema, outboxTargetNodeSchema]);
    bus = new EventBus(new SqliteRigEventLog(db));
    repo = composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock });
    repo.attachOutbox(new OutboxHandler(db), fixtureSeatDirectory);
    captured = [];
    bus.subscribe((e) => captured.push(e));
  });

  afterEach(() => db.close());
  // ── OPR.0.5.6.26 — blocker-actuation unification. blocked_on promises "A waits until B
  // completes"; the propagate-completion block exists in EXACTLY ONE place (the update path),
  // and the handoff family writes its terminal states via direct SQL inside its own
  // transactions — so the promise never fires for ANY closure through that family
  // (per-code-path class, not per-closure-state). Three live specimens on the spec; these two
  // fixtures are the locked REDs. Each asserts STATE FIRST so the base failure is the pinned
  // reason (the blocked row stays blocked), then the full effect-set parity the update path
  // already produces (transition, wake intent, event).

  it("delegates blocker retarget and resume to the injected QueueItems writer", async () => {
    const retarget = vi.spyOn(repo["items"], "retargetBlocker");
    const resume = vi.spyOn(repo["items"], "resumeBlockedItem");
    const blocker = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "blocker" });
    const waiter = await repo.create({ sourceSession: "alice@rig", destinationSession: "carol@rig", body: "waiter" });
    repo.update({ qitemId: waiter.qitemId, actorSession: "carol@rig", state: "blocked", blockedOn: blocker.qitemId });
    const handed = await repo.handoff({ qitemId: blocker.qitemId, fromSession: "bob@rig", toSession: "dave@rig", nudge: false });
    expect(retarget).toHaveBeenCalledWith(waiter.qitemId, handed.created.qitemId, expect.any(String));
    expect(resume).not.toHaveBeenCalled();
    expect(repo.getById(waiter.qitemId)?.blockedOn).toBe(handed.created.qitemId);
    repo.claim({ qitemId: handed.created.qitemId, destinationSession: "dave@rig" });
    repo.update({ qitemId: handed.created.qitemId, actorSession: "dave@rig", state: "done", closureReason: "no-follow-on" });
    expect(resume).toHaveBeenCalledWith(waiter.qitemId, expect.any(String));
    expect(repo.getById(waiter.qitemId)).toMatchObject({ state: "pending", blockedOn: null });
  });

  it("rolls back a blocker completion if its writer persists then fails", async () => {
    const blocker = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "blocker" });
    const waiter = await repo.create({ sourceSession: "alice@rig", destinationSession: "carol@rig", body: "waiter" });
    repo.update({ qitemId: waiter.qitemId, actorSession: "carol@rig", state: "blocked", blockedOn: blocker.qitemId });
    repo.claim({ qitemId: blocker.qitemId, destinationSession: "bob@rig" });
    const before = repo.transitionLog.listForQitem(waiter.qitemId).length;
    const original = repo["items"].resumeBlockedItem.bind(repo["items"]);
    vi.spyOn(repo["items"], "resumeBlockedItem").mockImplementation((...args) => { original(...args); throw new Error("resume failed"); });
    expect(() => repo.update({ qitemId: blocker.qitemId, actorSession: "bob@rig", state: "done", closureReason: "no-follow-on" })).toThrow("resume failed");
    expect(repo.getById(blocker.qitemId)?.state).toBe("in-progress");
    expect(repo.getById(waiter.qitemId)).toMatchObject({ state: "blocked", blockedOn: blocker.qitemId });
    expect(repo.transitionLog.listForQitem(waiter.qitemId)).toHaveLength(before);
  });

  it("rolls back a handoff if retargeting persists then fails", async () => {
    const blocker = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "blocker" });
    const waiter = await repo.create({ sourceSession: "alice@rig", destinationSession: "carol@rig", body: "waiter" });
    repo.update({ qitemId: waiter.qitemId, actorSession: "carol@rig", state: "blocked", blockedOn: blocker.qitemId });
    const before = repo.transitionLog.listForQitem(waiter.qitemId).length;
    const original = repo["items"].retargetBlocker.bind(repo["items"]);
    vi.spyOn(repo["items"], "retargetBlocker").mockImplementation((...args) => { original(...args); throw new Error("retarget failed"); });
    await expect(repo.handoff({ qitemId: blocker.qitemId, fromSession: "bob@rig", toSession: "dave@rig", nudge: false })).rejects.toThrow("retarget failed");
    expect(repo.getById(blocker.qitemId)?.state).toBe("pending");
    expect(repo.getById(waiter.qitemId)).toMatchObject({ state: "blocked", blockedOn: blocker.qitemId });
    expect(repo.transitionLog.listForQitem(waiter.qitemId)).toHaveLength(before);
  });

  it("uses injected blocker facts inside the transaction and rolls back a failed read", async () => {
    const blocker = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "blocker" });
    const waiter = await repo.create({ sourceSession: "alice@rig", destinationSession: "carol@rig", body: "waiter" });
    repo.update({ qitemId: waiter.qitemId, actorSession: "carol@rig", state: "blocked", blockedOn: blocker.qitemId });
    const blocked = vi.spyOn(repo["items"], "blockedWaitersOf").mockReturnValue([]);
    await repo.handoff({ qitemId: blocker.qitemId, fromSession: "bob@rig", toSession: "dave@rig", nudge: false });
    expect(blocked).toHaveBeenCalledWith(blocker.qitemId); expect(requirePresent(repo.getById(waiter.qitemId)).state).toBe("blocked");

    const blocker2 = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "blocker2" });
    const waiter2 = await repo.create({ sourceSession: "alice@rig", destinationSession: "carol@rig", body: "waiter2" });
    repo.update({ qitemId: waiter2.qitemId, actorSession: "carol@rig", state: "blocked", blockedOn: blocker2.qitemId });
    blocked.mockRestore();
    const successors = vi.spyOn(repo["items"], "handoffSuccessorIdsOf").mockReturnValue([]);
    await repo.handoff({ qitemId: blocker2.qitemId, fromSession: "bob@rig", toSession: "dave@rig", nudge: false });
    expect(successors).toHaveBeenCalledWith(blocker2.qitemId, "dave@rig"); expect(requirePresent(repo.getById(waiter2.qitemId)).state).toBe("pending");

    const blocker3 = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "blocker3" });
    const failed = vi.spyOn(repo["items"], "blockedWaitersOf").mockImplementation(() => { throw new Error("blocker lookup failed"); });
    await expect(repo.handoff({ qitemId: blocker3.qitemId, fromSession: "bob@rig", toSession: "dave@rig", nudge: false })).rejects.toThrow("blocker lookup failed");
    expect(failed).toHaveBeenCalled(); expect(requirePresent(repo.getById(blocker3.qitemId)).state).toBe("pending");
  });

  it("S26 RED 1: a result returned to the waiting owner VIA THE HANDOFF VERB auto-unparks its attached rows", async () => {
    const blocker = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "blocker A" });
    const parked = await repo.create({ sourceSession: "alice@rig", destinationSession: "carol@rig", body: "work B" });
    repo.update({ qitemId: parked.qitemId, actorSession: "carol@rig", state: "blocked", blockedOn: blocker.qitemId });
    expect(requirePresent(repo.getById(parked.qitemId)).state).toBe("blocked");

    // Close the blocker through the handoff verb (terminal state 'handed-off', clear successor).
    await repo.handoff({ qitemId: blocker.qitemId, fromSession: "bob@rig", toSession: "carol@rig", nudge: false });
    expect(requirePresent(repo.getById(blocker.qitemId)).state).toBe("handed-off");

    // PINNED RED REASON (specimen-1 shape): at base the parked row stays blocked — the
    // handoff family never consults propagate-completion.
    const after = requirePresent(repo.getById(parked.qitemId));
    expect(after.state, "a row blocked on a handed-off blocker must auto-unpark").toBe("pending");
    expect(after.blockedOn, "auto-unpark clears the resolved blocker").toBeNull();

    // Effect-set parity with the update path (identical across entry paths):
    const notes = repo.transitionLog.listForQitem(parked.qitemId).map((t) => t.transitionNote ?? "");
    expect(
      notes.some((n) => n.includes("auto-unparked") && n.includes(blocker.qitemId)),
      "the resume transition names the blocker",
    ).toBe(true);
    const wake = db
      .prepare("SELECT COUNT(*) AS c FROM outbox_entries WHERE tags LIKE ?")
      .get(`%queue:auto-unpark:blocker%`) as { c: number };
    expect(wake.c, "a wake intent is staged for the unparked row").toBeGreaterThan(0);
    expect(
      captured.some(
        (e) =>
          e.type === "queue.updated" &&
          (e as { qitemId?: string }).qitemId === parked.qitemId &&
          (e as { fromState?: string }).fromState === "blocked" &&
          (e as { toState?: string }).toState === "pending",
      ),
      "the blocked->pending event is emitted",
    ).toBe(true);
  });

  // R-2 CONFIRM-OR-REFUTE: this fixture encodes a DERIVED PREDICTION with no live specimen —
  // a 'done' closure via handoffAndComplete rides the same direct-SQL bypass. If this test
  // UNEXPECTEDLY PASSES at base, the prediction is REFUTED: correct the spec's defect
  // statement in place (dated, wrong version kept visible) and keep this test as the
  // regression floor. A base pass is a finding, never something to paper over.
  it("S26 RED 2 (confirm-or-refute): a blocker closed done VIA HANDOFF-AND-COMPLETE auto-unparks its attached rows", async () => {
    const blocker = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "blocker A2" });
    const parked = await repo.create({ sourceSession: "alice@rig", destinationSession: "carol@rig", body: "work B2" });
    repo.update({ qitemId: parked.qitemId, actorSession: "carol@rig", state: "blocked", blockedOn: blocker.qitemId });
    expect(requirePresent(repo.getById(parked.qitemId)).state).toBe("blocked");

    // Close the blocker through handoff-and-complete (terminal state 'done', same bypass family).
    await repo.handoffAndComplete({ qitemId: blocker.qitemId, fromSession: "bob@rig", toSession: "dave@rig", nudge: false });
    expect(requirePresent(repo.getById(blocker.qitemId)).state).toBe("done");

    // PINNED RED REASON (the derived prediction): at base the parked row stays blocked.
    const after = requirePresent(repo.getById(parked.qitemId));
    expect(after.state, "a row blocked on a done-via-handoff-and-complete blocker must auto-unpark").toBe("pending");
    expect(after.blockedOn, "auto-unpark clears the resolved blocker").toBeNull();

    // Effect-set parity, same assertions as RED 1:
    const notes = repo.transitionLog.listForQitem(parked.qitemId).map((t) => t.transitionNote ?? "");
    expect(
      notes.some((n) => n.includes("auto-unparked") && n.includes(blocker.qitemId)),
      "the resume transition names the blocker",
    ).toBe(true);
    expect(
      captured.some(
        (e) =>
          e.type === "queue.updated" &&
          (e as { qitemId?: string }).qitemId === parked.qitemId &&
          (e as { fromState?: string }).fromState === "blocked" &&
          (e as { toState?: string }).toState === "pending",
      ),
      "the blocked->pending event is emitted",
    ).toBe(true);
  });

  // R2 B-1 (HOLD 5496b628) — the third handoff-family path: the LIVE cross-host
  // terminal close (routes/queue.ts invokes closeCrossHostHandoffSource) commits
  // handed-off/done via direct SQL and must actuate through the one propagation
  // site like its two local siblings. Same fixture also pins the ABSORBED-REDRIVE
  // floor: an idempotent repeat (same closureTarget -> absorbed:true) must NOT
  // actuate twice — exactly one auto-unpark transition, ever.
  it("S26 RED 3: a blocker closed via the cross-host terminal close actuates its attached rows, and an absorbed redrive never double-actuates", async () => {
    const blocker = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "blocker A3" });
    const parked = await repo.create({ sourceSession: "alice@rig", destinationSession: "carol@rig", body: "work B3" });
    repo.update({ qitemId: parked.qitemId, actorSession: "carol@rig", state: "blocked", blockedOn: blocker.qitemId });
    expect(requirePresent(repo.getById(parked.qitemId)).state).toBe("blocked");

    // Close the blocker through the cross-host terminal close (terminal state
    // 'handed-off'; host-qualified successor key rides closure_target per BR-1).
    const first = repo.closeCrossHostHandoffSource({
      qitemId: blocker.qitemId,
      fromSession: "bob@rig",
      toSession: "dave@rig",
      closureTarget: "qitem-19990101000000-cafef00d@other-host",
      terminalState: "handed-off",
    });
    expect(first.absorbed).toBe(false);
    expect(requirePresent(repo.getById(blocker.qitemId)).state).toBe("handed-off");

    // PINNED RED REASON (the B-1 class): at base the parked row stays blocked —
    // this path never consults propagate-completion.
    const after = requirePresent(repo.getById(parked.qitemId));
    expect(after.state, "a row blocked on a cross-host-closed blocker must auto-unpark").toBe("pending");
    expect(after.blockedOn, "auto-unpark clears the resolved blocker").toBeNull();

    // Effect-set parity with the other entry paths:
    const unparkNotes = () =>
      repo.transitionLog
        .listForQitem(parked.qitemId)
        .filter((tr) => (tr.transitionNote ?? "").includes("auto-unparked") && (tr.transitionNote ?? "").includes(blocker.qitemId));
    expect(unparkNotes().length, "the resume transition names the blocker, once").toBe(1);
    const wake = db
      .prepare("SELECT COUNT(*) AS c FROM outbox_entries WHERE tags LIKE ?")
      .get(`%queue:auto-unpark:blocker%`) as { c: number };
    expect(wake.c, "a wake intent is staged for the unparked row").toBeGreaterThan(0);
    expect(
      captured.some(
        (e) =>
          e.type === "queue.updated" &&
          (e as { qitemId?: string }).qitemId === parked.qitemId &&
          (e as { fromState?: string }).fromState === "blocked" &&
          (e as { toState?: string }).toState === "pending",
      ),
      "the blocked->pending event is emitted",
    ).toBe(true);

    // ABSORBED-REDRIVE FLOOR: an idempotent repeat with the SAME closure target
    // absorbs and must not actuate again — one auto-unpark transition, ever.
    const redrive = repo.closeCrossHostHandoffSource({
      qitemId: blocker.qitemId,
      fromSession: "bob@rig",
      toSession: "dave@rig",
      closureTarget: "qitem-19990101000000-cafef00d@other-host",
      terminalState: "handed-off",
    });
    expect(redrive.absorbed, "the repeat is absorbed, never re-closed").toBe(true);
    expect(unparkNotes().length, "an absorbed redrive never double-actuates").toBe(1);
    expect(requirePresent(repo.getById(parked.qitemId)).state, "the unparked row is untouched by the redrive").toBe("pending");
  });

  it("recordClosureOverdue with minimal schema (no transitions table) dedups one event per claim across timestamp formats and exact json_extract match", () => {
    const minDb = createDb();
    migrate(minDb, [coreSchema, eventsSchema, queueItemsSchema, outboxEntriesSchema, outboxTargetNodeSchema]);
    const minBus = new EventBus(new SqliteRigEventLog(minDb));
    const minPorts = sqliteQueuePorts(minDb);
    const minRepo = composeQueueRepositoryFromPorts(minDb, minBus, minPorts, { clock: systemClock, monotonicClock: nodeMonotonicClock });
    minRepo.attachOutbox(new OutboxHandler(minDb), fixtureSeatDirectory);

    const events: PersistedEvent[] = [];
    minBus.subscribe((e) => events.push(e));

    // Create item directly in queue_items (without queue_transitions table)
    // with an underscore in the ID to verify exact JSON matching
    const qitemId = "qitem-test_minimal_123";
    // The events below get created_at = datetime('now'). The claim is minutes earlier on the
    // SAME UTC date, so a text comparison ('YYYY-MM-DD HH:MM:SS' >= '...T...Z') fails and only
    // julianday dedups, on any day the test runs. A fixed date would let the text form pass later.
    const realNow = Date.now();
    const utcDayStart = Date.parse(`${new Date(realNow).toISOString().slice(0, 10)}T00:00:00.000Z`);
    const claimTime1 = new Date(Math.max(utcDayStart, realNow - 5 * 60_000)).toISOString();
    const nowIso = new Date(Date.parse(claimTime1) - 60_000).toISOString();
    minDb.prepare(`
      INSERT INTO queue_items (
        qitem_id, ts_created, ts_updated, source_session, destination_session,
        state, priority, body, closure_required_at, claimed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      qitemId, nowIso, nowIso, "alice@rig-a", "bob@rig-b",
      "in-progress", "routine", "test minimal schema dedup", claimTime1, claimTime1,
    );

    // Also insert a decoy event for a similar item (x instead of _) to verify exact qitemId matching
    minDb.prepare("INSERT INTO events (type, payload) VALUES (?, ?)").run(
      "qitem.closure_overdue",
      JSON.stringify({ qitemId: "qitem-testxminimal_123" }),
    );

    // A foreign transitions port is refused at SQLite adapter composition before construction (transitionLog is readonly).
    const overdueAt = new Date(realNow).toISOString();
    const otherDb = createDb();
    try {
      expect(() => { assertSqliteQueuePortsShare(minDb, { ...minPorts, transitions: new SqliteQueueTransitions(otherDb) }); }).toThrow("queuePorts.transitions must share the repository's database connection");
    } finally {
      otherDb.close();
    }

    // First call emits qitem.closure_overdue
    const ev1 = minRepo.recordClosureOverdue(mintQitemId(qitemId), { now: overdueAt });
    expect(ev1).not.toBeNull();
    expect(ev1?.type).toBe("qitem.closure_overdue");
    expect(events.filter((e) => e.type === "qitem.closure_overdue")).toHaveLength(1);

    // Verify events table has created_at in SQLite format YYYY-MM-DD HH:MM:SS
    const eventRow = minDb.prepare("SELECT created_at FROM events WHERE type = 'qitem.closure_overdue' AND payload LIKE ?").get(`%${qitemId}%`) as { created_at: string };
    expect(eventRow.created_at).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);

    // Second call for the same claim: deduplicates (returns null) despite created_at having space instead of T
    const ev2 = minRepo.recordClosureOverdue(mintQitemId(qitemId), { now: overdueAt });
    expect(ev2).toBeNull();
    expect(events.filter((e) => e.type === "qitem.closure_overdue")).toHaveLength(1);

    // Re-claim with a new claim timestamp: new claim allows another event
    const claimTime2 = new Date(Date.now() + 1000).toISOString();
    minDb.prepare("UPDATE queue_items SET claimed_at = ? WHERE qitem_id = ?").run(claimTime2, qitemId);

    const ev3 = minRepo.recordClosureOverdue(mintQitemId(qitemId), { now: new Date(Date.now() + 2000).toISOString() });
    expect(ev3).not.toBeNull();
    expect(ev3?.type).toBe("qitem.closure_overdue");
    expect(events.filter((e) => e.type === "qitem.closure_overdue")).toHaveLength(2);

    minDb.close();
  });
});
