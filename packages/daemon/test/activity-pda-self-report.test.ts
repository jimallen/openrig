// workspaces-9h7: the self-report rung for a pda seat. The pda runner publishes `busy` and `aliveAt` in its sidecar
// (runner-state.json under <openrigHome>/state/pda/<session>): `busy` follows the run edge, and every write stamps `aliveAt`,
// which the runner refreshes on a 60 s tick. Until now a pda seat's inventory had hooks and sampling only, so in an hc terminal
// (no sampling) it could not hold working/idle between hooks. These rows drive the production reader (readPdaRunnerSelfReportEvidence,
// createSeatSelfReportReader) and the real SeatActivityService; the sidecar bytes are what PdaRunner.writeSidecar writes.
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { runtimeRungInventory, type ActivityEvidence } from "../src/domain/activity-taxonomy.js";
import { SeatActivityService } from "../src/domain/seat-activity-service.js";
import { createSeatSelfReportReader, readPdaRunnerSelfReportEvidence } from "../src/adapters/runner-self-report.js";
import type { PdaRunnerState } from "../src/adapters/pda-runner-protocol.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";

const SEAT = "node-pda-1";
const NAME = "build-pda@openrig";

/** One running pda seat attached as an hc terminal: hc has no activity clock, so no sampling rung ever answers. */
function seatDb(): Database.Database {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE nodes (id TEXT PRIMARY KEY, runtime TEXT);
    CREATE TABLE sessions (id INTEGER PRIMARY KEY, node_id TEXT, session_name TEXT, status TEXT);
    CREATE TABLE bindings (node_id TEXT, attachment_type TEXT);
  `);
  db.prepare("INSERT INTO nodes (id, runtime) VALUES (?, 'pda')").run(SEAT);
  db.prepare("INSERT INTO sessions (node_id, session_name, status) VALUES (?, ?, 'running')").run(SEAT, NAME);
  db.prepare("INSERT INTO bindings (node_id, attachment_type) VALUES (?, 'hc')").run(SEAT);
  return db;
}

/** A ready, connected pda-runner sidecar whose last write (aliveAt) was at `aliveAtMs`: the shape PdaRunner.writeSidecar writes. */
function sidecarOf(busy: boolean, aliveAtMs: number, over: Partial<PdaRunnerState> = {}): PdaRunnerState {
  const at = new Date(aliveAtMs).toISOString();
  return {
    ready: true, launchId: "launch-1", updatedAt: at, aliveAt: at, agent: "worker", baseUrl: "http://127.0.0.1:1",
    connected: true, busy, outboxPending: 0, ...over,
  };
}

/** The real service with the production dispatch over `file`: what reading runner-state.json returns as the clock stands, or throws. */
function readerHarness(file: (nowMs: number) => string) {
  const clock = { now: 5_000_000 };
  const svc = new SeatActivityService({
    tmux: {
      readSessionWindowSnapshot: () => Promise.resolve({ at: clock.now, sessions: new Set([NAME]),
        activity: new Map<string, number>(), targets: new Map([[NAME, NAME]]) }),
      readPaneLastActivity: () => Promise.resolve(null),
    },
    defaultWindowSeconds: 3,
    now: () => new Date(clock.now),
    selfReportReader: createSeatSelfReportReader({ openrigHome: "/home/x/.openrig", runtimeOf: () => "pda",
      readFile: () => file(clock.now), claude: () => null, now: () => clock.now }),
  });
  return { svc, db: seatDb(), clock };
}

/** A hook as the ingest route translates it (routes/activity.ts evidenceFromHookActivity). */
function hook(seq: number, at: number, over: Partial<ActivityEvidence>): ActivityEvidence {
  return { seatNodeId: mintNodeId(SEAT), sessionName: NAME, rung: "lifecycle-hooks", sourceId: "pda:hooks", seq,
    observedAt: new Date(at).toISOString(), ...over };
}

describe("workspaces-9h7: a pda seat's inventory declares the self-report rung", () => {
  it("pda resolves to hooks + sampling + self-report, all authoritative; the other runner runtimes are unchanged", () => {
    const rungs = new Map(runtimeRungInventory("pda").rungs.map((r) => [r.rung, r.initialTrust]));
    expect(Object.fromEntries(rungs)).toEqual({ "self-report": "authoritative", "lifecycle-hooks": "authoritative", "window-sampling": "authoritative" });
    expect(runtimeRungInventory("pda").adapterId).toBe("pda-runner");
    expect(runtimeRungInventory("pi").adapterId).toBe("pi-runner");
    expect(runtimeRungInventory("stub").rungs.map((r) => r.rung)).toEqual(["lifecycle-hooks", "window-sampling"]);
  });
});

describe("workspaces-9h7: readPdaRunnerSelfReportEvidence, the pda runner sidecar as the self-report rung", () => {
  const NOW = 9_000_000;
  const read = (state: PdaRunnerState | null) =>
    readPdaRunnerSelfReportEvidence({ state, sessionName: NAME, seatNodeId: mintNodeId(SEAT), nowMs: NOW });

  it("busy and idle, self-dated by the runner's last write, seq the read clock, bounded by the alive window", () => {
    expect(read(sidecarOf(true, NOW - 2_000))).toEqual({
      seatNodeId: SEAT, sessionName: NAME, rung: "self-report", sourceId: "pda:runner-sidecar", seq: NOW,
      observedAt: new Date(NOW - 2_000).toISOString(), activity: "working", staleAfterMs: 180_000,
    });
    expect(read(sidecarOf(false, NOW - 2_000))).toMatchObject({ activity: "idle-at-prompt", staleAfterMs: 180_000 });
  });

  it("a sidecar that is no answer reads unknown: exited, not ready, disconnected, alive tick stale or in the future", () => {
    const exited = { code: 0, at: new Date(NOW).toISOString() };
    for (const [label, state] of [
      ["exited", sidecarOf(true, NOW - 1_000, { exited })],
      ["not ready", sidecarOf(true, NOW - 1_000, { ready: false })],
      ["disconnected from pda", sidecarOf(true, NOW - 1_000, { connected: false })],
      ["stale", sidecarOf(true, NOW - 181_000)],
      ["future", sidecarOf(true, NOW + 181_000)],
    ] as const) {
      const evd = read(state);
      expect(evd?.activity, label).toBe("unknown");
      expect(evd?.seq, label).toBe(NOW);
      expect(evd?.staleAfterMs, label).toBeUndefined();
    }
  });

  it("the alive window's edges: 180 s either side answers, one millisecond more does not", () => {
    expect(read(sidecarOf(true, NOW - 180_000))?.activity).toBe("working");
    expect(read(sidecarOf(true, NOW + 180_000))?.activity).toBe("working");
    expect(read(sidecarOf(true, NOW - 180_001))?.activity).toBe("unknown");
    expect(read(sidecarOf(true, NOW + 180_001))?.activity).toBe("unknown");
  });

  it("no sidecar at all is no evidence", () => {
    expect(read(null)).toBeNull();
  });
});

describe("workspaces-9h7: createSeatSelfReportReader routes a pda seat to its runner's sidecar", () => {
  const NOW = 9_000_000;

  it("a pda seat reads runner-state.json under the pda state root, and never the Claude reader", () => {
    const read: string[] = [];
    const claude: string[] = [];
    const fn = createSeatSelfReportReader({
      openrigHome: "/home/x/.openrig",
      runtimeOf: () => "pda",
      readFile: (path) => { read.push(path); return JSON.stringify(sidecarOf(true, NOW - 1_000)); },
      claude: (sessionName) => { claude.push(sessionName); return null; },
      now: () => NOW,
    });
    expect(fn(NAME, mintNodeId(SEAT))?.activity).toBe("working");
    expect(read).toEqual([`/home/x/.openrig/state/pda/${NAME}/runner-state.json`]);
    expect(claude).toEqual([]);
  });

  it("an unreadable or unparseable sidecar is no answer: null, never a throw", () => {
    for (const lost of ["missing", "unparseable", "not a sidecar"] as const) {
      const fn = createSeatSelfReportReader({
        openrigHome: "/home/x/.openrig", runtimeOf: () => "pda", claude: () => null, now: () => NOW,
        readFile: () => {
          if (lost === "missing") throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
          return lost === "unparseable" ? "{ not json" : JSON.stringify({ ready: true, busy: true });
        },
      });
      expect(fn(NAME, mintNodeId(SEAT)), lost).toBeNull();
    }
  });

  it("the seat's answers keep a strictly increasing seq, so a wall clock stepped back never drops the newer one", () => {
    let now = NOW;
    const fn = createSeatSelfReportReader({
      openrigHome: "/home/x/.openrig", runtimeOf: () => "pda", claude: () => null, now: () => now,
      readFile: () => JSON.stringify(sidecarOf(true, NOW - 1_000)),
    });
    const first = fn(NAME, mintNodeId(SEAT))!;
    now = NOW - 3_600_000;
    const second = fn(NAME, mintNodeId(SEAT))!;
    expect(second.seq).toBeGreaterThan(first.seq);
  });
});

describe("workspaces-9h7: a pda seat's arbitrated state through the real SeatActivityService", () => {
  it("a busy runner decides working by the self-report rung, with no hook posted", async () => {
    const { svc, db } = readerHarness((now) => JSON.stringify(sidecarOf(true, now - 1_000)));
    await svc.pollAllRunningTmuxSeats(db);
    const s = svc.getSeatState(mintNodeId(SEAT))!;
    expect(s.activity).toBe("working");
    expect(s.decidedBy).toBe("self-report");
  });

  it("the sidecar holds idle after the Stop hook's 15 s authority has passed", async () => {
    let busy = true;
    const { svc, db, clock } = readerHarness((now) => JSON.stringify(sidecarOf(busy, now - 1_000)));
    await svc.pollAllRunningTmuxSeats(db);
    expect(svc.getSeatState(mintNodeId(SEAT))!.activity).toBe("working");
    busy = false;
    svc.reportEvidence(hook(1, clock.now, { activity: "idle-at-prompt", needsInput: { count: 0, reason: null } }));
    clock.now += 20_000; // past HOOK_AUTHORITY_WINDOW_MS
    await svc.pollAllRunningTmuxSeats(db);
    const s = svc.getSeatState(mintNodeId(SEAT))!;
    expect(s.activity).toBe("idle-at-prompt");
    expect(s.decidedBy).toBe("self-report");
  });

  it("a runner that stops answering (no alive tick for 180 s) turns a working seat unknown, never working forever", async () => {
    const lastWrite = 5_000_000;
    const { svc, db, clock } = readerHarness(() => JSON.stringify(sidecarOf(true, lastWrite)));
    await svc.pollAllRunningTmuxSeats(db);
    expect(svc.getSeatState(mintNodeId(SEAT))!.activity).toBe("working");
    clock.now = lastWrite + 181_000;
    await svc.pollAllRunningTmuxSeats(db);
    expect(svc.getSeatState(mintNodeId(SEAT))!.activity).toBe("unknown");
  });

  it("a sidecar that goes missing after a busy reading: the answer expires 180 s after the runner wrote it", async () => {
    const lastWrite = 5_000_000;
    let readable = true;
    const { svc, db, clock } = readerHarness(() => {
      if (readable) return JSON.stringify(sidecarOf(true, lastWrite));
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    });
    await svc.pollAllRunningTmuxSeats(db);
    expect(svc.getSeatState(mintNodeId(SEAT))!.activity).toBe("working");
    readable = false;
    clock.now = lastWrite + 179_000; // still inside the runner's alive window: the answer stands
    await svc.pollAllRunningTmuxSeats(db);
    expect(svc.getSeatState(mintNodeId(SEAT))!.activity).toBe("working");
    clock.now = lastWrite + 181_000;
    await svc.pollAllRunningTmuxSeats(db);
    const s = svc.getSeatState(mintNodeId(SEAT))!;
    expect(s.activity).toBe("unknown");
    expect(s.decidedBy).not.toBe("self-report");
  });
});
