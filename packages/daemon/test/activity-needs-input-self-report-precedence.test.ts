import { instantOf as c1InstantOf } from "../src/domain/time-values.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
// workspaces-bode: a Codex seat in an hc terminal has an authoritative self-report rung (its own hc status, workspaces-oqvx)
// and hooks at trial. Agreeing with that self-report for an hour promotes the hooks. Codex posts no per-tool hook, so after a
// PermissionRequest the hook rung's newest needs-input claim stays count 1 until Stop, while the self-report rung has
// already observed the approval clear (blocked -> working). The decision: self-report decides needs-input while it is
// live, below visible chrome and above hooks, the same rank it holds for working/idle. The rows drive the real
// SeatActivityService, the real self-report dispatch and the real hook translation (evidenceFromHookActivity).
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { RUNG_PROMOTION_AGREEMENT_COUNT, RUNG_PROMOTION_MIN_WINDOW_MS, SeatActivityService } from "../src/domain/seat-activity-service.js";
import { CLAUDE_ACTIVITY_RUNG_INVENTORY, RUNNER_HOOKS_ACTIVITY_RUNG_INVENTORY, type ActivityEvidence, type AdapterRungInventory } from "../src/domain/activity-taxonomy.js";
import type { AgentActivityState } from "../src/domain/agent-activity.js";
import { instantOf } from "../src/domain/time-values.js";
import { createSeatSelfReportReader } from "../src/adapters/runner-self-report.js";
import { createCodexHcSelfReportReader } from "../src/adapters/codex-hc-self-report.js";
import type { HcView, HcViewTerminal } from "../src/adapters/hc-core-watch.js";
import { hcTerminalName } from "../src/adapters/hc-seat.js";
import { evidenceFromHookActivity } from "../src/domain/hook-activity-evidence.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { must } from "./helpers/must.js";

const SEAT = "node-codex-hc-bode";
const NAME = "build-impl@openrig";

function seatDb(): Database.Database {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE nodes (id TEXT PRIMARY KEY, runtime TEXT);
    CREATE TABLE sessions (id INTEGER PRIMARY KEY, node_id TEXT, session_name TEXT, status TEXT);
    CREATE TABLE bindings (node_id TEXT, attachment_type TEXT);
  `);
  db.prepare("INSERT INTO nodes (id, runtime) VALUES (?, 'codex')").run(SEAT);
  db.prepare("INSERT INTO sessions (node_id, session_name, status) VALUES (?, ?, 'running')").run(SEAT, NAME);
  db.prepare("INSERT INTO bindings (node_id, attachment_type) VALUES (?, 'hc')").run(SEAT);
  return db;
}

function terminal(status: string, statusMs: number, over: Partial<HcViewTerminal> = {}): HcViewTerminal {
  return {
    address: "t-0001", name: hcTerminalName(NAME), labels: { "openrig.seat": NAME }, argv: ["codex"], cwd: "/work", state: "live",
    created_ms: 1_000, screen: "", cols: 120, rows: 40, reported: true, turn: 1,
    status: { state: status, kind: status === "blocked" ? "permission" : null }, status_ms: statusMs,
    ...over,
  };
}

function viewOf(...terminals: HcViewTerminal[]): HcView {
  return { seq: 1, terminals: new Map(terminals.map((t) => [t.address, t])), stale: new Set() };
}

/** The real service, the real self-report dispatch over an hc view, and hooks posted through the real hook translation. */
function harness() {
  const clock = { now: 5_000_000 };
  const state: { view: HcView } = { view: viewOf() };
  const svc = new SeatActivityService({
    tmux: {
      readSessionWindowSnapshot: () => Promise.resolve({ at: clock.now, sessions: new Set([NAME]), activity: new Map<string, number>(), targets: new Map([[NAME, NAME]]) }),
      readPaneLastActivity: () => Promise.resolve(null),
    },
    defaultWindowSeconds: 3,
    clock: { now: () => c1InstantOf((() => new Date(clock.now))()) },
    selfReportReader: createSeatSelfReportReader({
      openrigHome: "/nonexistent-openrig-home",
      runtimeOf: () => "codex",
      readFile: () => { throw new Error("no sidecar for a codex seat"); },
      claude: () => null,
      // The core streams throughout this harness, so it is heard at every read (workspaces-ljrm bounds a silent core).
      codex: createCodexHcSelfReportReader(() => state.view, () => ({ attachmentType: "hc", terminalAddress: "t-0001" }), () => clock.now),
      clock: { now: () => instantOf(new Date(clock.now)) },
    }),
  });
  const db = seatDb();
  let hookSeq = 0;
  const hook = (hookState: AgentActivityState, reason = "") => {
    const at = instantOf(new Date(clock.now));
    const evd = evidenceFromHookActivity({
      seatNodeId: mintNodeId(SEAT), sessionName: mintSessionName(NAME), runtime: "codex", seq: ++hookSeq,
      activity: { state: hookState, reason, evidenceSource: "runtime_hook", sampledAt: at, eventAt: at, evidence: null },
    });
    svc.reportEvidence(must(evd));
  };
  const status = async (s: string) => {
    state.view = viewOf(terminal(s, clock.now));
    await svc.pollAllRunningTmuxSeats(testSeatInventoryFacts(db));
  };
  /** An hour of production agreement: Codex's own status and its hooks both say working. */
  const promoteHooks = async () => {
    const stepMs = Math.ceil(RUNG_PROMOTION_MIN_WINDOW_MS / RUNG_PROMOTION_AGREEMENT_COUNT) + 1_000;
    for (let i = 0; i <= RUNG_PROMOTION_AGREEMENT_COUNT; i++) {
      clock.now += stepMs;
      await status("working");
      hook("running");
    }
  };
  const hooksTrust = () => must(svc.getSeatState(mintNodeId(SEAT))).rungs.find((r) => r.rung === "lifecycle-hooks")?.trust;
  return { svc, clock, state, hook, status, promoteHooks, hooksTrust, db };
}

describe("workspaces-bode: self-report decides needs-input while it is live, above hooks", () => {
  it("precondition: an hour of agreement promotes a Codex hc seat's trial hooks to authoritative", async () => {
    const h = harness();
    await h.status("working");
    expect(h.hooksTrust()).toBe("trial");
    await h.promoteHooks();
    expect(h.hooksTrust()).toBe("authoritative");
  });

  it("RED: after promotion, an approved PermissionRequest clears when Codex's own status leaves blocked, not at Stop", async () => {
    const h = harness();
    await h.promoteHooks();
    expect(h.hooksTrust()).toBe("authoritative");

    h.clock.now += 1_000;
    h.hook("needs_input", "permission prompt"); // Codex's PermissionRequest hook
    await h.status("blocked");
    let s = must(h.svc.getSeatState(mintNodeId(SEAT)));
    expect(s.needsInput.count).toBe(1);

    // Approved: the tool call runs. Codex posts no hook here (no per-tool hooks); its own status says working.
    h.clock.now += 2_000;
    await h.status("working");
    s = must(h.svc.getSeatState(mintNodeId(SEAT)));
    expect(s.needsInput, "the approval was observed to clear").toEqual({ count: 0, reason: null });
    expect(s.needsInputEvidence?.rung).toBe("self-report");
    expect(s.activity).toBe("working");

    // Still clear twenty seconds into the call, past the hooks' window, with no Stop yet.
    h.clock.now += 20_000;
    await h.status("working");
    expect(must(h.svc.getSeatState(mintNodeId(SEAT))).needsInput.count).toBe(0);
  });

  it("RED: while Codex's own status still reads blocked, needs-input is self-report's answer even after a hook said running", async () => {
    const h = harness();
    await h.promoteHooks();
    h.clock.now += 1_000;
    await h.status("blocked");
    h.hook("running"); // a hook that says nothing about the dialog that Codex reports owns input
    const s = must(h.svc.getSeatState(mintNodeId(SEAT)));
    expect(s.needsInput).toEqual({ count: 1, reason: "permission dialog owns input" });
    expect(s.needsInputEvidence?.rung).toBe("self-report");
  });

  it("control: the turn's end (Stop hook, done status) still reads zero", async () => {
    const h = harness();
    await h.promoteHooks();
    h.clock.now += 1_000;
    h.hook("needs_input", "permission prompt");
    await h.status("blocked");
    h.clock.now += 2_000;
    await h.status("done");
    h.hook("idle");
    const s = must(h.svc.getSeatState(mintNodeId(SEAT)));
    expect(s.needsInput.count).toBe(0);
    expect(s.activity).toBe("idle-at-prompt");
  });

  it("control: before promotion (hooks at trial) self-report alone answers, as under oqvx", async () => {
    const h = harness();
    await h.status("working");
    h.hook("needs_input", "permission prompt");
    await h.status("blocked");
    expect(must(h.svc.getSeatState(mintNodeId(SEAT))).needsInput.count).toBe(1);
    h.clock.now += 2_000;
    await h.status("working");
    const s = must(h.svc.getSeatState(mintNodeId(SEAT)));
    expect(s.needsInput.count).toBe(0);
    expect(s.needsInputEvidence?.rung).toBe("self-report");
  });
});

describe("workspaces-bode: the rule across rungs (declared inventories, evidence pushed directly)", () => {
  const CLAUDE_SEAT = "node-claude-bode";
  const CLAUDE_NAME = "build-ux@openrig";
  function claudeHarness(inventory: AdapterRungInventory = CLAUDE_ACTIVITY_RUNG_INVENTORY) {
    const clock = { now: 9_000_000 };
    const svc = new SeatActivityService({
      tmux: {
        readSessionWindowSnapshot: () => Promise.resolve({ at: clock.now, sessions: new Set<string>(), activity: new Map<string, number>(), targets: new Map<string, string>() }),
        readPaneLastActivity: () => Promise.resolve(null),
      },
      defaultWindowSeconds: 3,
      clock: { now: () => c1InstantOf((() => new Date(clock.now))()) },
    });
    svc.declareRungInventory({ seatNodeId: mintNodeId(CLAUDE_SEAT), sessionName: mintSessionName(CLAUDE_NAME) }, inventory);
    let seq = 0;
    const ev = (over: Partial<ActivityEvidence> & Pick<ActivityEvidence, "rung" | "sourceId">): ActivityEvidence => ({
      seatNodeId: mintNodeId(CLAUDE_SEAT), sessionName: CLAUDE_NAME, seq: ++seq, observedAt: new Date(clock.now).toISOString(), ...over,
    });
    return { svc, clock, ev };
  }

  it("control: a self-report answer that makes no needs-input claim (Claude busy) leaves the hooks' claim deciding", () => {
    const { svc, ev } = claudeHarness();
    svc.reportEvidence(ev({ rung: "lifecycle-hooks", sourceId: "claude-code:hooks", needsInput: { count: 1, reason: "permission prompt" } }));
    svc.reportEvidence(ev({ rung: "self-report", sourceId: "claude:pid-json", activity: "working" }));
    const s = must(svc.getSeatState(mintNodeId(CLAUDE_SEAT)));
    expect(s.needsInput).toEqual({ count: 1, reason: "permission prompt" });
    expect(s.needsInputEvidence?.rung).toBe("lifecycle-hooks");
  });

  it("Claude: pid.json waiting (a dialog owns input) outranks a hook that said running", () => {
    const { svc, ev } = claudeHarness();
    svc.reportEvidence(ev({ rung: "self-report", sourceId: "claude:pid-json", needsInput: { count: 1, reason: "dialog owns input" } }));
    svc.reportEvidence(ev({ rung: "lifecycle-hooks", sourceId: "claude-code:hooks", activity: "working", needsInput: { count: 0, reason: null } }));
    const s = must(svc.getSeatState(mintNodeId(CLAUDE_SEAT)));
    expect(s.needsInput).toEqual({ count: 1, reason: "dialog owns input" });
    expect(s.needsInputEvidence?.rung).toBe("self-report");
  });

  it("a self-report claim from a rung the seat's inventory does not declare is never live authority: hooks decide", () => {
    const { svc, ev } = claudeHarness(RUNNER_HOOKS_ACTIVITY_RUNG_INVENTORY); // hooks + sampling, no self-report rung
    svc.reportEvidence(ev({ rung: "lifecycle-hooks", sourceId: "runner:hooks", needsInput: { count: 1, reason: "permission prompt" } }));
    svc.reportEvidence(ev({ rung: "self-report", sourceId: "runner:sidecar", activity: "working", needsInput: { count: 0, reason: null } }));
    const s = must(svc.getSeatState(mintNodeId(CLAUDE_SEAT)));
    expect(s.needsInput.count).toBe(1);
    expect(s.needsInputEvidence?.rung).toBe("lifecycle-hooks");
  });

  it("control: visible chrome still outranks self-report's clear", () => {
    const { svc, ev } = claudeHarness();
    svc.reportEvidence(ev({ rung: "self-report", sourceId: "claude:pid-json", activity: "working", needsInput: { count: 0, reason: null } }));
    svc.reportEvidence(ev({ rung: "needs-input-chrome", sourceId: "claude:chrome", needsInput: { count: 1, reason: "chrome dialog" } }));
    const s = must(svc.getSeatState(mintNodeId(CLAUDE_SEAT)));
    expect(s.needsInput).toEqual({ count: 1, reason: "chrome dialog" });
    expect(s.needsInputEvidence?.rung).toBe("needs-input-chrome");
  });

  it("a self-report claim past its own bound (staleAfterMs) is not live: the hooks' claim decides again", () => {
    const { svc, clock, ev } = claudeHarness();
    svc.reportEvidence(ev({ rung: "lifecycle-hooks", sourceId: "claude-code:hooks", needsInput: { count: 1, reason: "permission prompt" } }));
    svc.reportEvidence(ev({ rung: "self-report", sourceId: "claude:pid-json", activity: "working", needsInput: { count: 0, reason: null }, staleAfterMs: 5_000 }));
    expect(must(svc.getSeatState(mintNodeId(CLAUDE_SEAT))).needsInputEvidence?.rung, "live: self-report decides").toBe("self-report");
    clock.now += 6_000;
    svc.reportEvidence(ev({ rung: "lifecycle-hooks", sourceId: "claude-code:hooks", needsInput: { count: 1, reason: "permission prompt" } }));
    const s = must(svc.getSeatState(mintNodeId(CLAUDE_SEAT)));
    expect(s.needsInput.count).toBe(1);
    expect(s.needsInputEvidence?.rung).toBe("lifecycle-hooks");
  });
});
