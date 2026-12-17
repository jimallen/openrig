import { instantOf as c1InstantOf } from "../src/domain/time-values.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
// workspaces-knd: a stub seat (hooks only, no live state of its own) holds its last hook state until the next event while
// its runner is alive, and degrades to unknown, visibly (seat.rung_health), the moment that liveness goes stale or the
// runner records its exit (build-arch's bounded form of (c), workspaces-adn). Liveness is the runner's own self-dated word:
// the stub runner stamps `aliveAt` in its own alive record on a 5 s tick, and the daemon believes it for 20 s. Without any
// liveness answer (an older runner, no record) the hook rung keeps its 15 s window, as before. The record is per seat, never
// the readiness sidecar: seats may share a folder, and a tick there put one seat's launchId over another's ready record.
import Database from "better-sqlite3";
import { execFile, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { ActivityEvidence, RungHealthEvent } from "../src/domain/activity-taxonomy.js";
import { SeatActivityService } from "../src/domain/seat-activity-service.js";
import { createStubRunnerLivenessReader, readStubRunnerLiveness, STUB_RUNNER_ALIVE_SOURCE_ID } from "../src/adapters/stub-runner-alive.js";
import { STUB_MID_TURN_DEATH_EXIT_CODE } from "../src/adapters/stub-runner.js";
import {
  parseStubRunnerAlive, STUB_RUNNER_ALIVE_WINDOW_MS, STUB_RUNNER_TICK_MS, stubSeatAlivePath,
} from "../src/adapters/stub-runner-protocol.js";
import { MAX_LOAD_SCALE, waitBound, waitTimedOut } from "./helpers/wait-timeout.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { must } from "./helpers/must.js";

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

/** `liveness(nowMs)` is what the runner's alive record says at that moment (null: no answer). */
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
    clock: { now: () => c1InstantOf(new Date(clock.now)) },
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
  return { seatNodeId: mintNodeId(SEAT), sessionName: NAME, rung: "lifecycle-hooks", sourceId: "stub:hooks", seq,
    observedAt: new Date(at).toISOString(), ...over };
}
const idle = { activity: "idle-at-prompt" as const, needsInput: { count: 0, reason: null } };

describe("workspaces-knd: a stub seat's hook state is held while its runner is alive", () => {
  it("a live runner (alive tick 1 s old) holds its Stop's idle past the 15 s hook window", async () => {
    const { svc, db, clock } = harness("stub", (now) => alive(now - 1_000));
    await svc.pollAllRunningTmuxSeats(testSeatInventoryFacts(db));
    svc.reportEvidence(hook(1, clock.now, idle));
    clock.now += 30_000;
    await svc.pollAllRunningTmuxSeats(testSeatInventoryFacts(db));
    const s = must(svc.getSeatState(mintNodeId(SEAT)));
    expect(s.activity).toBe("idle-at-prompt");
    expect(s.decidedBy).toBe("lifecycle-hooks");
  });

  it("the alive tick stops (last stamp 21 s old, window 20 s): unknown, with a seat.rung_health degradation", async () => {
    const t0 = 7_000_000;
    const { svc, db, clock, health } = harness("stub", () => alive(t0));
    await svc.pollAllRunningTmuxSeats(testSeatInventoryFacts(db));
    svc.reportEvidence(hook(1, clock.now, idle));
    clock.now = t0 + 10_000;
    await svc.pollAllRunningTmuxSeats(testSeatInventoryFacts(db));
    expect(must(svc.getSeatState(mintNodeId(SEAT))).activity, "inside both windows").toBe("idle-at-prompt");
    expect(health, "no degradation while the runner is alive").toEqual([]);
    clock.now = t0 + 21_000;
    await svc.pollAllRunningTmuxSeats(testSeatInventoryFacts(db));
    expect(must(svc.getSeatState(mintNodeId(SEAT))).activity).toBe("unknown");
    expect(health.map((e) => [e.rung, e.from, e.to])).toEqual([["lifecycle-hooks", "authoritative", "identity-only"]]);
    expect(must(health[0]).sourceId).toBe("stub:runner-alive");
  });

  it("the runner records its exit: unknown at once, even with a 2 s old hook, and the degradation is visible", async () => {
    let exited = false;
    const { svc, db, clock, health } = harness("stub", (now) => alive(now - 500, exited));
    await svc.pollAllRunningTmuxSeats(testSeatInventoryFacts(db));
    svc.reportEvidence(hook(1, clock.now, idle));
    clock.now += 2_000;
    exited = true;
    await svc.pollAllRunningTmuxSeats(testSeatInventoryFacts(db));
    expect(must(svc.getSeatState(mintNodeId(SEAT))).activity).toBe("unknown");
    expect(health.map((e) => [e.from, e.to])).toEqual([["authoritative", "identity-only"]]);
  });

  it("a dead runner is not left waiting on input: its needs-input hook stops counting when its liveness goes stale", async () => {
    const t0 = 7_000_000;
    const { svc, db, clock } = harness("stub", () => alive(t0));
    await svc.pollAllRunningTmuxSeats(testSeatInventoryFacts(db));
    svc.reportEvidence(hook(1, clock.now, { needsInput: { count: 1, reason: "permission_prompt" } }));
    expect(must(svc.getSeatState(mintNodeId(SEAT))).needsInput.count).toBe(1);
    clock.now = t0 + 21_000;
    await svc.pollAllRunningTmuxSeats(testSeatInventoryFacts(db));
    expect(must(svc.getSeatState(mintNodeId(SEAT))).needsInput).toEqual({ count: 0, reason: null });
  });

  it("liveness that comes back restores the hook rung, visibly, and the held state returns", async () => {
    const t0 = 7_000_000;
    let lastAlive = t0;
    const { svc, db, clock, health } = harness("stub", () => alive(lastAlive));
    await svc.pollAllRunningTmuxSeats(testSeatInventoryFacts(db));
    svc.reportEvidence(hook(1, clock.now, idle));
    clock.now = t0 + 25_000;
    await svc.pollAllRunningTmuxSeats(testSeatInventoryFacts(db));
    expect(must(svc.getSeatState(mintNodeId(SEAT))).activity).toBe("unknown");
    lastAlive = clock.now; // the tick resumes (a stalled event loop, not a dead runner)
    await svc.pollAllRunningTmuxSeats(testSeatInventoryFacts(db));
    expect(must(svc.getSeatState(mintNodeId(SEAT))).activity).toBe("idle-at-prompt");
    expect(health.map((e) => [e.from, e.to])).toEqual([["authoritative", "identity-only"], ["identity-only", "authoritative"]]);
  });

  it("a held 'working' hook on a tmux stub seat whose pane stays quiet still degrades by contradiction (AM-1), past the 15 s window", async () => {
    const { clock, health } = harness("stub", (now) => alive(now - 1_000));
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
      clock: { now: () => c1InstantOf((() => new Date(clock.now))()) },
      runnerLivenessReader: () => alive(clock.now - 1_000),
    });
    quiet.onRungHealth((e) => health.push(e));
    await quiet.pollAllRunningTmuxSeats(testSeatInventoryFacts(db));
    quiet.reportEvidence(hook(1, clock.now, { activity: "working", needsInput: { count: 0, reason: null } }));
    for (let s = 1; s <= 32; s++) { // one sweep a second, past the 15 s hook window and the 10 s contradiction window after it
      clock.now = t0 + s * 1_000;
      await quiet.pollAllRunningTmuxSeats(testSeatInventoryFacts(db));
    }
    expect(health.map((e) => [e.from, e.to, e.reason.startsWith("cross-rung contradiction")])).toEqual([["authoritative", "identity-only", true]]);
    expect(must(quiet.getSeatState(mintNodeId(SEAT))).activity).toBe("idle-at-prompt"); // sampling decides once the hook is degraded
  });

  it("control: with no liveness answer (no alive record, or a runner too old to tick) the 15 s hook window applies as before", async () => {
    const { svc, db, clock, health } = harness("stub", () => null);
    await svc.pollAllRunningTmuxSeats(testSeatInventoryFacts(db));
    svc.reportEvidence(hook(1, clock.now, idle));
    clock.now += 10_000;
    expect(must(svc.getSeatState(mintNodeId(SEAT))).activity).toBe("idle-at-prompt");
    clock.now += 6_000;
    await svc.pollAllRunningTmuxSeats(testSeatInventoryFacts(db));
    expect(must(svc.getSeatState(mintNodeId(SEAT))).activity).toBe("unknown");
    expect(health).toEqual([]);
  });

  it("control: a fixture seat (hooks only, no liveness port of its own) is not read and keeps the 15 s window", async () => {
    const { svc, db, clock, reads } = harness("fixture", (now) => alive(now));
    await svc.pollAllRunningTmuxSeats(testSeatInventoryFacts(db));
    svc.reportEvidence({ ...hook(1, clock.now, idle), sourceId: "fixture:hooks" });
    clock.now += 16_000;
    await svc.pollAllRunningTmuxSeats(testSeatInventoryFacts(db));
    expect(must(svc.getSeatState(mintNodeId(SEAT))).activity).toBe("unknown");
    expect(reads).toEqual([]);
  });
});

describe("workspaces-knd: the stub seat's alive record read as liveness (new adapter: no base to be red at)", () => {
  const at = "2026-11-21T05:00:00.000Z";
  const files = (bodies: Record<string, string>) => ({ cwdOf: (id: string) => (id === SEAT ? "/seat" : null),
    readFile: (p: string) => { const body = bodies[p]; if (body === undefined) throw new Error("ENOENT"); return body; } });
  const own = (body: unknown) => files({ [stubSeatAlivePath("/seat", NAME)]: typeof body === "string" ? body : JSON.stringify(body) });

  it("a live stamp answers alive at its aliveAt, believed for 20 s", () => {
    expect(readStubRunnerLiveness({ launchId: "l", aliveAt: at })).toEqual(
      { sourceId: STUB_RUNNER_ALIVE_SOURCE_ID, observedAt: at, staleAfterMs: 20_000, exited: false });
    expect(STUB_RUNNER_ALIVE_WINDOW_MS).toBe(4 * STUB_RUNNER_TICK_MS);
  });
  it("a recorded exit is an answer: exited", () => {
    expect(readStubRunnerLiveness({ launchId: "l", aliveAt: at, exited: { code: 0, at } })?.exited).toBe(true);
    expect(readStubRunnerLiveness({ launchId: "l", aliveAt: at, exited: { code: null } })?.exited).toBe(true);
  });
  it("no record, an unreadable or malformed one, or no recorded folder is no answer", () => {
    expect(createStubRunnerLivenessReader(files({}))(NAME, mintNodeId(SEAT))).toBeNull();
    expect(createStubRunnerLivenessReader(own("{not json"))(NAME, mintNodeId(SEAT))).toBeNull();
    expect(createStubRunnerLivenessReader(own({ launchId: "l", aliveAt: at }))(NAME, mintNodeId("other-node"))).toBeNull();
    expect(createStubRunnerLivenessReader(own({ launchId: "l" }))(NAME, mintNodeId(SEAT))).toBeNull();
    expect(createStubRunnerLivenessReader(own({ aliveAt: at }))(NAME, mintNodeId(SEAT))).toBeNull();
    expect(createStubRunnerLivenessReader(own({ launchId: "l", aliveAt: "not a time" }))(NAME, mintNodeId(SEAT))).toBeNull();
    expect(parseStubRunnerAlive(JSON.stringify({ launchId: "l", aliveAt: at, exited: "yes" }))).toBeNull();
    expect(parseStubRunnerAlive(JSON.stringify({ launchId: "l", aliveAt: at, exited: { code: "0" } }))).toBeNull();
  });
  it("reads the seat's own record under its folder, never another seat's in the same folder", () => {
    const other = "2026-11-21T04:00:00.000Z";
    const reader = createStubRunnerLivenessReader(files({
      [stubSeatAlivePath("/seat", NAME)]: JSON.stringify({ launchId: "mine", aliveAt: at }),
      [stubSeatAlivePath("/seat", "dev-other@scn")]: JSON.stringify({ launchId: "theirs", aliveAt: other, exited: { code: 0 } }),
    }));
    expect(reader(NAME, mintNodeId(SEAT))).toEqual({ sourceId: STUB_RUNNER_ALIVE_SOURCE_ID, observedAt: at, staleAfterMs: 20_000, exited: false });
    expect(reader("dev-other@scn", mintNodeId(SEAT))?.exited).toBe(true);
  });
});

// The real runner: its own alive record carries a self-dated stamp on a 5 s tick; the readiness sidecar is left alone.
const HERE = dirname(fileURLToPath(import.meta.url));
const RUNNER = resolve(HERE, "../src/adapters/stub-runner.ts");
const STATE_SUBPATH = join(".openrig", "stub", "state.json");
const WAIT_MS = 12_000;
/** Three waits and a 6 s pause, each of which the load scale may stretch. */
const RUNNER_ROW_MS = (3 * WAIT_MS + 6_000) * MAX_LOAD_SCALE;

async function readJson(p: string, ok: (s: Record<string, unknown>) => boolean, what: string, timeoutMs = WAIT_MS): Promise<Record<string, unknown>> {
  const bound = waitBound(timeoutMs);
  let last: unknown = null;
  for (;;) {
    if (existsSync(p)) {
      try { last = JSON.parse(readFileSync(p, "utf8")); } catch { /* a torn read; retry */ }
      if (last && typeof last === "object" && ok(last as Record<string, unknown>)) return last as Record<string, unknown>;
    }
    if (bound.expired()) throw waitTimedOut(`stub runner record: ${what}`, bound, JSON.stringify(last));
    await new Promise((r) => setTimeout(r, 50));
  }
}

const stamped = (s: Record<string, unknown>) => typeof s["aliveAt"] === "string";
const after = (t: number) => (s: Record<string, unknown>) => typeof s["aliveAt"] === "string" && Date.parse(s["aliveAt"]) > t;

describe("workspaces-knd: the stub runner stamps a self-dated alive tick in its own record", () => {
  const children: ChildProcess[] = [];
  let dir: string | undefined;
  afterEach(() => {
    for (const child of children.splice(0)) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  function spawnRunner(session: string, launchId: string, env: NodeJS.ProcessEnv = process.env): ChildProcess {
    dir ??= mkdtempSync(join(tmpdir(), "stub-alive-"));
    const child = execFile("node", ["--import", "tsx", RUNNER,
      "--session-name", session, "--cwd", dir, "--launch-id", launchId, "--posture", "floor"], { env });
    children.push(child);
    return child;
  }
  const alivePath = (session: string) => stubSeatAlivePath(must(dir), session);
  const statePath = () => join(must(dir), STATE_SUBPATH);

  it("a ready runner refreshes aliveAt on its tick, with its launchId, and leaves the readiness sidecar as it was", async () => {
    spawnRunner("dev-worker@t", "knd-1");
    const ready = await readJson(statePath(), (s) => s["ready"] === true, "the ready record");
    const first = await readJson(alivePath("dev-worker@t"), stamped, "the first alive stamp");
    const t1 = Date.parse(String(first["aliveAt"]));
    // Stamped with the ready record, not only from the first tick on.
    expect(t1 - Date.parse(String(ready["updatedAt"]))).toBeLessThan(STUB_RUNNER_TICK_MS / 2);
    const next = await readJson(alivePath("dev-worker@t"), after(t1), "a later aliveAt");
    const step = Date.parse(String(next["aliveAt"])) - t1;
    expect(step).toBeGreaterThanOrEqual(4_000);
    expect(step).toBeLessThan(10_000);
    expect(next["launchId"]).toBe("knd-1");
    expect(JSON.parse(readFileSync(statePath(), "utf8"))).toEqual(ready);
  }, RUNNER_ROW_MS);

  it("two seats in one folder: an earlier seat's ticks never overwrite the later seat's ready record, and each keeps its own stamp", async () => {
    spawnRunner("crew-w01@t", "launch-w01");
    await readJson(alivePath("crew-w01@t"), stamped, "w01's first stamp");
    spawnRunner("crew-w02@t", "launch-w02");
    const ready = await readJson(statePath(), (s) => s["ready"] === true && s["launchId"] === "launch-w02", "w02's ready record");
    // The adapter polls the readiness sidecar every 250 ms: sample it every 50 ms until w01 has ticked since, so a tick that
    // wrote it is seen even if w02's own write followed.
    const since = Date.now();
    const seen: Set<string> = new Set();
    await readJson(alivePath("crew-w01@t"), (s) => {
      try { seen.add(readFileSync(statePath(), "utf8")); } catch { /* a torn read; the next sample */ }
      return after(since)(s);
    }, "a w01 tick after w02's ready record was seen");
    expect([...seen].map((raw) => JSON.parse(raw) as unknown)).toEqual([ready]);
    expect((JSON.parse(readFileSync(alivePath("crew-w02@t"), "utf8")) as Record<string, unknown>)["launchId"]).toBe("launch-w02");
    expect((JSON.parse(readFileSync(alivePath("crew-w01@t"), "utf8")) as Record<string, unknown>)["launchId"]).toBe("launch-w01");
  }, RUNNER_ROW_MS);

  it("a runner held short of ready also stamps and ticks its own record", async () => {
    dir = mkdtempSync(join(tmpdir(), "stub-alive-"));
    mkdirSync(join(dir, ".openrig", "stub"), { recursive: true });
    writeFileSync(join(dir, ".openrig", "stub", "script.json"), '{"readiness":"hold","steps":[{"kind":"say","text":"held"}]}');
    spawnRunner("dev-held@t", "knd-held");
    await readJson(statePath(), (s) => s["ready"] === false && s["launchId"] === "knd-held", "the held record");
    const first = await readJson(alivePath("dev-held@t"), stamped, "the held runner's first stamp");
    await readJson(alivePath("dev-held@t"), after(Date.parse(String(first["aliveAt"]))), "a held runner's tick");
  }, RUNNER_ROW_MS);

  it("a seat that dies mid-turn (mid_turn_death) records the exit in its own record, which the daemon's reader answers as exited", async () => {
    dir = mkdtempSync(join(tmpdir(), "stub-alive-"));
    mkdirSync(join(dir, ".openrig", "stub"), { recursive: true });
    writeFileSync(join(dir, ".openrig", "stub", "script.json"), '{"steps":[{"kind":"emit","behavior":"mid_turn_death"}]}');
    const child = spawnRunner("dev-dies@t", "knd-dies");
    const code = await new Promise<number | null>((done) => child.on("exit", (c) => { done(c); }));
    expect(code).toBe(STUB_MID_TURN_DEATH_EXIT_CODE);
    expect((JSON.parse(readFileSync(statePath(), "utf8")) as Record<string, unknown>)["exited"]).toBeDefined();
    const record = JSON.parse(readFileSync(alivePath("dev-dies@t"), "utf8")) as Record<string, unknown>;
    expect(record).toMatchObject({ launchId: "knd-dies", exited: { code: STUB_MID_TURN_DEATH_EXIT_CODE } });
    const reader = createStubRunnerLivenessReader({ cwdOf: () => must(dir), readFile: (p) => readFileSync(p, "utf8") });
    expect(reader("dev-dies@t", mintNodeId("node-dies"))?.exited).toBe(true);
  }, RUNNER_ROW_MS);

  it("aliveAt is the wall clock even under OPENRIG_TEST_CLOCK_NOW (it is read against the daemon's clock); updatedAt keeps the injected one", async () => {
    const injected = "2021-06-06T06:06:06.000Z";
    const before = Date.now();
    spawnRunner("dev-worker@t", "knd-1", { ...process.env, OPENRIG_TEST_CLOCK_NOW: injected });
    const s = await readJson(statePath(), (x) => x["ready"] === true, "the ready record");
    const a = await readJson(alivePath("dev-worker@t"), stamped, "the first alive stamp");
    expect(s["updatedAt"]).toBe(injected);
    expect(Date.parse(String(a["aliveAt"]))).toBeGreaterThanOrEqual(before - 1_000);
  }, RUNNER_ROW_MS);

  it("a stopped runner records its exit in its own record, and no later tick overwrites it", async () => {
    const child = spawnRunner("dev-worker@t", "knd-1");
    const first = await readJson(alivePath("dev-worker@t"), stamped, "the first alive stamp");
    // The runner installs its signal handlers when it starts idling, with its first tick; a signal before that is not this row.
    await readJson(alivePath("dev-worker@t"), after(Date.parse(String(first["aliveAt"]))), "the first tick (the runner idling)");
    child.kill("SIGTERM");
    await readJson(alivePath("dev-worker@t"), (s) => s["exited"] !== undefined, "the exit record");
    await new Promise((r) => setTimeout(r, 6_000));
    const record = JSON.parse(readFileSync(alivePath("dev-worker@t"), "utf8")) as Record<string, unknown>;
    expect(record["exited"]).toBeDefined();
    expect(record["launchId"]).toBe("knd-1");
    expect((JSON.parse(readFileSync(statePath(), "utf8")) as Record<string, unknown>)["exited"]).toBeDefined();
  }, RUNNER_ROW_MS);
});
