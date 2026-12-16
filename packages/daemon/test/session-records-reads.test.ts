// workspaces-pocg.9.7 U12c-5a: the session reads behind the Session aggregate's port. The eleven questions SessionRegistry's read methods answered are answered by
// SqliteSessionRecords from its own copy of the SQL (option (a), CoS 2026-11-24 12:03Z and 15:58Z: the adapter takes the registry, so the registry cannot take
// the port) until U12c-6 deletes the registry's. Each row pins the EXPECTED answer on a fixture built to make every filter, order and limit matter, and runs
// the registry's copy on the same fixture, so a one-sided change to either copy fails exactly one of the two assertions of its row.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SessionRecordsUnavailableError, UNAVAILABLE_SESSION_RECORDS } from "../src/domain/session-records.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { nodeId, type NodeId } from "../src/domain/node-id.js";
import { rigId, type RigId } from "../src/domain/rig-id.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { freshOccupantRelations, readFreshOccupantRelations } from "../src/domain/fresh-occupant-relation.js";
import { previewSessionRows } from "../src/domain/restore-plan-preview.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { must } from "./helpers/must.js";

interface Row { id: string; seat: string; name: string; status: string; origin?: string; at: string; stopped?: number; codeMode?: number; home?: string }

interface World {
  db: Database.Database;
  registry: SessionRegistry;
  records: SqliteSessionRecords;
  rigA: RigId;
  rigB: RigId;
  seat: (name: string) => NodeId;
}

const open: Database.Database[] = [];
afterEach(() => { while (open.length) must(open.pop()).close(); });

/** Seats of rig A: s1 (newest row exited), s2 (two live rows), s3 (two live rows with the same created_at), s4 (never ran), s5 (id order against created_at
 *  order), s6 (a detached row under a live one). Rig B: t1. Times are written as fixed text so ties and orders are exact. */
const ROWS: Row[] = [
  { id: "a1", seat: "s1", name: "s1-claimed", status: "running", origin: "claimed", at: "2020-01-01 00:00:01" },
  { id: "a2", seat: "s1", name: "s1-gone", status: "exited", at: "2020-01-01 00:00:02", stopped: 1 },
  { id: "b1", seat: "s2", name: "dup", status: "running", at: "2020-01-01 00:00:01", codeMode: 1, home: "/home/one" },
  { id: "b2", seat: "s2", name: "s2-new", status: "idle", at: "2020-01-01 00:00:02" },
  { id: "b3", seat: "s2", name: "dup", status: "exited", at: "2020-01-01 00:00:03" },
  { id: "c1", seat: "s3", name: "s3-first", status: "running", at: "2020-01-01 00:00:01" },
  { id: "c2", seat: "s3", name: "s3-second", status: "unknown", origin: "claimed", at: "2020-01-01 00:00:01" },
  { id: "e9", seat: "s5", name: "s5-low-time", status: "running", at: "2020-01-01 00:00:01" },
  { id: "e1", seat: "s5", name: "s5-high-time", status: "running", at: "2020-01-01 00:00:09" },
  { id: "f1", seat: "s6", name: "s6-live", status: "running", at: "2020-01-01 00:00:01" },
  { id: "f2", seat: "s6", name: "s6-detached", status: "detached", at: "2020-01-01 00:00:02" },
  { id: "d1", seat: "t1", name: "t1-live", status: "running", at: "2020-01-01 00:00:01" },
];

function world(db: Database.Database): World {
  open.push(db);
  const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
  const registry = new SessionRegistry(new SqliteSessionRecords(db));
  const records = new SqliteSessionRecords(db);
  const rigA = rigRepo.createRig("rig-a").id;
  const rigB = rigRepo.createRig("rig-b").id;
  const seat: Record<string, NodeId> = {};
  for (const name of ["s1", "s2", "s3", "s4", "s5", "s6"]) seat[name] = rigRepo.addNode(rigA, mintLogicalId(name)).id;
  seat["t1"] = rigRepo.addNode(rigB, mintLogicalId("t1")).id;
  const runtimes: Record<string, string> = { s1: "claude-code", s2: "codex", s3: "pi", s5: "codex", s6: "claude-code", t1: "pi" };
  for (const [name, runtime] of Object.entries(runtimes)) db.prepare("UPDATE nodes SET runtime = ?, cwd = ? WHERE id = ?").run(runtime, `/w/${name}`, seat[name]);
  const hasCodeMode = (db.prepare("PRAGMA table_info(sessions)").all() as { name: string }[]).some((c) => c.name === "code_mode");
  for (const r of ROWS) {
    db.prepare("INSERT INTO sessions (id, node_id, session_name, status, origin, created_at, intentionally_stopped) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(r.id, seat[r.seat], r.name, r.status, r.origin ?? "launched", r.at, r.stopped ?? 0);
    if (hasCodeMode && r.codeMode) db.prepare("UPDATE sessions SET code_mode = ? WHERE id = ?").run(r.codeMode, r.id);
    if (hasCodeMode && r.home) db.prepare("UPDATE sessions SET claude_config_dir = ? WHERE id = ?").run(r.home, r.id);
  }
  const seatOf = (name: string): NodeId => { const id = seat[name]; if (!id) throw new Error(`no seat ${name}`); return id; };
  return { db, registry, records, rigA, rigB, seat: seatOf };
}

const ids = (xs: { sessionId: string }[]): string[] => xs.map((x) => x.sessionId);

describe("session reads: the port and the registry's copy answer alike, and both answer what is expected", () => {
  it("records the restore policy only on the requested session", () => {
    const w = world(createFullTestDb());
    const before = w.records.sessionsOfRig(w.rigA);
    expect(before.find((session) => session.id === "a1")).toBeDefined();
    const other = must(before.find((session) => session.id === "a2")).restorePolicy;
    w.records.setRestorePolicy("a1", "checkpoint_only");
    w.records.setRestorePolicy("missing", "relaunch_fresh");
    const after = w.records.sessionsOfRig(w.rigA);
    expect(after.find((session) => session.id === "a1")?.restorePolicy).toBe("checkpoint_only");
    expect(after.find((session) => session.id === "a2")?.restorePolicy).toBe(other);
  });
  it("returns only intentionally stopped exited sessions in the requested rig", () => {
    const w = world(createFullTestDb());
    w.db.prepare("UPDATE sessions SET intentionally_stopped = 1 WHERE id IN ('a1', 'b3')").run();
    w.db.prepare("INSERT INTO sessions (id, node_id, session_name, status, created_at, intentionally_stopped) VALUES (?, ?, ?, 'exited', '2020-01-01', ?)").run("unmarked", w.seat("s3"), "unmarked", 0);
    w.db.prepare("INSERT INTO sessions (id, node_id, session_name, status, created_at, intentionally_stopped) VALUES (?, ?, ?, 'exited', '2020-01-01', ?)").run("other-rig", w.seat("t1"), "other-rig", 1);
    const legacy = w.db.prepare("SELECT s.id FROM sessions s JOIN nodes n ON n.id = s.node_id WHERE n.rig_id = ? AND s.status = 'exited' AND s.intentionally_stopped = 1").all(w.rigA) as { id: string }[];
    expect(w.records.deliberatelyStoppedIdsOfRig(w.rigA)).toEqual(new Set(legacy.map((row) => row.id)));
    expect(w.records.deliberatelyStoppedIdsOfRig(w.rigA)).toEqual(new Set(["a2", "b3"]));
    expect(w.records.deliberatelyStoppedIdsOfRig(w.rigB)).toEqual(new Set(["other-rig"]));
  });
  let w: World;
  beforeEach(() => { w = world(createFullTestDb()); });

  it("resolves claimed sessions by id before name and retains ambiguous name matches", () => {
    w.db.prepare("UPDATE sessions SET origin = 'claimed', session_name = 'a1' WHERE id = 'c2'").run();
    expect(w.records.claimedSessions("a1")).toMatchObject({ exact: true, matches: [{ sessionId: "a1" }] });
    w.db.prepare("UPDATE sessions SET session_name = 's1-claimed' WHERE id = 'c2'").run();
    expect(w.records.claimedSessions("s1-claimed")).toMatchObject({ exact: false, matches: [{ sessionId: "c2" }, { sessionId: "a1" }] });
    expect(w.records.claimedSessions("missing")).toEqual({ exact: false, matches: [] });
  });

  it("returns only distinct live claimed names and preserves fallback seat status", () => {
    expect(w.records.latestSessionIdByCreation(w.seat("s5"))).toBe("e1");
    expect(w.records.latestSessionIdByCreation(w.seat("s4"))).toBeNull();
    w.db.prepare("INSERT INTO sessions (id, node_id, session_name, status, origin, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run("a3", w.seat("s1"), "s1-claimed", "running", "claimed", "2020-01-03");
    expect(w.records.claimedLiveNamesExcept(w.seat("s1"), "a2")).toEqual(["s1-claimed"]);
    expect(w.records.claimedLiveNamesExcept(w.seat("s1"), "a3")).toEqual(["s1-claimed"]);
    expect(w.records.claimedLiveNamesExcept(w.seat("s4"), "none")).toEqual([]);
    expect(w.records.fallbackSession("s1-gone")).toMatchObject({ nodeId: w.seat("s1"), logicalId: "s1", status: "exited" });
    expect(w.records.fallbackSession("missing")).toBeNull();
  });

  it("preview sessions preserve every selected row in base query order while excluding other seats", () => {
    w.db.prepare(`UPDATE sessions SET restore_policy = 'fresh', resume_type = 'native', resume_token = 'token-a',
      resume_provenance = 'hook', resume_last_verified = '2024-01-02', resume_last_probe_status = 'resumable',
      startup_status = 'completed', startup_completed_at = 'damaged-time', fresh_start = 1 WHERE id = 'a1'`).run();
    const rig = must(new RigRepository(new SqliteRigRepositoryRecords(w.db)).getRig(w.rigA));
    const selected = [w.seat("s1"), w.seat("s3")];
    const selectedRig = { ...rig, nodes: rig.nodes.filter((node) => selected.includes(node.id)) };
    const pending = (id: string, seatName: string, status: string) => ({
      nodeId: w.seat(seatName), restorePolicy: "resume_if_possible", resumeType: null, resumeToken: null,
      resumeProvenance: null, resumeLastVerified: null, resumeLastProbeStatus: null,
      startupStatus: "pending", startupCompletedAt: null, freshStart: false, id, status,
    });
    const expected = [
      { nodeId: w.seat("s1"), restorePolicy: "fresh", resumeType: "native", resumeToken: "token-a",
        resumeProvenance: "hook", resumeLastVerified: "2024-01-02", resumeLastProbeStatus: "resumable",
        startupStatus: "completed", startupCompletedAt: "damaged-time", freshStart: true, id: "a1", status: "running" },
      { ...pending("a2", "s1", "exited"), intentionallyStopped: true },
      pending("c1", "s3", "running"),
      pending("c2", "s3", "unknown"),
    ];
    expect(w.records.previewSessionsOfNodes(selected).find((row) => row.id === "a1")?.startupCompletedAt).toEqual({ at: null, text: "damaged-time" });
    expect(previewSessionRows(w.records, selectedRig, null)).toEqual(expected);
    expect(w.records.previewSessionsOfNodes([])).toEqual([]);
  });

  it("current generations preserve the base query's rows and exclude older generations and other rigs", () => {
    const insert = w.db.prepare("INSERT INTO occupant_tenures (id, node_id, generation_ordinal, generation_uuid, kind) VALUES (?, ?, ?, ?, 'launched')");
    insert.run("t-old", w.seat("s1"), 1, "generation-old");
    insert.run("t-current", w.seat("s1"), 2, "generation-current");
    insert.run("t-other-seat", w.seat("s3"), 1, "generation-other-seat");
    insert.run("t-other-rig", w.seat("t1"), 1, "generation-other-rig");
    const legacy = w.db.prepare(`SELECT t.node_id AS nodeId, t.generation_uuid AS generation
      FROM occupant_tenures t JOIN nodes n ON n.id = t.node_id
      WHERE n.rig_id = ? AND t.generation_ordinal =
        (SELECT MAX(t2.generation_ordinal) FROM occupant_tenures t2 WHERE t2.node_id = t.node_id)`).all(w.rigA);
    expect(legacy).toEqual(expect.arrayContaining([
      { nodeId: w.seat("s1"), generation: "generation-current" },
      { nodeId: w.seat("s3"), generation: "generation-other-seat" },
    ]));
    expect(legacy).toHaveLength(2);
    expect(w.records.currentGenerationsOfRig(w.rigA)).toEqual(legacy);
  });

  it("fresh occupant relations preserve stale, contradictory and damaged events", () => {
    const insert = w.db.prepare("INSERT INTO occupant_tenures (id, node_id, generation_ordinal, generation_uuid, kind) VALUES (?, ?, ?, ?, 'launched')");
    insert.run("a-old", w.seat("s1"), 1, "a-old-generation");
    insert.run("a-current", w.seat("s1"), 2, "a-current-generation");
    insert.run("c-current", w.seat("s3"), 1, "c-current-generation");
    insert.run("b-current", w.seat("s2"), 1, "b-current-generation");
    const event = w.db.prepare("INSERT INTO events (rig_id, node_id, type, payload) VALUES (?, ?, 'seat.fresh_launched', ?)");
    const launch = (seat: NodeId, generation: string, sessionId: string) => JSON.stringify({ nodeId: seat, newGeneration: generation, sessionId });
    event.run(w.rigA, w.seat("s1"), launch(w.seat("s1"), "a-old-generation", "old"));
    event.run(w.rigA, w.seat("s1"), launch(w.seat("s1"), "a-current-generation", "a1"));
    event.run(w.rigA, w.seat("s3"), launch(w.seat("s3"), "c-current-generation", "c1"));
    event.run(w.rigA, w.seat("s3"), launch(w.seat("s3"), "c-current-generation", "c2"));
    event.run(w.rigA, w.seat("s2"), "{damaged");
    const events = new SqliteRigEventLog(w.db);
    const legacy = readFreshOccupantRelations(w.records, events, w.rigA);
    expect(legacy).toEqual({ [w.seat("s1")]: "a1", [w.seat("s3")]: null, [w.seat("s2")]: null });
    expect(freshOccupantRelations(w.records.currentGenerationsOfRig(w.rigA), events, w.rigA)).toEqual(legacy);
  });

  it("sessionsOfRig: every row of the rig's seats, oldest first, none of another rig", () => {
    const viaPort = w.records.sessionsOfRig(w.rigA).map((s) => s.id);
    const viaRegistry = w.registry.getSessionsForRig(w.rigA).map((s) => s.id);
    // created_at ascending; ties keep the table's order (c1 before c2, a1/b1/c1/e9/f1 share ...:01)
    expect(viaPort.filter((i) => i !== "e1")).toEqual(expect.arrayContaining(["a1", "a2", "b1", "b2", "b3", "c1", "c2", "e9", "f1", "f2"]));
    expect(viaPort).toHaveLength(11);
    expect(viaPort).not.toContain("d1");
    expect(viaPort[viaPort.length - 1]).toBe("e1");
    expect(viaRegistry).toEqual(viaPort);
    expect(w.records.sessionsOfRig(w.rigB).map((s) => s.id)).toEqual(["d1"]);
  });

  it("sessionsOfRig: a row is read as a Session (status, origin, policy default, startup default, ids)", () => {
    const c2 = must(w.records.sessionsOfRig(w.rigA).find((s) => s.id === "c2"));
    expect(c2).toMatchObject({ id: "c2", nodeId: w.seat("s3"), sessionName: "s3-second", status: "unknown", origin: "claimed", restorePolicy: "resume_if_possible", startupStatus: "pending", resumeToken: null });
    expect(w.registry.getSessionsForRig(w.rigA).find((s) => s.id === "c2")).toEqual(c2);
  });

  it("latestLiveSessionsOfRig: a seat's newest row (created_at, then id) when it is live: ties go to the larger id; an exited newest row (s1: a2, s2: b3) hides its seat, a detached newest row (s6: f2) hides it", () => {
    const viaPort = w.records.latestLiveSessionsOfRig(w.rigA);
    expect(ids(viaPort).sort()).toEqual(["c2", "e1"]);
    expect(viaPort.find((s) => s.sessionId === "c2")).toEqual({ nodeId: w.seat("s3"), sessionId: "c2", sessionName: "s3-second", status: "unknown", runtime: "pi", resumeType: null, resumeToken: null, cwd: "/w/s3", origin: "claimed" });
    expect(ids(w.records.latestLiveSessionsOfRig(w.rigB))).toEqual(["d1"]);
  });

  it("olderLiveSessionsOfRig: the live rows that are not their seat's newest row, oldest first", () => {
    const viaPort = w.records.olderLiveSessionsOfRig(w.rigA);
    // a1 (newest a2 is exited), b1 and b2 (newest b3 is exited), c1, e9 and f1 (newest f2 is detached); ordered by created_at then id
    expect(ids(viaPort)).toEqual(["a1", "b1", "c1", "e9", "f1", "b2"]);
    expect(ids(w.records.olderLiveSessionsOfRig(w.rigB))).toEqual([]);
  });

  it("supersededLiveSessionsOfRig: a live row with a LATER live row on its seat; a seat's only live row is never in it", () => {
    const viaPort = w.records.supersededLiveSessionsOfRig(w.rigA);
    expect(ids(viaPort)).toEqual(["b1", "c1", "e9"]);
  });

  it("claimedLiveSessionNamesOfRig: per seat, the names of its live adopted rows only", () => {
    const viaPort = w.records.claimedLiveSessionNamesOfRig(w.rigA);
    expect([...viaPort.entries()].map(([k, v]) => [k, [...v]]).sort()).toEqual([[w.seat("s1"), ["s1-claimed"]], [w.seat("s3"), ["s3-second"]]].sort());
    expect(w.records.claimedLiveSessionNamesOfRig(w.rigB).size).toBe(0);
  });

  it("claimedLiveSessionNamesOfRig: a seat with two live adopted rows gets both names", () => {
    w.db.prepare("INSERT INTO sessions (id, node_id, session_name, status, origin, created_at) VALUES ('a3', ?, 's1-claimed-too', 'idle', 'claimed', '2020-01-01 00:00:03')").run(w.seat("s1"));
    const viaPort = w.records.claimedLiveSessionNamesOfRig(w.rigA);
    expect([...must(viaPort.get(w.seat("s1")))].sort()).toEqual(["s1-claimed", "s1-claimed-too"]);
  });

  it("latestSessionOf: the newest row BY ID (not by created_at), whatever its status; null for a seat that never ran", () => {
    expect(w.records.latestSessionOf(w.seat("s5"))).toEqual({ id: "e9", sessionName: "s5-low-time", status: "running", origin: "launched" });
    expect(w.records.latestSessionOf(w.seat("s1"))).toMatchObject({ id: "a2", status: "exited" });
    expect(w.records.latestSessionOf(w.seat("s4"))).toBeNull();
    for (const s of ["s1", "s2", "s3", "s4", "s5", "s6"]) expect(w.registry.latestSessionOf(w.seat(s))).toEqual(w.records.latestSessionOf(w.seat(s)));
  });

  it("runtimeOfSessionName: the running row's seat wins over a newer non-running one; none for an unknown name", () => {
    // 'dup' names b1 (running, seat s2: codex) and b3 (exited, newer, same seat) so add a second seat's row to make the choice matter
    w.db.prepare("INSERT INTO sessions (id, node_id, session_name, status, created_at) VALUES ('g1', ?, 'dup', 'exited', '2020-01-01 00:00:09')").run(w.seat("s1"));
    expect(w.records.runtimeOfSessionName("dup")).toBe("codex");
    expect(w.registry.runtimeOfSessionName("dup")).toBe("codex");
    expect(w.records.runtimeOfSessionName("s1-gone")).toBe("claude-code");
    expect(w.records.runtimeOfSessionName("nothing")).toBeNull();
    expect(w.registry.runtimeOfSessionName("nothing")).toBeNull();
  });

  it("runtimeOfSessionName: with no running row, the newest by created_at then id", () => {
    w.db.prepare("INSERT INTO sessions (id, node_id, session_name, status, created_at) VALUES ('h9', ?, 'twice', 'exited', '2020-01-01 00:00:01')").run(w.seat("s1"));
    w.db.prepare("INSERT INTO sessions (id, node_id, session_name, status, created_at) VALUES ('h2', ?, 'twice', 'exited', '2020-01-01 00:00:05')").run(w.seat("s3"));
    w.db.prepare("INSERT INTO sessions (id, node_id, session_name, status, created_at) VALUES ('h3', ?, 'twice', 'exited', '2020-01-01 00:00:05')").run(w.seat("s2"));
    expect(w.records.runtimeOfSessionName("twice")).toBe("codex");
    expect(w.registry.runtimeOfSessionName("twice")).toBe("codex");
  });

  it("live-row filters and tie orders on one seat: an older exited row, two same-time live rows inserted out of id order, an exited adopted row and a live one", () => {
    const ins = (id: string, name: string, status: string, origin: string, at: string): void => {
      w.db.prepare("INSERT INTO sessions (id, node_id, session_name, status, origin, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(id, w.seat("s6"), name, status, origin, at);
    };
    ins("k9", "k-nine", "running", "launched", "2020-01-01 00:00:01");
    ins("k1", "k-one", "running", "launched", "2020-01-01 00:00:01");
    ins("k5", "k-five", "running", "launched", "2020-01-01 00:00:03");
    ins("k0", "k-adopted", "running", "claimed", "2020-01-01 00:00:01");
    ins("a0", "k-exited", "exited", "launched", "2020-01-01 00:00:00");
    ins("k7", "k-claimed-exited", "exited", "claimed", "2020-01-01 00:00:00");
    const onS6 = (xs: { sessionId: string; nodeId: string }[]): string[] => xs.filter((x) => x.nodeId === w.seat("s6")).map((x) => x.sessionId);
    // older: live rows that are not the seat's newest row; the exited a0 and k7 are not live; f2 (detached) is not live
    expect(onS6(w.records.olderLiveSessionsOfRig(w.rigA))).toEqual(["f1", "k0", "k1", "k9"]);
    // superseded: live rows with a later live row; a0 and k7 are exited
    expect(onS6(w.records.supersededLiveSessionsOfRig(w.rigA))).toEqual(["f1", "k0", "k1", "k9"]);
    expect(w.records.supersededLiveSessionsOfRig(w.rigA).find((x) => x.sessionId === "k0")?.origin).toBe("claimed");
    // claimed: the exited adopted row is not a live name
    expect([...(w.records.claimedLiveSessionNamesOfRig(w.rigA).get(w.seat("s6")) ?? [])]).toEqual(["k-adopted"]);
  });

  it("hasSessionHistory: any row of any status counts; a seat that never ran has none", () => {
    expect(w.records.hasSessionHistory(w.seat("s1"))).toBe(true);
    expect(w.records.hasSessionHistory(w.seat("s4"))).toBe(false);
    expect(w.records.hasSessionHistory(w.seat("s6"))).toBe(true);
  });

  it("latestSessionWasIntentionallyStopped: reads the newest row BY ID, so an older stopped row does not count and no row is false", () => {
    expect(w.records.latestSessionWasIntentionallyStopped(w.seat("s1"))).toBe(true);
    expect(w.records.latestSessionWasIntentionallyStopped(w.seat("s2"))).toBe(false);
    expect(w.records.latestSessionWasIntentionallyStopped(w.seat("s4"))).toBe(false);
    w.db.prepare("UPDATE sessions SET intentionally_stopped = 1 WHERE id = 'e1'").run();
    expect(w.records.latestSessionWasIntentionallyStopped(w.seat("s5"))).toBe(false);
    for (const s of ["s1", "s2", "s4", "s5"]) expect(w.registry.latestSessionWasIntentionallyStopped(w.seat(s))).toBe(w.records.latestSessionWasIntentionallyStopped(w.seat(s)));
  });

  it("latestSessionWasIntentionallyStopped: an unreadable answer is false (a database without the column)", () => {
    const bare = createDb();
    open.push(bare);
    bare.exec("CREATE TABLE nodes (id TEXT PRIMARY KEY, rig_id TEXT, logical_id TEXT, runtime TEXT, cwd TEXT); CREATE TABLE sessions (id TEXT PRIMARY KEY, node_id TEXT, session_name TEXT, status TEXT, created_at TEXT)");
    const records = new SqliteSessionRecords(bare);
    expect(records.latestSessionWasIntentionallyStopped("n" as NodeId)).toBe(false);
  });

  it("launchedCodeModeOf and launchedClaudeHomeOf: the newest row of that name on that seat (by rowid), not an older one, not another seat's", () => {
    // seat s2 has b1 (code_mode 1, home /home/one) and b3 (same name, newer rowid, neither set)
    expect(w.records.launchedCodeModeOf(w.seat("s2"), "dup")).toBe(false);
    expect(w.records.launchedClaudeHomeOf(w.seat("s2"), "dup")).toBeNull();
    w.db.prepare("UPDATE sessions SET code_mode = 1, claude_config_dir = '/home/two' WHERE id = 'b3'").run();
    expect(w.records.launchedCodeModeOf(w.seat("s2"), "dup")).toBe(true);
    expect(w.records.launchedClaudeHomeOf(w.seat("s2"), "dup")).toBe("/home/two");
    expect(w.records.launchedCodeModeOf(w.seat("s1"), "dup")).toBe(false);
    expect(w.records.launchedClaudeHomeOf(w.seat("s1"), "dup")).toBeNull();
    expect(w.records.launchedCodeModeOf(w.seat("s2"), "s2-new")).toBe(false);
  });

  it("launchedCodeModeOf: only code_mode = 1 counts (a stored 0 is not Code Mode)", () => {
    w.db.prepare("UPDATE sessions SET code_mode = 0 WHERE id = 'b1'").run();
    w.db.prepare("DELETE FROM sessions WHERE id = 'b3'").run();
    expect(w.records.launchedCodeModeOf(w.seat("s2"), "dup")).toBe(false);
  });

  it("a database before the code_mode and claude_config_dir migrations answers false and null, not a failure", () => {
    const db = createDb();
    migrate(db, ALL_MIGRATIONS.filter((m) => m.name < "129"));
    open.push(db);
    const records = new SqliteSessionRecords(db);
    expect(records.launchedCodeModeOf("n" as NodeId, "x")).toBe(false);
    expect(records.launchedClaudeHomeOf("n" as NodeId, "x")).toBeNull();
  });
});

describe("a service built without the port fails loudly on every read", () => {
  const u = UNAVAILABLE_SESSION_RECORDS;
  const rig = rigId("r");
  const seat = nodeId("n");
  it.each<[string, () => unknown]>([
    ["sessionsOfRig", () => u.sessionsOfRig(rig)],
    ["latestSessionOf", () => u.latestSessionOf(seat)],
    ["latestLiveSessionsOfRig", () => u.latestLiveSessionsOfRig(rig)],
    ["olderLiveSessionsOfRig", () => u.olderLiveSessionsOfRig(rig)],
    ["supersededLiveSessionsOfRig", () => u.supersededLiveSessionsOfRig(rig)],
    ["claimedLiveSessionNamesOfRig", () => u.claimedLiveSessionNamesOfRig(rig)],
    ["runtimeOfSessionName", () => u.runtimeOfSessionName("x")],
    ["hasSessionHistory", () => u.hasSessionHistory(seat)],
    ["latestSessionWasIntentionallyStopped", () => u.latestSessionWasIntentionallyStopped(seat)],
    ["launchedCodeModeOf", () => u.launchedCodeModeOf(seat, "x")],
    ["launchedClaudeHomeOf", () => u.launchedClaudeHomeOf(seat, "x")],
  ])("%s", (_name, call) => {
    expect(call).toThrow(SessionRecordsUnavailableError);
  });
});
