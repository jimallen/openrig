// workspaces-pocg.10.7 (F019-S1 seam): pins the SeatWriter aggregate commands (SEAT-INV-1..5)
// across both InMemorySeats and SqliteSeatWriter + SqliteSeatReader, plus the single SQLite binding writer boundary.
import { readFileSync } from "node:fs";
import type Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SqliteSeatReader } from "../src/adapters/sqlite-seat-reader.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { logicalId } from "../src/domain/logical-id.js";
import { nodeId } from "../src/domain/node-id.js";
import { rigId, type RigId } from "../src/domain/rig-id.js";
import {
  planBinding,
  planDetach,
  planFreshLaunch,
  planStartup,
  seatId,
  seatViolations,
  type Seat,
  type SeatBinding,
  type SeatBindingExact,
  type SeatId,
  type SeatIdentity,
  type SeatSession,
} from "../src/domain/seat/seat.js";
import type { SeatReader } from "../src/domain/seat/seat-reader.js";
import type { SeatWriter } from "../src/domain/seat/seat-writer.js";
import { sessionName } from "../src/domain/session-name.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import type { SessionStatus } from "../src/domain/session-status.js";
import { parseInstant } from "../src/domain/time-values.js";
import type { RigEvent } from "../src/domain/rig-event-types.js";
import { InMemorySeats } from "./helpers/in-memory-seats.js";
import { createFullTestDb } from "./helpers/test-app.js";
import { must } from "./helpers/must.js";

const RIG = rigId("RIG-F019");
const DEV = seatId(RIG, logicalId("dev.impl"));
const MISSING_SEAT = seatId(RIG, logicalId("dev.missing"));
const NAME = sessionName("dev-impl@r1");
const ALT_NAME = sessionName("dev-alt@r1");
const OLD_NAME = sessionName("dev-old@r1");

function sess(n: number, status: SessionStatus, over: Partial<SeatSession> = {}): SeatSession {
  return {
    sessionId: `${"0".repeat(24)}${String(n).padStart(2, "0")}`,
    sessionName: NAME,
    status,
    startupStatus: "pending",
    stoppedOnPurpose: false,
    ...over,
  };
}

function bindingOf(over: Partial<SeatBinding> = {}): SeatBinding {
  return {
    attachmentKind: "tmux",
    tmuxSession: NAME,
    tmuxWindow: "0",
    tmuxPane: "%1",
    terminalAddress: null,
    externalSessionName: null,
    ...over,
  };
}

function seatOf(id: SeatId = DEV, sessions: SeatSession[] = [], binding: SeatBinding | null = null): Seat {
  return { id, runtime: "claude-code", sessions, binding };
}

interface SeamHarness {
  readonly kind: "in-memory" | "sqlite";
  readonly reader: SeatReader;
  readonly writer: SeatWriter;
  readonly db: Database.Database | null;
  seed(seat: Seat): void;
  close(): void;
}

function makeFakeHarness(): SeamHarness {
  const fake = new InMemorySeats();
  fake.addRig(RIG, { name: "r1", archived: false });
  return {
    kind: "in-memory",
    reader: fake,
    writer: fake,
    db: null,
    seed: (seat) => { fake.add(seat); },
    close: () => undefined,
  };
}

function makeSqliteHarness(): SeamHarness {
  const db = createFullTestDb();
  const seededRigs: Set<RigId> = new Set();
  return {
    kind: "sqlite",
    reader: new SqliteSeatReader(db),
    writer: new SqliteSeatWriter(db, new SessionRegistry(new SqliteSessionRecords(db))),
    db,
    seed(seat) {
      if (!seededRigs.has(seat.id.rig)) {
        db.prepare("INSERT INTO rigs (id, name) VALUES (?, ?)").run(seat.id.rig, "r1");
        seededRigs.add(seat.id.rig);
      }
      const nId = `NODE-${seat.id.rig}-${seat.id.logicalId}`;
      db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime) VALUES (?, ?, ?, ?)").run(
        nId,
        seat.id.rig,
        seat.id.logicalId,
        seat.runtime,
      );
      for (const s of seat.sessions) {
        db.prepare(
          "INSERT INTO sessions (id, node_id, session_name, status, startup_status, intentionally_stopped) VALUES (?, ?, ?, ?, ?, ?)",
        ).run(s.sessionId, nId, s.sessionName, s.status, s.startupStatus, s.stoppedOnPurpose ? 1 : 0);
      }
      if (seat.binding) {
        db.prepare(
          "INSERT INTO bindings (id, node_id, attachment_type, tmux_session, tmux_window, tmux_pane, terminal_address, external_session_name) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        ).run(
          `B-${nId}`,
          nId,
          seat.binding.attachmentKind,
          seat.binding.tmuxSession,
          seat.binding.tmuxWindow,
          seat.binding.tmuxPane,
          seat.binding.terminalAddress,
          seat.binding.externalSessionName,
        );
      }
    },
    close: () => db.close(),
  };
}

const UNRESOLVED_VERDICT: SeatIdentity = {
  verdict: "pane_missing",
  evidenceSource: "tmux_session",
  reason: "session_missing",
  evidence: { registeredPane: null, observedPid: null, observedCommand: null, matchedLayer: null },
  sessionName: NAME,
  observedAt: parseInstant("2026-12-07T06:00:00.000Z"),
};

describe.each([
  ["in-memory fake", makeFakeHarness],
  ["SQLite ACL", makeSqliteHarness],
] as const)("workspaces-pocg.10.7 F019-S1 SeatWriter seam (%s)", (_label, make) => {
  let h: SeamHarness;
  beforeEach(() => {
    h = make();
  });
  afterEach(() => {
    h.close();
  });

  it("SEAT-INV-2: bindTo persists hc terminalAddress, clears cross-transport fields on switch, and refuses illegal transport mixes", () => {
    h.seed(seatOf(DEV, [sess(1, "running")]));

    // hc binding: writes attachmentKind='hc' + terminalAddress, never a tmux pane
    expect(
      h.writer.bindTo(DEV, {
        attachmentKind: "hc",
        tmuxSession: NAME,
        tmuxWindow: null,
        tmuxPane: null,
        terminalAddress: "t9",
      }),
    ).toEqual({ kind: "done" });
    expect(h.reader.seat(DEV)?.binding).toEqual({
      attachmentKind: "hc",
      tmuxSession: NAME,
      tmuxWindow: null,
      tmuxPane: null,
      terminalAddress: "t9",
      externalSessionName: null,
    });

    // Illegal mix: hc with tmuxPane is refused and leaves stored binding intact
    const badHc = h.writer.bindTo(DEV, {
      attachmentKind: "hc",
      tmuxSession: NAME,
      tmuxWindow: null,
      tmuxPane: "%4",
      terminalAddress: "t10",
    });
    expect(badHc.kind).toBe("refused");
    expect(h.reader.seat(DEV)?.binding?.terminalAddress).toBe("t9");

    // Switch hc -> tmux: clears stale terminalAddress and persists tmux pane/window
    expect(
      h.writer.bindTo(DEV, {
        attachmentKind: "tmux",
        tmuxSession: NAME,
        tmuxWindow: "2",
        tmuxPane: "%8",
      }),
    ).toEqual({ kind: "done" });
    expect(h.reader.seat(DEV)?.binding).toEqual({
      attachmentKind: "tmux",
      tmuxSession: NAME,
      tmuxWindow: "2",
      tmuxPane: "%8",
      terminalAddress: null,
      externalSessionName: null,
    });

    // Illegal mix: tmux with terminalAddress is refused and leaves stored binding intact
    const badTmux = h.writer.bindTo(DEV, {
      attachmentKind: "tmux",
      tmuxSession: NAME,
      tmuxWindow: "2",
      tmuxPane: "%8",
      terminalAddress: "t99",
    });
    expect(badTmux.kind).toBe("refused");
    expect(h.reader.seat(DEV)?.binding?.terminalAddress).toBeNull();

    // Switch tmux -> hc: clears stale tmuxWindow and tmuxPane
    expect(
      h.writer.bindTo(DEV, {
        attachmentKind: "hc",
        tmuxSession: NAME,
        tmuxWindow: null,
        tmuxPane: null,
        terminalAddress: "t12",
      }),
    ).toEqual({ kind: "done" });
    expect(h.reader.seat(DEV)?.binding).toEqual({
      attachmentKind: "hc",
      tmuxSession: NAME,
      tmuxWindow: null,
      tmuxPane: null,
      terminalAddress: "t12",
      externalSessionName: null,
    });
  });

  it("SEAT-INV-2: clearBinding and replaceBinding enforce exact non-merging replacement and reject closed/non-current targets", () => {
    h.seed(
      seatOf(
        DEV,
        [sess(1, "superseded", { sessionName: OLD_NAME }), sess(2, "running")],
        bindingOf({ tmuxSession: NAME, tmuxWindow: "3", tmuxPane: "%7" }),
      ),
    );

    // replaceBinding overwrites exact fields without merging prior window/pane
    expect(
      h.writer.replaceBinding(DEV, {
        attachmentKind: "tmux",
        tmuxSession: NAME,
        tmuxWindow: null,
        tmuxPane: "%9",
        terminalAddress: null,
        externalSessionName: null,
      }),
    ).toEqual({ kind: "done" });
    expect(h.reader.seat(DEV)?.binding).toEqual({
      attachmentKind: "tmux",
      tmuxSession: NAME,
      tmuxWindow: null,
      tmuxPane: "%9",
      terminalAddress: null,
      externalSessionName: null,
    });

    // replaceBinding refuses a closed session name without wiping existing binding
    expect(
      h.writer.replaceBinding(DEV, {
        attachmentKind: "tmux",
        tmuxSession: OLD_NAME,
        tmuxWindow: null,
        tmuxPane: "%1",
        terminalAddress: null,
        externalSessionName: null,
      }).kind,
    ).toBe("refused");
    expect(h.reader.seat(DEV)?.binding?.tmuxPane).toBe("%9");

    // replaceBinding(null) clears the binding; second clearBinding is noop; unknown seat is no-seat
    expect(h.writer.replaceBinding(DEV, null)).toEqual({ kind: "done" });
    expect(h.reader.seat(DEV)?.binding).toBeNull();
    expect(h.writer.clearBinding(DEV)).toEqual({ kind: "noop" });
    expect(h.writer.clearBinding(MISSING_SEAT)).toEqual({ kind: "no-seat" });
    expect(h.writer.replaceBinding(MISSING_SEAT, null)).toEqual({ kind: "no-seat" });

    // Re-bind then clearBinding removes it cleanly
    expect(
      h.writer.bindTo(DEV, { attachmentKind: "hc", tmuxSession: NAME, tmuxWindow: null, tmuxPane: null, terminalAddress: "t3" }),
    ).toEqual({ kind: "done" });
    expect(h.writer.clearBinding(DEV)).toEqual({ kind: "done" });
    expect(h.reader.seat(DEV)?.binding).toBeNull();
  });

  it("SEAT-INV-2: replaceBinding with rollbackOfSessionId excludes only the aborted session while still enforcing closed-history and transport hygiene", () => {
    const aborted = sess(1, "superseded", { sessionName: NAME });
    h.seed(seatOf(DEV, [aborted], null));

    const prior: SeatBindingExact = {
      attachmentKind: "tmux",
      tmuxSession: NAME,
      tmuxWindow: null,
      tmuxPane: "%5",
      terminalAddress: null,
      externalSessionName: null,
    };

    // Without rollbackOfSessionId, SEAT-INV-2 refuses because the only row for NAME is closed.
    expect(h.writer.replaceBinding(DEV, prior).kind).toBe("refused");

    // Excluding the aborted session itself restores the regrown-seat prior binding cleanly.
    expect(h.writer.replaceBinding(DEV, prior, { rollbackOfSessionId: aborted.sessionId })).toEqual({ kind: "done" });
    expect(h.reader.seat(DEV)?.binding).toEqual(prior);

    // Cross-transport hygiene is still enforced even with rollbackOfSessionId.
    expect(
      h.writer.replaceBinding(
        DEV,
        {
          attachmentKind: "hc",
          tmuxSession: NAME,
          tmuxWindow: null,
          tmuxPane: "%5",
          terminalAddress: "t9",
          externalSessionName: null,
        },
        { rollbackOfSessionId: aborted.sessionId },
      ).kind,
    ).toBe("refused");

    // A pre-existing closed row (distinct from rollbackOfSessionId) is still refused.
    const dev2 = seatId(RIG, logicalId("dev-2"));
    const priorClosed = sess(2, "exited", { sessionName: OLD_NAME });
    const aborted2 = sess(3, "superseded", { sessionName: NAME });
    h.seed(seatOf(dev2, [priorClosed, aborted2], null));
    expect(
      h.writer.replaceBinding(
        dev2,
        {
          attachmentKind: "tmux",
          tmuxSession: OLD_NAME,
          tmuxWindow: null,
          tmuxPane: "%2",
          terminalAddress: null,
          externalSessionName: null,
        },
        { rollbackOfSessionId: aborted2.sessionId },
      ).kind,
    ).toBe("refused");
  });

  it("workspaces-bfhvm: rollbackLaunchAttempt keeps replaceBinding's rollback exemption for the launched row, and clears a prior binding SEAT-INV-2 still refuses", () => {
    const launched = sess(1, "running", { sessionName: NAME });
    h.seed(seatOf(DEV, [launched], bindingOf({ tmuxPane: "%9" })));
    const prior: SeatBindingExact = { attachmentKind: "tmux", tmuxSession: NAME, tmuxWindow: null, tmuxPane: "%5", terminalAddress: null, externalSessionName: null };
    expect(h.writer.rollbackLaunchAttempt(DEV, { supersedeCurrent: true, priorSessions: [], priorBinding: prior, rolledBackSessionId: launched.sessionId }))
      .toEqual({ kind: "done", sessionRefusals: [], bindingRefusal: null });
    const seat = must(h.reader.seat(DEV));
    expect(must(seat.sessions[0]).status).toBe("superseded");
    expect(seat.binding).toEqual(prior);

    // Without the exemption the same binding names only a closed row: refused, and cleared in the same write.
    const dev2 = seatId(RIG, logicalId("dev-2"));
    const launched2 = sess(2, "running", { sessionName: NAME });
    h.seed(seatOf(dev2, [launched2], bindingOf({ tmuxPane: "%9" })));
    const out = h.writer.rollbackLaunchAttempt(dev2, { supersedeCurrent: true, priorSessions: [], priorBinding: prior });
    expect(out.kind).toBe("done");
    if (out.kind !== "done") return;
    expect(out.bindingRefusal).toContain("closed");
    const seat2 = must(h.reader.seat(dev2));
    expect(seat2.binding).toBeNull();
    expect(seatViolations(seat2)).toEqual([]);
  });

  it("workspaces-bfhvm: rollbackLaunchAttempt puts the prior live row and its binding back in one write, and a refused supersede writes nothing", () => {
    const prior = sess(1, "superseded", { sessionName: OLD_NAME });
    const launched = sess(2, "running", { sessionName: NAME });
    h.seed(seatOf(DEV, [prior, launched], bindingOf({ tmuxPane: "%9" })));
    const priorBinding: SeatBindingExact = { attachmentKind: "tmux", tmuxSession: OLD_NAME, tmuxWindow: null, tmuxPane: "%2", terminalAddress: null, externalSessionName: null };
    expect(h.writer.rollbackLaunchAttempt(DEV, { supersedeCurrent: true, priorSessions: [{ sessionId: prior.sessionId, status: "running" }], priorBinding }))
      .toEqual({ kind: "done", sessionRefusals: [], bindingRefusal: null });
    const seat = must(h.reader.seat(DEV));
    expect(seat.sessions.map((s) => [s.sessionId, s.status])).toEqual([[prior.sessionId, "running"], [launched.sessionId, "superseded"]]);
    expect(seat.binding).toEqual(priorBinding);
    expect(seatViolations(seat)).toEqual([]);

    // No session at all: the supersede is refused and nothing at all is written (the binding stays as it was).
    const dev3 = seatId(RIG, logicalId("dev-3"));
    const kept = bindingOf({ tmuxSession: ALT_NAME, tmuxPane: "%3" });
    h.seed(seatOf(dev3, [], kept));
    const refused = h.writer.rollbackLaunchAttempt(dev3, { supersedeCurrent: true, priorSessions: [], priorBinding });
    expect(refused.kind).toBe("refused");
    expect(must(h.reader.seat(dev3)).sessions).toEqual([]);
    expect(must(h.reader.seat(dev3)).binding?.tmuxPane).toBe("%3");
    expect(h.writer.rollbackLaunchAttempt(MISSING_SEAT, { supersedeCurrent: true, priorSessions: [] })).toEqual({ kind: "no-seat" });

    // A prior row that is not the seat's is refused by its own plan and named; the rest of the rollback still lands.
    const dev4 = seatId(RIG, logicalId("dev-4"));
    const launched4 = sess(4, "running", { sessionName: NAME });
    h.seed(seatOf(dev4, [launched4], bindingOf({ tmuxPane: "%9" })));
    const foreign = "9".repeat(26);
    const named = h.writer.rollbackLaunchAttempt(dev4, { supersedeCurrent: true, priorSessions: [{ sessionId: foreign, status: "running" }], priorBinding: null });
    expect(named.kind).toBe("done");
    if (named.kind !== "done") return;
    expect(named.sessionRefusals).toHaveLength(1);
    expect(named.sessionRefusals[0]).toContain("session " + foreign);
    expect(must(h.reader.seat(dev4)).sessions.map((s) => s.status)).toEqual(["superseded"]);
    expect(must(h.reader.seat(dev4)).binding).toBeNull();
  });

  // review-285 F1: a thrown storage fault at ANY write inside the rollback propagates and leaves the seat exactly as it was (a modelled
  // refusal is still reported, not thrown). Each case throws at one write position, on both the SQLite writer and the fake.
  it.each([
    ["the supersede", "supersedeCurrent", 1, false],
    ["the first row restore", "restoreSessionRow", 1, false],
    ["the second row restore", "restoreSessionRow", 2, false],
    ["the binding replace", "replaceBinding", 1, false],
    ["the binding clear after a refused binding", "clearBinding", 1, true],
  ] as const)("workspaces-bfhvm: a fault at %s throws and leaves the seat exactly as before", (_label, method, nth, refusedBinding) => {
    const prior1 = sess(1, "superseded", { sessionName: OLD_NAME });
    const prior2 = sess(2, "superseded", { sessionName: ALT_NAME });
    const launched = sess(3, "running", { sessionName: NAME });
    h.seed(seatOf(DEV, [prior1, prior2, launched], bindingOf({ tmuxPane: "%9" })));
    const before = must(h.reader.seat(DEV));
    let calls = 0;
    const inject = <A extends unknown[], R>(original: (...args: A) => R) => (...args: A): R => {
      calls += 1;
      if (calls === nth) throw new Error("injected storage fault");
      return original(...args);
    };
    const w = h.writer;
    if (method === "supersedeCurrent") vi.spyOn(w, "supersedeCurrent").mockImplementation(inject(w.supersedeCurrent.bind(w)));
    else if (method === "restoreSessionRow") vi.spyOn(w, "restoreSessionRow").mockImplementation(inject(w.restoreSessionRow.bind(w)));
    else if (method === "replaceBinding") vi.spyOn(w, "replaceBinding").mockImplementation(inject(w.replaceBinding.bind(w)));
    else vi.spyOn(w, "clearBinding").mockImplementation(inject(w.clearBinding.bind(w)));
    const priorBinding: SeatBindingExact = refusedBinding
      ? { attachmentKind: "tmux", tmuxSession: NAME, tmuxWindow: null, tmuxPane: "%5", terminalAddress: null, externalSessionName: null }
      : { attachmentKind: "tmux", tmuxSession: OLD_NAME, tmuxWindow: null, tmuxPane: "%2", terminalAddress: null, externalSessionName: null };
    expect(() => h.writer.rollbackLaunchAttempt(DEV, {
      supersedeCurrent: true,
      priorSessions: [{ sessionId: prior1.sessionId, status: "running" }, { sessionId: prior2.sessionId, status: "superseded" }],
      priorBinding,
    })).toThrow("injected storage fault");
    expect(calls, "the injected position was reached").toBeGreaterThanOrEqual(nth);
    expect(h.reader.seat(DEV)).toEqual(before);
  });

  it("workspaces-bfhvm: a fault in the binding step rolls the supersede and the row restores back too, so the seat is never left on the superseded launch", () => {
    const prior = sess(1, "superseded", { sessionName: OLD_NAME });
    const launched = sess(2, "running", { sessionName: NAME });
    const launchBinding = bindingOf({ tmuxPane: "%9" });
    h.seed(seatOf(DEV, [prior, launched], launchBinding));
    vi.spyOn(h.writer, "replaceBinding").mockImplementation(() => { throw new Error("injected binding fault"); });
    expect(() => h.writer.rollbackLaunchAttempt(DEV, {
      supersedeCurrent: true,
      priorSessions: [{ sessionId: prior.sessionId, status: "running" }],
      priorBinding: { attachmentKind: "tmux", tmuxSession: OLD_NAME, tmuxWindow: null, tmuxPane: "%2", terminalAddress: null, externalSessionName: null },
    })).toThrow("injected binding fault");
    const seat = must(h.reader.seat(DEV));
    expect(seat.sessions.map((s) => [s.sessionId, s.status])).toEqual([[prior.sessionId, "superseded"], [launched.sessionId, "running"]]);
    expect(seat.binding?.tmuxPane).toBe("%9");
    expect(seatViolations(seat)).toEqual([]);
  });

  it("SEAT-INV-3: supersedeForFreshLaunch routes through planFreshLaunch (live + detached superseded, closed untouched) and optionally clears binding", () => {
    const rows = [
      sess(1, "exited", { stoppedOnPurpose: true }),
      sess(2, "detached"),
      sess(3, "running"),
      sess(4, "idle"),
      sess(5, "superseded"),
    ];
    h.seed(seatOf(DEV, rows, bindingOf({ tmuxSession: NAME })));

    const out = h.writer.supersedeForFreshLaunch(DEV, { clearBinding: true });
    expect(out).toEqual({
      kind: "done",
      superseded: [must(rows[1]).sessionId, must(rows[2]).sessionId, must(rows[3]).sessionId],
    });
    const after = must(h.reader.seat(DEV));
    expect(after.sessions.map((s) => s.status)).toEqual(["exited", "superseded", "superseded", "superseded", "superseded"]);
    expect(must(after.sessions[0]).stoppedOnPurpose).toBe(true);
    expect(after.binding).toBeNull();
    expect(seatViolations(after)).toEqual([]);

    // Repeating when nothing is live/detached and binding is already null is noop
    expect(h.writer.supersedeForFreshLaunch(DEV, { clearBinding: true })).toEqual({ kind: "noop", superseded: [] });
    expect(h.writer.supersedeForFreshLaunch(MISSING_SEAT)).toEqual({ kind: "no-seat" });
  });

  it("SEAT-INV-3 + SEAT-INV-2: reconcileClaimedSeat supersedes live AND detached rows via planFreshLaunch, registers running/ready session, binds, records verdict/event atomically, and rolls back on refusal", () => {
    const rows = [sess(1, "exited"), sess(2, "detached", { sessionName: OLD_NAME }), sess(3, "running")];
    h.seed(seatOf(DEV, rows));

    // Invalid binding refuses and rolls back ALL writes (no supersede, no registered session, no verdict)
    const refused = h.writer.reconcileClaimedSeat(DEV, {
      sessionName: ALT_NAME,
      binding: { attachmentKind: "hc", tmuxSession: ALT_NAME, tmuxWindow: null, tmuxPane: "%bad", terminalAddress: "t5" },
      identityVerdict: UNRESOLVED_VERDICT,
    });
    expect(refused.kind).toBe("refused");
    const unchanged = must(h.reader.seat(DEV));
    expect(unchanged.sessions.map((s) => s.status)).toEqual(["exited", "detached", "running"]);
    expect(unchanged.binding).toBeNull();
    expect(h.reader.identityOfRig(RIG).get(DEV.logicalId)).toBeUndefined();

    // Valid reconcileClaimedSeat commits atomically
    const reconcileEvent: RigEvent = {
      type: "node.reconciled",
      rigId: RIG,
      nodeId: nodeId(`NODE-${RIG}-${DEV.logicalId}`),
      logicalId: DEV.logicalId,
      sessionName: ALT_NAME,
    };
    const out = h.writer.reconcileClaimedSeat(DEV, {
      sessionName: ALT_NAME,
      binding: { attachmentKind: "hc", tmuxSession: ALT_NAME, tmuxWindow: null, tmuxPane: null, terminalAddress: "t7" },
      identityVerdict: UNRESOLVED_VERDICT,
      event: reconcileEvent,
    });
    expect(out.kind).toBe("reconciled");
    if (out.kind !== "reconciled") return;
    expect(out.superseded).toEqual([must(rows[1]).sessionId, must(rows[2]).sessionId]);
    const after = must(h.reader.seat(DEV));
    expect(after.sessions.map((s) => [s.status, s.startupStatus])).toEqual([
      ["exited", "pending"],
      ["superseded", "pending"],
      ["superseded", "pending"],
      ["running", "ready"],
    ]);
    expect(after.sessions.at(-1)?.sessionId).toBe(out.sessionId);
    expect(after.binding).toEqual({
      attachmentKind: "hc",
      tmuxSession: ALT_NAME,
      tmuxWindow: null,
      tmuxPane: null,
      terminalAddress: "t7",
      externalSessionName: null,
    });
    expect(h.reader.identityOfRig(RIG).get(DEV.logicalId)).toEqual(UNRESOLVED_VERDICT);
    expect(seatViolations(after)).toEqual([]);
    if (h.kind === "sqlite") {
      expect(out.persistedEvent).not.toBeNull();
      expect(out.persistedEvent?.type).toBe("node.reconciled");
    }

    expect(
      h.writer.reconcileClaimedSeat(MISSING_SEAT, {
        sessionName: ALT_NAME,
        binding: { attachmentKind: "tmux", tmuxSession: ALT_NAME, tmuxWindow: null, tmuxPane: "%1" },
      }),
    ).toEqual({ kind: "no-seat" });
  });

  it("SEAT-INV-4: recordDetached detaches live occupant (optionally clearing binding) and leaves exited stopped-on-purpose rows untouched (noop)", () => {
    h.seed(seatOf(DEV, [sess(1, "running")], bindingOf({ tmuxSession: NAME })));
    expect(h.writer.recordDetached(DEV, { clearBinding: true })).toEqual({ kind: "done" });
    expect(h.reader.seat(DEV)?.sessions[0]?.status).toBe("detached");
    expect(h.reader.seat(DEV)?.binding).toBeNull();

    // Already detached with no binding is noop
    expect(h.writer.recordDetached(DEV, { clearBinding: true })).toEqual({ kind: "noop" });

    // An already-exited stopped-on-purpose seat is a SessionStatus noop (preserves status + stoppedOnPurpose)
    const stoppedSeat = seatId(RIG, logicalId("dev.stopped"));
    h.seed(seatOf(stoppedSeat, [sess(10, "exited", { stoppedOnPurpose: true })], bindingOf({ tmuxSession: NAME })));
    expect(h.writer.recordDetached(stoppedSeat)).toEqual({ kind: "noop" });
    expect(h.reader.seat(stoppedSeat)?.sessions[0]).toMatchObject({ status: "exited", stoppedOnPurpose: true });
    expect(h.reader.seat(stoppedSeat)?.binding?.tmuxSession).toBe(NAME);

    // clearBinding: true still clears a stale binding while leaving exited + stoppedOnPurpose intact
    expect(h.writer.recordDetached(stoppedSeat, { clearBinding: true })).toEqual({ kind: "done" });
    expect(h.reader.seat(stoppedSeat)?.sessions[0]).toMatchObject({ status: "exited", stoppedOnPurpose: true });
    expect(h.reader.seat(stoppedSeat)?.binding).toBeNull();

    // A seat with no session refuses
    const emptySeat = seatId(RIG, logicalId("dev.empty"));
    h.seed(seatOf(emptySeat, []));
    expect(h.writer.recordDetached(emptySeat).kind).toBe("refused");
    expect(h.writer.recordDetached(MISSING_SEAT)).toEqual({ kind: "no-seat" });
  });

  it("SEAT-INV-5: markStartup honors onlyFrom guard and stamps completedAt when transitioning to ready", () => {
    h.seed(seatOf(DEV, [sess(1, "running", { startupStatus: "pending" })]));
    const completedAt = parseInstant("2026-12-07T06:05:00.000Z");

    // onlyFrom excludes pending -> noop, state unchanged
    expect(h.writer.markStartup(DEV, "ready", { onlyFrom: ["failed", "attention_required"], completedAt })).toEqual({
      kind: "noop",
    });
    expect(h.reader.seat(DEV)?.sessions[0]?.startupStatus).toBe("pending");

    // Move to attention_required, then onlyFrom allows transition to ready with completedAt
    expect(h.writer.markStartup(DEV, "attention_required")).toEqual({ kind: "done" });
    expect(h.writer.markStartup(DEV, "ready", { onlyFrom: ["failed", "attention_required"], completedAt })).toEqual({
      kind: "done",
    });
    expect(h.reader.seat(DEV)?.sessions[0]?.startupStatus).toBe("ready");
    if (h.db) {
      const row = h.db.prepare("SELECT startup_completed_at FROM sessions WHERE id = ?").get(sess(1, "running").sessionId) as {
        startup_completed_at: string | null;
      };
      expect(row.startup_completed_at).toBe(completedAt);
    }

    // ready -> failed remains refused
    expect(h.writer.markStartup(DEV, "failed").kind).toBe("refused");
  });
});

describe("workspaces-pocg.10.7 pure Seat aggregate planners & SQLite single-binding-writer boundary", () => {
  it("planDetach, planStartup(onlyFrom), planBinding(hc/tmux), and planFreshLaunch enforce Seat invariants purely", () => {
    const running = seatOf(DEV, [sess(1, "running", { startupStatus: "pending" })]);
    expect(planDetach(running)).toMatchObject({ kind: "move", verdict: { kind: "allowed" } });
    expect(planDetach(seatOf(DEV, [sess(1, "exited", { stoppedOnPurpose: true })]))).toMatchObject({
      kind: "move",
      verdict: { kind: "noop" },
    });
    expect(planStartup(running, "ready", { onlyFrom: ["failed"] })).toMatchObject({
      kind: "startup",
      verdict: { kind: "noop" },
    });
    expect(
      planBinding(running, { attachmentKind: "hc", tmuxSession: NAME, tmuxWindow: null, tmuxPane: "%1", terminalAddress: "t1" })
        .kind,
    ).toBe("refused");
    expect(
      planBinding(running, { attachmentKind: "tmux", tmuxSession: NAME, tmuxWindow: "0", tmuxPane: "%1", terminalAddress: "t1" })
        .kind,
    ).toBe("refused");
    expect(planFreshLaunch(seatOf(DEV, [sess(1, "detached"), sess(2, "running"), sess(3, "exited")])).supersede).toHaveLength(2);
  });

  it("SqliteSeatWriter delegates all binding SQL to sqlite-seat-binding.ts (zero inline INSERT/UPDATE/DELETE bindings SQL)", () => {
    const writerSrc = readFileSync(new URL("../src/adapters/sqlite-seat-writer.ts", import.meta.url).pathname, "utf8");
    expect(writerSrc).not.toMatch(/(INSERT INTO|UPDATE|DELETE FROM)\s+bindings\b/);
    expect(writerSrc).toMatch(/from "\.\/sqlite-seat-binding\.js"/);
  });
});
