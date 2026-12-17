import { systemClock as c1SystemClock } from "../src/adapters/system-clock.js";
import { queueClock } from "./helpers/queue-clock.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { afterEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { HcAdapter } from "../src/adapters/hc-adapter.js";
import { HcIdentity } from "../src/adapters/hc-identity.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { SeatActivityService } from "../src/domain/seat-activity-service.js";
import { runtimeRungInventory } from "../src/domain/activity-taxonomy.js";
import { readWaitingView } from "../src/domain/queue/queue-waiting.js";
import { qitemId as mintQitemId } from "../src/domain/qitem-id.js";
import { findHc, startHcScratch } from "./helpers/hc-scratch.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { must } from "./helpers/must.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

// hc has no window-activity clock (design-hc-cutover §3 gap 4; HcIdentity says so, and HcAdapter wires none), so a live hc seat
// gives the sampler no timestamp unless a source is passed: which source is a product call, not made here. This suite's subject is
// RETIREMENT, which reads the core's real membership (the seats it lists, whether one is there), so it passes a clock of its own:
// every seat last moved in 2023, far from wall clock, hence idle at every sweep, as the injected reader clock made them before.
const STALE_ACTIVITY_SECONDS = 1_700_000_000;

function fixture() {
  const scratch = mkdtempSync(path.join(tmpdir(), "retire-"));
  const core = startHcScratch();
  const db = new Database(path.join(scratch, "state.db"));
  db.exec(`CREATE TABLE nodes(id TEXT PRIMARY KEY, runtime TEXT);
    CREATE TABLE sessions(id INTEGER, node_id TEXT, session_name TEXT, status TEXT);
    CREATE TABLE bindings(node_id TEXT, attachment_type TEXT);`);
  const adapter = new HcAdapter(core.client(), { clock: systemClock, monotonicClock: nodeMonotonicClock });
  // The membership the sampler reads is the core's own; only the clock is the test's.
  const svc = new SeatActivityService({ clock: c1SystemClock, tmux: new HcIdentity(core.client(), { activity: () => STALE_ACTIVITY_SECONDS, clock: systemClock, monotonicClock: nodeMonotonicClock }), defaultWindowSeconds: 3 });
  /** End the seat's terminal, as `tmux kill-session` ended its session. */
  const kill = async (session: string) => {
    const ended = await adapter.killSession(session);
    expect(ended, `${session} had a live terminal to end`).toEqual({ ok: true });
  };
  cleanups.push(() => {
    db.close();
    core.cleanup();
    rmSync(scratch, { recursive: true, force: true });
    return Promise.resolve();
  });
  async function add(id: number, node: string, session: string) {
    db.prepare("INSERT OR IGNORE INTO nodes VALUES (?, NULL)").run(node);
    db.prepare("INSERT INTO sessions VALUES (?, ?, ?, 'running')").run(id, node, session);
    const created = await adapter.createSession(session, scratch);
    expect(created, `${session} got a terminal`).toEqual({ ok: true });
  }
  function waiting(session: string) {
    // The queue item and its history come from in-memory ports (workspaces-m0u9); the startup activity-reader SQL seam resolves
    // the durable node, and the real service supplies all activity/confidence values.
    const q1 = mintQitemId("q1");
    const created = new Date().toISOString();
    const item = { qitemId: q1, sourceSession: "sender@fixture", destinationSession: session, state: "pending", blockedOn: null, closureRequiredAt: null, tsCreated: { at: null, text: created } };
    return readWaitingView({ clock: queueClock(() => new Date()),
      items: { waitingItemOf: (id) => id === q1 ? item : null },
      transitions: { lastMeaningfulOf: () => null, lastReturnToPendingOf: () => null },
      wakes: { armedWakeRefsOf: () => [] },
      jobs: { getById: () => null },
      recoveryOwner: () => null,
    }, q1, name => {
      const row = db.prepare("SELECT node_id FROM sessions WHERE session_name = ? ORDER BY id DESC LIMIT 1")
        .get(name) as { node_id: string } | undefined;
      return row ? svc.getSeatState(mintNodeId(row.node_id)) : null;
    });
  }
  return { db, adapter, svc, kill, add, waiting };
}

describe.runIf(findHc() !== null)("seat oracle retirement", () => {
  it("a stopped durable seat loses oracle confidence while another running seat stays observable", async () => {
    const f = fixture();
    await f.add(1, "node-a", "a@fixture"); await f.add(2, "node-b", "b@fixture");
    await f.svc.pollAllRunningTmuxSeats(testSeatInventoryFacts(f.db));
    const before = must(f.svc.getSeatState(mintNodeId("node-a")));
    expect(must(f.waiting("a@fixture")).liveness.confidence).toBe("oracle");
    const nextState = f.svc.waitForSeatState(mintNodeId("node-a"), { afterSeq: before.seq, timeoutMs: 1000 });
    await f.kill("a@fixture");
    f.db.prepare("UPDATE sessions SET status = 'exited' WHERE node_id = 'node-a'").run();
    await f.svc.pollAllRunningTmuxSeats(testSeatInventoryFacts(f.db));
    expect(await f.adapter.hasSession("a@fixture")).toBe(false);
    expect(f.svc.getSeatActivity("a@fixture")).toBeNull();
    expect(must(f.waiting("a@fixture")).liveness).toMatchObject({ activity: "unknown", confidence: "unknown" });
    expect(await nextState).toMatchObject({ activity: "unknown", decidedBy: null });
    expect(f.svc.getSeatStateBySession("a@fixture")).toBeNull();
    expect(must(f.waiting("b@fixture")).liveness).toMatchObject({ activity: "idle-at-prompt", confidence: "oracle" });
  });

  it("a revived same-name seat gets fresh sampler evidence after retirement", async () => {
    const f = fixture(); await f.add(1, "node-a", "a@fixture");
    await f.svc.pollAllRunningTmuxSeats(testSeatInventoryFacts(f.db));
    await f.kill("a@fixture");
    f.db.prepare("UPDATE sessions SET status = 'exited'").run();
    await f.svc.pollAllRunningTmuxSeats(testSeatInventoryFacts(f.db));
    expect(must(f.svc.getSeatState(mintNodeId("node-a"))).activity).toBe("unknown");
    await f.add(2, "node-a", "a@fixture");
    await f.svc.pollAllRunningTmuxSeats(testSeatInventoryFacts(f.db));
    expect(f.svc.getSeatStateBySession("a@fixture")).toMatchObject({ activity: "idle-at-prompt", decidedBy: "window-sampling" });
  });

  it("binds a replacement session and forgetting the old name preserves the current oracle", async () => {
    const f = fixture(); await f.add(1, "node-a", "old@fixture");
    await f.svc.pollAllRunningTmuxSeats(testSeatInventoryFacts(f.db));
    await f.add(2, "node-a", "new@fixture");
    await f.svc.pollAllRunningTmuxSeats(testSeatInventoryFacts(f.db));
    expect(f.svc.getSeatStateBySession("old@fixture")).toBeNull();
    expect(f.svc.getSeatActivity("new@fixture")).not.toBeNull();
    expect(f.svc.getSeatStateBySession("new@fixture")).toMatchObject({ activity: "idle-at-prompt", decidedBy: "window-sampling" });
    const current = f.svc.getSeatState(mintNodeId("node-a"));
    f.svc.forgetSeat("old@fixture");
    expect(f.svc.getSeatState(mintNodeId("node-a"))).toEqual(current);
  });

  it("sweep retires hook-only evidence even when no terminal observation was cached", async () => {
    const f = fixture();
    f.svc.declareRungInventory({ seatNodeId: mintNodeId("node-a"), sessionName: mintSessionName("a@fixture") }, runtimeRungInventory("claude-code"));
    f.svc.reportEvidence({ seatNodeId: mintNodeId("node-a"), sessionName: "a@fixture", sourceId: "claude:hooks",
      rung: "lifecycle-hooks", seq: 1, observedAt: new Date().toISOString(), activity: "working",
      needsInput: { count: 1, reason: "permission" } });
    expect(f.svc.getSeatActivity("a@fixture")).toBeNull();
    await f.svc.pollAllRunningTmuxSeats(testSeatInventoryFacts(f.db));
    expect(f.svc.getSeatState(mintNodeId("node-a"))).toMatchObject({ activity: "unknown", needsInput: { count: 0, reason: null } });
    expect(f.svc.hasRungInventory(mintNodeId("node-a"))).toBe(false);
  });

  it("explicit teardown retires evidence and a late old-session forget cannot clear a redeclared seat", () => {
    const f = fixture();
    const report = (sessionName: string, seq: number) => { f.svc.reportEvidence({ seatNodeId: mintNodeId("node-a"), sessionName,
      sourceId: "tmux:window-activity", rung: "window-sampling", seq, observedAt: new Date().toISOString(), activity: "idle-at-prompt" }); };
    f.svc.declareRungInventory({ seatNodeId: mintNodeId("node-a"), sessionName: mintSessionName("old@fixture") }, runtimeRungInventory(null));
    report("old@fixture", 1); f.svc.forgetSeat("old@fixture");
    expect(must(f.svc.getSeatState(mintNodeId("node-a"))).activity).toBe("unknown");
    f.svc.declareRungInventory({ seatNodeId: mintNodeId("node-a"), sessionName: mintSessionName("new@fixture") }, runtimeRungInventory(null));
    report("new@fixture", 1); f.svc.forgetSeat("old@fixture");
    expect(must(f.svc.getSeatStateBySession("new@fixture")).activity).toBe("idle-at-prompt");
  });
});
