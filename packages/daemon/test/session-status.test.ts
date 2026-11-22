// workspaces-pocg.6: the SessionStatus value object owns the legal moves of a session row's status (build-arch's table, agreed
// 2026-11-22). The expected matrix is written out cell by cell here, independently of the module, so a change to the table shows
// as a changed row, not as a changed oracle.
import { describe, expect, it } from "vitest";
import {
  canTransition, CLOSED_SESSION_STATUSES, INACTIVE_SESSION_STATUSES, isClosedSessionStatus, isInactiveSessionStatus, isLiveSessionStatus,
  isSessionStatus, LIVE_SESSION_STATUSES, SESSION_STATUSES, sqlStatusList, type SessionStatus,
} from "../src/domain/session-status.js";

type Cell = "allowed" | "noop" | "refused";
const ORDER: readonly SessionStatus[] = ["unknown", "running", "idle", "exited", "detached", "superseded"];
// rows = from, columns = to, in ORDER. The legal moves are only those a writer produces plus the source states a stored row can be in:
//   unknown -> running | exited | detached | superseded      running -> exited | detached | superseded
//   idle -> running | exited | detached | superseded         detached | exited -> superseded (a relaunch replaces a parked row; a fresh
//   every other write onto an inactive row is a no-op         launch stops its predecessor, then supersedes that same row)
const EXPECTED: Record<SessionStatus, Record<SessionStatus, Cell>> = {
  unknown:    { unknown: "noop",    running: "allowed", idle: "refused", exited: "allowed", detached: "allowed", superseded: "allowed" },
  running:    { unknown: "refused", running: "noop",    idle: "refused", exited: "allowed", detached: "allowed", superseded: "allowed" },
  idle:       { unknown: "refused", running: "allowed", idle: "noop",    exited: "allowed", detached: "allowed", superseded: "allowed" },
  exited:     { unknown: "refused", running: "refused", idle: "refused", exited: "noop",    detached: "noop",    superseded: "allowed" },
  detached:   { unknown: "refused", running: "refused", idle: "refused", exited: "noop",    detached: "noop",    superseded: "allowed" },
  superseded: { unknown: "refused", running: "refused", idle: "refused", exited: "noop",    detached: "noop",    superseded: "noop" },
};

describe("the SessionStatus vocabulary", () => {
  it("is exactly the six words a writer, the column default or a stored row can carry", () => {
    expect([...SESSION_STATUSES].sort()).toEqual(["detached", "exited", "idle", "running", "superseded", "unknown"]);
  });

  it("live and inactive partition it: disjoint, and together all of it", () => {
    expect([...LIVE_SESSION_STATUSES].sort()).toEqual(["idle", "running", "unknown"]);
    expect([...INACTIVE_SESSION_STATUSES].sort()).toEqual(["detached", "exited", "superseded"]);
    expect([...LIVE_SESSION_STATUSES, ...INACTIVE_SESSION_STATUSES].sort()).toEqual([...SESSION_STATUSES].sort());
  });

  it("CLOSED is the inactive words a relaunch leaves alone: exited and superseded; detached is parked, inactive but not closed", () => {
    expect([...CLOSED_SESSION_STATUSES].sort()).toEqual(["exited", "superseded"]);
    for (const word of CLOSED_SESSION_STATUSES) expect(INACTIVE_SESSION_STATUSES, word).toContain(word);
    expect(isClosedSessionStatus("detached")).toBe(false);
    expect(isInactiveSessionStatus("detached")).toBe(true);
    for (const word of ["exited", "superseded"]) expect(isClosedSessionStatus(word), word).toBe(true);
    for (const word of [...LIVE_SESSION_STATUSES, "bogus", ""]) expect(isClosedSessionStatus(word), word).toBe(false);
    expect(isClosedSessionStatus(null), "a row with no status is not closed").toBe(false);
  });

  it("the predicates agree with the sets, and a word outside the vocabulary is neither live nor inactive nor a status", () => {
    for (const s of SESSION_STATUSES) {
      expect(isSessionStatus(s), s).toBe(true);
      expect(isLiveSessionStatus(s), s).toBe(LIVE_SESSION_STATUSES.includes(s));
      expect(isInactiveSessionStatus(s), s).toBe(INACTIVE_SESSION_STATUSES.includes(s));
    }
    for (const word of ["bogus", "", "Running", "unavailable", "stopped"]) {
      expect(isSessionStatus(word), word).toBe(false);
      expect(isLiveSessionStatus(word), word).toBe(false);
      expect(isInactiveSessionStatus(word), word).toBe(false);
    }
  });

  it("sqlStatusList renders a set as a quoted, comma-separated list in the set's own order", () => {
    expect(sqlStatusList(["running", "idle", "unknown"])).toBe("'running', 'idle', 'unknown'");
    expect(sqlStatusList(INACTIVE_SESSION_STATUSES)).toBe(INACTIVE_SESSION_STATUSES.map((s) => `'${s}'`).join(", "));
    expect(sqlStatusList([])).toBe("");
  });
});

describe("canTransition: the table, every cell", () => {
  for (const from of ORDER) {
    for (const to of ORDER) {
      it(`${from} -> ${to} is ${EXPECTED[from][to]}`, () => {
        const verdict = canTransition(from, to);
        expect(verdict.kind).toBe(EXPECTED[from][to]);
        if (verdict.kind === "refused") expect(verdict.reason).toContain(`${from} -> ${to}`);
      });
    }
  }

  it("a stored status that is not in the vocabulary is refused, whatever the target", () => {
    for (const to of ORDER) {
      const verdict = canTransition("bogus", to);
      expect(verdict.kind, to).toBe("refused");
      expect(verdict.kind === "refused" && verdict.reason, to).toContain("bogus");
    }
  });
});

describe("canTransition with a stop intent (rig down records the stop on a parked or exited seat too)", () => {
  // Onto `exited` with a stop intent: every row that is not superseded may take the mark; superseded stays replaced history.
  const WITH_INTENT: Record<SessionStatus, Cell> = { unknown: "allowed", running: "allowed", idle: "allowed", exited: "allowed", detached: "allowed", superseded: "noop" };
  for (const from of ORDER) {
    it(`${from} -> exited with a stop intent is ${WITH_INTENT[from]}`, () => {
      expect(canTransition(from, "exited", { stopIntent: true }).kind).toBe(WITH_INTENT[from]);
    });
  }

  it("a stop intent changes nothing for any other target, and nothing for a write without it", () => {
    for (const from of ORDER) {
      for (const to of ORDER) {
        if (to === "exited") continue;
        expect(canTransition(from, to, { stopIntent: true }).kind, `${from} -> ${to}`).toBe(EXPECTED[from][to]);
      }
      expect(canTransition(from, "exited", { stopIntent: false }).kind, `${from} -> exited, stopIntent false`).toBe(EXPECTED[from].exited);
      expect(canTransition(from, "exited", {}).kind, `${from} -> exited, no options`).toBe(EXPECTED[from].exited);
    }
  });

  it("a stored word outside the vocabulary is refused even with a stop intent", () => {
    expect(canTransition("bogus", "exited", { stopIntent: true }).kind).toBe("refused");
  });
});
