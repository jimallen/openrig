// workspaces-pocg.23 contract table: ONE set of rows run against the in-memory fake AND the real SQLite ACL adapters, so the fake the domain
// tests lean on cannot drift from the persistence it stands for. Each row names the seat invariant it pins (SEAT-INV-1..5, build-arch D0).
import type Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SqliteSeatReader } from "../src/adapters/sqlite-seat-reader.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { logicalId } from "../src/domain/logical-id.js";
import { rigId, type RigId } from "../src/domain/rig-id.js";
import { composeSeatName, sessionName } from "../src/domain/session-name.js";
import type { SessionStatus } from "../src/domain/session-status.js";
import { bindingCarriesPane, currentOccupant, seatId, seatViolations, type Seat, type SeatBinding, type SeatId, type SeatIdentity, type SeatSession } from "../src/domain/seat/seat.js";
import type { SeatReader } from "../src/domain/seat/seat-reader.js";
import type { SeatWriter } from "../src/domain/seat/seat-writer.js";
import { InMemorySeats } from "./helpers/in-memory-seats.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { createFullTestDb, migrationsForFullTestDb } from "./helpers/test-app.js";
import { parseInstant } from "../src/domain/time-values.js";
import { must } from "./helpers/must.js";

const RIG = rigId("RIG1");
const OTHER_RIG = rigId("RIG2");
const DEV = seatId(RIG, logicalId("dev.impl"));
const QA = seatId(RIG, logicalId("dev.qa"));
const NAME = sessionName("dev-impl@r1");

/** A session fixture. Ids are ULID-shaped (26 chars, leading zeros) so they sort before any id the adapter mints, as real history does. */
function session(n: number, status: SessionStatus, over: Partial<SeatSession> = {}): SeatSession {
  return { sessionId: `${"0".repeat(24)}${String(n).padStart(2, "0")}`, sessionName: NAME, status, startupStatus: "pending", stoppedOnPurpose: false, ...over };
}
function seatOf(
  id = DEV,
  sessions: SeatSession[] = [],
  binding: Partial<SeatBinding> & Pick<SeatBinding, "tmuxSession" | "tmuxWindow" | "tmuxPane"> | null = null,
): Seat {
  const snapshot: SeatBinding | null = binding === null
    ? null
    : {
      attachmentKind: binding.attachmentKind ?? "tmux",
      tmuxSession: binding.tmuxSession,
      tmuxWindow: binding.tmuxWindow,
      tmuxPane: binding.tmuxPane,
      terminalAddress: binding.terminalAddress ?? null,
      externalSessionName: binding.externalSessionName ?? null,
    };
  return { id, runtime: "claude-code", sessions, binding: snapshot };
}

interface Harness {
  reader: SeatReader; writer: SeatWriter; seed(seat: Seat, rawAttachment?: string | null): void; identify(id: SeatId, identity: SeatIdentity): void; close(): void;
  /** A rig's name and archive state; call before seeding its seats. A rig seeded without it is live, named `name-<id>`. */
  rig(id: RigId, facts: { name: string; archived: boolean }): void;
}

function fakeHarness(): Harness {
  const fake = new InMemorySeats();
  const named: Set<string> = new Set();
  return { reader: fake, writer: fake, seed: (seat) => { if (!named.has(seat.id.rig)) { fake.addRig(seat.id.rig, { name: `name-${seat.id.rig}`, archived: false }); named.add(seat.id.rig); } fake.add(seat); },
    identify: (id, identity) => { fake.addIdentity(id, identity); }, rig: (id, facts) => { fake.addRig(id, facts); named.add(id); }, close: () => undefined };
}

function sqliteHarness(): Harness {
  const db: Database.Database = createFullTestDb();
  const rigs: Set<string> = new Set();
  return {
    reader: new SqliteSeatReader(db),
    writer: new SqliteSeatWriter(db, new SessionRegistry(new SqliteSessionRecords(db))),
    seed(seat, rawAttachment) {
      if (!rigs.has(seat.id.rig)) { db.prepare("INSERT INTO rigs (id, name) VALUES (?, ?)").run(seat.id.rig, `name-${seat.id.rig}`); rigs.add(seat.id.rig); }
      const node = `NODE-${seat.id.rig}-${seat.id.logicalId}`;
      db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime) VALUES (?, ?, ?, ?)").run(node, seat.id.rig, seat.id.logicalId, seat.runtime);
      for (const s of seat.sessions) {
        db.prepare("INSERT INTO sessions (id, node_id, session_name, status, startup_status, intentionally_stopped) VALUES (?, ?, ?, ?, ?, ?)")
          .run(s.sessionId, node, s.sessionName, s.status, s.startupStatus, s.stoppedOnPurpose ? 1 : 0);
      }
      if (seat.binding) {
        // A legacy/partial store may hold NULL despite the current migration's NOT NULL constraint.
        if (rawAttachment === null) {
          expect(db.prepare("SELECT COUNT(*) AS n FROM bindings").get()).toEqual({ n: 0 });
          db.exec("DROP TABLE bindings; CREATE TABLE bindings (id TEXT PRIMARY KEY, node_id TEXT UNIQUE, tmux_session TEXT, tmux_window TEXT, tmux_pane TEXT, attachment_type TEXT)");
        }
        const kind = rawAttachment === undefined ? ((seat.binding as { attachmentKind?: string }).attachmentKind ?? "tmux") : rawAttachment;
        db.prepare("INSERT INTO bindings (id, node_id, tmux_session, tmux_window, tmux_pane, attachment_type) VALUES (?, ?, ?, ?, ?, ?)")
          .run(`B-${node}`, node, seat.binding.tmuxSession, seat.binding.tmuxWindow, seat.binding.tmuxPane, kind);
      }
    },
    identify(id, v) {
      db.prepare("INSERT INTO seat_identity_verdicts (node_id, verdict, evidence_source, reason, registered_pane, observed_pid, observed_command, matched_layer, session_name, observed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(`NODE-${id.rig}-${id.logicalId}`, v.verdict, v.evidenceSource, v.reason, v.evidence.registeredPane, v.evidence.observedPid, v.evidence.observedCommand, v.evidence.matchedLayer, v.sessionName, v.observedAt);
    },
    rig(id, facts) {
      db.prepare("INSERT INTO rigs (id, name, archived_at) VALUES (?, ?, ?)").run(id, facts.name, facts.archived ? "2026-11-20T00:00:00.000Z" : null);
      rigs.add(id);
    },
    close: () => db.close(),
  };
}

const MISSING: SeatIdentity = {
  verdict: "pane_missing", evidenceSource: "tmux_session", reason: "session_missing",
  evidence: { registeredPane: "%3", observedPid: 42, observedCommand: "claude", matchedLayer: 2 }, sessionName: "dev-impl@r1", observedAt: parseInstant("2026-11-23T10:00:00.000Z"),
};

describe.each([["in-memory fake", fakeHarness], ["SQLite ACL", sqliteHarness]] as const)("the seat ports: %s", (_name, make) => {
  let h: Harness;
  beforeEach(() => { h = make(); });
  afterEach(() => { h.close(); });

  describe("SeatReader", () => {
    it("answers launch readiness and the pre-launch supersedable snapshot", () => {
      expect(h.reader.launchOccupancy(DEV)).toBeNull();
      expect(h.reader.freshLaunchSupersedable(DEV)).toEqual([]);
      h.seed(seatOf(DEV, [session(1, "running"), session(2, "detached"), session(3, "exited")]));
      expect(h.reader.launchOccupancy(DEV)).toEqual({ bound: false, hasLiveSession: true });
      expect(h.reader.freshLaunchSupersedable(DEV)).toEqual([session(1, "running").sessionId, session(2, "detached").sessionId]);
      h.seed(seatOf(QA, [session(4, "detached")], { tmuxSession: "s", tmuxWindow: "w", tmuxPane: "p" }));
      expect(h.reader.launchOccupancy(QA)).toEqual({ bound: true, hasLiveSession: false });
    });

    it("reconstitutes the seat: identity, runtime, the full history oldest first, the binding", () => {
      const binding = { tmuxSession: "dev-impl@r1", tmuxWindow: "0", tmuxPane: "%3" };
      h.seed(seatOf(DEV, [session(1, "superseded"), session(2, "running", { startupStatus: "ready" })], binding));
      const seat = must(h.reader.seat(DEV));
      expect(seat.id).toEqual(DEV);
      expect(seat.runtime).toBe("claude-code");
      expect(seat.sessions.map((s) => [s.status, s.startupStatus])).toEqual([["superseded", "pending"], ["running", "ready"]]);
      expect(seat.binding).toEqual({ ...binding, attachmentKind: "tmux", terminalAddress: null, externalSessionName: null });
    });

    it("answers null for a seat the rig does not have, and for the same logical id in another rig", () => {
      h.seed(seatOf(DEV, [session(1, "running")]));
      expect(h.reader.seat(QA)).toBeNull();
      expect(h.reader.seat(seatId(OTHER_RIG, DEV.logicalId))).toBeNull();
      expect(h.reader.currentOccupant(QA)).toBeNull();
    });

    it("seatsOfRig lists one rig's seats ordered by logical id, and none of another rig's", () => {
      h.seed(seatOf(QA)); h.seed(seatOf(DEV)); h.seed(seatOf(seatId(OTHER_RIG, logicalId("zz.other"))));
      expect(h.reader.seatsOfRig(RIG).map((s) => s.id.logicalId)).toEqual(["dev.impl", "dev.qa"]);
      expect(h.reader.seatsOfRig(OTHER_RIG).map((s) => s.id.logicalId)).toEqual(["zz.other"]);
    });

    it("attachmentAnswering: an empty store has no seats; an unknown name is unanswered; the seat holding the name answers, pane-bound by its binding", () => {
      expect(h.reader.attachmentAnswering(NAME)).toEqual({ kind: "no-seats" });
      h.seed(seatOf(DEV, [session(1, "running")], { tmuxSession: "dev-impl@r1", tmuxWindow: "0", tmuxPane: "%3" }));
      h.seed(seatOf(QA, [session(11, "running", { sessionName: sessionName("dev-qa@r1") })]));
      expect(h.reader.attachmentAnswering("nobody@r1")).toEqual({ kind: "unanswered" });
      expect(h.reader.attachmentAnswering(NAME)).toEqual({ kind: "answered", paneBound: true });
      expect(h.reader.attachmentAnswering("dev-qa@r1")).toEqual({ kind: "answered", paneBound: false });
    });

    it.each([
      ["tmux", "tmux", undefined, true],
      ["hc", "hc", undefined, true],
      ["external cli", "external_cli", undefined, false],
      ["legacy NULL", "tmux", null, true],
      ["unrecognised storage", "unknown", "future-kind", false],
    ] as const)("attachmentAnswering shares pane rule: %s", (_label, attachmentKind, rawAttachment, paneBound) => {
      const binding = { attachmentKind, tmuxSession: NAME, tmuxWindow: "0", tmuxPane: "%1" };
      h.seed(seatOf(DEV, [session(1, "running")], binding), rawAttachment);
      expect(h.reader.seat(DEV)?.binding).toMatchObject({ attachmentKind });
      expect(h.reader.attachmentAnswering(NAME)).toEqual({ kind: "answered", paneBound });
    });

    it.each(["tmux", "hc", "external_cli", "unknown"] as const)("%s without a session is not pane-bound", (attachmentKind) => {
      const binding = { attachmentKind, tmuxSession: null, tmuxWindow: null, tmuxPane: "%1" };
      h.seed(seatOf(DEV, [session(1, "running")], binding), attachmentKind === "unknown" ? "future-kind" : attachmentKind);
      expect(h.reader.attachmentAnswering(NAME)).toEqual({ kind: "answered", paneBound: false });
    });

    it("a seat bound to an empty name does not answer its recorded alias", () => {
      const binding = { attachmentKind: "tmux" as const, tmuxSession: "", tmuxWindow: null, tmuxPane: null };
      h.seed(seatOf(DEV, [session(1, "running")], binding));
      expect(bindingCarriesPane(h.reader.seat(DEV)?.binding ?? null)).toBe(true);
      expect(h.reader.attachmentAnswering(NAME)).toEqual({ kind: "unanswered" });
    });

    // SEAT-INV-NAME runs against fake and SQLite: live first, then exact names and unique aliases; a binding answers only its own name.
    const PANE = { tmuxSession: "s", tmuxWindow: "0", tmuxPane: "%1" };
    const ARCHIVED = rigId("RIG-ARCH");
    it("SEAT-INV-NAME: a live paneless seat is not pane-bound because an archived predecessor of the same session name had a pane", () => {
      h.rig(ARCHIVED, { name: "r1", archived: true });
      h.seed(seatOf(seatId(ARCHIVED, DEV.logicalId), [session(1, "exited")], { ...PANE, tmuxSession: NAME }));
      h.seed(seatOf(DEV, [session(2, "running")]));
      expect(h.reader.attachmentAnswering(NAME)).toEqual({ kind: "answered", paneBound: false });
    });
    it("SEAT-INV-NAME: among session rows of the name the live rig's answers, even when an archived seat's session is newer", () => {
      h.rig(ARCHIVED, { name: "r1", archived: true });
      h.seed(seatOf(seatId(ARCHIVED, DEV.logicalId), [session(3, "exited")], PANE));
      h.seed(seatOf(DEV, [session(2, "running")]));
      expect(h.reader.attachmentAnswering(NAME)).toEqual({ kind: "answered", paneBound: false });
    });
    it("SEAT-INV-NAME: an archived seat answers by composition when no live one does (its rig is named r1, so dev-impl@r1 composes to it)", () => {
      h.rig(ARCHIVED, { name: "r1", archived: true });
      h.seed(seatOf(seatId(ARCHIVED, DEV.logicalId), [session(1, "exited")]));
      h.seed(seatOf(QA, [session(11, "running", { sessionName: sessionName("dev-qa@r1") })]));
      expect(h.reader.attachmentAnswering(NAME)).toEqual({ kind: "answered", paneBound: false });
    });
    // egy6.14 r2 N1 (verify-screen X9): the session-row fallback alone. The archived rig is named "old", so dev-impl@r1 composes to no seat and
    // only the archived seat's session row can answer.
    it("SEAT-INV-NAME: with no live session row of the name, an archived seat's session row answers (the name composes to no seat)", () => {
      h.rig(ARCHIVED, { name: "old", archived: true });
      h.seed(seatOf(seatId(ARCHIVED, DEV.logicalId), [session(1, "exited")]));
      h.seed(seatOf(QA, [session(11, "running", { sessionName: sessionName("dev-qa@r1") })]));
      expect(h.reader.attachmentAnswering(NAME)).toEqual({ kind: "answered", paneBound: false });
    });
    // egy6.14 r2 N1 (verify-screen X11, its D3): composition adds to a session match rather than standing in for one. The session row is an
    // archived pane seat's; the live paneless seat holds no row of the name and answers only by composition, and the live seat decides.
    it("SEAT-INV-NAME: a live seat that answers only by composition decides over an archived seat's session row of the name", () => {
      const LIVE_R1 = rigId("RIG-R1");
      h.rig(ARCHIVED, { name: "old", archived: true }); h.rig(LIVE_R1, { name: "r1", archived: false });
      h.seed(seatOf(seatId(ARCHIVED, DEV.logicalId), [session(1, "exited")], { ...PANE, tmuxSession: NAME }));
      h.seed(seatOf(seatId(LIVE_R1, DEV.logicalId), [session(2, "running", { sessionName: sessionName("other-2@x") })]));
      expect(h.reader.attachmentAnswering(NAME)).toEqual({ kind: "answered", paneBound: false });
    });
    it("SEAT-INV-NAME: the newest session row of the name answers, not every seat that ever held it", () => {
      h.seed(seatOf(QA, [session(1, "exited")], PANE));
      h.seed(seatOf(DEV, [session(2, "running")]));
      expect(h.reader.attachmentAnswering(NAME)).toEqual({ kind: "answered", paneBound: false });
    });
    it("SEAT-INV-NAME: a canonical <member>@<rig> name answers by composition (rig name, dash-form logical id), live rig before archived", () => {
      const LIVE_TEAM = rigId("RIG-TEAM"); const OLD_TEAM = rigId("RIG-TEAM-OLD");
      h.rig(LIVE_TEAM, { name: "team", archived: false }); h.rig(OLD_TEAM, { name: "team", archived: true });
      const other = (n: number) => session(n, "running", { sessionName: sessionName(`other-${String(n)}@x`) });
      h.seed(seatOf(seatId(OLD_TEAM, logicalId("dev.qa")), [other(1)]));
      expect(h.reader.attachmentAnswering("dev-qa@team")).toEqual({ kind: "answered", paneBound: false });
      h.seed(seatOf(seatId(LIVE_TEAM, logicalId("dev.qa")), [other(2)]));
      expect(h.reader.attachmentAnswering("dev-qa@team")).toEqual({ kind: "answered", paneBound: false });
      expect(h.reader.attachmentAnswering("dev-qa@nobody")).toEqual({ kind: "unanswered" });
    });

    it("the composed multi-dot name agrees across the fake and SQLite matching", () => {
      const rig = rigId("RIG-MULTI");
      h.rig(rig, { name: "team", archived: false });
      h.seed(seatOf(seatId(rig, logicalId("crew.lead.child")), []));
      const composed = composeSeatName("crew.lead.child", "team");
      expect(composed).toBe("crew-lead-child@team");
      expect(h.reader.attachmentAnswering(composed)).toEqual({ kind: "answered", paneBound: false });
      expect(h.reader.attachmentAnswering("crew-lead.child@team")).toEqual({ kind: "answered", paneBound: false });
    });

    it("SEAT-INV-1: the current occupant is the one live row; with none live, the most recent; a seat that never ran has none", () => {
      h.seed(seatOf(DEV, [session(1, "running"), session(2, "superseded")]));
      h.seed(seatOf(QA, [session(11, "exited"), session(12, "superseded")]));
      h.seed(seatOf(seatId(RIG, logicalId("dev.never"))));
      expect(h.reader.currentOccupant(DEV)?.sessionId).toBe(session(1, "running").sessionId);
      expect(h.reader.currentOccupant(QA)?.sessionId).toBe(session(12, "superseded").sessionId);
      expect(h.reader.currentOccupant(seatId(RIG, logicalId("dev.never")))).toBeNull();
    });

    it("identityOfRig answers each observed seat of the rig by logical id, whole, and no seat of another rig or never observed", () => {
      const other = seatId(OTHER_RIG, logicalId("zz.other"));
      h.seed(seatOf(DEV)); h.seed(seatOf(QA)); h.seed(seatOf(other));
      h.identify(DEV, MISSING); h.identify(other, { ...MISSING, verdict: "verified", reason: null, evidenceSource: null });
      const found = h.reader.identityOfRig(RIG);
      expect([...found.keys()]).toEqual(["dev.impl"]);
      expect(found.get(DEV.logicalId)).toEqual(MISSING);
      expect([...h.reader.identityOfRig(OTHER_RIG).keys()]).toEqual(["zz.other"]);
      expect(h.reader.identityOfRig(rigId("NO-SUCH-RIG")).size).toBe(0);
    });

    it("a snapshot carries no persistence vocabulary (no node id, no snake_case key)", () => {
      h.seed(seatOf(DEV, [session(1, "running")], { tmuxSession: "dev-impl@r1", tmuxWindow: null, tmuxPane: null }));
      const text = JSON.stringify(h.reader.seat(DEV));
      expect(text).not.toMatch(/node_id|nodeId|NODE-|_id"/);
    });
  });

  describe("SeatWriter", () => {
    it("SEAT-INV-3: a fresh launch supersedes the live and the parked rows, leaves the closed ones, and leaves exactly one live row", () => {
      h.seed(seatOf(DEV, [session(1, "exited"), session(2, "detached"), session(3, "running"), session(4, "superseded")]));
      const out = h.writer.launchFreshSession(DEV, NAME);
      expect(out.kind).toBe("launched");
      if (out.kind !== "launched") return;
      expect(out.superseded).toEqual([session(2, "detached").sessionId, session(3, "running").sessionId]);
      const seat = must(h.reader.seat(DEV));
      expect(seat.sessions.map((s) => s.status)).toEqual(["exited", "superseded", "superseded", "superseded", "unknown"]);
      expect(seat.sessions.at(-1)).toMatchObject({ sessionId: out.sessionId, startupStatus: "pending", stoppedOnPurpose: false });
      expect(seatViolations(seat)).toEqual([]);
      expect(currentOccupant(seat)?.sessionId).toBe(out.sessionId);
    });

    it("a launch for a seat that does not exist, or under an invalid session name, changes nothing", () => {
      h.seed(seatOf(DEV, [session(1, "running")]));
      expect(h.writer.launchFreshSession(QA, NAME)).toEqual({ kind: "no-seat" });
      const bad = h.writer.launchFreshSession(DEV, sessionName("not a valid name!"));
      expect(bad.kind).toBe("refused");
      expect(must(h.reader.seat(DEV)).sessions.map((s) => s.status)).toEqual(["running"]);
    });

    it("SEAT-INV-4: a stop on purpose ends the occupant and records the intent; an observed exit does not", () => {
      h.seed(seatOf(DEV, [session(1, "running")])); h.seed(seatOf(QA, [session(11, "running")]));
      expect(h.writer.recordStop(DEV, "on-purpose")).toEqual({ kind: "done" });
      expect(h.writer.recordStop(QA, "observed")).toEqual({ kind: "done" });
      expect(must(h.reader.seat(DEV)).sessions[0]).toMatchObject({ status: "exited", stoppedOnPurpose: true });
      expect(must(h.reader.seat(QA)).sessions[0]).toMatchObject({ status: "exited", stoppedOnPurpose: false });
    });

    it("SEAT-INV-4: a stop on purpose after an observed exit records the intent; on a replaced (superseded) row it is a no-op", () => {
      h.seed(seatOf(DEV, [session(1, "exited")])); h.seed(seatOf(QA, [session(11, "superseded")]));
      expect(h.writer.recordStop(DEV, "on-purpose")).toEqual({ kind: "done" });
      expect(must(must(h.reader.seat(DEV)).sessions[0]).stoppedOnPurpose).toBe(true);
      expect(h.writer.recordStop(QA, "on-purpose")).toEqual({ kind: "noop" });
      expect(must(h.reader.seat(QA)).sessions[0]).toMatchObject({ status: "superseded", stoppedOnPurpose: false });
    });

    it("SEAT-INV-4: retiring a stopped row clears the intent, so no state breaks the invariant", () => {
      h.seed(seatOf(DEV, [session(1, "exited", { stoppedOnPurpose: true })]));
      expect(h.writer.supersedeCurrent(DEV)).toEqual({ kind: "done" });
      expect(seatViolations(must(h.reader.seat(DEV)))).toEqual([]);
      expect(must(h.reader.seat(DEV)).sessions[0]).toMatchObject({ status: "superseded", stoppedOnPurpose: false });
    });

    it("a move on a seat with no session is refused; on an unknown seat it is no-seat", () => {
      h.seed(seatOf(DEV));
      expect(h.writer.recordStop(DEV, "on-purpose").kind).toBe("refused");
      expect(h.writer.supersedeCurrent(DEV).kind).toBe("refused");
      expect(h.writer.markStartup(DEV, "ready").kind).toBe("refused");
      expect(h.writer.recordStop(QA, "on-purpose")).toEqual({ kind: "no-seat" });
      expect(h.writer.markStartup(QA, "ready")).toEqual({ kind: "no-seat" });
      expect(h.writer.bindTo(QA, { tmuxSession: "x", tmuxWindow: null, tmuxPane: null })).toEqual({ kind: "no-seat" });
    });

    it("SEAT-INV-4: a fresh launch over a parked row that wrongly carries the stop mark clears it, so no state breaks the invariant", () => {
      h.seed(seatOf(DEV, [session(1, "detached", { stoppedOnPurpose: true })]));
      expect(h.writer.launchFreshSession(DEV, NAME).kind).toBe("launched");
      expect(must(h.reader.seat(DEV)).sessions[0]).toMatchObject({ status: "superseded", stoppedOnPurpose: false });
    });

    it("supersedeCurrent retires the occupant; again it is a no-op", () => {
      h.seed(seatOf(DEV, [session(1, "running")]));
      expect(h.writer.supersedeCurrent(DEV)).toEqual({ kind: "done" });
      expect(h.writer.supersedeCurrent(DEV)).toEqual({ kind: "noop" });
    });

    it("SEAT-INV-5: startup status moves only along its table: pending -> ready is written, the same word is a no-op, ready -> failed is refused", () => {
      h.seed(seatOf(DEV, [session(1, "running")]));
      expect(h.writer.markStartup(DEV, "ready")).toEqual({ kind: "done" });
      expect(must(must(h.reader.seat(DEV)).sessions[0]).startupStatus).toBe("ready");
      expect(h.writer.markStartup(DEV, "ready")).toEqual({ kind: "noop" });
      expect(h.writer.markStartup(DEV, "failed").kind).toBe("refused");
      expect(must(must(h.reader.seat(DEV)).sessions[0]).startupStatus).toBe("ready");
    });

    it("SEAT-INV-5: a startup move is written as asked: pending -> attention_required, then back to ready", () => {
      h.seed(seatOf(DEV, [session(1, "running")]));
      expect(h.writer.markStartup(DEV, "attention_required")).toEqual({ kind: "done" });
      expect(must(must(h.reader.seat(DEV)).sessions[0]).startupStatus).toBe("attention_required");
      expect(h.writer.markStartup(DEV, "ready")).toEqual({ kind: "done" });
      expect(must(must(h.reader.seat(DEV)).sessions[0]).startupStatus).toBe("ready");
    });

    it("SEAT-INV-2: a binding onto a parked session is refused while another row is the live current occupant", () => {
      const parked = sessionName("parked@r1");
      h.seed(seatOf(DEV, [session(1, "detached", { sessionName: parked }), session(2, "running")]));
      expect(h.writer.bindTo(DEV, { tmuxSession: parked, tmuxWindow: null, tmuxPane: null }).kind).toBe("refused");
      expect(must(h.reader.seat(DEV)).binding).toBeNull();
      expect(h.writer.bindTo(DEV, { tmuxSession: NAME, tmuxWindow: null, tmuxPane: null })).toEqual({ kind: "done" });
    });

    it("SEAT-INV-2: a binding onto a LIVE session that is not the current occupant is refused (two live rows; the newest is current)", () => {
      const first = sessionName("live-first@r1");
      h.seed(seatOf(DEV, [session(1, "running", { sessionName: first }), session(2, "idle")]));
      expect(h.writer.bindTo(DEV, { tmuxSession: first, tmuxWindow: null, tmuxPane: null }).kind).toBe("refused");
      expect(must(h.reader.seat(DEV)).binding).toBeNull();
      expect(h.writer.bindTo(DEV, { tmuxSession: NAME, tmuxWindow: null, tmuxPane: null })).toEqual({ kind: "done" });
    });

    it.each(["hc", "external_cli", "unknown"] as const)("binding update preserves an existing %s attachment kind", (attachmentKind) => {
      const binding = { attachmentKind, tmuxSession: NAME, tmuxWindow: "0", tmuxPane: null };
      h.seed(seatOf(DEV, [session(1, "running")], binding), attachmentKind === "unknown" ? "future-kind" : attachmentKind);
      expect(h.writer.bindTo(DEV, { tmuxSession: NAME, tmuxWindow: "1", tmuxPane: null })).toEqual({ kind: "done" });
      expect(h.reader.seat(DEV)?.binding).toMatchObject({ attachmentKind, tmuxWindow: "1" });
    });

    it("SEAT-INV-2: a binding is written for a seat with none, merges with the stored one, and is refused when it names only a closed session", () => {
      const old = sessionName("old-name@r1");
      h.seed(seatOf(DEV, [session(1, "superseded", { sessionName: old }), session(2, "running")]));
      expect(h.writer.bindTo(DEV, { tmuxSession: NAME, tmuxWindow: "0", tmuxPane: null })).toEqual({ kind: "done" });
      expect(h.writer.bindTo(DEV, { tmuxSession: null, tmuxWindow: null, tmuxPane: "%9" })).toEqual({ kind: "done" });
      expect(must(h.reader.seat(DEV)).binding).toEqual({ attachmentKind: "tmux", tmuxSession: NAME, tmuxWindow: "0", tmuxPane: "%9", terminalAddress: null, externalSessionName: null });
      // A null field keeps the stored one (verify-screen N1): re-binding the session with no pane or window leaves the stored pane and window alone.
      expect(h.writer.bindTo(DEV, { tmuxSession: NAME, tmuxWindow: null, tmuxPane: null })).toEqual({ kind: "done" });
      expect(must(h.reader.seat(DEV)).binding).toEqual({ attachmentKind: "tmux", tmuxSession: NAME, tmuxWindow: "0", tmuxPane: "%9", terminalAddress: null, externalSessionName: null });
      expect(h.writer.bindTo(DEV, { tmuxSession: old, tmuxWindow: null, tmuxPane: null }).kind).toBe("refused");
      expect(must(h.reader.seat(DEV)).binding?.tmuxSession).toBe(NAME);
    });

    // workspaces-pocg.10.5: the identity observation writes, behind the writer (the store they replace had no port).
    const VERIFIED: SeatIdentity = { ...MISSING, verdict: "verified", reason: null, evidenceSource: null, observedAt: parseInstant("2026-11-24T12:00:00.000Z") };
    const observed = (id: SeatId) => h.reader.identityOfRig(id.rig).get(id.logicalId);

    it("recordIdentityVerdict stores the whole observation for the seat, the last one replaces it, and no other seat or rig moves", () => {
      const other = seatId(OTHER_RIG, DEV.logicalId);
      h.seed(seatOf(DEV)); h.seed(seatOf(QA)); h.seed(seatOf(other));
      expect(h.writer.recordIdentityVerdict(DEV, MISSING)).toEqual({ kind: "done" });
      expect(observed(DEV)).toEqual(MISSING);
      expect(h.writer.recordIdentityVerdict(DEV, VERIFIED)).toEqual({ kind: "done" });
      expect(observed(DEV)).toEqual(VERIFIED);
      expect(observed(QA)).toBeUndefined();
      expect(observed(other)).toBeUndefined();
    });

    it("recordIdentityVerdict for a seat the rig does not have writes nothing", () => {
      h.seed(seatOf(DEV));
      expect(h.writer.recordIdentityVerdict(QA, MISSING)).toEqual({ kind: "no-seat" });
      expect(h.writer.recordIdentityVerdict(seatId(OTHER_RIG, DEV.logicalId), MISSING)).toEqual({ kind: "no-seat" });
      expect(h.reader.identityOfRig(RIG).size).toBe(0);
      expect(h.reader.identityOfRig(OTHER_RIG).size).toBe(0);
    });

    it("recordIdentityMismatch changes only the verdict and its reason of the stored observation", () => {
      h.seed(seatOf(DEV));
      h.identify(DEV, VERIFIED);
      expect(h.writer.recordIdentityMismatch(DEV, "process_identity_mismatch")).toEqual({ kind: "done" });
      expect(observed(DEV)).toEqual({ ...VERIFIED, verdict: "mismatch", reason: "process_identity_mismatch" });
    });

    it("recordIdentityMismatch on a seat with no observation is a no-op that invents none; on an unknown seat it is no-seat", () => {
      h.seed(seatOf(DEV));
      expect(h.writer.recordIdentityMismatch(DEV, "process_identity_mismatch")).toEqual({ kind: "noop" });
      expect(observed(DEV)).toBeUndefined();
      expect(h.writer.recordIdentityMismatch(QA, "process_identity_mismatch")).toEqual({ kind: "no-seat" });
    });

    it("keepIdentityVerdictsOnly drops the observation of every seat not named, in every rig, and keeps the named ones whole", () => {
      const other = seatId(OTHER_RIG, logicalId("zz.other"));
      h.seed(seatOf(DEV)); h.seed(seatOf(QA)); h.seed(seatOf(other));
      h.identify(DEV, MISSING); h.identify(QA, VERIFIED); h.identify(other, VERIFIED);
      h.writer.keepIdentityVerdictsOnly([DEV]);
      expect(observed(DEV)).toEqual(MISSING);
      expect(observed(QA)).toBeUndefined();
      expect(observed(other)).toBeUndefined();
      h.writer.keepIdentityVerdictsOnly([]);
      expect(observed(DEV)).toBeUndefined();
    });
  });
});

describe("the SQLite read ACL reads a seat at one moment", () => {
  it("a commit by another connection between the reads of one seat is not seen in it", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seat-snapshot-"));
    const file = path.join(dir, "seats.db");
    const reading = createDb(file);
    const writing = createDb(file);
    try {
      migrate(reading, migrationsForFullTestDb);
      reading.prepare("INSERT INTO rigs (id, name) VALUES (?, ?)").run(RIG, "r1");
      reading.prepare("INSERT INTO nodes (id, rig_id, logical_id) VALUES ('N1', ?, 'dev.impl')").run(RIG);
      reading.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES ('S1', 'N1', 'old-session@r1', 'running')").run();
      let fired = false;
      // After the seat's node row is read, a second connection commits a rename of its session: a torn read would show the new name with the old node.
      const realPrepare = reading.prepare.bind(reading);
      vi.spyOn(reading, "prepare").mockImplementation((sql: string) => {
        const statement = realPrepare(sql);
        if (sql.includes('FROM nodes WHERE rig_id = ? AND logical_id = ?')) {
          const realGet = statement.get.bind(statement);
          vi.spyOn(statement, "get").mockImplementation((...args: unknown[]) => {
            const row = realGet(...args);
            if (!fired) { fired = true; writing.prepare("UPDATE sessions SET session_name = 'new-session@r1' WHERE id = 'S1'").run(); }
            return row;
          });
        }
        return statement;
      });
      const racing = reading;
      const seat = must(new SqliteSeatReader(racing).seat(DEV));
      expect(fired).toBe(true);
      expect(seat.sessions.map((s) => s.sessionName)).toEqual(["old-session@r1"]);
      expect(must(new SqliteSeatReader(reading).seat(DEV)).sessions.map((s) => s.sessionName)).toEqual(["new-session@r1"]);
    } finally { reading.close(); writing.close(); for (const name of fs.readdirSync(dir)) fs.unlinkSync(path.join(dir, name)); fs.rmdirSync(dir); }
  });
});

describe("the SQLite read ACL reads every seat of a rig at one moment", () => {
  it("a commit by another connection after the rig's node list is read is not seen in any of its seats", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seats-snapshot-"));
    const file = path.join(dir, "seats.db");
    const reading = createDb(file);
    const writing = createDb(file);
    try {
      migrate(reading, migrationsForFullTestDb);
      reading.prepare("INSERT INTO rigs (id, name) VALUES (?, ?)").run(RIG, "r1");
      reading.prepare("INSERT INTO nodes (id, rig_id, logical_id) VALUES ('N1', ?, 'dev.impl')").run(RIG);
      reading.prepare("INSERT INTO nodes (id, rig_id, logical_id) VALUES ('N2', ?, 'dev.qa')").run(RIG);
      reading.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES ('S1', 'N1', 'old-impl@r1', 'running')").run();
      reading.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES ('S2', 'N2', 'old-qa@r1', 'running')").run();
      let fired = false;
      // After the rig's node list is read, a second connection commits a rename of both sessions: a torn read would show the new names.
      const realPrepare = reading.prepare.bind(reading);
      vi.spyOn(reading, "prepare").mockImplementation((sql: string) => {
        const statement = realPrepare(sql);
        if (sql.includes('FROM nodes WHERE rig_id = ? ORDER BY logical_id')) {
          const realAll = statement.all.bind(statement);
          vi.spyOn(statement, "all").mockImplementation((...args: unknown[]) => {
            const rows = realAll(...args);
            if (!fired) { fired = true; writing.prepare("UPDATE sessions SET session_name = session_name || '-renamed'").run(); }
            return rows;
          });
        }
        return statement;
      });
      const seats = new SqliteSeatReader(reading).seatsOfRig(RIG);
      expect(fired).toBe(true);
      expect(seats.flatMap((x) => x.sessions.map((y) => y.sessionName))).toEqual(["old-impl@r1", "old-qa@r1"]);
      expect(new SqliteSeatReader(reading).seatsOfRig(RIG).flatMap((x) => x.sessions.map((y) => y.sessionName))).toEqual(["old-impl@r1-renamed", "old-qa@r1-renamed"]);
    } finally { reading.close(); writing.close(); for (const name of fs.readdirSync(dir)) fs.unlinkSync(path.join(dir, name)); fs.rmdirSync(dir); }
  });
});

describe("the SQLite read ACL, defensive reads", () => {
  it("a database without the verdict table has no identity observations, not a crash", () => {
    const db = createFullTestDb();
    try {
      db.exec("DROP TABLE seat_identity_verdicts");
      expect(new SqliteSeatReader(db).identityOfRig(RIG).size).toBe(0);
    } finally { db.close(); }
  });
});

describe("the SQLite read ACL refuses a corrupt stored word instead of minting a status", () => {
  it("names the session whose status or startup status is not in the vocabulary", () => {
    const db = createFullTestDb();
    try {
      db.prepare("INSERT INTO rigs (id, name) VALUES (?, ?)").run(RIG, "r1");
      db.prepare("INSERT INTO nodes (id, rig_id, logical_id) VALUES ('N1', ?, 'dev.impl')").run(RIG);
      db.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES ('S1', 'N1', 'dev-impl@r1', 'zombie')").run();
      const reader = new SqliteSeatReader(db);
      expect(() => reader.seat(DEV)).toThrow(/session S1 holds the status "zombie"/);
      db.prepare("UPDATE sessions SET status = 'running', startup_status = 'confused' WHERE id = 'S1'").run();
      expect(() => reader.seat(DEV)).toThrow(/session S1 holds the startup status "confused"/);
    } finally { db.close(); }
  });

  it("a runtime outside the closed set reads as no runtime, never as a made-up one", () => {
    const db = createFullTestDb();
    try {
      db.prepare("INSERT INTO rigs (id, name) VALUES (?, ?)").run(RIG, "r1");
      db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime) VALUES ('N1', ?, 'dev.impl', 'claude')").run(RIG);
      expect(must(new SqliteSeatReader(db).seat(DEV)).runtime).toBeNull();
    } finally { db.close(); }
  });
});
