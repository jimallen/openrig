import { instantOf as c1InstantOf } from "../src/domain/time-values.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { describe, it, expect } from "vitest";
import type Database from "better-sqlite3";
import {
  CLAUDE_ACTIVITY_RUNG_INVENTORY,
  CODEX_ACTIVITY_RUNG_INVENTORY,
  PI_RUNNER_ACTIVITY_RUNG_INVENTORY,
  AGY_ACTIVITY_RUNG_INVENTORY,
  RUNNER_HOOKS_ACTIVITY_RUNG_INVENTORY,
  STUB_RUNNER_ACTIVITY_RUNG_INVENTORY,
  TMUX_GENERIC_RUNG_INVENTORY,
  runtimeRungInventory,
} from "../src/domain/activity-taxonomy.js";
import { readClaudeSelfReportEvidence, type ClaudeSelfReportRead } from "../src/adapters/claude-code-adapter.js";
import { SeatActivityService } from "../src/domain/seat-activity-service.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { must } from "./helpers/must.js";

// OPR.0.5.5.19 A5 — per-harness rung inventories + the Claude self-report rung (r3) +
// the production wiring (sweep auto-declaration, self-report consultation, silent fall).
// The CONTRACT layer (ladder ranks, falls, admission) carried its watched REDs in A3;
// these pin the adapter declarations and the reader/wiring built on top.

describe("S19 A5 — per-harness rung inventories (one data source)", () => {
  it("claude staffs all four rungs, full-lifecycle, authoritative (the standing rungs r1-r4)", () => {
    const rungs = new Map(CLAUDE_ACTIVITY_RUNG_INVENTORY.rungs.map((r) => [r.rung, r]));
    for (const rung of ["self-report", "lifecycle-hooks", "needs-input-chrome", "window-sampling"] as const) {
      expect(rungs.get(rung), rung).toBeDefined();
      expect(must(rungs.get(rung)).lifecycleCoverage).toBe("full");
      expect(must(rungs.get(rung)).initialTrust).toBe("authoritative");
    }
  });

  it("codex: hooks enter at TRIAL (AM-2), sampling authoritative, and its hc status is an AUTHORITATIVE self-report (workspaces-oqvx)", () => {
    const rungs = new Map(CODEX_ACTIVITY_RUNG_INVENTORY.rungs.map((r) => [r.rung, r]));
    expect(must(rungs.get("lifecycle-hooks")).initialTrust).toBe("trial");
    expect(must(rungs.get("window-sampling")).initialTrust).toBe("authoritative");
    // No pid.json analog (verified on-box); the self-report is Codex's own OSC 7501 status, which only an hc terminal carries.
    expect(must(rungs.get("self-report")).initialTrust).toBe("authoritative");
  });

  it("runtime resolution: claude/codex map to their inventories, OpenRig-runner runtimes to the runner's, anything else the generic floor", () => {
    expect(runtimeRungInventory("claude-code")).toBe(CLAUDE_ACTIVITY_RUNG_INVENTORY);
    expect(runtimeRungInventory("codex")).toBe(CODEX_ACTIVITY_RUNG_INVENTORY);
    expect(runtimeRungInventory("pi"), "pi").toBe(PI_RUNNER_ACTIVITY_RUNG_INVENTORY);
    expect(runtimeRungInventory("agy"), "agy").toBe(AGY_ACTIVITY_RUNG_INVENTORY);
    expect(runtimeRungInventory("omp"), "omp (retired)").toBe(TMUX_GENERIC_RUNG_INVENTORY);
    expect(runtimeRungInventory("stub")).toBe(STUB_RUNNER_ACTIVITY_RUNG_INVENTORY); // workspaces-knd: hooks bounded by runner liveness
    expect(runtimeRungInventory("terminal")).toBe(TMUX_GENERIC_RUNG_INVENTORY);
    expect(runtimeRungInventory(null)).toBe(TMUX_GENERIC_RUNG_INVENTORY);
  });

  it("runner hooks enter AUTHORITATIVE (workspaces-adn: in an hc terminal no rung exists to promote a trial against); pi/omp add their sidecar self-report", () => {
    const pi = new Map(PI_RUNNER_ACTIVITY_RUNG_INVENTORY.rungs.map((r) => [r.rung, r.initialTrust]));
    expect(Object.fromEntries(pi)).toEqual({ "self-report": "authoritative", "lifecycle-hooks": "authoritative", "window-sampling": "authoritative" });
    const hooks = new Map(RUNNER_HOOKS_ACTIVITY_RUNG_INVENTORY.rungs.map((r) => [r.rung, r.initialTrust]));
    expect(Object.fromEntries(hooks)).toEqual({ "lifecycle-hooks": "authoritative", "window-sampling": "authoritative" });
    // workspaces-knd: the stub has the same trust, and its hook rung (only) is bounded by its runner's liveness.
    expect(STUB_RUNNER_ACTIVITY_RUNG_INVENTORY.rungs.map((r) => [r.rung, r.initialTrust, r.authorityBound ?? null])).toEqual([
      ["lifecycle-hooks", "authoritative", "runner-liveness"], ["window-sampling", "authoritative", null]]);
    expect(RUNNER_HOOKS_ACTIVITY_RUNG_INVENTORY.rungs.every((r) => r.authorityBound === undefined)).toBe(true);
  });
});

describe("S19 A5 — readClaudeSelfReportEvidence: the pid.json rung, undocumented-internal discipline", () => {
  const SEAT = mintNodeId("node-sr-1");
  const NAME = "dev50-qa@v-openrig-build";
  const record = (over: Record<string, unknown>) => JSON.stringify({
    pid: 123, name: NAME, status: "busy", statusUpdatedAt: 1_787_787_000_000, ...over,
  });
  const readOf = (files: Record<string, string>, throwOnList = false): ClaudeSelfReportRead => ({
    listFiles: () => { if (throwOnList) throw new Error("ENOENT"); return Object.keys(files); },
    readFile: (p) => { const f = must(p.split("/").pop()); if (f in files) return must(files[f]); throw new Error("ENOENT"); },
  });
  const input = (read: ClaudeSelfReportRead) => ({ sessionsDir: "/cfg/sessions", sessionName: NAME, seatNodeId: SEAT, read });

  it("busy → working, SELF-DATED from statusUpdatedAt (evidence carries its own clock)", () => {
    const ev = must(readClaudeSelfReportEvidence(input(readOf({ "123.json": record({}) }))));
    expect(ev.rung).toBe("self-report");
    expect(ev.activity).toBe("working");
    expect(ev.observedAt).toBe(new Date(1_787_787_000_000).toISOString());
    expect(ev.seq).toBe(1_787_787_000_000);
  });

  it("idle and shell both → idle-at-prompt (turn over; a background shell is not a working turn)", () => {
    expect(must(readClaudeSelfReportEvidence(input(readOf({ "1.json": record({ status: "idle" }) })))).activity).toBe("idle-at-prompt");
    expect(must(readClaudeSelfReportEvidence(input(readOf({ "1.json": record({ status: "shell" }) })))).activity).toBe("idle-at-prompt");
  });

  it("waiting → needs-input count+reason (Claude's dialog state — kept OUT of the activity enum)", () => {
    const ev = must(readClaudeSelfReportEvidence(input(readOf({ "1.json": record({ status: "waiting" }) }))));
    expect(ev.activity).toBeUndefined();
    expect(must(ev.needsInput).count).toBe(1);
  });

  it("resolves by the seat's canonical NAME; other seats' files never match; the freshest record wins", () => {
    const ev = must(readClaudeSelfReportEvidence(input(readOf({
      "1.json": record({ name: "someone-else@rig", status: "busy" }),
      "2.json": record({ status: "idle", statusUpdatedAt: 1_787_787_000_000 }),
      "3.json": record({ status: "busy", statusUpdatedAt: 1_787_787_999_000 }),
    }))));
    expect(ev.activity).toBe("working"); // 3.json is fresher than 2.json; 1.json is a different seat
  });

  it("unreadable dir, malformed file, unknown status, wrong shape — ALL return null, never throw (fall down the ladder)", () => {
    expect(readClaudeSelfReportEvidence(input(readOf({}, true)))).toBeNull();
    expect(readClaudeSelfReportEvidence(input(readOf({ "1.json": "{not json" })))).toBeNull();
    expect(readClaudeSelfReportEvidence(input(readOf({ "1.json": record({ status: "levitating" }) })))).toBeNull();
    expect(readClaudeSelfReportEvidence(input(readOf({ "1.json": record({ statusUpdatedAt: "yesterday" }) })))).toBeNull();
  });
});

describe("S19 A5 — production wiring: the sweep auto-declares, consults self-report, falls silently", () => {
  const SEAT = mintNodeId("node-sw-1");
  const NAME = "dev50-qa@v-openrig-build";

  function harness(opts: { runtime: string; selfReport?: "busy" | "null" }) {
    const clock = { now: 5_000_000 };
    const svc = new SeatActivityService({
      tmux: { readPaneLastActivity: () => Promise.resolve(clock.now / 1000 - 10) }, // silent > 3s window ⇒ sampling says idle
      defaultWindowSeconds: 3,
      clock: { now: () => c1InstantOf((() => new Date(clock.now))()) },
      selfReportReader: (sessionName, seatNodeId) =>
        opts.selfReport === "busy"
          ? { seatNodeId, sessionName, rung: "self-report", sourceId: "claude:pid-json", seq: clock.now, observedAt: new Date(clock.now).toISOString(), activity: "working" }
          : null,
    });
    const db = stubOf<Database.Database>({ prepare: Object(() => stubOf<Database.Statement>({ all: () => [{ session_name: NAME, node_id: SEAT, runtime: opts.runtime, attachment_type: "tmux" }] })) as Database.Database["prepare"] });
    return { svc, db, clock };
  }

  it("a claude seat is auto-declared and the self-report rung DECIDES over contradicting sampling", async () => {
    const { svc, db } = harness({ runtime: "claude-code", selfReport: "busy" });
    await svc.pollAllRunningTmuxSeats(testSeatInventoryFacts(db));
    expect(svc.hasRungInventory(SEAT)).toBe(true);
    const s = must(svc.getSeatState(SEAT));
    expect(s.activity).toBe("working");
    expect(s.decidedBy).toBe("self-report"); // pid.json above sampling (r3 over r1)
  });

  it("reader null (unreadable file) → SILENT fall to sampling, no error, honest idle", async () => {
    const { svc, db } = harness({ runtime: "claude-code", selfReport: "null" });
    await svc.pollAllRunningTmuxSeats(testSeatInventoryFacts(db));
    const s = must(svc.getSeatState(SEAT));
    expect(s.activity).toBe("idle-at-prompt");
    expect(s.decidedBy).toBe("window-sampling");
  });

  it("a tmux-hosted codex seat has no hc status, so its self-report has not answered and sampling decides (workspaces-oqvx)", async () => {
    // "null" is what the codex reader answers with no hc terminal for the seat: the rung is declared, and silent.
    const { svc, db } = harness({ runtime: "codex", selfReport: "null" });
    await svc.pollAllRunningTmuxSeats(testSeatInventoryFacts(db));
    const s = must(svc.getSeatState(SEAT));
    expect(s.decidedBy).toBe("window-sampling");
    const self = must(s.rungs.find((r) => r.rung === "self-report"));
    expect(self.trust).toBe("authoritative");
    expect(self.lastEvidenceAt).toBeNull(); // declared, never answered: not guessed
    expect(must(s.rungs.find((r) => r.rung === "lifecycle-hooks")).trust).toBe("trial");
  });
});
