import { SqliteRehydrateSnapshotFacts } from "../src/adapters/sqlite-rehydrate-snapshot-facts.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { SqlitePodRepository } from "../src/adapters/sqlite-pod-repository.js";
import { SqliteContinuityStates } from "../src/adapters/sqlite-continuity-states.js";
import { SqliteSeatRehydrateCapture } from "../src/adapters/sqlite-seat-rehydrate-capture.js";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type Database from "better-sqlite3";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import type { SnapshotRepository } from "../src/domain/snapshot-repository.js";
import type { CheckpointStore } from "../src/domain/checkpoint-store.js";
import { SqliteSnapshotCapture as SnapshotCapture } from "../src/adapters/sqlite-snapshot-capture.js";
import type { PersistedEvent } from "../src/domain/rig-event-types.js";
import { createFullTestDb } from "./helpers/test-app.js";
import { matchesSnapshotOccupants } from "../src/domain/rehydrate-eligibility.js";
import { buildRestorePlanPreview, previewSessionRows } from "../src/domain/restore-plan-preview.js";
import { readFreshOccupantRelations } from "../src/domain/fresh-occupant-relation.js";
import { deriveRehydrateOccupantsByNode } from "../src/domain/active-occupant.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { SqliteCheckpointStore } from "../src/adapters/sqlite-checkpoint-store.js";
import { SqliteSnapshotRepository } from "../src/adapters/sqlite-snapshot-repository.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { updateResumeToken } from "./helpers/update-resume-token.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { must } from "./helpers/must.js";
import { usableSnapshotData } from "./helpers/usable-snapshot.js";
function setupDb(): Database.Database {
  return createFullTestDb();
}

describe("SnapshotCapture", () => {
  let db: Database.Database;
  let rigRepo: RigRepository;
  let sessionRegistry: SessionRegistry;
  let eventBus: EventBus;
  let snapshotRepo: SnapshotRepository;
  let checkpointStore: CheckpointStore;
  let capture: SnapshotCapture;

  beforeEach(() => {
    db = setupDb();
    rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
    eventBus = new EventBus(new SqliteRigEventLog(db));
    snapshotRepo = new SqliteSnapshotRepository(db);
    checkpointStore = new SqliteCheckpointStore(db);
    capture = new SnapshotCapture({ db, podRepo: new SqlitePodRepository(db), composedRigRepo: composeRigRepository(db), sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, snapshotRepo, checkpointStore, continuityStates: new SqliteContinuityStates(db) });
  });

  afterEach(() => {
    db.close();
  });

  function seedRig() {
    const rig = rigRepo.createRig("r01");
    const n1 = rigRepo.addNode(rig.id, mintLogicalId("orchestrator"), { role: "orchestrator", runtime: "claude-code" });
    const n2 = rigRepo.addNode(rig.id, mintLogicalId("worker"), { role: "worker", runtime: "codex" });
    rigRepo.addEdge(rig.id, n1.id, n2.id, "delegates_to");
    seedSeatBinding(sessionRegistry, n1.id, { tmuxSession: "r99-demo1-lead" });
    return { rig, n1, n2 };
  }

  it("reads deliberate stop facts from the registry's guarded port for lost-occupant snapshots", () => {
    const { rig, n1 } = seedRig();
    const row = sessionRegistry.registerSession(n1.id, mintSessionName("r99-demo1-lead"));
    forceSessionStatus(sessionRegistry, row.id, "exited");
    const readStops = vi.spyOn(sessionRegistry.sessionRecords, "deliberatelyStoppedIdsOfRig").mockReturnValue(new Set([row.id]));
    try {
      capture.captureSnapshot(rig.id, "manual");
      expect(readStops).not.toHaveBeenCalled();
      const snap = capture.captureSnapshot(rig.id, "auto-rehydrate");
      expect(readStops).toHaveBeenCalledOnce();
      expect(readStops).toHaveBeenCalledWith(rig.id);
      expect(snap.data.activeOccupantsByNode?.[n1.id]).toEqual({ kind: "absent" });
    } finally { readStops.mockRestore(); }
  });

  it("serializes the original session row after using the deliberate-stop mark for occupant derivation", () => {
    const { rig, n1 } = seedRig();
    const row = sessionRegistry.registerSession(n1.id, mintSessionName("r99-demo1-lead"));
    sessionRegistry.markIntentionallyStopped(row.id);
    const expectedRows = new SqliteSessionRecords(db).sessionsOfRig(rig.id);
    expect(expectedRows).toHaveLength(1);
    expect(sessionRegistry.sessionRecords.deliberatelyStoppedIdsOfRig(rig.id)).toEqual(new Set([row.id]));
    const snap = capture.captureSnapshot(rig.id, "auto-rehydrate");
    expect(snap.data.sessions).toEqual(expectedRows);
    expect(snap.data.activeOccupantsByNode?.[n1.id]).toEqual({ kind: "absent" });
  });

  it("previews captured sessions without reading live session records", () => {
    const { rig, n1 } = seedRig();
    const captured = sessionRegistry.registerSession(n1.id, mintSessionName("r99-demo1-lead"));
    const snap = capture.captureSnapshot(rig.id, "manual");
    sessionRegistry.registerSession(n1.id, mintSessionName("r99-demo1-later"));
    const neverRead = { previewSessionsOfNodes: () => { throw new Error("snapshot preview read live records"); } };
    const rows = previewSessionRows(neverRead, must(rigRepo.getRig(rig.id)), snap);
    expect(rows.map((row) => row.id)).toEqual([captured.id]);
  });

  it("does not collapse a dangling current effect into a never-occupied seat", () => {
    expect(deriveRehydrateOccupantsByNode([], [mintNodeId("n1")], { n1: "missing-session" })["n1"]).toEqual({ kind: "ambiguous", candidateIds: [] });
  });

  it("uses the current fresh effect consistently in reboot capture, live preview and snapshot matching", () => {
    const { rig, n1 } = seedRig();
    const old = sessionRegistry.registerSession(n1.id, mintSessionName("r99-demo1-lead"));
    const successor = sessionRegistry.registerSession(n1.id, mintSessionName("r99-demo1-lead"), "fresh");
    sessionRegistry.markDetached(old.id);
    sessionRegistry.markDetached(successor.id);
    updateResumeToken(sessionRegistry, successor.id, "claude_id", "native-successor", "hook");
    const generation = must(sessionRegistry.currentOccupantTenure(n1.id)).generationUuid;
    const event = { nodeId: n1.id, sessionId: successor.id, newGeneration: generation };
    db.prepare("INSERT INTO events (rig_id, type, payload) VALUES (?, 'seat.fresh_launched', ?)").run(rig.id, JSON.stringify(event));
    const current = must(rigRepo.getRig(rig.id));
    const snapshot = capture.captureSnapshot(rig.id, "auto-rehydrate");
    expect(snapshot.data.activeOccupantsByNode?.[n1.id]).toEqual({ kind: "resolved", sessionId: successor.id });
    expect(matchesSnapshotOccupants(new SqliteRehydrateSnapshotFacts(db), new SqliteRigEventLog(db), current, snapshot, new SqliteSessionRecords(db))).toBe(true);
    const preview = buildRestorePlanPreview(current, null, previewSessionRows(new SqliteSessionRecords(db), current, null), undefined, Date.now(), readFreshOccupantRelations(new SqliteSessionRecords(db), new SqliteRigEventLog(db), rig.id));
    expect(preview.nodes.find((node) => node.logicalId === n1.logicalId)).toMatchObject({ occupantSessionId: successor.id, intendedAction: "resume-original" });
    // Conflicting effects under the same generation cannot select either history.
    db.prepare("INSERT INTO events (rig_id, type, payload) VALUES (?, 'seat.fresh_launched', ?)").run(rig.id, JSON.stringify({ ...event, sessionId: old.id }));
    expect(matchesSnapshotOccupants(new SqliteRehydrateSnapshotFacts(db), new SqliteRigEventLog(db), current, snapshot, new SqliteSessionRecords(db))).toBe(false);
    expect(capture.captureSnapshot(rig.id, "auto-rehydrate").data.activeOccupantsByNode?.[n1.id]?.kind).toBe("ambiguous");
  });

  it.each(["matching", "older session", "changed token", "changed type", "superseded", "dangling", "conflicting"])("checks a stopped fresh occupant against its pre-down snapshot: %s", (state) => {
    const { rig, n1 } = seedRig();
    const old = sessionRegistry.registerSession(n1.id, mintSessionName("r99-demo1-lead"));
    forceSessionStatus(sessionRegistry, old.id, "running");
    const oldSnapshot = capture.captureSnapshot(rig.id, "manual");
    forceSessionStatus(sessionRegistry, old.id, "exited");
    const successor = sessionRegistry.registerSession(n1.id, mintSessionName("r99-demo1-lead"), "fresh");
    forceSessionStatus(sessionRegistry, successor.id, "running");
    updateResumeToken(sessionRegistry, successor.id, "claude_id", "native-successor", "hook");
    const event = { nodeId: n1.id, sessionId: successor.id, newGeneration: must(sessionRegistry.currentOccupantTenure(n1.id)).generationUuid };
    db.prepare("INSERT INTO events (rig_id, type, payload) VALUES (?, 'seat.fresh_launched', ?)").run(rig.id, JSON.stringify(event));
    const snapshot = capture.captureSnapshot(rig.id, "auto-pre-down");
    forceSessionStatus(sessionRegistry, successor.id, state === "superseded" ? "superseded" : "exited");

    if (state === "changed token") updateResumeToken(sessionRegistry, successor.id, "claude_id", "different-native", "hook");
    if (state === "changed type") db.prepare("UPDATE sessions SET resume_type = 'claude_name' WHERE id = ?").run(successor.id);
    if (state === "dangling") db.prepare("UPDATE events SET payload = ? WHERE type = 'seat.fresh_launched'").run(JSON.stringify({ ...event, sessionId: "missing" }));
    if (state === "conflicting") db.prepare("INSERT INTO events (rig_id, type, payload) VALUES (?, 'seat.fresh_launched', ?)").run(rig.id, JSON.stringify({ ...event, sessionId: old.id }));

    expect(matchesSnapshotOccupants(new SqliteRehydrateSnapshotFacts(db), new SqliteRigEventLog(db), must(rigRepo.getRig(rig.id)), state === "older session" ? oldSnapshot : snapshot, new SqliteSessionRecords(db))).toBe(state === "matching");
  });

  it("does not let exited history make a legacy detached occupant ambiguous", () => {
    const { rig, n1 } = seedRig();
    const old = sessionRegistry.registerSession(n1.id, mintSessionName("r99-demo1-lead"));
    forceSessionStatus(sessionRegistry, old.id, "exited");
    const current = sessionRegistry.registerSession(n1.id, mintSessionName("r99-demo1-lead"));
    sessionRegistry.markDetached(current.id);
    const snapshot = capture.captureSnapshot(rig.id, "auto-rehydrate");

    expect(matchesSnapshotOccupants(new SqliteRehydrateSnapshotFacts(db), new SqliteRigEventLog(db), must(rigRepo.getRig(rig.id)), snapshot, new SqliteSessionRecords(db))).toBe(true);
  });

  it("stores rig, edge and binding time text verbatim in snapshot JSON", () => {
    const { rig, n1 } = seedRig();
    db.prepare("UPDATE rigs SET created_at = ?, updated_at = ? WHERE id = ?").run("2026-01-02 03:04:05", "bad rig time", rig.id);
    db.prepare("UPDATE edges SET created_at = ? WHERE rig_id = ?").run("edge time as stored", rig.id);
    db.prepare("UPDATE bindings SET updated_at = ? WHERE node_id = ?").run("binding time as stored", n1.id);
    const snap = capture.captureSnapshot(rig.id, "manual");
    const row = db.prepare("SELECT data FROM snapshots WHERE id = ?").get(snap.id) as { data: string };
    const data = JSON.parse(row.data) as { rig: { createdAt: string; updatedAt: string }; edges: { createdAt: string }[]; nodes: { id: string; binding: { updatedAt: string } | null }[] };
    for (const fragment of ['"createdAt":"2026-01-02 03:04:05"', '"updatedAt":"bad rig time"', '"createdAt":"edge time as stored"', '"updatedAt":"binding time as stored"']) {
      expect(row.data).toContain(fragment);
    }
    expect(data.rig.createdAt).toBe("2026-01-02 03:04:05");
    expect(data.rig.updatedAt).toBe("bad rig time");
    expect(data.edges).toHaveLength(1);
    expect(must(data.edges[0]).createdAt).toBe("edge time as stored");
    expect(must(must(data.nodes.find((node) => node.id === n1.id)).binding).updatedAt).toBe("binding time as stored");
  });

  it("assembles correct SnapshotData (rig + nodes + edges + bindings)", () => {
    const { rig } = seedRig();

    const snap = capture.captureSnapshot(rig.id, "manual");

    expect(snap.data.rig.name).toBe("r01");
    expect(snap.data.nodes).toHaveLength(2);
    expect(snap.data.edges).toHaveLength(1);
    expect(must(snap.data.edges[0]).kind).toBe("delegates_to");
    // n1 has binding
    const orchNode = snap.data.nodes.find((n) => n.logicalId === "orchestrator");
    expect(must(orchNode).binding).not.toBeNull();
    expect(must(must(orchNode).binding).tmuxSession).toBe("r99-demo1-lead");
  });

  it("includes sessions with resume metadata", () => {
    const { rig, n1 } = seedRig();
    const session = sessionRegistry.registerSession(n1.id, mintSessionName("r99-demo1-lead"));
    db.prepare(
      "UPDATE sessions SET resume_type = ?, resume_token = ?, restore_policy = ? WHERE id = ?"
    ).run("claude_name", "my-token", "resume_if_possible", session.id);

    const snap = capture.captureSnapshot(rig.id, "manual");

    expect(snap.data.sessions).toHaveLength(1);
    expect(must(snap.data.sessions[0]).resumeType).toBe("claude_name");
    expect(must(snap.data.sessions[0]).resumeToken).toBe("my-token");
    expect(must(snap.data.sessions[0]).restorePolicy).toBe("resume_if_possible");
  });

  it("persists a versioned intended roster and explicit three-state occupant truth", () => {
    const { rig, n1, n2 } = seedRig();
    const resolved = sessionRegistry.registerSession(n1.id, mintSessionName("r99-demo1-lead"));
    forceSessionStatus(sessionRegistry, resolved.id, "running");
    const ambiguousA = sessionRegistry.registerSession(n2.id, mintSessionName("r99-worker-a"));
    const ambiguousB = sessionRegistry.registerSession(n2.id, mintSessionName("r99-worker-b"));
    forceSessionStatus(sessionRegistry, ambiguousA.id, "running");
    forceSessionStatus(sessionRegistry, ambiguousB.id, "running");

    const snap = capture.captureSnapshot(rig.id, "manual", { intendedNodeIds: [n1.id, n2.id] });

    expect(snap.data.topologyRoster).toEqual({
      version: 1,
      source: "operator_explicit",
      intendedNodeIds: [n1.id, n2.id],
    });
    expect(snap.data.activeOccupantsByNode?.[n1.id]).toEqual({ kind: "resolved", sessionId: resolved.id });
    expect(snap.data.activeOccupantsByNode?.[n2.id]).toEqual({
      kind: "ambiguous",
      candidateIds: [ambiguousA.id, ambiguousB.id],
    });
  });

  it("captures the newest of multiple materialized topology rosters", () => {
    const { rig, n1, n2 } = seedRig();
    eventBus.emit({ type: "topology.roster_recorded", rigId: rig.id, intendedNodeIds: [n1.id], source: "materialized_topology" });
    eventBus.emit({ type: "topology.roster_recorded", rigId: rig.id, intendedNodeIds: [n2.id], source: "materialized_topology" });
    expect(capture.captureSnapshot(rig.id, "manual").data.topologyRoster?.intendedNodeIds).toEqual([n2.id]);
  });

  it("uses the latest durable materialized topology roster instead of all historical nodes", () => {
    const { rig, n1, n2 } = seedRig();
    eventBus.emit({
      type: "topology.roster_recorded",
      rigId: rig.id,
      intendedNodeIds: [n1.id],
      source: "materialized_topology",
    });

    const snap = capture.captureSnapshot(rig.id, "manual");

    expect(snap.data.nodes.map((node) => node.id)).toContain(n2.id);
    expect(snap.data.topologyRoster).toEqual({
      version: 1,
      source: "materialized_topology",
      intendedNodeIds: [n1.id],
    });
  });

  it("refuses snapshot capture when the latest authoritative roster event is malformed", () => {
    const { rig } = seedRig();
    db.prepare("INSERT INTO events (rig_id, type, payload) VALUES (?, ?, ?)")
      .run(rig.id, "topology.roster_recorded", JSON.stringify({ intendedNodeIds: "not-an-array" }));

    expect(() => capture.captureSnapshot(rig.id, "manual")).toThrow(/malformed authoritative topology roster/);
    expect(snapshotRepo.listSnapshots(rig.id)).toHaveLength(0);
  });

  it("includes checkpoints as map (latest per node)", () => {
    const { rig, n1 } = seedRig();
    checkpointStore.createCheckpoint(n1.id, { summary: "old checkpoint", keyArtifacts: [] });
    checkpointStore.createCheckpoint(n1.id, { summary: "latest checkpoint", keyArtifacts: ["file.ts"] });

    const snap = capture.captureSnapshot(rig.id, "manual");

    expect(snap.data.checkpoints[n1.id]).not.toBeNull();
    expect(must(snap.data.checkpoints[n1.id]).summary).toBe("latest checkpoint");
  });

  it("node with no checkpoint -> null in checkpoints map", () => {
    const { rig, n1, n2 } = seedRig();
    checkpointStore.createCheckpoint(n1.id, { summary: "has checkpoint", keyArtifacts: [] });
    // n2 has no checkpoint

    const snap = capture.captureSnapshot(rig.id, "manual");

    expect(snap.data.checkpoints[n1.id]).not.toBeNull();
    expect(snap.data.checkpoints[n2.id]).toBeNull();
  });

  it("persists via SnapshotRepository (retrievable by id)", () => {
    const { rig } = seedRig();

    const snap = capture.captureSnapshot(rig.id, "manual");

    const fetched = snapshotRepo.getSnapshot(snap.id);
    expect(fetched).not.toBeNull();
    expect(must(fetched).id).toBe(snap.id);
    expect(usableSnapshotData(fetched).rig.name).toBe("r01");
  });

  // workspaces-pocg.15.2: continuity times are SQLite's own datetime text and hand-written ISO without milliseconds; a new snapshot
  // stores them as that exact text, so the persisted bytes stay what they were (a time value object would serialize as {"at":...}).
  it("stores each continuity time in the snapshot as the text the continuity row holds (workspaces-pocg.15.2)", () => {
    const { rig, n1, n2 } = seedRig();
    db.prepare("INSERT INTO pods (id, rig_id, namespace, label) VALUES ('pod-c', ?, 'dev', 'Dev')").run(rig.id);
    const row = db.prepare("INSERT INTO continuity_state (pod_id, node_id, status, artifacts_json, last_sync_at, updated_at) VALUES ('pod-c', ?, ?, ?, ?, ?)");
    row.run(n1.id, "degraded", '{"stale":true}', "2026-08-07 09:00:00", "2026-08-07T09:00:30Z");
    row.run(n2.id, "healthy", null, null, "2026-08-07 09:01:00");

    const snap = capture.captureSnapshot(rig.id, "manual");

    const stored = (db.prepare("SELECT data FROM snapshots WHERE id = ?").get(snap.id) as { data: string }).data;
    const continuity = (JSON.parse(stored) as { continuityStates: unknown[] }).continuityStates;
    expect(continuity).toHaveLength(2);
    expect(continuity).toEqual(expect.arrayContaining([
      { podId: "pod-c", nodeId: n1.id, status: "degraded", artifactsJson: '{"stale":true}', lastSyncAt: "2026-08-07 09:00:00", updatedAt: "2026-08-07T09:00:30Z" },
      { podId: "pod-c", nodeId: n2.id, status: "healthy", artifactsJson: null, lastSyncAt: null, updatedAt: "2026-08-07 09:01:00" },
    ]));
    expect(stored).toContain('"lastSyncAt":"2026-08-07 09:00:00","updatedAt":"2026-08-07T09:00:30Z"');
    expect(stored).not.toContain('{"at"');
  });

  it("captures only continuity rows belonging to the target rig's pods when another rig also has continuity rows (workspaces-39r49 L147)", () => {
    const { rig: rig1, n1 } = seedRig();
    const rig2 = rigRepo.createRig("r02");
    const otherNode = rigRepo.addNode(rig2.id, mintLogicalId("other-worker"), { role: "worker", runtime: "codex" });

    db.prepare("INSERT INTO pods (id, rig_id, namespace, label) VALUES ('pod-r1', ?, 'dev', 'Dev R1')").run(rig1.id);
    db.prepare("INSERT INTO pods (id, rig_id, namespace, label) VALUES ('pod-r2', ?, 'dev', 'Dev R2')").run(rig2.id);
    const ins = db.prepare("INSERT INTO continuity_state (pod_id, node_id, status, artifacts_json, last_sync_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)");
    ins.run("pod-r1", n1.id, "healthy", null, "2026-08-07 09:00:00", "2026-08-07T09:00:30Z");
    ins.run("pod-r2", otherNode.id, "degraded", '{"other":true}', "2026-08-07 09:05:00", "2026-08-07T09:05:30Z");

    const snap = capture.captureSnapshot(rig1.id, "manual");
    expect(snap.data.continuityStates).toEqual([
      { podId: "pod-r1", nodeId: n1.id, status: "healthy", artifactsJson: null, lastSyncAt: "2026-08-07 09:00:00", updatedAt: "2026-08-07T09:00:30Z" },
    ]);
  });

  it("copies every saved startup-context field and records missing context as null", () => {
    const { rig, n1, n2 } = seedRig();
    const projections = [{ target: "guide", source: "source-a" }];
    const files = [{ path: "guide.md", content: "keep this" }];
    const actions = [{ type: "launch", value: "hello" }];
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)")
      .run(n1.id, JSON.stringify(projections), JSON.stringify(files), JSON.stringify(actions), "claude-code");
    const snapshot = capture.captureSnapshot(rig.id, "manual");
    expect(snapshot.data.nodeStartupContext?.[n1.id]).toEqual({ projectionEntries: projections, resolvedStartupFiles: files, startupActions: actions, runtime: "claude-code" });
    expect(snapshot.data.nodeStartupContext?.[n2.id]).toBeNull();
  });

  it("emits snapshot.created with exact payload (persisted + subscriber)", () => {
    const { rig } = seedRig();
    const notifications: PersistedEvent[] = [];
    eventBus.subscribe((e) => notifications.push(e));

    const snap = capture.captureSnapshot(rig.id, "manual");

    // Subscriber received event
    expect(notifications).toHaveLength(1);
    const notification = must(notifications[0]);
    expect(notification.type).toBe("snapshot.created");
    if (notification.type === "snapshot.created") {
      expect(notification.rigId).toBe(rig.id);
      expect(notification.snapshotId).toBe(snap.id);
      expect(notification.kind).toBe("manual");
    }

    // Event persisted in DB
    const events = db
      .prepare("SELECT type, payload FROM events WHERE type = 'snapshot.created'")
      .all() as { type: string; payload: string }[];
    expect(events).toHaveLength(1);
    const payload = JSON.parse(must(events[0]).payload) as { rigId: string; snapshotId: string; kind: string };
    expect(payload.rigId).toBe(rig.id);
    expect(payload.snapshotId).toBe(snap.id);
    expect(payload.kind).toBe("manual");
  });

  it("empty rig (no nodes) -> valid snapshot with empty collections", () => {
    const rig = rigRepo.createRig("r02");

    const snap = capture.captureSnapshot(rig.id, "manual");

    expect(snap.data.rig.name).toBe("r02");
    expect(snap.data.nodes).toEqual([]);
    expect(snap.data.edges).toEqual([]);
    expect(snap.data.sessions).toEqual([]);
    expect(snap.data.checkpoints).toEqual({});
  });

  it("nonexistent rig -> throws RigNotFoundError specifically", async () => {
    const { RigNotFoundError } = await import("../src/domain/errors.js");
    let caught: unknown;
    try {
      capture.captureSnapshot(mintRigId("nonexistent"), "manual");
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(RigNotFoundError);
  });

  it("refuses a session registry built on another database", () => {
    const other = setupDb();
    try {
      const otherRegistry = new SessionRegistry(new SqliteSessionRecords(other));
      expect(() => new SnapshotCapture({
        db, podRepo: new SqlitePodRepository(db), composedRigRepo: composeRigRepository(db), sessionRegistry: otherRegistry, sessionRecords: sessionRegistry.sessionRecords,
        eventBus, snapshotRepo, checkpointStore, continuityStates: new SqliteContinuityStates(db),
      })).toThrow(/sessionRegistry must share the same db handle/);
    } finally { other.close(); }
  });

  it("constructor throws on mismatched db handles", () => {
    const otherDb = setupDb();
    const otherRepo = composeRigRepository(otherDb);

    expect(() =>
      new SnapshotCapture({
        db, podRepo: new SqlitePodRepository(db),
        composedRigRepo: otherRepo,
        sessionRegistry, sessionRecords: sessionRegistry.sessionRecords,
        eventBus,
        snapshotRepo,
        checkpointStore,
        continuityStates: new SqliteContinuityStates(db),
      })
    ).toThrow(/same db handle/);

    otherDb.close();
  });

  it("command adapter preserves all five existing same-connection checks", () => {
    const other = setupDb();
    try {
      const dependencies = { db, composedRigRepo: composeRigRepository(db), sessionRegistry, sessionRecords: new SqliteSessionRecords(db), eventBus, snapshotRepo, checkpointStore, continuityStates: new SqliteContinuityStates(db), podRepo: new SqlitePodRepository(db) };
      expect(() => new SqliteSeatRehydrateCapture({ ...dependencies, composedRigRepo: composeRigRepository(other) })).toThrow("SnapshotCapture: rigRepo must share the same db handle");
      expect(() => new SqliteSeatRehydrateCapture({ ...dependencies, sessionRegistry: new SessionRegistry(new SqliteSessionRecords(other)) })).toThrow("SnapshotCapture: sessionRegistry must share the same db handle");
      expect(() => new SqliteSeatRehydrateCapture({ ...dependencies, eventBus: new EventBus(new SqliteRigEventLog(other)) })).toThrow("SnapshotCapture: eventBus must share the same db handle");
      expect(() => new SqliteSeatRehydrateCapture({ ...dependencies, snapshotRepo: new SqliteSnapshotRepository(other) })).toThrow("SnapshotCapture: snapshotRepo must share the same db handle");
      expect(() => new SqliteSeatRehydrateCapture({ ...dependencies, checkpointStore: new SqliteCheckpointStore(other) })).toThrow("SnapshotCapture: checkpointStore must share the same db handle");
    } finally { other.close(); }
  });

  // The stores are ports (workspaces-pocg.9 U4a); each still answers the transitional same-connection question, and the constructor refuses one that
  // writes through another handle: a snapshot written through it would not be inside this capture's transaction.
  it("constructor throws on a snapshotRepo that writes through another handle", () => {
    const otherDb = setupDb();
    expect(() => new SnapshotCapture({ db, podRepo: new SqlitePodRepository(db), composedRigRepo: composeRigRepository(db), sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, snapshotRepo: new SqliteSnapshotRepository(otherDb), checkpointStore, continuityStates: new SqliteContinuityStates(db) }))
      .toThrow("SnapshotCapture: snapshotRepo must share the same db handle");
    otherDb.close();
  });

  it("constructor throws on a checkpointStore that writes through another handle", () => {
    const otherDb = setupDb();
    expect(() => new SnapshotCapture({ db, podRepo: new SqlitePodRepository(db), composedRigRepo: composeRigRepository(db), sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, snapshotRepo, checkpointStore: new SqliteCheckpointStore(otherDb), continuityStates: new SqliteContinuityStates(db) }))
      .toThrow("SnapshotCapture: checkpointStore must share the same db handle");
    otherDb.close();
  });

  it("constructor throws on continuity states read through another handle (workspaces-pocg.15.2 N1)", () => {
    const otherDb = setupDb();
    expect(() => new SnapshotCapture({ db, podRepo: new SqlitePodRepository(db), composedRigRepo: composeRigRepository(db), sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, snapshotRepo, checkpointStore, continuityStates: new SqliteContinuityStates(otherDb) }))
      .toThrow("SnapshotCapture: continuityStates must share the same db handle");
    otherDb.close();
  });

  it("atomic: sabotaged event insert -> no snapshot row remains (rollback)", () => {
    const { rig } = seedRig();

    // Sabotage events table so persistWithinTransaction fails
    db.exec("DROP TABLE events");
    db.exec(
      "CREATE TABLE events (seq INTEGER PRIMARY KEY AUTOINCREMENT, rig_id TEXT, node_id TEXT, type TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')), CONSTRAINT force_fail CHECK(length(type) < 1))"
    );

    expect(() => capture.captureSnapshot(rig.id, "manual")).toThrow();

    // No snapshot row should exist (rolled back)
    const snaps = db.prepare("SELECT * FROM snapshots").all();
    expect(snaps).toHaveLength(0);

    // No event row either
    const events = db.prepare("SELECT * FROM events").all();
    expect(events).toHaveLength(0);
  });
});
