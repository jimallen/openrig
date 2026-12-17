import { instantOf as c1InstantOf } from "../src/domain/time-values.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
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
import { instantOf } from "../src/domain/time-values.js";
import { createSeatSelfReportReader } from "../src/adapters/runner-self-report.js";
import {
  CODEX_HC_LIVENESS_WINDOW_MS, CODEX_HC_STATUS_SOURCE_ID, codexSeatTerminal, createCodexHcSelfReportReader, readCodexHcSelfReportEvidence,
  type CodexSeatBinding,
} from "../src/adapters/codex-hc-self-report.js";
import { HC_HEARTBEAT_TIMEOUT_MS, type HcView, type HcViewTerminal } from "../src/adapters/hc-core-watch.js";
import { hcTerminalName } from "../src/adapters/hc-seat.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";

const SEAT = "node-codex-hc-1";
const NAME = "build-impl@openrig";

function seatDb(runtime: string, attachment = "hc"): Database.Database {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE nodes (id TEXT PRIMARY KEY, runtime TEXT);
    CREATE TABLE sessions (id INTEGER PRIMARY KEY, node_id TEXT, session_name TEXT, status TEXT);
    CREATE TABLE bindings (node_id TEXT, attachment_type TEXT);
  `);
  db.prepare("INSERT INTO nodes (id, runtime) VALUES (?, ?)").run(SEAT, runtime);
  db.prepare("INSERT INTO sessions (node_id, session_name, status) VALUES (?, ?, 'running')").run(SEAT, NAME);
  db.prepare("INSERT INTO bindings (node_id, attachment_type) VALUES (?, ?)").run(SEAT, attachment);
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

/** The real service and the real dispatch; `view` is what the watch currently holds, `binding` the seat's current binding. */
function harness(runtime = "codex", opts: { windowActivity?: (nowMs: number) => number } = {}) {
  const clock = { now: 5_000_000 };
  // heard: when the watch last heard the core (workspaces-ljrm). By default it hears it continuously (heartbeats arrive).
  const state: { view: HcView; binding: CodexSeatBinding | null; heard: () => number | null } = {
    view: viewOf(), binding: { attachmentType: "hc", terminalAddress: "t-0001" }, heard: () => clock.now };
  const claude = vi.fn((): ActivityEvidence | null => null);
  const svc = new SeatActivityService({
    tmux: {
      readSessionWindowSnapshot: () => Promise.resolve({ at: clock.now, sessions: new Set([NAME]),
        activity: new Map<string, number>(opts.windowActivity ? [[NAME, opts.windowActivity(clock.now)]] : []), targets: new Map([[NAME, NAME]]) }),
      readPaneLastActivity: () => Promise.resolve(null),
    },
    defaultWindowSeconds: 3,
    clock: { now: () => c1InstantOf((() => new Date(clock.now))()) },
    selfReportReader: createSeatSelfReportReader({
      openrigHome: "/nonexistent-openrig-home",
      runtimeOf: () => runtime,
      readFile: () => { throw new Error("no sidecar for a codex seat"); },
      claude,
      codex: createCodexHcSelfReportReader(() => state.view, () => state.binding, () => state.heard()),
      clock: { now: () => instantOf(new Date(clock.now)) },
    }),
  });
  return { svc, db: seatDb(runtime, state.binding?.attachmentType ?? "tmux"), clock, state, claude };
}

describe("workspaces-oqvx: a Codex hc seat's own status is its self-report rung", () => {
  it("RED: working holds through a long silent tool call, past the hooks' window, decided by self-report", async () => {
    const { svc, db, clock, state } = harness();
    state.view = viewOf(terminal({ status: { state: "working", kind: null }, status_ms: clock.now }));
    await svc.pollAllRunningTmuxSeats(testSeatInventoryFacts(db));
    clock.now += HOOK_AUTHORITY_WINDOW_MS * 20; // 300 s with no new status: the call is still running
    await svc.pollAllRunningTmuxSeats(testSeatInventoryFacts(db));
    const s = must(svc.getSeatState(mintNodeId(SEAT)));
    expect(s.activity).toBe("working");
    expect(s.decidedBy).toBe("self-report");
  });

  it("RED: an approval prompt (blocked) counts one needing input, and the same rung clears it when the call runs", async () => {
    const { svc, db, clock, state } = harness();
    state.view = viewOf(terminal({ status: { state: "blocked", kind: "permission" }, status_ms: clock.now }));
    await svc.pollAllRunningTmuxSeats(testSeatInventoryFacts(db));
    let s = must(svc.getSeatState(mintNodeId(SEAT)));
    expect(s.needsInput).toEqual({ count: 1, reason: "permission dialog owns input" });
    expect(s.needsInputEvidence?.rung).toBe("self-report");

    clock.now += 1_500;
    state.view = viewOf(terminal({ status: { state: "working", kind: null }, status_ms: clock.now }));
    await svc.pollAllRunningTmuxSeats(testSeatInventoryFacts(db));
    s = must(svc.getSeatState(mintNodeId(SEAT)));
    expect(s.needsInput).toEqual({ count: 0, reason: null });
    expect(s.needsInputEvidence?.rung, "an observed clear, not a default zero").toBe("self-report");
    expect(s.activity).toBe("working");
  });

  it.each(["done", "idle"])("RED: a turn that has ended (%s) reads idle at the prompt", async (status) => {
    const { svc, db, clock, state } = harness();
    state.view = viewOf(terminal({ status: { state: status, kind: null }, status_ms: clock.now }));
    await svc.pollAllRunningTmuxSeats(testSeatInventoryFacts(db));
    const s = must(svc.getSeatState(mintNodeId(SEAT)));
    expect(s.activity).toBe("idle-at-prompt");
    expect(s.decidedBy).toBe("self-report");
  });

  // workspaces-iejh (b0jr review N1): hc 0.1.22 ends a turn as done, blocked or error. A turn that ended in an error (a Codex content-safety
  // block) leaves the seat at its prompt; read as unknown, an error seat with nothing queued showed only "seat unknown".
  it("RED iejh: a turn that ended in an error reads idle at the prompt, with nothing needing input", async () => {
    const { svc, db, clock, state } = harness();
    state.view = viewOf(terminal({ status: { state: "error", kind: null }, status_ms: clock.now }));
    await svc.pollAllRunningTmuxSeats(testSeatInventoryFacts(db));
    const s = must(svc.getSeatState(mintNodeId(SEAT)));
    expect(s.activity).toBe("idle-at-prompt");
    expect(s.decidedBy).toBe("self-report");
    expect(s.needsInput).toEqual({ count: 0, reason: null });
  });

  it("RED: a Codex that died (terminal finished) retracts working at once: unknown, never a stale working", async () => {
    const { svc, db, clock, state } = harness();
    state.view = viewOf(terminal({ status: { state: "working", kind: null }, status_ms: clock.now }));
    await svc.pollAllRunningTmuxSeats(testSeatInventoryFacts(db));
    expect(must(svc.getSeatState(mintNodeId(SEAT))).activity).toBe("working");
    clock.now += 1_000;
    state.view = viewOf(terminal({ state: "finished", reason: "exited", status: null, finished_ms: clock.now }));
    await svc.pollAllRunningTmuxSeats(testSeatInventoryFacts(db));
    const s = must(svc.getSeatState(mintNodeId(SEAT)));
    expect(s.activity).toBe("unknown");
    expect(s.needsInput.count).toBe(0);
  });

  it("control: a Codex seat with no hc terminal (tmux-hosted, or no core) is as before: no answer, unknown", async () => {
    const { svc, db, clock, claude } = harness();
    await svc.pollAllRunningTmuxSeats(testSeatInventoryFacts(db));
    clock.now += 60_000;
    await svc.pollAllRunningTmuxSeats(testSeatInventoryFacts(db));
    const s = must(svc.getSeatState(mintNodeId(SEAT)));
    expect(s.activity).toBe("unknown");
    expect(s.decidedBy).toBeNull();
    expect(claude, "a codex seat never reads Claude's pid.json").not.toHaveBeenCalled();
  });

  it("control: a live terminal that has not reported a status yet is no answer", async () => {
    const { svc, db, state } = harness();
    state.view = viewOf(terminal({ reported: false, status: null, status_ms: null }));
    await svc.pollAllRunningTmuxSeats(testSeatInventoryFacts(db));
    expect(must(svc.getSeatState(mintNodeId(SEAT))).decidedBy).toBeNull();
  });

  it("control: the daemon has no hc core (no codex reader): a codex seat's rung is silent, and Claude's reader is not asked", () => {
    const claude = vi.fn((): ActivityEvidence | null => null);
    const read = createSeatSelfReportReader({ openrigHome: "/x", runtimeOf: () => "codex", readFile: () => "", claude, clock: { now: () => instantOf(new Date(1)) } });
    expect(read(NAME, mintNodeId(SEAT))).toBeNull();
    expect(claude).not.toHaveBeenCalled();
  });
});

describe("workspaces-oqvx (verify-qa F1, F2): only the seat's own, currently bound hc terminal answers", () => {
  const foreign = (over: Partial<HcViewTerminal> = {}) => terminal({ labels: { "openrig.seat": "different-hc-seat@rig-b" }, ...over });

  it("RED F1: a terminal with the seat's terminal name but another seat's label is not this seat's: no answer", async () => {
    const { svc, db, clock, state } = harness();
    state.view = viewOf(foreign({ status: { state: "working", kind: null }, status_ms: clock.now }));
    await svc.pollAllRunningTmuxSeats(testSeatInventoryFacts(db));
    expect(must(svc.getSeatState(mintNodeId(SEAT))).decidedBy).toBeNull();
  });

  it("RED F2: a tmux-bound Codex seat is decided by its own window sample, never by an hc record of another seat with its name", async () => {
    const { svc, db, clock, state } = harness("codex", { windowActivity: (now) => now / 1000 - 10 }); // silent past the 3 s window
    state.binding = { attachmentType: "tmux", terminalAddress: null };
    state.view = viewOf(foreign({ status: { state: "working", kind: null }, status_ms: clock.now }));
    await svc.pollAllRunningTmuxSeats(testSeatInventoryFacts(db));
    const s = must(svc.getSeatState(mintNodeId(SEAT)));
    expect(s.decidedBy).toBe("window-sampling");
    expect(s.activity).toBe("idle-at-prompt");
  });

  it("RED F2: a tmux-bound Codex seat ignores a finished hc record that carries its own label (hc keeps it until terminal.rm)", async () => {
    const { svc, db, state } = harness("codex", { windowActivity: (now) => now / 1000 - 10 });
    state.binding = { attachmentType: "tmux", terminalAddress: null };
    state.view = viewOf(terminal({ address: "t-old-hc", state: "finished", status: null, finished_ms: 4_990_000 }));
    await svc.pollAllRunningTmuxSeats(testSeatInventoryFacts(db));
    const s = must(svc.getSeatState(mintNodeId(SEAT)));
    expect(s.decidedBy).toBe("window-sampling");
    expect(s.activity).toBe("idle-at-prompt");
  });

  it("RED F2: an hc-bound seat reads only the terminal its binding names, not another record of the same seat", async () => {
    const { svc, db, clock, state } = harness();
    state.binding = { attachmentType: "hc", terminalAddress: "t-current" };
    state.view = viewOf(terminal({ address: "t-previous", status: { state: "working", kind: null }, status_ms: clock.now }));
    await svc.pollAllRunningTmuxSeats(testSeatInventoryFacts(db));
    expect(must(svc.getSeatState(mintNodeId(SEAT))).decidedBy).toBeNull();
  });

  it("control: the bound terminal, named and labelled for the seat, answers", async () => {
    const { svc, db, clock, state } = harness();
    state.binding = { attachmentType: "hc", terminalAddress: "t-current" };
    state.view = viewOf(terminal({ address: "t-previous", status: { state: "idle", kind: null } }),
      terminal({ address: "t-current", status: { state: "working", kind: null }, status_ms: clock.now }));
    await svc.pollAllRunningTmuxSeats(testSeatInventoryFacts(db));
    const s = must(svc.getSeatState(mintNodeId(SEAT)));
    expect(s.decidedBy).toBe("self-report");
    expect(s.activity).toBe("working");
  });

  it("control: a seat with no binding row has no hc answer", () => {
    const read = createCodexHcSelfReportReader(() => viewOf(terminal({ status: { state: "working", kind: null } })), () => null, () => 1);
    expect(read(NAME, mintNodeId(SEAT), 1)).toBeNull();
  });
});

describe("workspaces-oqvx: the daemon wires the Codex reader to its own hc watch", () => {
  // createDaemon on a real core is covered by the real-core suites; this pins the one composition line that hands the
  // watch's view to the Codex reader, so a startup edit cannot leave Codex hc seats unknown again unnoticed.
  it("startup.ts passes the watch's view and the seat's current binding to createCodexHcSelfReportReader", () => {
    const startup = fs.readFileSync(new URL("../src/startup.ts", import.meta.url), "utf8");
    const reader = startup.slice(startup.indexOf("selfReportReader: createSeatSelfReportReader({"));
    const block = reader.slice(0, reader.indexOf("\n    }),\n"));
    expect(block).toContain("      ...(hcCoreWatch ? { codex: createCodexHcSelfReportReader(() => hcCoreWatch.view(), (seatNodeId) => {\n");
    expect(block).toContain("        const row = seatBindingQuery.get(seatNodeId);\n");
    expect(block).toContain("        return row ? { attachmentType: row.attachment_type, terminalAddress: row.terminal_address } : null;\n");
    // workspaces-ljrm: and when the watch last heard the core, which bounds every answer (the block's last line: it is cut before
    // the newline that ends it)
    expect(block.endsWith("\n      }, () => hcCoreWatch.heardAt()) } : {}),"), `the reader's last argument\n${block}`).toBe(true);
    expect(startup).toContain(`"SELECT attachment_type, terminal_address FROM bindings WHERE node_id = ?"`);
  });
});

describe("workspaces-oqvx: the adapter's translation of one hc terminal", () => {
  const read = (t: HcViewTerminal | null, nowMs = 9_000_000) => readCodexHcSelfReportEvidence({ terminal: t, sessionName: NAME, seatNodeId: mintNodeId(SEAT), nowMs, heardAtMs: nowMs });

  it("is self-dated: observedAt is when the status began (status_ms), and the source names hc status", () => {
    const evd = must(read(terminal({ status: { state: "working", kind: null }, status_ms: 4_200_000 })));
    expect(evd.observedAt).toBe(new Date(4_200_000).toISOString());
    expect(evd.sourceId).toBe(CODEX_HC_STATUS_SOURCE_ID);
    expect(evd.rung).toBe("self-report");
    // workspaces-ljrm: no bound on the status's AGE (status_ms does not move during a silent call): the bound runs from when the
    // watch last heard the core, so it holds exactly while the watch would still call the stream alive.
    expect(evd.staleAfterMs).toBe((9_000_000 - 4_200_000) + CODEX_HC_LIVENESS_WINDOW_MS);
  });

  it("a blocked dialog of no named kind still owns the input", () => {
    expect(must(read(terminal({ status: { state: "blocked", kind: null } }))).needsInput).toEqual({ count: 1, reason: "dialog owns input" });
  });

  it("a status this map does not know is unknown and claims nothing about input", () => {
    const evd = must(read(terminal({ status: { state: "thinking-harder", kind: null } })));
    expect(evd.activity).toBe("unknown");
    expect(evd.needsInput).toBeUndefined();
  });

  it("a finished terminal is dated by when it finished", () => {
    expect(must(read(terminal({ state: "finished", status: null, finished_ms: 7_000_000 }))).observedAt).toBe(new Date(7_000_000).toISOString());
  });

  it("the seat's terminal is the one its hc binding names, and only when it is this seat's by name and label", () => {
    const hc = (address: string): CodexSeatBinding => ({ attachmentType: "hc", terminalAddress: address });
    const mine = terminal({ address: "t-mine" });
    const nameOnly = terminal({ address: "t-name-only", labels: { "openrig.seat": "someone-else@openrig" } });
    const labelOnly = terminal({ address: "t-label-only", name: hcTerminalName("someone-else@openrig") });
    const otherSeat = terminal({ address: "t-other-seat", name: hcTerminalName("someone-else@openrig"), labels: { "openrig.seat": "someone-else@openrig" } });
    const view = viewOf(mine, nameOnly, labelOnly, otherSeat);
    expect(codexSeatTerminal(view, NAME, hc("t-mine"))?.address).toBe("t-mine");
    expect(codexSeatTerminal(view, NAME, hc("t-name-only")), "the name alone is not the seat's").toBeNull();
    expect(codexSeatTerminal(view, NAME, hc("t-label-only")), "the label alone is not the seat's").toBeNull();
    expect(codexSeatTerminal(view, NAME, hc("t-other-seat")), "another seat's own terminal, bound here by mistake").toBeNull();
    expect(codexSeatTerminal(view, NAME, hc("t-gone")), "an address the view does not hold").toBeNull();
    expect(codexSeatTerminal(view, NAME, { attachmentType: "tmux", terminalAddress: "t-mine" }), "a tmux binding never reads hc").toBeNull();
    expect(codexSeatTerminal(view, NAME, { attachmentType: "hc", terminalAddress: null })).toBeNull();
    expect(codexSeatTerminal(view, NAME, null)).toBeNull();
  });
});

// workspaces-ljrm: the bound on a Codex hc self-report. The reader answers from HcCoreWatch's view, which the watch keeps as it was when
// its stream ends (a core that hangs or dies stops sending heartbeats). Before this bound every read of that frozen view renewed the
// last claim with no staleAfterMs, so "working" (or a needs-input dialog) stood indefinitely. Now an answer holds only while the
// watch has heard the core within CODEX_HC_LIVENESS_WINDOW_MS (the watch's own heartbeat timeout), in the adn/Pi shape: the claim
// carries its bound (staleAfterMs) and expires on it, since a no-answer cannot retract it.
/** The value, or a failure naming what was missing (no non-null assertion: a missing value must fail the row, never pass it). */
function must<T>(value: T | null | undefined, what = "fixture value"): T {
  if (value === null || value === undefined) throw new Error(`missing: ${what}`);
  return value;
}

describe("workspaces-ljrm: a Codex hc self-report holds only while the watch hears the core", () => {
  it("RED: the core goes silent (no heartbeat): working stops deciding once the watch's window passes", async () => {
    const { svc, db, clock, state } = harness();
    state.view = viewOf(terminal({ status: { state: "working", kind: null }, status_ms: clock.now }));
    await svc.pollAllRunningTmuxSeats(testSeatInventoryFacts(db));
    expect(must(svc.getSeatState(mintNodeId(SEAT)), "the seat's state").decidedBy).toBe("self-report");
    const lastHeard = clock.now;
    state.heard = () => lastHeard;                 // the watch hears nothing more; its view stays as it was
    clock.now += CODEX_HC_LIVENESS_WINDOW_MS + 1_000;
    await svc.pollAllRunningTmuxSeats(testSeatInventoryFacts(db));
    const s = must(svc.getSeatState(mintNodeId(SEAT)), "the seat's state");
    expect(s.decidedBy, "a frozen view no longer decides").not.toBe("self-report");
    expect(s.activity).not.toBe("working");
  });

  it("RED: the stream has ended (nothing heard): the last claim expires on its own bound", async () => {
    const { svc, db, clock, state } = harness();
    state.view = viewOf(terminal({ status: { state: "working", kind: null }, status_ms: clock.now }));
    await svc.pollAllRunningTmuxSeats(testSeatInventoryFacts(db));
    state.heard = () => null;                      // the watch's connection ended
    clock.now += CODEX_HC_LIVENESS_WINDOW_MS + 1_000;
    await svc.pollAllRunningTmuxSeats(testSeatInventoryFacts(db));
    svc.reArbitrateAllSeats();
    expect(must(svc.getSeatState(mintNodeId(SEAT)), "the seat's state").decidedBy).not.toBe("self-report");
  });

  it("control: while heartbeats arrive, working holds through a long silent call, decided by self-report", async () => {
    const { svc, db, clock, state } = harness();
    state.view = viewOf(terminal({ status: { state: "working", kind: null }, status_ms: clock.now }));
    for (let i = 0; i < 10; i++) { await svc.pollAllRunningTmuxSeats(testSeatInventoryFacts(db)); clock.now += CODEX_HC_LIVENESS_WINDOW_MS / 2; }
    await svc.pollAllRunningTmuxSeats(testSeatInventoryFacts(db));
    const s = must(svc.getSeatState(mintNodeId(SEAT)), "the seat's state");
    expect(s.activity).toBe("working");
    expect(s.decidedBy).toBe("self-report");
  });

  it("inside the window the claim still decides; one millisecond past it, it does not", async () => {
    const { svc, db, clock, state } = harness();
    state.view = viewOf(terminal({ status: { state: "working", kind: null }, status_ms: clock.now }));
    await svc.pollAllRunningTmuxSeats(testSeatInventoryFacts(db));
    const lastHeard = clock.now;
    state.heard = () => lastHeard;
    clock.now = lastHeard + CODEX_HC_LIVENESS_WINDOW_MS;
    await svc.pollAllRunningTmuxSeats(testSeatInventoryFacts(db));
    expect(must(svc.getSeatState(mintNodeId(SEAT)), "the seat's state").decidedBy, "at the window's edge").toBe("self-report");
    clock.now += 1;
    await svc.pollAllRunningTmuxSeats(testSeatInventoryFacts(db));
    expect(must(svc.getSeatState(mintNodeId(SEAT)), "the seat's state").decidedBy, "past it").not.toBe("self-report");
  });

  // After bode (selfLive: a self-report decides needs-input only inside its own bound), the bound reaches needs-input too.
  it("RED: an approval prompt (blocked) stops counting as needing input once the silent core's window passes", async () => {
    const { svc, db, clock, state } = harness();
    state.view = viewOf(terminal({ status: { state: "blocked", kind: "permission" }, status_ms: clock.now }));
    await svc.pollAllRunningTmuxSeats(testSeatInventoryFacts(db));
    const held = must(svc.getSeatState(mintNodeId(SEAT)), "the seat's state");
    expect(held.needsInput, "control: the dialog counts while the core is heard").toEqual({ count: 1, reason: "permission dialog owns input" });
    expect(held.needsInputEvidence?.rung).toBe("self-report");
    const lastHeard = clock.now;
    state.heard = () => lastHeard;                 // the core goes silent; the view still shows the dialog
    clock.now = lastHeard + CODEX_HC_LIVENESS_WINDOW_MS;
    await svc.pollAllRunningTmuxSeats(testSeatInventoryFacts(db));
    expect(must(svc.getSeatState(mintNodeId(SEAT)), "the seat's state").needsInput.count, "at the window's edge it still counts").toBe(1);
    clock.now += 1;
    await svc.pollAllRunningTmuxSeats(testSeatInventoryFacts(db));
    const past = must(svc.getSeatState(mintNodeId(SEAT)), "the seat's state");
    expect(past.needsInput, "a frozen dialog no longer needs input").toEqual({ count: 0, reason: null });
    expect(past.needsInputEvidence?.rung ?? null, "and self-report no longer answers it").not.toBe("self-report");
  });

  describe("the evidence itself", () => {
    const read = (t: HcViewTerminal, heardAtMs: number | null, nowMs = 9_000_000) =>
      readCodexHcSelfReportEvidence({ terminal: t, sessionName: NAME, seatNodeId: mintNodeId(SEAT), nowMs, heardAtMs });

    it("every answer from a live terminal carries a bound that ends the window after the watch last heard the core", () => {
      for (const state of ["working", "idle", "done", "blocked", "something-new"]) {
        const evd = must(read(terminal({ status: { state, kind: null }, status_ms: 4_000_000 }), 8_000_000), "an answer");
        expect(Date.parse(evd.observedAt) + must(evd.staleAfterMs, "its bound"), state).toBe(8_000_000 + CODEX_HC_LIVENESS_WINDOW_MS);
      }
    });

    it("a status that began after the last heartbeat (clocks apart) is bounded by the window alone, never a negative bound", () => {
      const evd = must(read(terminal({ status: { state: "working", kind: null }, status_ms: 8_500_000 }), 8_000_000), "an answer");
      expect(evd.staleAfterMs).toBe(CODEX_HC_LIVENESS_WINDOW_MS);
    });

    it("nothing heard: a live terminal is no answer (null); a finished one still retracts (unknown)", () => {
      expect(read(terminal({ status: { state: "working", kind: null } }), null)).toBeNull();
      const finished = must(read(terminal({ state: "finished", finished_ms: 8_900_000 }), null), "an answer");
      expect(finished.activity).toBe("unknown");
    });

    it("the window is the watch's own heartbeat timeout", () => {
      expect(CODEX_HC_LIVENESS_WINDOW_MS).toBe(HC_HEARTBEAT_TIMEOUT_MS);
    });
  });
});
