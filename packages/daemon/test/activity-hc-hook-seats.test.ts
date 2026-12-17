import { instantOf as c1InstantOf } from "../src/domain/time-values.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
// workspaces-adn: seats held as hc terminals get no window-sampling (hc has no activity clock: hc-identity.ts, ActivityClock),
// so their arbitrated state can only come from the rungs above sampling. Two causes left them `unknown`:
//  1. a pi seat's inventory was the generic tmux floor (sampling only), so the hooks its runner posts were never consulted;
//  2. the Claude self-report rung (pid.json) was read only after a successful sampling read, so an hc Claude seat never read it.
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { runtimeRungInventory, type ActivityEvidence } from "../src/domain/activity-taxonomy.js";
import { SeatActivityService } from "../src/domain/seat-activity-service.js";
import { createSeatSelfReportReader, readPiRunnerSelfReportEvidence } from "../src/adapters/runner-self-report.js";
import type { PiRunnerState } from "../src/adapters/pi-runner-protocol.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { instantOf } from "../src/domain/time-values.js";
import { must } from "./helpers/must.js";

const SEAT = "node-hc-1";
const NAME = "verify-qa@openrig";

/** The sweep's query reads nodes, sessions and bindings: one running seat, attached as an hc terminal. */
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

/** `sidecar`: a pi seat's runner-state.json as the clock stands, read through the production reader; otherwise the
 *  Claude-style stand-in. */
function harness(runtime: string, selfReport: "busy" | "none" = "none", sidecar?: (nowMs: number) => PiRunnerState | null) {
  const clock = { now: 5_000_000 };
  const reads: string[] = [];
  const svc = new SeatActivityService({
    // What the hc adapter answers: the seat is listed, and no terminal has an activity clock.
    tmux: {
      readSessionWindowSnapshot: () => Promise.resolve({ at: clock.now, sessions: new Set([NAME]),
        activity: new Map<string, number>(), targets: new Map([[NAME, NAME]]) }),
      readPaneLastActivity: () => Promise.resolve(null),
    },
    defaultWindowSeconds: 3,
    clock: { now: () => c1InstantOf((() => new Date(clock.now))()) },
    selfReportReader: (sessionName, seatNodeId): ActivityEvidence | null => {
      reads.push(sessionName);
      if (sidecar) return readPiRunnerSelfReportEvidence({ state: sidecar(clock.now), runtime, sessionName, seatNodeId, nowMs: clock.now });
      return selfReport === "busy"
        ? { seatNodeId, sessionName, rung: "self-report", sourceId: "claude:pid-json", seq: clock.now,
            observedAt: new Date(clock.now).toISOString(), activity: "working" }
        : null;
    },
  });
  return { svc, db: seatDb(runtime), clock, reads };
}

/** A ready pi-runner sidecar whose last write (aliveAt) was at `aliveAtMs`. */
function sidecarOf(busy: boolean, aliveAtMs: number, over: Partial<PiRunnerState> = {}): PiRunnerState {
  const at = new Date(aliveAtMs).toISOString();
  return { ready: true, updatedAt: at, aliveAt: at, busy, ...over };
}

/** A hook as the ingest route translates it (domain/hook-activity-evidence.ts evidenceFromHookActivity). */
function hook(runtime: string, seq: number, at: number, over: Partial<ActivityEvidence>): ActivityEvidence {
  return { seatNodeId: mintNodeId(SEAT), sessionName: NAME, rung: "lifecycle-hooks", sourceId: `${runtime}:hooks`, seq,
    observedAt: new Date(at).toISOString(), ...over };
}

describe("workspaces-adn: an hc seat's arbitrated state comes from the rungs it does have", () => {
  it("a pi seat's runner hooks decide working (cause 1: the generic floor never consulted them)", async () => {
    const { svc, db, clock } = harness("pi");
    await svc.pollAllRunningTmuxSeats(testSeatInventoryFacts(db));
    svc.reportEvidence(hook("pi", 1, clock.now, { activity: "working", needsInput: { count: 0, reason: null } }));
    const s = must(svc.getSeatState(mintNodeId(SEAT)));
    expect(s.activity).toBe("working");
    expect(s.decidedBy).toBe("lifecycle-hooks");
    expect(s.seq).toBeGreaterThan(0);
  });

  it("a stub seat (hooks only, no sidecar reader) is decided by its runner's hooks too", async () => {
    const { svc, db, clock, reads } = harness("stub");
    await svc.pollAllRunningTmuxSeats(testSeatInventoryFacts(db));
    svc.reportEvidence(hook("stub", 1, clock.now, { activity: "working", needsInput: { count: 0, reason: null } }));
    const s = must(svc.getSeatState(mintNodeId(SEAT)));
    expect(s.activity).toBe("working");
    expect(s.decidedBy).toBe("lifecycle-hooks");
    expect(reads).toEqual([]); // its inventory staffs no self-report
  });

  it("a pi seat waiting on a permission prompt counts one needing input", async () => {
    const { svc, db, clock } = harness("pi");
    await svc.pollAllRunningTmuxSeats(testSeatInventoryFacts(db));
    svc.reportEvidence(hook("pi", 1, clock.now, { needsInput: { count: 1, reason: "permission_prompt" } }));
    const s = must(svc.getSeatState(mintNodeId(SEAT)));
    expect(s.needsInput).toEqual({ count: 1, reason: "permission_prompt" });
    expect(s.needsInputEvidence?.rung).toBe("lifecycle-hooks");
  });

  it("an hc Claude seat reads its self-report (cause 2: it was read only after a sampling read succeeded)", async () => {
    const { svc, db, reads } = harness("claude-code", "busy");
    await svc.pollAllRunningTmuxSeats(testSeatInventoryFacts(db));
    expect(reads).toEqual([NAME]);
    const s = must(svc.getSeatState(mintNodeId(SEAT)));
    expect(s.activity).toBe("working");
    expect(s.decidedBy).toBe("self-report");
  });

  it("a pi seat's sidecar holds idle after its Stop hook's 15 s authority has passed (the self-report rung)", async () => {
    let busy = true;
    const { svc, db, clock } = harness("pi", "none", (now) => sidecarOf(busy, now - 1_000));
    await svc.pollAllRunningTmuxSeats(testSeatInventoryFacts(db));
    expect(must(svc.getSeatState(mintNodeId(SEAT))).activity).toBe("working");
    busy = false;
    svc.reportEvidence(hook("pi", 1, clock.now, { activity: "idle-at-prompt", needsInput: { count: 0, reason: null } }));
    clock.now += 20_000; // past HOOK_AUTHORITY_WINDOW_MS
    await svc.pollAllRunningTmuxSeats(testSeatInventoryFacts(db));
    const s = must(svc.getSeatState(mintNodeId(SEAT)));
    expect(s.activity).toBe("idle-at-prompt");
    expect(s.decidedBy).toBe("self-report");
  });

  it("a runner that stops answering (no alive tick for 180 s) turns a working pi seat unknown, never working forever", async () => {
    const lastWrite = 5_000_000;
    const { svc, db, clock } = harness("pi", "none", () => sidecarOf(true, lastWrite));
    await svc.pollAllRunningTmuxSeats(testSeatInventoryFacts(db));
    expect(must(svc.getSeatState(mintNodeId(SEAT))).activity).toBe("working");
    clock.now = lastWrite + 181_000;
    await svc.pollAllRunningTmuxSeats(testSeatInventoryFacts(db));
    expect(must(svc.getSeatState(mintNodeId(SEAT))).activity).toBe("unknown");
  });

  it("control: a runtime with no hooks of its own still gets the generic floor", () => {
    expect(runtimeRungInventory("some-other-runtime").rungs.map((r) => r.rung)).toEqual(["window-sampling"]);
  });
});

describe("workspaces-adn: readPiRunnerSelfReportEvidence, the pi/omp runner sidecar as the self-report rung", () => {
  const NOW = 9_000_000;
  const read = (state: PiRunnerState | null) =>
    readPiRunnerSelfReportEvidence({ state, runtime: "pi", sessionName: NAME, seatNodeId: mintNodeId(SEAT), nowMs: NOW });

  it("busy and idle, self-dated by the runner's last write, seq the read clock", () => {
    const working = must(read(sidecarOf(true, NOW - 2_000)));
    expect(working).toMatchObject({ rung: "self-report", sourceId: "pi:runner-sidecar", activity: "working", seq: NOW,
      observedAt: new Date(NOW - 2_000).toISOString(), staleAfterMs: 180_000 });
    expect(must(read(sidecarOf(false, NOW - 2_000))).activity).toBe("idle-at-prompt");
  });

  it("a sidecar that is no answer reads unknown: exited, not ready, launch pending, alive tick stale or in the future", () => {
    for (const [label, state] of [
      ["exited", sidecarOf(true, NOW - 1_000, { exited: { code: 0, at: new Date(NOW).toISOString() } })],
      ["not ready", sidecarOf(true, NOW - 1_000, { ready: false })],
      ["launch pending", { ready: false, updatedAt: new Date(NOW).toISOString() }],
      ["stale", sidecarOf(true, NOW - 181_000)],
      ["future", sidecarOf(true, NOW + 181_000)],
    ] as const) {
      expect(read(state)?.activity, label).toBe("unknown");
      expect(read(state)?.seq, label).toBe(NOW);
    }
  });

  it("no sidecar, or one from a runner too old to publish busy or aliveAt, is no evidence at all", () => {
    expect(read(null)).toBeNull();
    expect(read({ ready: true, updatedAt: new Date(NOW).toISOString() })).toBeNull();
    expect(read({ ready: true, updatedAt: new Date(NOW).toISOString(), busy: true })).toBeNull();
  });
});

describe("workspaces-adn: createSeatSelfReportReader routes each seat to its runtime's self-report", () => {
  const NOW = 9_000_000;
  function reader(runtime: string | null) {
    const read: string[] = [];
    const claude: string[] = [];
    const fn = createSeatSelfReportReader({
      openrigHome: "/home/x/.openrig",
      runtimeOf: () => runtime,
      readFile: (path) => { read.push(path); return JSON.stringify(sidecarOf(true, NOW - 1_000)); },
      claude: (sessionName) => { claude.push(sessionName); return null; },
      clock: { now: () => instantOf(new Date(NOW)) },
    });
    return { fn, read, claude };
  }

  it("pi reads its runner's sidecar under the pi state root", () => {
    const r = reader("pi");
    expect(r.fn(NAME, mintNodeId(SEAT))?.activity, "pi").toBe("working");
    expect(r.read, "pi").toEqual([`/home/x/.openrig/state/pi/${NAME}/runner-state.json`]);
    expect(r.claude, "pi").toEqual([]);
  });

  it("any other seat goes to the Claude reader and no sidecar is read", () => {
    for (const runtime of ["claude-code", null]) {
      const r = reader(runtime);
      expect(r.fn(NAME, mintNodeId(SEAT))).toBeNull();
      expect(r.claude).toEqual([NAME]);
      expect(r.read).toEqual([]);
    }
  });
});

/** A pi seat on an hc terminal read through the production reader (createSeatSelfReportReader): `file` is what reading
 *  runner-state.json returns as the clock stands, or throws (missing / unreadable). */
function piReaderHarness(file: (nowMs: number) => string) {
  const clock = { now: 5_000_000 };
  const svc = new SeatActivityService({
    tmux: {
      readSessionWindowSnapshot: () => Promise.resolve({ at: clock.now, sessions: new Set([NAME]),
        activity: new Map<string, number>(), targets: new Map([[NAME, NAME]]) }),
      readPaneLastActivity: () => Promise.resolve(null),
    },
    defaultWindowSeconds: 3,
    clock: { now: () => c1InstantOf((() => new Date(clock.now))()) },
    selfReportReader: createSeatSelfReportReader({ openrigHome: "/home/x/.openrig", runtimeOf: () => "pi",
      readFile: () => file(clock.now), claude: () => null, clock: { now: () => instantOf(new Date(clock.now)) } }),
  });
  return { svc, db: seatDb("pi"), clock };
}

describe("workspaces-adn review: a dead or stale pi runner never keeps a seat working", () => {
  it("a sidecar that goes missing or unreadable after a busy reading: the last answer expires 180 s after the runner wrote it", async () => {
    for (const lost of ["missing", "unparseable"] as const) {
      const lastWrite = 5_000_000;
      let readable = true;
      const { svc, db, clock } = piReaderHarness(() => {
        if (readable) return JSON.stringify(sidecarOf(true, lastWrite));
        if (lost === "missing") throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        return "{ not json";
      });
      await svc.pollAllRunningTmuxSeats(testSeatInventoryFacts(db));
      expect(must(svc.getSeatState(mintNodeId(SEAT))).activity, lost).toBe("working");
      readable = false;
      clock.now = lastWrite + 179_000; // still inside the runner's alive window: the answer stands
      await svc.pollAllRunningTmuxSeats(testSeatInventoryFacts(db));
      expect(must(svc.getSeatState(mintNodeId(SEAT))).activity, lost).toBe("working");
      clock.now = lastWrite + 181_000;
      await svc.pollAllRunningTmuxSeats(testSeatInventoryFacts(db));
      svc.reArbitrateAllSeats();
      const s = must(svc.getSeatState(mintNodeId(SEAT)));
      expect(s.activity, lost).toBe("unknown");
      expect(s.decidedBy, lost).not.toBe("self-report");
    }
  });

  it("a sidecar with no aliveAt (a runner older than OF-119) is no evidence of liveness: the runner's hooks decide", async () => {
    const { svc, db, clock } = piReaderHarness((now) => JSON.stringify({ ready: true, updatedAt: new Date(now).toISOString(), busy: true }));
    await svc.pollAllRunningTmuxSeats(testSeatInventoryFacts(db));
    expect(must(svc.getSeatState(mintNodeId(SEAT))).activity).toBe("unknown");
    svc.reportEvidence(hook("pi", 1, clock.now, { activity: "idle-at-prompt", needsInput: { count: 0, reason: null } }));
    const s = must(svc.getSeatState(mintNodeId(SEAT)));
    expect(s.activity).toBe("idle-at-prompt");
    expect(s.decidedBy).toBe("lifecycle-hooks");
    clock.now += 181_000;
    await svc.pollAllRunningTmuxSeats(testSeatInventoryFacts(db));
    svc.reArbitrateAllSeats();
    expect(must(svc.getSeatState(mintNodeId(SEAT))).activity).toBe("unknown");
  });

  it("the reader's unknown is kept after the wall clock steps back an hour: its seq is monotonic, not the clock", async () => {
    const lastWrite = 5_000_000 + 3_600_000;
    const { svc, db, clock } = piReaderHarness(() => JSON.stringify(sidecarOf(true, lastWrite)));
    clock.now = lastWrite;
    await svc.pollAllRunningTmuxSeats(testSeatInventoryFacts(db));
    expect(must(svc.getSeatState(mintNodeId(SEAT))).activity).toBe("working");
    clock.now = lastWrite - 3_600_000; // the runner's aliveAt is now an hour in the future: no answer
    await svc.pollAllRunningTmuxSeats(testSeatInventoryFacts(db));
    expect(must(svc.getSeatState(mintNodeId(SEAT))).activity).toBe("unknown");
  });
});
