// workspaces-3lrr: the seat root's session-row commands (registerOccupant, detachSessionRow, stopSessionRow, restoreSessionRow). The plans are
// pure (planOccupantRegistration, planSessionRowWrite) and tested on Seat values; every command row then runs against the in-memory fake and the
// SQLite writer, so the two cannot drift unseen. SEAT-INV-1 and SEAT-INV-3 (node launch supersedes the parked rows itself since workspaces-5rq6)
// are enforced in the root; SEAT-INV-2 is pinned on the binding that follows a registration.
import type Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { SqliteSeatReader } from "../src/adapters/sqlite-seat-reader.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { logicalId } from "../src/domain/logical-id.js";
import { nodeId } from "../src/domain/node-id.js";
import { rigId } from "../src/domain/rig-id.js";
import { sessionName } from "../src/domain/session-name.js";
import type { SessionStatus } from "../src/domain/session-status.js";
import { planOccupantRegistration, planSessionRowWrite, seatId, type Seat, type SeatSession } from "../src/domain/seat/seat.js";
import type { OccupantRegistration, SeatWriter } from "../src/domain/seat/seat-writer.js";
import { createFullTestDb } from "./helpers/test-app.js";
import { InMemorySeats } from "./helpers/in-memory-seats.js";
import { must } from "./helpers/must.js";

const RIG = rigId("RIG1");
const DEV = seatId(RIG, logicalId("dev.impl"));
const QA = seatId(RIG, logicalId("dev.qa"));
const OLD = sessionName("dev-impl@r1");
const NEW = sessionName("dev-implb@r1");
const LAUNCHED: OccupantRegistration = { kind: "launched", sessionName: NEW, options: {} };
const CLAIMED: OccupantRegistration = { kind: "claimed", sessionName: NEW, options: { kind: "handover", origin: "claimed" } };

function row(sessionId: string, status: SessionStatus, stoppedOnPurpose = false): SeatSession {
  return { sessionId, sessionName: OLD, status, startupStatus: "ready", stoppedOnPurpose };
}
/** The reason of a refused outcome, or a marker naming the kind that came back instead (so a non-refusal fails `toContain` legibly). */
function refusal(outcome: { readonly kind: string; readonly reason?: string }): string {
  return outcome.kind === "refused" && outcome.reason !== undefined ? outcome.reason : `<not refused: ${outcome.kind}>`;
}
function seatWith(...sessions: SeatSession[]): Seat {
  return { id: DEV, runtime: null, sessions, binding: null };
}

describe("the root plans (pure)", () => {
  it("SEAT-INV-1: a new occupant is refused while the seat has a live row, whatever the parked rule", () => {
    for (const supersedeParked of [true, false]) {
      for (const live of ["running", "idle", "unknown"] as const) {
        expect(planOccupantRegistration(seatWith(row("S1", live)), { supersedeParked }).kind).toBe("refused");
      }
    }
  });

  it("SEAT-INV-3: a successor (supersedeParked false) is refused while a parked row survives; node launch (supersedeParked true) supersedes it", () => {
    const parked = seatWith(row("S0", "exited"), row("S1", "detached"), row("S2", "superseded"), row("S3", "detached"));
    expect(refusal(planOccupantRegistration(parked, { supersedeParked: false }))).toContain("parked session (S1, S3)");
    expect(planOccupantRegistration(parked, { supersedeParked: true })).toEqual({ kind: "register", supersede: ["S1", "S3"] });
  });

  it("closed rows never block a registration", () => {
    const closed = seatWith(row("S1", "exited", true), row("S2", "superseded"), row("S3", "exited"));
    for (const supersedeParked of [true, false]) {
      expect(planOccupantRegistration(closed, { supersedeParked })).toEqual({ kind: "register", supersede: [] });
      expect(planOccupantRegistration(seatWith(), { supersedeParked })).toEqual({ kind: "register", supersede: [] });
    }
  });

  it("a named-row write is refused for a row that is not the seat's, and planned for one that is", () => {
    const seat = seatWith(row("S1", "running"));
    expect(planSessionRowWrite(seat, "S1")).toEqual({ kind: "row", sessionId: "S1" });
    expect(planSessionRowWrite(seat, "QA1")).toEqual({ kind: "refused", reason: "session QA1 is not a session of seat dev.impl" });
  });
});

/** A world the same rows run against: the fake, or the SQLite writer on a fresh database. Rows are created in order, each moved to its status. */
interface World {
  readonly writer: SeatWriter;
  /** The seat's rows as `status[/on-purpose]`, in order. */
  rows(): string[];
  /** The ids of the seat's rows, in order, and of the other seat's one row. */
  readonly ids: string[];
  readonly qaId: string;
  close(): void;
}

const show = (s: SeatSession) => `${s.status}${s.stoppedOnPurpose ? "/on-purpose" : ""}`;

function fakeWorld(statuses: readonly SessionStatus[]): World {
  const seats = new InMemorySeats();
  const ids = statuses.map((_, i) => `S${String(i + 1)}`);
  seats.add({ id: DEV, runtime: null, binding: null, sessions: statuses.map((st, i) => ({ ...row(must(ids[i]), st), sessionName: i === statuses.length - 1 ? OLD : sessionName(`dev-impl${String(i)}@r1`) })) });
  seats.add({ id: QA, runtime: null, binding: null, sessions: [{ ...row("QA1", "running"), sessionName: sessionName("dev-qa@r1") }] });
  return { writer: seats, ids, qaId: "QA1", rows: () => (seats.seat(DEV)?.sessions ?? []).map(show), close: () => { return; } };
}

function sqliteWorld(statuses: readonly SessionStatus[]): World {
  const db: Database.Database = createFullTestDb();
  db.prepare("INSERT INTO rigs (id, name) VALUES (?, ?)").run(RIG, "r1");
  db.prepare("INSERT INTO nodes (id, rig_id, logical_id) VALUES ('N-DEV', ?, 'dev.impl')").run(RIG);
  db.prepare("INSERT INTO nodes (id, rig_id, logical_id) VALUES ('N-QA', ?, 'dev.qa')").run(RIG);
  const records = new SqliteSessionRecords(db);
  const ids = statuses.map((st, i) => {
    const s = records.registerSession(nodeId("N-DEV"), i === statuses.length - 1 ? OLD : sessionName(`dev-impl${String(i)}@r1`));
    // created_at has one-second resolution; the reader orders by it, then id (a ULID, increasing).
    if (st !== "unknown") expect(records.transition(s.id, st === "detached" || st === "exited" || st === "superseded" ? "running" : st).ok).toBe(true);
    if (st === "detached" || st === "exited" || st === "superseded") expect(records.transition(s.id, st).ok).toBe(true);
    return s.id;
  });
  const qa = records.registerSession(nodeId("N-QA"), sessionName("dev-qa@r1"));
  records.transition(qa.id, "running");
  const reader = new SqliteSeatReader(db);
  return {
    writer: new SqliteSeatWriter(db, new SessionRegistry(records)), ids, qaId: qa.id,
    rows: () => (reader.seat(DEV)?.sessions ?? []).map(show), close: () => db.close(),
  };
}

describe.each([["in-memory fake", fakeWorld], ["SQLite writer", sqliteWorld]] as const)("seat session-row commands: %s", (_name, make) => {
  let world: World | undefined;
  const open = (...statuses: SessionStatus[]): World => (world = make(statuses));
  afterEach(() => world?.close());

  it("SEAT-INV-3 (workspaces-5rq6): a launched occupant supersedes the parked rows, leaves closed rows alone, and is running", () => {
    const w = open("exited", "detached", "detached");
    expect(w.writer.registerOccupant(DEV, LAUNCHED)).toMatchObject({ kind: "registered", session: { sessionName: NEW } });
    expect(w.rows()).toEqual(["exited", "superseded", "superseded", "running"]);
  });

  it("SEAT-INV-3: a claimed successor is refused while a parked row survives, and nothing is written", () => {
    const w = open("detached");
    expect(refusal(w.writer.registerOccupant(DEV, CLAIMED))).toContain("parked session");
    expect(w.rows()).toEqual(["detached"]);
  });

  it("SEAT-INV-1 (the narrowed launch race): a launch onto a seat with a live row is refused and writes nothing; a claimed one too", () => {
    const w = open("running");
    for (const r of [LAUNCHED, CLAIMED]) {
      expect(refusal(w.writer.registerOccupant(DEV, r))).toContain("already has a live session");
      expect(w.rows()).toEqual(["running"]);
    }
  });

  it("a registration on a seat whose rows are all closed is written", () => {
    const w = open("exited", "superseded");
    expect(w.writer.registerOccupant(DEV, CLAIMED).kind).toBe("registered");
    expect(w.rows()).toEqual(["exited", "superseded", "running"]);
  });

  it("SEAT-INV-2 after a launch: the binding may name the new occupant, not the parked row it superseded", () => {
    const w = open("detached");
    expect(w.writer.registerOccupant(DEV, LAUNCHED).kind).toBe("registered");
    const bind = (name: string) => w.writer.bindTo(DEV, { attachmentKind: "tmux", tmuxSession: name, tmuxWindow: null, tmuxPane: null });
    expect(refusal(bind(OLD))).toContain(`names ${OLD}, whose every session is closed`);
    expect(bind(NEW)).toEqual({ kind: "done" });
  });

  it("detachSessionRow moves the named row to detached; a second detach is a noop", () => {
    const w = open("exited", "running");
    expect(w.writer.detachSessionRow(DEV, must(w.ids[1]))).toEqual({ kind: "done" });
    expect(w.rows()).toEqual(["exited", "detached"]);
    expect(w.writer.detachSessionRow(DEV, must(w.ids[1]))).toEqual({ kind: "noop" });
  });

  it("SEAT-INV-4 + SEAT-INV-1: stopSessionRow ends an older or current row on purpose; again is a noop; restoreSessionRow refuses live restore while another live row exists and succeeds once none is live", () => {
    const w = open("running", "running");
    expect(w.writer.stopSessionRow(DEV, must(w.ids[0]))).toEqual({ kind: "done" });
    expect(w.rows()).toEqual(["exited/on-purpose", "running"]);
    expect(w.writer.stopSessionRow(DEV, must(w.ids[0]))).toEqual({ kind: "noop" });
    // SEAT-INV-1 (workspaces-kf3p5, F261): restoring ids[0] to live while ids[1] is still live is refused.
    expect(refusal(w.writer.restoreSessionRow(DEV, must(w.ids[0]), "running"))).toContain("SEAT-INV-1");
    expect(w.rows()).toEqual(["exited/on-purpose", "running"]);
    // Once ids[1] is also stopped, restoreSessionRow puts ids[0] back and clears stop intent.
    expect(w.writer.stopSessionRow(DEV, must(w.ids[1]))).toEqual({ kind: "done" });
    expect(w.writer.restoreSessionRow(DEV, must(w.ids[0]), "running")).toEqual({ kind: "done" });
    expect(w.rows()).toEqual(["running", "exited/on-purpose"]);
  });

  it("an on-purpose stop of a detached row is allowed (the table's stop-intent move)", () => {
    const w = open("detached");
    expect(w.writer.stopSessionRow(DEV, must(w.ids[0]))).toEqual({ kind: "done" });
    expect(w.rows()).toEqual(["exited/on-purpose"]);
  });

  it("the table still decides: a superseded row stays superseded (inactive to inactive is a noop); restore refuses a word that is not a status", () => {
    const w = open("superseded");
    expect(w.writer.detachSessionRow(DEV, must(w.ids[0]))).toEqual({ kind: "noop" });
    expect(w.writer.stopSessionRow(DEV, must(w.ids[0]))).toEqual({ kind: "noop" });
    expect(w.writer.restoreSessionRow(DEV, must(w.ids[0]), "bogus")).toEqual({ kind: "refused", reason: "\"bogus\" is not a session status" });
    expect(w.rows()).toEqual(["superseded"]);
  });

  it("a row of another seat is refused by the root and left as it was, for every named-row command", () => {
    const w = open("running");
    for (const write of [
      () => w.writer.detachSessionRow(DEV, w.qaId),
      () => w.writer.stopSessionRow(DEV, w.qaId),
      () => w.writer.restoreSessionRow(DEV, w.qaId, "exited"),
    ]) expect(write()).toEqual({ kind: "refused", reason: `session ${w.qaId} is not a session of seat dev.impl` });
    expect(w.writer.detachSessionRow(QA, w.qaId)).toEqual({ kind: "done" });
    expect(w.rows()).toEqual(["running"]);
  });

  it("a seat that is not there is no-seat for every command", () => {
    open("running");
    const gone = seatId(RIG, logicalId("dev.gone"));
    expect(must(world).writer.registerOccupant(gone, LAUNCHED)).toEqual({ kind: "no-seat" });
    expect(must(world).writer.detachSessionRow(gone, "S1")).toEqual({ kind: "no-seat" });
    expect(must(world).writer.stopSessionRow(gone, "S1")).toEqual({ kind: "no-seat" });
    expect(must(world).writer.restoreSessionRow(gone, "S1", "running")).toEqual({ kind: "no-seat" });
  });
});

describe("SQLite rows are the registry's, as before (workspaces-3lrr: same rows, same order)", () => {
  it("a noop on-purpose stop still stamps last_seen_at, as SessionRecords.transition always has; a refused row write stamps nothing", () => {
    const db = createFullTestDb();
    try {
      db.prepare("INSERT INTO rigs (id, name) VALUES (?, ?)").run(RIG, "r1");
      db.prepare("INSERT INTO nodes (id, rig_id, logical_id) VALUES ('N-DEV', ?, 'dev.impl')").run(RIG);
      const records = new SqliteSessionRecords(db);
      const writer = new SqliteSeatWriter(db, new SessionRegistry(records));
      const s = records.registerSession(nodeId("N-DEV"), OLD);
      expect(writer.stopSessionRow(DEV, s.id)).toEqual({ kind: "done" });
      const stamp = db.prepare("UPDATE sessions SET last_seen_at = '2000-01-01 00:00:00' WHERE id = ?");
      const seen = () => db.prepare("SELECT last_seen_at AS t FROM sessions WHERE id = ?").get(s.id);
      stamp.run(s.id);
      expect(writer.stopSessionRow(DEV, s.id)).toEqual({ kind: "noop" });
      expect(seen()).not.toEqual({ t: "2000-01-01 00:00:00" });
      stamp.run(s.id);
      expect(writer.detachSessionRow(seatId(RIG, logicalId("dev.qa")), s.id)).toEqual({ kind: "no-seat" });
      db.prepare("INSERT INTO nodes (id, rig_id, logical_id) VALUES ('N-QA', ?, 'dev.qa')").run(RIG);
      expect(writer.detachSessionRow(QA, s.id).kind).toBe("refused");
      expect(seen()).toEqual({ t: "2000-01-01 00:00:00" });
    } finally {
      db.close();
    }
  });
});
