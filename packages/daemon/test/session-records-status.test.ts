// workspaces-pocg.9.7.2 U12c-6a: the session status writes behind the Session aggregate's port. The port's transition, markIntentionallyStopped,
// restoreStatus, transitionStartup, supersedeLiveSessions and clearBinding now carry their own SQL; SessionRegistry keeps its copy (TRANSITIONAL until
// U12c-6b, option (a)). Every row pins the EXPECTED answer, and each one also runs SessionRegistry's copy on a second row of the same database and compares
// the result AND the stored row (last_seen_at aside), so a one-sided change to either copy fails exactly one assertion.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb, migrationsForFullTestDb } from "./helpers/test-app.js";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import type { NodeId } from "../src/domain/node-id.js";
import { parseInstant } from "../src/domain/time-values.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";

import { clearSeatBinding, supersedeSeatSessions } from "./helpers/test-seat-binding.js";
import { must } from "./helpers/must.js";
const open: Database.Database[] = [];
afterEach(() => { vi.restoreAllMocks(); while (open.length) must(open.pop()).close(); });

function world() {
  const db = createFullTestDb();
  open.push(db);
  const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
  const rig = rigRepo.createRig("rig-s").id;
  const a = rigRepo.addNode(rig, mintLogicalId("a")).id;
  const b = rigRepo.addNode(rig, mintLogicalId("b")).id;
  const registry = new SessionRegistry(new SqliteSessionRecords(db));
  return { db, a, b, registry, records: new SqliteSessionRecords(db) };
}
type World = ReturnType<typeof world>;

interface Seed { status?: string; stopped?: number; startup?: string }
let seq = 0;
/** One session row of `seat` in the given state; the id is unique within the database. */
function seed(w: World, seat: NodeId, s: Seed = {}): string {
  const id = `s-${String(++seq).padStart(4, "0")}`;
  w.db.prepare("INSERT INTO sessions (id, node_id, session_name, status, intentionally_stopped, startup_status, last_seen_at) VALUES (?, ?, ?, ?, ?, ?, '2000-01-01 00:00:00')")
    .run(id, seat, `n-${id}`, s.status ?? "running", s.stopped ?? 0, s.startup ?? "pending");
  return id;
}
const row = (w: World, id: string): Record<string, unknown> | undefined => w.db.prepare("SELECT status, intentionally_stopped, startup_status, startup_completed_at, last_seen_at FROM sessions WHERE id = ?").get(id) as Record<string, unknown> | undefined;
/** The stored row with the two stamps a run cannot predict reduced to "touched or not". */
const stored = (w: World, id: string): unknown => {
  const r = row(w, id);
  return r && { ...r, last_seen_at: r["last_seen_at"] === "2000-01-01 00:00:00" ? "untouched" : "touched" };
};
const warnings = (spy: { mock: { calls: unknown[][] } }): string[] => spy.mock.calls.map((c) => String(c[0]).replace(/s-\d{4}/g, "<id>").replace(/ \(caller .*\)$/, ""));

type Op = (target: { transition: SessionRegistry["transition"]; restoreStatus: SessionRegistry["restoreStatus"]; transitionStartup: SessionRegistry["transitionStartup"]; markIntentionallyStopped: SessionRegistry["markIntentionallyStopped"] }, id: string) => unknown;

/** Run `op` through the port on one row and through the registry on its twin, and pin the expected result and stored row for both. */
function both(seedRow: Seed, op: Op, expectedResult: unknown, expectedRow: unknown): void {
  const w = world();
  const viaPort = seed(w, w.a, seedRow);
  const viaRegistry = seed(w, w.b, seedRow);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const portResult = op(w.records, viaPort);
  const portWarnings = warnings(warn);
  warn.mockClear();
  const registryResult = op(w.registry, viaRegistry);
  expect(portResult).toEqual(expectedResult);
  expect(registryResult).toEqual(expectedResult);
  expect(stored(w, viaPort)).toEqual(expectedRow);
  expect(stored(w, viaRegistry)).toEqual(expectedRow);
  expect(portWarnings, "the port warns exactly as the registry does").toEqual(warnings(warn));
}

const row_ = (status: string, stopped: number, startup = "pending", completed: unknown = null, seen: "touched" | "untouched" = "touched") => ({ status, intentionally_stopped: stopped, startup_status: startup, startup_completed_at: completed, last_seen_at: seen });

// The port takes an Instant (pocg9 Time rule); the row stores its canonical text.
const COMPLETED_AT = parseInstant("2020-02-02T02:02:02.000Z");

describe("transition", () => {
  it("a legal move is written, stamps last_seen_at and clears the stop intent", () => {
    both({ status: "running", stopped: 1 }, (t, id) => t.transition(id, "detached"), { ok: true }, row_("detached", 0));
  });
  it("running -> exited with a stop intent writes the mark", () => {
    both({ status: "running" }, (t, id) => t.transition(id, "exited", { stopIntent: true }), { ok: true }, row_("exited", 1));
  });
  it("a stop intent on any other target is not recorded", () => {
    both({ status: "running" }, (t, id) => t.transition(id, "superseded", { stopIntent: true }), { ok: true }, row_("superseded", 0));
  });
  it("a write onto the status the row already has is a no-op that touches only last_seen_at", () => {
    both({ status: "detached", stopped: 0 }, (t, id) => t.transition(id, "detached"), { ok: true, noop: true }, row_("detached", 0));
  });
  it("the same stop recorded twice is a no-op, not a second write of the mark", () => {
    both({ status: "exited", stopped: 1 }, (t, id) => t.transition(id, "exited", { stopIntent: true }), { ok: true, noop: true }, row_("exited", 1));
  });
  it("an exited row with no mark takes the stop intent (rig down of an already-exited seat)", () => {
    both({ status: "exited", stopped: 0 }, (t, id) => t.transition(id, "exited", { stopIntent: true }), { ok: true }, row_("exited", 1));
  });
  it("detached -> exited needs the stop intent, and with it the mark is set", () => {
    both({ status: "detached" }, (t, id) => t.transition(id, "exited", { stopIntent: true }), { ok: true }, row_("exited", 1));
  });
  it("a row that has ended for good never goes back to a live word: refused, nothing written, a warning names the move", () => {
    both({ status: "superseded" }, (t, id) => t.transition(id, "running"), { ok: false, reason: expect.stringContaining("superseded") as unknown }, row_("superseded", 0, "pending", null, "untouched"));
  });
  it("a missing row is refused with the row id in the reason", () => {
    const w = world();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(w.records.transition("s-none", "exited")).toEqual({ ok: false, reason: "no session row s-none" });
    expect(w.registry.transition("s-none", "exited")).toEqual({ ok: false, reason: "no session row s-none" });
    expect(warnings(warn)).toEqual(["session-registry: refused a session status write for s-none: no session row s-none", "session-registry: refused a session status write for s-none: no session row s-none"]);
  });
  it("markDetached, markSuperseded and markIntentionallyStopped are the three named moves", () => {
    both({ status: "running" }, (t, id) => t.markIntentionallyStopped(id), { ok: true }, row_("exited", 1));
    const w = world();
    expect(w.records.markDetached(seed(w, w.a))).toEqual({ ok: true });
    expect(w.records.markSuperseded(seed(w, w.a, { status: "exited" }))).toEqual({ ok: true });
  });
});

describe("restoreStatus", () => {
  it("puts a captured status back, clears the stop intent and stamps last_seen_at", () => {
    both({ status: "detached", stopped: 1 }, (t, id) => t.restoreStatus(id, "running"), { ok: true }, row_("running", 0));
  });
  it("a word outside the vocabulary is refused and nothing is written", () => {
    both({ status: "running", stopped: 1 }, (t, id) => t.restoreStatus(id, "bogus"), { ok: false, reason: '"bogus" is not a session status' }, row_("running", 1, "pending", null, "untouched"));
  });
  it("a missing row is refused", () => {
    const w = world();
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(w.records.restoreStatus("s-none", "running")).toEqual({ ok: false, reason: "no session row s-none" });
    expect(w.registry.restoreStatus("s-none", "running")).toEqual({ ok: false, reason: "no session row s-none" });
  });
});

describe("transitionStartup", () => {
  it("a legal move is written", () => {
    both({ startup: "pending" }, (t, id) => t.transitionStartup(id, "ready"), { ok: true }, row_("running", 0, "ready", null, "untouched"));
  });
  it("completedAt lands in startup_completed_at with the move", () => {
    both({ startup: "pending" }, (t, id) => t.transitionStartup(id, "failed", { completedAt: COMPLETED_AT }), { ok: true }, row_("running", 0, "failed", COMPLETED_AT, "untouched"));
  });
  it("the status the row already has is a no-op that writes nothing, completedAt included", () => {
    both({ startup: "ready" }, (t, id) => t.transitionStartup(id, "ready", { completedAt: COMPLETED_AT }), { ok: true, noop: true }, row_("running", 0, "ready", null, "untouched"));
  });
  it("an illegal move (ready -> failed) is refused, nothing written", () => {
    both({ startup: "ready" }, (t, id) => t.transitionStartup(id, "failed"), { ok: false, reason: "ready -> failed is not a legal startup status move" }, row_("running", 0, "ready", null, "untouched"));
  });
  it("a word that is not a startup status is refused", () => {
    both({ startup: "ready" }, (t, id) => t.transitionStartup(id, "bogus"), { ok: false, reason: '"bogus" is not a startup status' }, row_("running", 0, "ready", null, "untouched"));
  });
  it("onlyFrom: a row anywhere else returns {ok:false} QUIETLY, with no warning; a row inside the set moves", () => {
    const w = world();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const miss = seed(w, w.a, { startup: "pending" });
    expect(w.records.transitionStartup(miss, "ready", { onlyFrom: ["attention_required"] })).toEqual({ ok: false, reason: "the row is pending, not one of attention_required" });
    expect(row(w, miss)?.["startup_status"]).toBe("pending");
    const hit = seed(w, w.a, { startup: "attention_required" });
    expect(w.records.transitionStartup(hit, "ready", { onlyFrom: ["attention_required"] })).toEqual({ ok: true });
    expect(row(w, hit)?.["startup_status"]).toBe("ready");
    expect(warn).not.toHaveBeenCalled();
  });
  it("a missing row is refused with a warning", () => {
    const w = world();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(w.records.transitionStartup("s-none", "ready")).toEqual({ ok: false, reason: "no session row s-none" });
    expect(warnings(warn)).toEqual(["session-registry: refused a startup status write for s-none: no session row s-none"]);
  });
});

describe("supersedeLiveSessions", () => {
  it("every live row of the seat becomes superseded in id order, and a detached, exited, superseded or other-seat row is left as it is", () => {
    const w = world();
    const live = [seed(w, w.a, { status: "running" }), seed(w, w.a, { status: "idle" }), seed(w, w.a, { status: "unknown" })];
    const leave = [seed(w, w.a, { status: "detached" }), seed(w, w.a, { status: "exited", stopped: 1 }), seed(w, w.a, { status: "superseded" }), seed(w, w.b, { status: "running" })];
    expect(w.records.supersedeLiveSessions(w.a)).toEqual(live);
    expect(live.map((id) => stored(w, id))).toEqual(live.map(() => row_("superseded", 0)));
    expect(leave.map((id) => (row(w, id) as { status: string }).status)).toEqual(["detached", "exited", "superseded", "running"]);
    expect((row(w, must(leave[1])) as { intentionally_stopped: number }).intentionally_stopped).toBe(1);
  });
  // workspaces-pocg.9.7.2 review F3: the UPDATE's own `status IN (live)` predicate is what keeps a row that another writer moved to a supported stop between the
  // live-set SELECT and the UPDATE from being overwritten to superseded. The other writer is a SECOND SQLite connection to the same database file; its write
  // lands when the supersede UPDATE is prepared, i.e. after the SELECT has read the row as live and before the UPDATE runs.
  const raceStopBetweenSelectAndUpdate = (kind: "port" | "registry"): { ids: string[]; stored: unknown } => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "sr-status-race-"));
    const file = path.join(root, "sessions.sqlite");
    const db = createDb(file);
    const other = createDb(file);
    open.push(db, other);
    try {
      migrate(db, migrationsForFullTestDb);
      const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
      const seat = rigRepo.addNode(rigRepo.createRig("rig-race").id, mintLogicalId("race")).id;
      const id = "session-race";
      db.prepare("INSERT INTO sessions (id, node_id, session_name, status, intentionally_stopped, startup_status, last_seen_at) VALUES (?, ?, ?, 'running', 0, 'pending', '2000-01-01 00:00:00')")
        .run(id, seat, `n-${id}`);
      const registry = new SessionRegistry(new SqliteSessionRecords(db));
      const records = new SqliteSessionRecords(db);
      const prepare = db.prepare.bind(db);
      let fired = 0;
      vi.spyOn(db, "prepare").mockImplementation((sql: string) => {
        if (sql.includes("SET status = 'superseded'") && sql.includes("id IN")) {
          fired++;
          other.prepare("UPDATE sessions SET status = 'exited', intentionally_stopped = 1 WHERE id = ?").run(id);
        }
        return prepare(sql);
      });
      const ids = kind === "port" ? records.supersedeLiveSessions(seat) : supersedeSeatSessions(registry, seat);
      expect(fired, "the second connection's write fired once, on the supersede UPDATE").toBe(1);
      return { ids, stored: db.prepare("SELECT status, intentionally_stopped FROM sessions WHERE id = ?").get(id) };
    } finally {
      vi.restoreAllMocks();
      while (open.length) must(open.pop()).close();
      for (const suffix of ["", "-wal", "-shm"]) if (fs.existsSync(file + suffix)) fs.unlinkSync(file + suffix);
      fs.rmdirSync(root);
    }
  };
  it("a row a second connection stopped between the live-set read and the update is not overwritten to superseded (port and registry copy)", () => {
    for (const kind of ["port", "registry"] as const) {
      const r = raceStopBetweenSelectAndUpdate(kind);
      expect(r.ids, kind).toEqual(["session-race"]);
      expect(r.stored, kind).toEqual({ status: "exited", intentionally_stopped: 1 });
    }
  });
  it("the ids come back in id order, not insertion order", () => {
    const w = world();
    for (const id of ["z-2", "z-3", "z-1"]) w.db.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES (?, ?, ?, 'running')").run(id, w.a, `n-${id}`);
    expect(w.records.supersedeLiveSessions(w.a)).toEqual(["z-1", "z-2", "z-3"]);
  });
  it("it leaves intentionally_stopped as it is on a live row (unlike markSuperseded) and matches the registry's copy row for row", () => {
    const w = world();
    const p = seed(w, w.a, { status: "running", stopped: 1 });
    const r = seed(w, w.b, { status: "running", stopped: 1 });
    expect(w.records.supersedeLiveSessions(w.a)).toEqual([p]);
    expect(supersedeSeatSessions(w.registry, w.b)).toEqual([r]);
    expect(stored(w, p)).toEqual(stored(w, r));
    expect((row(w, p) as { intentionally_stopped: number }).intentionally_stopped).toBe(1);
  });
  it("a row whose stored word is outside the vocabulary is not live and is left alone; a seat with no live row returns []", () => {
    const w = world();
    w.db.exec("PRAGMA ignore_check_constraints = 1");
    const odd = seed(w, w.a, { status: "weird" });
    expect(w.records.supersedeLiveSessions(w.a)).toEqual([]);
    expect((row(w, odd) as { status: string }).status).toBe("weird");
  });
});

describe("clearBinding", () => {
  it("deletes the seat's binding and only that seat's", () => {
    const w = world();
    w.db.prepare("INSERT INTO bindings (id, node_id, tmux_session) VALUES ('b-a', ?, 'sa'), ('b-b', ?, 'sb')").run(w.a, w.b);
    w.records.clearBinding(w.a);
    expect(w.db.prepare("SELECT node_id FROM bindings").all()).toEqual([{ node_id: w.b }]);
    clearSeatBinding(w.registry, w.b);
    expect(w.db.prepare("SELECT node_id FROM bindings").all()).toEqual([]);
  });
});
