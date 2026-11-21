// workspaces-knd: a stub seat (hooks only, no live state of its own) holds its last hook state until the next event while
// its runner is alive, and degrades to unknown, visibly (seat.rung_health), the moment that liveness goes stale or the
// runner records its exit (build-arch's bounded form of (c), workspaces-adn). Liveness is the runner's own self-dated word:
// the stub runner stamps `aliveAt` in its state file on a 5 s tick, and the daemon believes it for 20 s. Without any
// liveness answer (an older runner, no state file) the hook rung keeps its 15 s window, as before.
import Database from "better-sqlite3";
import { execFile, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { ActivityEvidence, RungHealthEvent } from "../src/domain/activity-taxonomy.js";
import { SeatActivityService } from "../src/domain/seat-activity-service.js";
import { createStubRunnerLivenessReader, readStubRunnerLiveness, STUB_RUNNER_ALIVE_SOURCE_ID } from "../src/adapters/stub-runner-alive.js";
import { STUB_RUNNER_ALIVE_WINDOW_MS, STUB_RUNNER_TICK_MS } from "../src/adapters/stub-runner-protocol.js";
import { MAX_LOAD_SCALE, waitBound, waitTimedOut } from "./helpers/wait-timeout.js";

const SEAT = "node-stub-1";
const NAME = "dev-worker@scn";

/** What the liveness port answers for a seat: the runner's last alive stamp, how long it may be believed, and whether the
 *  runner recorded its exit. */
interface Liveness { sourceId: string; observedAt: string; staleAfterMs: number; exited: boolean }

/** One running seat in an hc terminal (no activity clock: sampling never answers), as the sweep's query reads it. */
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

/** `liveness(nowMs)` is what the runner's state file says at that moment (null: no answer). */
function harness(runtime: string, liveness: (nowMs: number) => Liveness | null) {
  const clock = { now: 7_000_000 };
  const reads: string[] = [];
  const health: RungHealthEvent[] = [];
  const deps = {
    tmux: {
      readSessionWindowSnapshot: () => Promise.resolve({ at: clock.now, sessions: new Set([NAME]),
        activity: new Map<string, number>(), targets: new Map([[NAME, NAME]]) }),
      readPaneLastActivity: () => Promise.resolve(null),
    },
    defaultWindowSeconds: 3,
    now: () => new Date(clock.now),
    runnerLivenessReader: (sessionName: string): Liveness | null => {
      reads.push(sessionName);
      return liveness(clock.now);
    },
  };
  const svc = new SeatActivityService(deps);
  svc.onRungHealth((e) => health.push(e));
  return { svc, db: seatDb(runtime), clock, reads, health };
}

const alive = (atMs: number, exited = false): Liveness => ({
  sourceId: "stub:runner-alive", observedAt: new Date(atMs).toISOString(), staleAfterMs: 20_000, exited,
});

function hook(seq: number, at: number, over: Partial<ActivityEvidence>): ActivityEvidence {
  return { seatNodeId: SEAT, sessionName: NAME, rung: "lifecycle-hooks", sourceId: "stub:hooks", seq,
    observedAt: new Date(at).toISOString(), ...over };
}
const idle = { activity: "idle-at-prompt" as const, needsInput: { count: 0, reason: null } };

describe("workspaces-knd: a stub seat's hook state is held while its runner is alive", () => {
  it("a live runner (alive tick 1 s old) holds its Stop's idle past the 15 s hook window", async () => {
    const { svc, db, clock } = harness("stub", (now) => alive(now - 1_000));
    await svc.pollAllRunningTmuxSeats(db);
    svc.reportEvidence(hook(1, clock.now, idle));
    clock.now += 30_000;
    await svc.pollAllRunningTmuxSeats(db);
    const s = svc.getSeatState(SEAT)!;
    expect(s.activity).toBe("idle-at-prompt");
    expect(s.decidedBy).toBe("lifecycle-hooks");
  });

  it("the alive tick stops (last stamp 21 s old, window 20 s): unknown, with a seat.rung_health degradation", async () => {
    const t0 = 7_000_000;
    const { svc, db, clock, health } = harness("stub", () => alive(t0));
    await svc.pollAllRunningTmuxSeats(db);
    svc.reportEvidence(hook(1, clock.now, idle));
    clock.now = t0 + 10_000;
    await svc.pollAllRunningTmuxSeats(db);
    expect(svc.getSeatState(SEAT)!.activity, "inside both windows").toBe("idle-at-prompt");
    expect(health, "no degradation while the runner is alive").toEqual([]);
    clock.now = t0 + 21_000;
    await svc.pollAllRunningTmuxSeats(db);
    expect(svc.getSeatState(SEAT)!.activity).toBe("unknown");
    expect(health.map((e) => [e.rung, e.from, e.to])).toEqual([["lifecycle-hooks", "authoritative", "identity-only"]]);
    expect(health[0]!.sourceId).toBe("stub:runner-alive");
  });

  it("the runner records its exit: unknown at once, even with a 2 s old hook, and the degradation is visible", async () => {
    let exited = false;
    const { svc, db, clock, health } = harness("stub", (now) => alive(now - 500, exited));
    await svc.pollAllRunningTmuxSeats(db);
    svc.reportEvidence(hook(1, clock.now, idle));
    clock.now += 2_000;
    exited = true;
    await svc.pollAllRunningTmuxSeats(db);
    expect(svc.getSeatState(SEAT)!.activity).toBe("unknown");
    expect(health.map((e) => [e.from, e.to])).toEqual([["authoritative", "identity-only"]]);
  });

  it("a dead runner is not left waiting on input: its needs-input hook stops counting when its liveness goes stale", async () => {
    const t0 = 7_000_000;
    const { svc, db, clock } = harness("stub", () => alive(t0));
    await svc.pollAllRunningTmuxSeats(db);
    svc.reportEvidence(hook(1, clock.now, { needsInput: { count: 1, reason: "permission_prompt" } }));
    expect(svc.getSeatState(SEAT)!.needsInput.count).toBe(1);
    clock.now = t0 + 21_000;
    await svc.pollAllRunningTmuxSeats(db);
    expect(svc.getSeatState(SEAT)!.needsInput).toEqual({ count: 0, reason: null });
  });

  it("liveness that comes back restores the hook rung, visibly, and the held state returns", async () => {
    const t0 = 7_000_000;
    let lastAlive = t0;
    const { svc, db, clock, health } = harness("stub", () => alive(lastAlive));
    await svc.pollAllRunningTmuxSeats(db);
    svc.reportEvidence(hook(1, clock.now, idle));
    clock.now = t0 + 25_000;
    await svc.pollAllRunningTmuxSeats(db);
    expect(svc.getSeatState(SEAT)!.activity).toBe("unknown");
    lastAlive = clock.now; // the tick resumes (a stalled event loop, not a dead runner)
    await svc.pollAllRunningTmuxSeats(db);
    expect(svc.getSeatState(SEAT)!.activity).toBe("idle-at-prompt");
    expect(health.map((e) => [e.from, e.to])).toEqual([["authoritative", "identity-only"], ["identity-only", "authoritative"]]);
  });

  it("a held 'working' hook on a tmux stub seat whose pane stays quiet still degrades by contradiction (AM-1), past the 15 s window", async () => {
    const { svc, clock, health } = harness("stub", (now) => alive(now - 1_000));
    // A tmux seat: the sampler answers. The pane prints until t0+14 s and is quiet after, so sampling reads idle only from
    // about t0+17 s: the contradiction can complete only after the hook's plain 15 s window has passed.
    const t0 = clock.now;
    const lastOutput = () => Math.floor(Math.min(clock.now, t0 + 14_000) / 1000);
    const db = seatDb("stub");
    db.prepare("UPDATE bindings SET attachment_type = 'tmux'").run();
    const quiet = new SeatActivityService({
      tmux: {
        readSessionWindowSnapshot: () => Promise.resolve({ at: clock.now, sessions: new Set([NAME]),
          activity: new Map([[NAME, lastOutput()]]), targets: new Map([[NAME, NAME]]) }),
        readPaneLastActivity: () => Promise.resolve(lastOutput()),
      },
      defaultWindowSeconds: 3,
      now: () => new Date(clock.now),
      runnerLivenessReader: () => alive(clock.now - 1_000),
    });
    quiet.onRungHealth((e) => health.push(e));
    void svc; // the hc harness above is not used by this row
    await quiet.pollAllRunningTmuxSeats(db);
    quiet.reportEvidence(hook(1, clock.now, { activity: "working", needsInput: { count: 0, reason: null } }));
    for (let s = 1; s <= 32; s++) { // one sweep a second, past the 15 s hook window and the 10 s contradiction window after it
      clock.now = t0 + s * 1_000;
      await quiet.pollAllRunningTmuxSeats(db);
    }
    expect(health.map((e) => [e.from, e.to, e.reason.startsWith("cross-rung contradiction")])).toEqual([["authoritative", "identity-only", true]]);
    expect(quiet.getSeatState(SEAT)!.activity).toBe("idle-at-prompt"); // sampling decides once the hook is degraded
  });

  it("control: with no liveness answer (no state file, or a runner too old to tick) the 15 s hook window applies as before", async () => {
    const { svc, db, clock, health } = harness("stub", () => null);
    await svc.pollAllRunningTmuxSeats(db);
    svc.reportEvidence(hook(1, clock.now, idle));
    clock.now += 10_000;
    expect(svc.getSeatState(SEAT)!.activity).toBe("idle-at-prompt");
    clock.now += 6_000;
    await svc.pollAllRunningTmuxSeats(db);
    expect(svc.getSeatState(SEAT)!.activity).toBe("unknown");
    expect(health).toEqual([]);
  });

  it("control: a pda seat (hooks only, no liveness port of its own) is not read and keeps the 15 s window", async () => {
    const { svc, db, clock, reads } = harness("pda", (now) => alive(now));
    await svc.pollAllRunningTmuxSeats(db);
    svc.reportEvidence({ ...hook(1, clock.now, idle), sourceId: "pda:hooks" });
    clock.now += 16_000;
    await svc.pollAllRunningTmuxSeats(db);
    expect(svc.getSeatState(SEAT)!.activity).toBe("unknown");
    expect(reads).toEqual([]);
  });
});

describe("workspaces-knd: the stub runner's state file read as liveness (new adapter: no base to be red at)", () => {
  const at = "2026-11-21T05:00:00.000Z";
  const files = (body: string | null) => ({ cwdOf: (id: string) => (id === SEAT ? "/seat" : null),
    readFile: (p: string) => { if (body === null || p !== join("/seat", STATE_SUBPATH)) throw new Error("ENOENT"); return body; } });

  it("a live write answers alive at its aliveAt, believed for 20 s", () => {
    expect(readStubRunnerLiveness({ ready: true, launchId: "l", aliveAt: at })).toEqual(
      { sourceId: STUB_RUNNER_ALIVE_SOURCE_ID, observedAt: at, staleAfterMs: 20_000, exited: false });
    expect(STUB_RUNNER_ALIVE_WINDOW_MS).toBe(4 * STUB_RUNNER_TICK_MS);
  });
  it("a recorded exit is an answer: exited", () => {
    expect(readStubRunnerLiveness({ ready: false, exited: { code: 0, at }, aliveAt: at })?.exited).toBe(true);
    expect(readStubRunnerLiveness({ ready: false, exited: { code: null } })?.exited).toBe(true);
  });
  it("no file, an unreadable or unparsable one, no recorded folder, or no aliveAt is no answer", () => {
    expect(createStubRunnerLivenessReader(files(null))(NAME, SEAT)).toBeNull();
    expect(createStubRunnerLivenessReader(files("{not json"))(NAME, SEAT)).toBeNull();
    expect(createStubRunnerLivenessReader(files(JSON.stringify({ ready: true, aliveAt: at })))(NAME, "other-node")).toBeNull();
    expect(createStubRunnerLivenessReader(files(JSON.stringify({ ready: true, updatedAt: at })))(NAME, SEAT)).toBeNull();
    expect(createStubRunnerLivenessReader(files(JSON.stringify({ ready: true, aliveAt: "not a time" })))(NAME, SEAT)).toBeNull();
  });
  it("reads the state file under the seat's own folder", () => {
    expect(createStubRunnerLivenessReader(files(JSON.stringify({ ready: true, aliveAt: at })))(NAME, SEAT)?.observedAt).toBe(at);
  });
});

// The real runner: its state file carries a self-dated alive stamp on a 5 s tick.
const HERE = dirname(fileURLToPath(import.meta.url));
const RUNNER = resolve(HERE, "../src/adapters/stub-runner.ts");
const STATE_SUBPATH = join(".openrig", "stub", "state.json");
const WAIT_MS = 12_000;
/** Two waits and a 6 s pause, each of which the load scale may stretch. */
const RUNNER_ROW_MS = (2 * WAIT_MS + 6_000) * MAX_LOAD_SCALE;

async function readState(dir: string, ok: (s: Record<string, unknown>) => boolean, what: string, timeoutMs = WAIT_MS): Promise<Record<string, unknown>> {
  const p = join(dir, STATE_SUBPATH);
  const bound = waitBound(timeoutMs);
  let last: unknown = null;
  for (;;) {
    if (existsSync(p)) {
      try { last = JSON.parse(readFileSync(p, "utf8")); } catch { /* a torn read; retry */ }
      if (last && typeof last === "object" && ok(last as Record<string, unknown>)) return last as Record<string, unknown>;
    }
    if (bound.expired()) throw waitTimedOut(`stub runner state file: ${what}`, bound, JSON.stringify(last));
    await new Promise((r) => setTimeout(r, 100));
  }
}

describe("workspaces-knd: the stub runner stamps a self-dated alive tick", () => {
  let child: ChildProcess | undefined;
  let dir: string | undefined;
  afterEach(() => {
    if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    child = undefined;
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  function spawnRunner(env: NodeJS.ProcessEnv = process.env): string {
    dir = mkdtempSync(join(tmpdir(), "stub-alive-"));
    child = execFile("node", ["--import", "tsx", RUNNER,
      "--session-name", "dev-worker@t", "--cwd", dir, "--launch-id", "knd-1", "--posture", "floor"], { env });
    return dir;
  }

  it("a ready runner refreshes aliveAt on its tick, keeping ready and its launchId", async () => {
    const d = spawnRunner();
    const first = await readState(d, (s) => s.ready === true && typeof s.aliveAt === "string", "a ready write with aliveAt");
    const t1 = Date.parse(String(first.aliveAt));
    const next = await readState(d, (s) => typeof s.aliveAt === "string" && Date.parse(s.aliveAt) > t1, "a later aliveAt");
    const step = Date.parse(String(next.aliveAt)) - t1;
    expect(step).toBeGreaterThanOrEqual(4_000);
    expect(step).toBeLessThan(10_000);
    expect(next.ready).toBe(true);
    expect(next.launchId).toBe("knd-1");
  }, RUNNER_ROW_MS);

  it("aliveAt is the wall clock even under OPENRIG_TEST_CLOCK_NOW (it is read against the daemon's clock); updatedAt keeps the injected one", async () => {
    const injected = "2021-06-06T06:06:06.000Z";
    const before = Date.now();
    const d = spawnRunner({ ...process.env, OPENRIG_TEST_CLOCK_NOW: injected });
    const s = await readState(d, (x) => x.ready === true && typeof x.aliveAt === "string", "a ready write with aliveAt");
    expect(s.updatedAt).toBe(injected);
    expect(Date.parse(String(s.aliveAt))).toBeGreaterThanOrEqual(before - 1_000);
  }, RUNNER_ROW_MS);

  it("a stopped runner's exit record is not overwritten by a later tick", async () => {
    const d = spawnRunner();
    await readState(d, (s) => s.ready === true, "ready");
    child!.kill("SIGTERM");
    await readState(d, (s) => s.exited !== undefined, "the exit record");
    await new Promise((r) => setTimeout(r, 6_000));
    const after = JSON.parse(readFileSync(join(d, STATE_SUBPATH), "utf8")) as Record<string, unknown>;
    expect(after.exited).toBeDefined();
    expect(after.ready).toBe(false);
  }, RUNNER_ROW_MS);
});
