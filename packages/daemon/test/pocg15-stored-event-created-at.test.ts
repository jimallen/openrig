import { instantOf } from "../src/domain/time-values.js";
import { systemClock } from "../src/adapters/system-clock.js";
// workspaces-pocg.15: StoredEvent.createdAt as StoredTime (minted via storedTimeOf at SqliteRigEventLog).
// Compile-time type pins (no suppression comments) plus adapter round-trip and domain reader pins.
import { afterEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { sqlitePostRestartLookup } from "../src/adapters/sqlite-post-restart-lookup.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { EventBus } from "../src/domain/event-bus.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { wirePostRestartPrompt } from "../src/domain/post-restart-wiring.js";
import { deriveRestoreAttemptReceipt } from "../src/domain/restore-attempt-receipt.js";
import type { RestoreResult } from "../src/domain/restore-result.js";
import type { StoredEvent } from "../src/domain/rig-event-log.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SeatLifecycleService } from "../src/domain/seat-lifecycle-service.js";
import {
  CodexInPlaceRestart,
  type InPlaceRestartDeps,
  type InPlaceRestartIo,
  type InPlaceRestartStore,
  type InPlaceRestartTarget,
} from "../src/domain/seat-restart-in-place.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { timeTextOf, type StoredTime } from "../src/domain/time-values.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { seatPersistence, testLifecycleDeps } from "./helpers/seat-persistence.js";
import { testSeatStartupPorts } from "./helpers/seat-startup-ports.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { must } from "./helpers/must.js";

// Compile-time type pins: bare `string` must NOT be assignable to StoredEvent["createdAt"],
// and StoredEvent["createdAt"] must be exactly StoredTime.
type StoredEventCreatedAtRejectsBareString =
  string extends StoredEvent["createdAt"] ? never : true;
type StoredEventCreatedAtIsStoredTime =
  StoredEvent["createdAt"] extends StoredTime
    ? (StoredTime extends StoredEvent["createdAt"] ? true : never)
    : never;

const TYPE_PINS: readonly [
  StoredEventCreatedAtRejectsBareString,
  StoredEventCreatedAtIsStoredTime,
] = [true, true];

const dbs: Database.Database[] = [];
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
});

function openDb(): Database.Database {
  const db = createDb();
  migrate(db, ALL_MIGRATIONS);
  dbs.push(db);
  return db;
}

describe("workspaces-pocg.15: StoredEvent.createdAt as StoredTime", () => {
  it("compile-time type pins hold", () => {
    expect(TYPE_PINS).toEqual([true, true]);
  });

  it("SqliteRigEventLog mints StoredTime via storedTimeOf for SQLite UTC, canonical ISO, ISO-without-ms, and damaged text across read methods", () => {
    const db = openDb();
    const log = new SqliteRigEventLog(db);
    const rig = mintRigId("rig-1");
    const node = mintNodeId("node-1");

    const insert = (type: string, payload: string, createdAt: string) =>
      db.prepare("INSERT INTO events (rig_id, node_id, type, payload, created_at) VALUES (?, ?, ?, ?, ?)")
        .run(rig, node, type, payload, createdAt);

    insert("restore.started", JSON.stringify({ type: "restore.started", rigId: rig }), "2026-05-04 11:00:00");
    insert("restore.completed", JSON.stringify({ type: "restore.completed", rigId: rig }), "2026-05-04T11:05:00.000Z");
    insert("restore.outcome_reconciled", JSON.stringify({ attemptId: 1, nodeId: node, from: "failed", to: "operator_recovered", evidence: {} }), "2026-05-04T11:06:00Z");
    insert("node.startup_ready", JSON.stringify({ type: "node.startup_ready", rigId: rig, nodeId: node }), "not-a-timestamp");

    const all = log.eventsAfter(0);
    expect(all.map((r) => r.createdAt)).toEqual([
      { at: "2026-05-04T11:00:00.000Z", text: "2026-05-04 11:00:00" },
      { at: "2026-05-04T11:05:00.000Z", text: "2026-05-04T11:05:00.000Z" },
      { at: "2026-05-04T11:06:00.000Z", text: "2026-05-04T11:06:00Z" },
      { at: null, text: "not-a-timestamp" },
    ]);
    expect(log.eventsForRigAfter(rig, 0).map((r) => r.createdAt)).toEqual(all.map((r) => r.createdAt));
    expect(log.restoreStartedEvent(1)?.createdAt).toEqual({ at: "2026-05-04T11:00:00.000Z", text: "2026-05-04 11:00:00" });
    expect(log.firstRestoreCompletedBetween(rig, 1, undefined)?.createdAt).toEqual({ at: "2026-05-04T11:05:00.000Z", text: "2026-05-04T11:05:00.000Z" });
    expect(log.latestRestoreCompletedAfter(rig, 1)?.createdAt).toEqual({ at: "2026-05-04T11:05:00.000Z", text: "2026-05-04T11:05:00.000Z" });
    expect(log.restoreReconciliationsOfAttempt(rig, 1)[0]?.createdAt).toEqual({ at: "2026-05-04T11:06:00.000Z", text: "2026-05-04T11:06:00Z" });
    expect(log.latestNodeReconciliationOfAttempt(rig, node, 1)?.createdAt).toEqual({ at: "2026-05-04T11:06:00.000Z", text: "2026-05-04T11:06:00Z" });
    expect(log.nodeEventsNewestFirst(node, ["node.startup_ready"], 1)[0]?.createdAt).toEqual({ at: null, text: "not-a-timestamp" });
    expect(log.rigEventsNewestFirst(rig, ["node.startup_ready"], 1)[0]?.createdAt).toEqual({ at: null, text: "not-a-timestamp" });
    expect(log.eventsNewestFirst(["node.startup_ready"], 1)[0]?.createdAt).toEqual({ at: null, text: "not-a-timestamp" });
    expect(log.eventsOfTypesByNode(["node.startup_ready"])[0]?.createdAt).toEqual({ at: null, text: "not-a-timestamp" });
  });

  it("EventBus.replayAll and deriveRestoreAttemptReceipt preserve verbatim stored createdAt text for both valid and damaged rows", () => {
    const db = openDb();
    const log = new SqliteRigEventLog(db);
    const bus = new EventBus(log);
    const rig = mintRigId("rig-1");
    const node = mintNodeId("node-1");
    const logical = mintLogicalId("dev.impl");

    db.prepare("INSERT INTO events (rig_id, node_id, type, payload, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(rig, null, "restore.started", JSON.stringify({ type: "restore.started", rigId: rig, intendedRoster: [{ nodeId: node, logicalId: logical }] }), "2026-05-04 11:00:00");
    const result: RestoreResult = {
      snapshotId: "snap-1",
      preRestoreSnapshotId: null,
      rigResult: "partially_restored",
      warnings: [],
      nodes: [{ nodeId: node, logicalId: logical, status: "failed", error: "boom" }],
    };
    db.prepare("INSERT INTO events (rig_id, node_id, type, payload, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(rig, null, "restore.completed", JSON.stringify({ type: "restore.completed", rigId: rig, snapshotId: "snap-1", result }), "not-a-timestamp");
    db.prepare("INSERT INTO events (rig_id, node_id, type, payload, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(rig, node, "restore.outcome_reconciled", JSON.stringify({ type: "restore.outcome_reconciled", rigId: rig, attemptId: 1, nodeId: node, from: "failed", to: "operator_recovered", evidence: {} }), "2026-05-04 11:02:00");

    expect(bus.replayAll(0).map((e) => e.createdAt)).toEqual([
      "2026-05-04 11:00:00",
      "not-a-timestamp",
      "2026-05-04 11:02:00",
    ]);

    const receipt = deriveRestoreAttemptReceipt(log, rig, 1);
    expect(receipt.ok).toBe(true);
    if (receipt.ok) {
      expect(receipt.reconciliations[0]?.createdAt).toBe("2026-05-04 11:02:00");
    }
  });

  it("wirePostRestartPrompt rederiveFromLog decides window from StoredTime.at and handles damaged created_at without throwing", async () => {
    const db = openDb();
    const eventBus = new EventBus(new SqliteRigEventLog(db));
    const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    const registry = new SessionRegistry(new SqliteSessionRecords(db));
    const outbox = new OutboxHandler(db);
    const rig = rigRepo.createRig("wired-rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"));
    const session = registry.registerSession(node.id, mintSessionName("dev-impl@wired-rig"));
    forceSessionStatus(registry, session.id, "running");
    db.prepare("UPDATE sessions SET created_at = ? WHERE id = ?").run("2026-05-04 10:00:00", session.id);

    const result: RestoreResult = {
      snapshotId: "snap-1",
      preRestoreSnapshotId: null,
      rigResult: "fully_restored",
      warnings: [],
      nodes: [{ nodeId: node.id, logicalId: mintLogicalId("dev.impl"), status: "resumed" }],
    };
    const payload = JSON.stringify({ type: "restore.completed", rigId: rig.id, snapshotId: "snap-1", result });
    // Seq 1: inside 30-min window (SQLite UTC) -> sent via ungated loop
    db.prepare("INSERT INTO events (rig_id, node_id, type, payload, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(rig.id, null, "restore.completed", payload, "2026-05-04 10:55:00");
    // Seq 2: outside 30-min window -> skipped (pumpOnly=true, no handOff)
    db.prepare("INSERT INTO events (rig_id, node_id, type, payload, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(rig.id, null, "restore.completed", payload, "2026-05-04 10:00:00");
    // Seq 3: damaged created_at -> pumpOnly=true, never throws
    db.prepare("INSERT INTO events (rig_id, node_id, type, payload, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(rig.id, null, "restore.completed", payload, "not-a-timestamp");

    const sent: { deliveryId: string; text: string }[] = [];
    const wiring = wirePostRestartPrompt({
      lookup: sqlitePostRestartLookup(db),
      eventBus,
      outbox,
      readSwitch: () => true,
      send: (_session, text, o) => {
        sent.push({ deliveryId: o.deliveryId, text });
        return Promise.resolve({ ok: true, verified: true });
      },
      log: () => { return; },
      timing: {
        clock: { now: () => instantOf(new Date("2026-05-04T11:00:00.000Z")) },
        sleep: () => Promise.resolve(),
        firstDelayMs: 0,
        retryEveryMs: 60_000,
        windowMs: 30 * 60_000,
      },
    });

    await wiring.rederiveFromLog();
    expect(sent).toHaveLength(1);
    expect(must(sent[0]).deliveryId).toMatch(/^post-restart-1-/);
  });

  it("CodexInPlaceRestart restartHistory decides from StoredTime.at (SQLite UTC, canonical ISO, and fail-safe on damaged created_at)", async () => {
    const db = openDb();
    const log = new SqliteRigEventLog(db);
    const eventBus = new EventBus(log);
    const rig = mintRigId("rig-1");
    const node = mintNodeId("node-1");
    const tmux = stubOf<TmuxAdapter>({ listPanes: () => Promise.resolve([]) });
    const sessionRecords = new SqliteSessionRecords(db);
    const registry = new SessionRegistry(sessionRecords);
    const seatWriter = new SqliteSeatWriter(db, registry);
    const store = stubOf<InPlaceRestartStore>({});
    const baseIo = stubOf<InPlaceRestartIo>({});
    const codex = stubOf<InPlaceRestartDeps["codex"]>({});

    const makeRestart = (daemonStartedAt: Date) =>
      new CodexInPlaceRestart({ clock: systemClock,
        host: fixedHostEnvironment(),
        store,
        baseIo,
        sessionRecords,
        seatWriter,
        eventBus,
        tmux,
        codex,
        daemonStartedAt,
      });

    const target: InPlaceRestartTarget = {
      sessionId: "sess-1",
      sessionName: mintSessionName("dev@r"),
      seat: {
        rigId: rig,
        rigName: "r",
        nodeId: node,
        logicalId: mintLogicalId("dev"),
      },
      saved: { model: null, effort: null, codexConfigProfile: null },
      binding: {
        id: "bind-1",
        nodeId: node,
        tmuxSession: mintSessionName("dev@r"),
        tmuxWindow: "0",
        tmuxPane: "%1",
        cwd: "/tmp",
        terminalAddress: null,
        updatedAt: timeTextOf("2026-05-04 10:00:00"),
      },
    };

    const insertStarted = (createdAt: string) =>
      db.prepare("INSERT INTO events (rig_id, node_id, type, payload, created_at) VALUES (?, ?, ?, ?, ?)")
        .run(rig, node, "seat.restart_in_place_started", JSON.stringify({ oldPid: 42, pane: "%1" }), createdAt);

    // 1. SQLite UTC after daemon start -> refused as restart_in_progress with canonical ISO timestamp
    insertStarted("2026-05-04 11:05:00");
    const inFlight = await makeRestart(new Date("2026-05-04T11:00:00.000Z")).plan(target);
    expect(inFlight.ok).toBe(false);
    if (!inFlight.ok) {
      expect(inFlight.code).toBe("restart_in_progress");
      expect(inFlight.message).toContain("2026-05-04T11:05:00.000Z");
    }

    // 2. Canonical ISO before daemon start -> stale (not refused as restart_in_progress; proceeds to pane_unverified, no RangeError)
    insertStarted("2026-05-04T10:00:00.000Z");
    const staleIso = await makeRestart(new Date("2026-05-04T11:00:00.000Z")).plan(target);
    expect(staleIso.ok).toBe(false);
    if (!staleIso.ok) {
      expect(staleIso.code).toBe("pane_unverified");
    }

    // 3. Damaged created_at -> fail-safe refusal as restart_in_progress naming raw stored text (no RangeError)
    insertStarted("not-a-timestamp");
    const damaged = await makeRestart(new Date("2026-05-04T11:00:00.000Z")).plan(target);
    expect(damaged.ok).toBe(false);
    if (!damaged.ok) {
      expect(damaged.code).toBe("restart_in_progress");
      expect(damaged.message).toContain("not-a-timestamp");
    }
  });

  it("SeatLifecycleService.effortReport preserves verbatim StoredEvent.createdAt.text on requested.at", async () => {
    const db = openDb();
    const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    const sessionRecords = new SqliteSessionRecords(db);
    const sessionRegistry = new SessionRegistry(sessionRecords);
    const eventBus = new EventBus(new SqliteRigEventLog(db));
    const tmux = stubOf<TmuxAdapter>({ getPanePid: () => Promise.resolve(null) });
    const service = new SeatLifecycleService(testLifecycleDeps({
      ...seatPersistence(db),
      ...testSeatStartupPorts(db),
      seatWriter: new SqliteSeatWriter(db, sessionRegistry),
      host: fixedHostEnvironment(),
      inventory: inventoryOver(db),
      rigRepo,
      sessionRecords,
      eventBus,
      tmuxAdapter: tmux,
    }));

    const rig = rigRepo.createRig("eff");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev.codex"), { runtime: "codex", cwd: "/w" });
    db.prepare("INSERT INTO events (rig_id, node_id, type, payload, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(rig.id, node.id, "node.effort_changed", JSON.stringify({ to: "high", reason: "audit", operator: "op" }), "2026-05-04 11:02:00");

    const report = await service.effortReport("dev-codex@eff");
    expect(report.ok).toBe(true);
    if (report.ok) {
      expect(report.requested).toEqual({ value: "high", at: "2026-05-04 11:02:00", reason: "audit", operator: "op" });
    }
  });
});
