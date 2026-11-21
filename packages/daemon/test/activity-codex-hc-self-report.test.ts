// workspaces-oqvx: a Codex seat held as an hc terminal has no sampling (hc has no activity clock) and its hooks enter at trial,
// so before this rung its arbitrated state read unknown forever. Its self-report is Codex's own hc status (OSC 7501), read from
// HcCoreWatch's view through adapters/codex-hc-self-report.ts. The rows below drive the real SeatActivityService and the real
// dispatch (createSeatSelfReportReader) with a view shaped as the measured Codex 0.166.0 left it.
import fs from "node:fs";
import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import { SeatActivityService } from "../src/domain/seat-activity-service.js";
import { HOOK_AUTHORITY_WINDOW_MS } from "../src/domain/seat-activity-service.js";
import type { ActivityEvidence } from "../src/domain/activity-taxonomy.js";
import { createSeatSelfReportReader } from "../src/adapters/runner-self-report.js";
import {
  CODEX_HC_STATUS_SOURCE_ID, codexSeatTerminal, createCodexHcSelfReportReader, readCodexHcSelfReportEvidence,
} from "../src/adapters/codex-hc-self-report.js";
import type { HcView, HcViewTerminal } from "../src/adapters/hc-core-watch.js";
import { hcTerminalName } from "../src/adapters/hc-seat.js";

const SEAT = "node-codex-hc-1";
const NAME = "build-impl@openrig";

function seatDb(runtime: string): Database.Database {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE nodes (id TEXT PRIMARY KEY, runtime TEXT);
    CREATE TABLE sessions (id INTEGER PRIMARY KEY, node_id TEXT, session_name TEXT, status TEXT);
    CREATE TABLE bindings (node_id TEXT, attachment_type TEXT);
  `);
  db.prepare("INSERT INTO nodes (id, runtime) VALUES (?, ?)").run(SEAT, runtime);
  db.prepare("INSERT INTO sessions (node_id, session_name, status) VALUES (?, ?, 'running')").run(SEAT, NAME);
  db.prepare("INSERT INTO bindings (node_id, attachment_type) VALUES (?, 'hc')").run(SEAT);
  return db;
}

/** One hc terminal for the seat, as the watch's view holds it. */
function terminal(over: Partial<HcViewTerminal> = {}): HcViewTerminal {
  return {
    address: "t-0001", name: hcTerminalName(NAME), labels: { "openrig.seat": NAME }, argv: ["codex"], cwd: "/work", state: "live",
    created_ms: 1_000, screen: "", cols: 120, rows: 40, reported: true, turn: 1, status: { state: "idle", kind: null }, status_ms: 4_000_000,
    ...over,
  };
}

function viewOf(...terminals: HcViewTerminal[]): HcView {
  return { seq: 1, terminals: new Map(terminals.map((t) => [t.address, t])), stale: new Set() };
}

/** The real service and the real dispatch; `view` is what the watch currently holds. */
function harness(runtime = "codex") {
  const clock = { now: 5_000_000 };
  const state: { view: HcView } = { view: viewOf() };
  const claude = vi.fn((): ActivityEvidence | null => null);
  const svc = new SeatActivityService({
    tmux: {
      readSessionWindowSnapshot: () => Promise.resolve({ at: clock.now, sessions: new Set([NAME]),
        activity: new Map<string, number>(), targets: new Map([[NAME, NAME]]) }),
      readPaneLastActivity: () => Promise.resolve(null),
    },
    defaultWindowSeconds: 3,
    now: () => new Date(clock.now),
    selfReportReader: createSeatSelfReportReader({
      openrigHome: "/nonexistent-openrig-home",
      runtimeOf: () => runtime,
      readFile: () => { throw new Error("no sidecar for a codex seat"); },
      claude,
      codex: createCodexHcSelfReportReader(() => state.view),
      now: () => clock.now,
    }),
  });
  return { svc, db: seatDb(runtime), clock, state, claude };
}

describe("workspaces-oqvx: a Codex hc seat's own status is its self-report rung", () => {
  it("RED: working holds through a long silent tool call, past the hooks' window, decided by self-report", async () => {
    const { svc, db, clock, state } = harness();
    state.view = viewOf(terminal({ status: { state: "working", kind: null }, status_ms: clock.now }));
    await svc.pollAllRunningTmuxSeats(db);
    clock.now += HOOK_AUTHORITY_WINDOW_MS * 20; // 300 s with no new status: the call is still running
    await svc.pollAllRunningTmuxSeats(db);
    const s = svc.getSeatState(SEAT)!;
    expect(s.activity).toBe("working");
    expect(s.decidedBy).toBe("self-report");
  });

  it("RED: an approval prompt (blocked) counts one needing input, and the same rung clears it when the call runs", async () => {
    const { svc, db, clock, state } = harness();
    state.view = viewOf(terminal({ status: { state: "blocked", kind: "permission" }, status_ms: clock.now }));
    await svc.pollAllRunningTmuxSeats(db);
    let s = svc.getSeatState(SEAT)!;
    expect(s.needsInput).toEqual({ count: 1, reason: "permission dialog owns input" });
    expect(s.needsInputEvidence?.rung).toBe("self-report");

    clock.now += 1_500;
    state.view = viewOf(terminal({ status: { state: "working", kind: null }, status_ms: clock.now }));
    await svc.pollAllRunningTmuxSeats(db);
    s = svc.getSeatState(SEAT)!;
    expect(s.needsInput).toEqual({ count: 0, reason: null });
    expect(s.needsInputEvidence?.rung, "an observed clear, not a default zero").toBe("self-report");
    expect(s.activity).toBe("working");
  });

  it.each(["done", "idle"])("RED: a turn that has ended (%s) reads idle at the prompt", async (status) => {
    const { svc, db, clock, state } = harness();
    state.view = viewOf(terminal({ status: { state: status, kind: null }, status_ms: clock.now }));
    await svc.pollAllRunningTmuxSeats(db);
    const s = svc.getSeatState(SEAT)!;
    expect(s.activity).toBe("idle-at-prompt");
    expect(s.decidedBy).toBe("self-report");
  });

  it("RED: a Codex that died (terminal finished) retracts working at once: unknown, never a stale working", async () => {
    const { svc, db, clock, state } = harness();
    state.view = viewOf(terminal({ status: { state: "working", kind: null }, status_ms: clock.now }));
    await svc.pollAllRunningTmuxSeats(db);
    expect(svc.getSeatState(SEAT)!.activity).toBe("working");
    clock.now += 1_000;
    state.view = viewOf(terminal({ state: "finished", reason: "exited", status: null, finished_ms: clock.now }));
    await svc.pollAllRunningTmuxSeats(db);
    const s = svc.getSeatState(SEAT)!;
    expect(s.activity).toBe("unknown");
    expect(s.needsInput.count).toBe(0);
  });

  it("control: a Codex seat with no hc terminal (tmux-hosted, or no core) is as before: no answer, unknown", async () => {
    const { svc, db, clock, claude } = harness();
    await svc.pollAllRunningTmuxSeats(db);
    clock.now += 60_000;
    await svc.pollAllRunningTmuxSeats(db);
    const s = svc.getSeatState(SEAT)!;
    expect(s.activity).toBe("unknown");
    expect(s.decidedBy).toBeNull();
    expect(claude, "a codex seat never reads Claude's pid.json").not.toHaveBeenCalled();
  });

  it("control: a live terminal that has not reported a status yet is no answer", async () => {
    const { svc, db, state } = harness();
    state.view = viewOf(terminal({ reported: false, status: null, status_ms: null }));
    await svc.pollAllRunningTmuxSeats(db);
    expect(svc.getSeatState(SEAT)!.decidedBy).toBeNull();
  });

  it("control: the daemon has no hc core (no codex reader): a codex seat's rung is silent, and Claude's reader is not asked", () => {
    const claude = vi.fn((): ActivityEvidence | null => null);
    const read = createSeatSelfReportReader({ openrigHome: "/x", runtimeOf: () => "codex", readFile: () => "", claude, now: () => 1 });
    expect(read(NAME, SEAT)).toBeNull();
    expect(claude).not.toHaveBeenCalled();
  });
});

describe("workspaces-oqvx: the daemon wires the Codex reader to its own hc watch", () => {
  // createDaemon on a real core is covered by the real-core suites; this pins the one composition line that hands the
  // watch's view to the Codex reader, so a startup edit cannot leave Codex hc seats unknown again unnoticed.
  it("startup.ts passes the watch's view to createCodexHcSelfReportReader inside the self-report reader", () => {
    const startup = fs.readFileSync(new URL("../src/startup.ts", import.meta.url), "utf8");
    const reader = startup.slice(startup.indexOf("selfReportReader: createSeatSelfReportReader({"));
    const block = reader.slice(0, reader.indexOf("\n    }),\n"));
    expect(block).toContain("      ...(hcCoreWatch ? { codex: createCodexHcSelfReportReader(() => hcCoreWatch.view()) } : {}),");
  });
});

describe("workspaces-oqvx: the adapter's translation of one hc terminal", () => {
  const read = (t: HcViewTerminal | null, nowMs = 9_000_000) => readCodexHcSelfReportEvidence({ terminal: t, sessionName: NAME, seatNodeId: SEAT, nowMs });

  it("is self-dated: observedAt is when the status began (status_ms), and the source names hc status", () => {
    const evd = read(terminal({ status: { state: "working", kind: null }, status_ms: 4_200_000 }))!;
    expect(evd.observedAt).toBe(new Date(4_200_000).toISOString());
    expect(evd.sourceId).toBe(CODEX_HC_STATUS_SOURCE_ID);
    expect(evd.rung).toBe("self-report");
    expect(evd.staleAfterMs, "no age bound: status_ms does not move during a silent call").toBeUndefined();
  });

  it("a blocked dialog of no named kind still owns the input", () => {
    expect(read(terminal({ status: { state: "blocked", kind: null } }))!.needsInput).toEqual({ count: 1, reason: "dialog owns input" });
  });

  it("a status this map does not know is unknown and claims nothing about input", () => {
    const evd = read(terminal({ status: { state: "thinking-harder", kind: null } }))!;
    expect(evd.activity).toBe("unknown");
    expect(evd.needsInput).toBeUndefined();
  });

  it("a finished terminal is dated by when it finished", () => {
    expect(read(terminal({ state: "finished", status: null, finished_ms: 7_000_000 }))!.observedAt).toBe(new Date(7_000_000).toISOString());
  });

  it("the seat's terminal is the one named for the seat, a live one before a finished one", () => {
    const old = terminal({ address: "t-old", state: "finished", created_ms: 5, status: null });
    const live = terminal({ address: "t-new", state: "live", created_ms: 1 });
    const other = terminal({ address: "t-other", name: hcTerminalName("someone-else@openrig"), created_ms: 9 });
    expect(codexSeatTerminal(viewOf(old, live, other), NAME)?.address).toBe("t-new");
    expect(codexSeatTerminal(viewOf(other), NAME)).toBeNull();
    const newer = terminal({ address: "t-newer", state: "finished", created_ms: 8, status: null });
    expect(codexSeatTerminal(viewOf(old, newer), NAME)?.address).toBe("t-newer");
  });
});
