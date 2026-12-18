import { instantOf as c1InstantOf } from "../src/domain/time-values.js";
import { clockFromDate } from "./helpers/clock-from-date.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { c5ClockFromDate } from "./helpers/c5-real-clocks.js";
import { SqliteAgentActivitySessions } from "../src/adapters/sqlite-agent-activity-sessions.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { SqliteSessionNameLookup } from "../src/adapters/sqlite-session-name-lookup.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
// workspaces-o9o.31: a Codex seat names its running tool, read from its rollout, because Codex relays no tool hook. The rollout lines here
// have the shape measured (structure only) on this host's codex-cli 0.137 to 0.158 rollouts and one 0.166.0 turn: a `custom_tool_call`
// (name `exec`) with a call_id, closed by a `custom_tool_call_output` with the same call_id, inside `task_started` .. `task_complete`.
// The consumers are driven through the real relay (its Codex UserPromptSubmit), the real AgentActivityStore and the real adapter on a file.
import { createRequire } from "node:module";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { EventBus } from "../src/domain/event-bus.js";
import { MAX_LOAD_SCALE, waitBound } from "./helpers/wait-timeout.js";
import { runStartedChild, STARTED_MARKER } from "./helpers/started-child.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { attachAgentActivity } from "../src/domain/node-inventory.js";
import { SessionTransport } from "../src/domain/session-transport.js";
import { openCallsIn, type SeatOpenCallsSource, type SeatTurnEvent } from "../src/domain/codex-open-calls.js";
import { CodexRolloutOpenCalls, codexRolloutEvent } from "../src/adapters/codex-rollout-open-calls.js";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { tmuxStub } from "./helpers/tmux-stub.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { instantOf } from "../src/domain/time-values.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { must } from "./helpers/must.js";
const require = createRequire(import.meta.url);
const relay = require("../assets/plugins/openrig-core/hooks/scripts/activity-relay.cjs") as {
  buildOpenRigPayload: (provider: Record<string, unknown>, env: Record<string, string>, now?: () => Date) => Parameters<AgentActivityStore["recordHookEvent"]>[0] | null;
};

const T0 = Date.parse("2031-03-04T16:04:41.008Z");
const SEC = 1_000;
const SEAT = "cx1@eztrack";
const at = (ms: number, base = T0) => new Date(base + ms).toISOString();

/** The adapter's translation of each line, folded by the domain: what the seat status sees for these rollout lines. */
const codexOpenCallsIn = (lines: string[]) => openCallsIn(lines.map(codexRolloutEvent).filter((e): e is SeatTurnEvent => e !== null));

/** Rollout records, in the measured shape. */
const R = {
  turnStart: (ms: number, base?: number) => JSON.stringify({ timestamp: at(ms, base), type: "event_msg", payload: { type: "task_started" } }),
  turnEnd: (ms: number, base?: number) => JSON.stringify({ timestamp: at(ms, base), type: "event_msg", payload: { type: "task_complete" } }),
  call: (id: string, ms: number, base?: number, kind = "custom_tool_call", name: string | null = "exec") =>
    JSON.stringify({ timestamp: at(ms, base), type: "response_item", payload: { type: kind, call_id: id, ...(name === null ? {} : { name }), status: "completed", input: "sleep 20" } }),
  output: (id: string, ms: number, base?: number, kind = "custom_tool_call_output") =>
    JSON.stringify({ timestamp: at(ms, base), type: "response_item", payload: { type: kind, call_id: id, output: "done" } }),
  message: (ms: number, base?: number) => JSON.stringify({ timestamp: at(ms, base), type: "response_item", payload: { type: "message", role: "assistant" } }),
};

describe("a rollout's open calls", () => {
  it("a call of the current turn with no output is open, named as Codex names it, from its record's timestamp", () => {
    expect(codexOpenCallsIn([R.turnStart(0), R.message(1 * SEC), R.call("c1", 60 * SEC)])).toEqual([{ tool: "exec", callId: "c1", startedAt: at(60 * SEC) }]);
  });

  it("its output with the same call_id closes it; another call's output does not", () => {
    expect(codexOpenCallsIn([R.turnStart(0), R.call("c1", SEC), R.output("c1", 2 * SEC)])).toEqual([]);
    expect(codexOpenCallsIn([R.turnStart(0), R.call("c1", SEC), R.output("c2", 2 * SEC)]).map((c) => c.callId)).toEqual(["c1"]);
  });

  it("a finished turn has no open call, and a new turn starts with none of the last one's", () => {
    expect(codexOpenCallsIn([R.turnStart(0), R.call("c1", SEC), R.turnEnd(2 * SEC)])).toEqual([]);
    expect(codexOpenCallsIn([R.turnStart(0), R.call("c1", SEC), R.turnStart(5 * SEC), R.call("c2", 6 * SEC)]).map((c) => c.callId)).toEqual(["c2"]);
  });

  it("the Responses API spelling (function_call, function_call_output) counts the same", () => {
    expect(codexOpenCallsIn([R.turnStart(0), R.call("f1", SEC, T0, "function_call", "shell")])).toEqual([{ tool: "shell", callId: "f1", startedAt: at(SEC) }]);
    expect(codexOpenCallsIn([R.turnStart(0), R.call("f1", SEC, T0, "function_call"), R.output("f1", 2 * SEC, T0, "function_call_output")])).toEqual([]);
  });

  it("parallel calls are all open, oldest first; a call with no name is 'a tool'", () => {
    const calls = codexOpenCallsIn([R.turnStart(0), R.call("late", 9 * SEC), R.call("early", 3 * SEC, T0, "custom_tool_call", null)]);
    expect(calls.map((c) => [c.callId, c.tool])).toEqual([["early", "a tool"], ["late", "exec"]]);
  });

  it("skips what it cannot read: a cut line, a call with no call_id or no usable timestamp, a record that is not a response item", () => {
    const noId = JSON.stringify({ timestamp: at(SEC), type: "response_item", payload: { type: "custom_tool_call", name: "exec" } });
    const badTime = JSON.stringify({ timestamp: "not a time", type: "response_item", payload: { type: "custom_tool_call", call_id: "c9", name: "exec" } });
    const notItem = JSON.stringify({ timestamp: at(SEC), type: "event_msg", payload: { type: "custom_tool_call", call_id: "c8", name: "exec" } });
    const otherKind = JSON.stringify({ timestamp: at(SEC), type: "turn_context", payload: { type: "custom_tool_call", call_id: "c7", name: "exec" } });
    expect(codexOpenCallsIn(['{"timestamp":"2031', R.turnStart(0), noId, badTime, notItem, otherKind, "", "null", R.call("c1", 2 * SEC).slice(0, 40)])).toEqual([]);
  });
});

// o9o.31 review FIX 5: the domain folds events and knows no Codex label; FIX 4: an end recorded before its start still ends the call.
describe("the domain fold of a seat's turn events", () => {
  const started = (callId: string, s: number): SeatTurnEvent => ({ kind: "call_started", callId, tool: "exec", at: instantOf(new Date(T0 + s * SEC)) });

  it("an end recorded before its start ends the call", () => {
    expect(openCallsIn([{ kind: "turn_started" }, { kind: "call_ended", callId: "c1" }, started("c1", 1)])).toEqual([]);
    expect(codexOpenCallsIn([R.turnStart(0), R.output("c1", 2 * SEC), R.call("c1", SEC)])).toEqual([]);
  });

  it("an end from an earlier turn does not end a later turn's call of the same id", () => {
    expect(openCallsIn([{ kind: "turn_started" }, { kind: "call_ended", callId: "c1" }, { kind: "turn_started" }, started("c1", 5)]).map((c) => c.callId)).toEqual(["c1"]);
  });

  it("the translation: each measured record kind is its event, and everything else is none", () => {
    expect([R.turnStart(0), R.turnEnd(0), R.call("c1", SEC), R.output("c1", SEC), R.call("f1", SEC, T0, "function_call", "shell"), R.output("f1", SEC, T0, "function_call_output"), R.message(SEC)].map(codexRolloutEvent))
      .toEqual([{ kind: "turn_started" }, { kind: "turn_ended" }, { kind: "call_started", callId: "c1", tool: "exec", at: at(SEC) }, { kind: "call_ended", callId: "c1" },
        { kind: "call_started", callId: "f1", tool: "shell", at: at(SEC) }, { kind: "call_ended", callId: "f1" }, null]);
  });
});

describe("the rollout adapter", () => {
  let dir = "";
  afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); dir = ""; });
  const rollout = (lines: string[]) => { dir = mkdtempSync(join(tmpdir(), "o9o31-")); const path = join(dir, "rollout.jsonl"); writeFileSync(path, `${lines.join("\n")}\n`); return path; };

  it("reads the seat's rollout on each call, so a call is open until its output is written", () => {
    const path = rollout([R.turnStart(0), R.call("c1", SEC)]);
    const source = new CodexRolloutOpenCalls((seat) => (seat === SEAT ? path : null));
    expect(source.openToolCalls({ sessionName: mintSessionName(SEAT) }).map((c) => c.callId)).toEqual(["c1"]);
    appendFileSync(path, `${R.output("c1", 2 * SEC)}\n`);
    expect(source.openToolCalls({ sessionName: mintSessionName(SEAT) })).toEqual([]);
  });

  it("reads only the tail: the line the window cuts into is dropped, and a call before the window is not shown", () => {
    const path = rollout([R.turnStart(0), R.call("old", SEC), ...Array.from({ length: 20 }, (_, i) => R.message((2 + i) * SEC)), R.call("new", 30 * SEC)]);
    const window = Buffer.byteLength(`${R.message(21 * SEC)}\n${R.call("new", 30 * SEC)}\n`) + 10;  // cuts into the message before
    expect(new CodexRolloutOpenCalls(() => path, window).openToolCalls({ sessionName: mintSessionName(SEAT) }).map((c) => c.callId)).toEqual(["new"]);
    expect(new CodexRolloutOpenCalls(() => path).openToolCalls({ sessionName: mintSessionName(SEAT) }).map((c) => c.callId)).toEqual(["old", "new"]);
  });

  it("a window that starts exactly at a line's start keeps that whole line", () => {
    const path = rollout([R.turnStart(0), ...Array.from({ length: 5 }, (_, i) => R.message((1 + i) * SEC)), R.call("edge", 30 * SEC)]);
    const window = Buffer.byteLength(`${R.call("edge", 30 * SEC)}\n`);  // exactly the last line
    expect(new CodexRolloutOpenCalls(() => path, window).openToolCalls({ sessionName: mintSessionName(SEAT) }).map((c) => c.callId)).toEqual(["edge"]);
  });

  // o9o.31 review FIX 2: the path comes from a database another program writes. Opening a FIFO with no writer blocks the daemon.
  it("a FIFO, a directory or a symlink at the rollout path has no open calls, and the FIFO is never waited on", () => {
    const real = rollout([R.turnStart(0), R.call("c1", SEC)]);
    const fifo = join(dir, "rollout.fifo"); execFileSync("mkfifo", [fifo]);
    const folder = join(dir, "rollout.d"); mkdirSync(folder);
    const link = join(dir, "rollout.link"); symlinkSync(real, link);
    // workspaces-gsge: "never waited on" is a time bound (a blocked open would hang), so it scales with the load like every test wait.
    const bound = waitBound(1_000);
    const t0 = Date.now();
    for (const path of [fifo, folder, link]) expect(new CodexRolloutOpenCalls(() => path).openToolCalls({ sessionName: mintSessionName(SEAT) }), path).toEqual([]);
    expect(Date.now() - t0).toBeLessThan(bound.ms);
    expect(new CodexRolloutOpenCalls(() => real).openToolCalls({ sessionName: mintSessionName(SEAT) }).map((c) => c.callId)).toEqual(["c1"]);
  });

  it("a path swapped after its lstat: the open neither follows a link nor waits on a FIFO (in a child, so a block cannot hang this run)", async () => {
    const real = rollout([R.turnStart(0), R.call("c1", SEC)]);
    const fifo = join(dir, "swap.fifo"); execFileSync("mkfifo", [fifo]);
    const link = join(dir, "swap.link"); symlinkSync(real, link);
    // The child reports what the adapter returns when lstat (the check before the open) is made to say "regular file" for every path.
    // workspaces-oa25: the child's START (node + tsx + the import) and the OPEN that must not block are judged apart (helpers/started-child.ts). One kill bound
    // over both had to be long enough for a slow start and short enough to catch a block; at load 12 (x1.00) the start alone outran 5 s ("a path swapped after its lstat" failed in a full run, 3/3 green alone).
    const probe = (path: string) => runStartedChild({
      command: process.execPath, cwd: new URL("..", import.meta.url).pathname, startBaseMs: 20_000, workBaseMs: 3_000, what: `the open of ${path}`,
      args: ["--import", "tsx", "--input-type=module", "-e", `
      import fs from "node:fs";
      fs.lstatSync = () => ({ isFile: () => true });
      const { CodexRolloutOpenCalls } = await import(${JSON.stringify(new URL("../src/adapters/codex-rollout-open-calls.ts", import.meta.url).pathname)});
      console.log(${JSON.stringify(STARTED_MARKER)});
      process.stdout.write(JSON.stringify(new CodexRolloutOpenCalls(() => ${JSON.stringify(path)}).openToolCalls({ sessionName: "s" })));
    `],
    });
    for (const path of [fifo, link]) {
      const run = await probe(path);
      expect(run.hung, `${path} must not block`).toBe(false);
      expect(run.stdout, `${path}: ${run.stderr.slice(0, 400)}`).toBe("[]");
    }
    expect((await probe(real)).stdout).toContain('"callId":"c1"');
  }, 3 * (20_000 + 3_000) * MAX_LOAD_SCALE + 10_000);   // three children, each up to its start and work bounds at the load ceiling

  it("no seat, no rollout, a missing file or a lookup that throws: no open calls, never an error", () => {
    expect(new CodexRolloutOpenCalls(() => "/nonexistent/o9o31/rollout.jsonl").openToolCalls({ sessionName: mintSessionName(SEAT) })).toEqual([]);
    expect(new CodexRolloutOpenCalls(() => null).openToolCalls({ sessionName: mintSessionName(SEAT) })).toEqual([]);
    expect(new CodexRolloutOpenCalls(() => { throw new Error("db closed"); }).openToolCalls({ sessionName: mintSessionName(SEAT) })).toEqual([]);
    expect(new CodexRolloutOpenCalls(() => { throw new Error("not asked"); }).openToolCalls({ sessionName: null })).toEqual([]);
  });
});

/** A running Codex seat whose turn the real relay opened (its UserPromptSubmit), on a 2031 clock. */
function codexSeat(runtime = "codex") {
  const db = createDb();
  migrate(db, ALL_MIGRATIONS);
  const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
  const sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
  const eventBus = new EventBus(new SqliteRigEventLog(db));
  const node = rigRepo.addNode(rigRepo.createRig("eztrack").id, mintLogicalId("cx1"), { role: "worker", runtime });
  forceSessionStatus(sessionRegistry, sessionRegistry.registerSession(node.id, mintSessionName(SEAT)).id, "running");
  seedSeatBinding(sessionRegistry, node.id, { attachmentType: "tmux", tmuxSession: SEAT, tmuxPane: "%1" });
  const store = new AgentActivityStore({ clock: c5ClockFromDate(() => new Date()), sessions: new SqliteAgentActivitySessions(db, new SqliteSessionNameLookup(db)), eventBus });
  const body = relay.buildOpenRigPayload({ hook_event_name: "UserPromptSubmit", prompt: "go" }, { OPENRIG_SESSION_NAME: SEAT, OPENRIG_RUNTIME: runtime }, () => new Date(T0));
  expect(store.recordHookEvent(must(body)).ok).toBe(true);
  const row = async (ms: number, codexOpenCalls?: SeatOpenCallsSource) => must(must((await attachAgentActivity(
    [stubOf<Parameters<typeof attachAgentActivity>[0][number]>({ canonicalSessionName: mintSessionName(SEAT), runtime, attachmentType: "tmux", logicalId: mintLogicalId("cx1"), sessionStatus: "running" })],
    { host: fixedHostEnvironment(), tmuxAdapter: stubOf<TmuxAdapter>({}), activityStore: store, clock: { now: () => c1InstantOf(new Date(T0 + ms)) }, ...(codexOpenCalls ? { codexOpenCalls } : {}) },
  ))[0]).seatPosture);
  return { db, rigRepo, sessionRegistry, eventBus, store, row };
}

describe("a Codex seat's status names its running tool (rig ps)", () => {
  let dir = "";
  afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); dir = ""; });
  const source = (lines: string[]) => {
    dir = mkdtempSync(join(tmpdir(), "o9o31-")); const path = join(dir, "rollout.jsonl"); writeFileSync(path, `${lines.join("\n")}\n`);
    return new CodexRolloutOpenCalls((seat) => (seat === SEAT ? path : null));
  };

  it("an exec the rollout shows open: 'busy: running exec for 12 s', not 'turn running'", async () => {
    const { db, row } = codexSeat();
    const posture = await row(72 * SEC, source([R.turnStart(0), R.call("c1", 60 * SEC)]));
    expect(posture).toMatchObject({ kind: "busy", tool: "exec", toolConfirmed: true, otherOpenCalls: 0 });
    expect(posture.line).toBe("busy: running exec for 12 s (since 16:05Z)");
    db.close();
  });

  it("two parallel calls: the oldest, and +1 more", async () => {
    const { db, row } = codexSeat();
    expect((await row(72 * SEC, source([R.turnStart(0), R.call("c1", 60 * SEC), R.call("c2", 65 * SEC)]))).line).toBe("busy: running exec for 12 s (since 16:05Z) +1 more");
    db.close();
  });

  it("once its output is written, the seat is back to 'turn running'", async () => {
    const { db, row } = codexSeat();
    const posture = await row(72 * SEC, source([R.turnStart(0), R.call("c1", 60 * SEC), R.output("c1", 61 * SEC)]));
    expect(posture).toMatchObject({ kind: "busy", tool: null });
    expect(posture.line).toBe("busy: turn running, last hook UserPromptSubmit 16:04Z");
    db.close();
  });

  it("a Claude seat never reads the Codex source: its open calls come from its own hooks", async () => {
    const { db, row } = codexSeat("claude-code");
    const never: SeatOpenCallsSource = { openToolCalls: () => { throw new Error("a Claude seat asked the Codex rollout"); } };
    expect((await row(72 * SEC, never)).line).toBe("busy: turn running, last hook UserPromptSubmit 16:04Z");
    db.close();
  });
});

describe("a Codex seat's running tool in the rig send answer, and on the node routes", () => {
  let dir = "";
  afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); dir = ""; });
  const rolloutFile = (lines: string[]) => { dir = mkdtempSync(join(tmpdir(), "o9o31-")); const path = join(dir, "rollout.jsonl"); writeFileSync(path, `${lines.join("\n")}\n`); return path; };

  it("the rig send answer (SessionTransport) names the open exec", async () => {
    const { db, rigRepo, sessionRegistry, eventBus, store } = codexSeat();
    const path = rolloutFile([R.turnStart(0), R.call("c1", 60 * SEC)]);
    const tmuxAdapter = tmuxStub({
      hasSession: () => Promise.resolve(true), probeSession: () => Promise.resolve({ state: "present" as const }), capturePaneContent: () => Promise.resolve("idle\n› "),
      listSessions: () => Promise.resolve([]), listWindows: () => Promise.resolve([]), listPanes: () => Promise.resolve([]), getPanePid: () => Promise.resolve(null), getPaneCommand: () => Promise.resolve(null),
      sendText: () => Promise.resolve({ ok: true as const }), sendKeys: () => Promise.resolve({ ok: true as const }),
    });
    const transport = new SessionTransport({ wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),
       rigRepo, sessionRecords: sessionRegistry.sessionRecords, agentActivityStore: store, eventBus, tmuxAdapter, sleep: () => Promise.resolve(undefined), clock: clockFromDate(() => new Date(T0 + 72 * SEC)),
      codexOpenCalls: new CodexRolloutOpenCalls((seat) => (seat === SEAT ? path : null)),
    });
    const posture = await transport.seatPostureFor(SEAT);
    expect(posture).toMatchObject({ kind: "busy", tool: "exec", line: "busy: running exec for 12 s (since 16:05Z)" });
    db.close();
  });

  it("GET /nodes and GET /nodes/:logicalId name it, through the app's codexOpenCalls", async () => {
    const db = createFullTestDb();
    try {
      const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
      const rig = rigRepo.createRig("eztrack");
      const node = rigRepo.addNode(rig.id, mintLogicalId("cx1"), { runtime: "codex" });
      const reg = new SessionRegistry(new SqliteSessionRecords(db));
      forceSessionStatus(reg, reg.registerSession(node.id, mintSessionName(SEAT)).id, "running");
      const generation = reg.currentOccupantTenure(node.id)?.generationUuid ?? null;
      const now = Date.now();  // the routes read on wall clock: this test's records are dated relative to it
      const path = rolloutFile([R.turnStart(-90 * SEC, now), R.call("c1", -30 * SEC, now)]);
      const { app } = createTestApp(db, { activityHookToken: "tok", appDeps: { codexOpenCalls: new CodexRolloutOpenCalls((seat) => (seat === SEAT ? path : null)) } });
      const body = relay.buildOpenRigPayload({ hook_event_name: "UserPromptSubmit", prompt: "go" }, { OPENRIG_SESSION_NAME: SEAT, OPENRIG_RUNTIME: "codex", ...(generation ? { OPENRIG_OCCUPANT_GENERATION: generation } : {}) }, () => new Date(now - 90 * SEC));
      expect((await app.request("/api/activity/hooks", { method: "POST", headers: { "content-type": "application/json", "x-openrig-activity-token": "tok" }, body: JSON.stringify(body) })).status).toBe(200);
      const nodes = (await (await app.request(`/api/rigs/${rig.id}/nodes`)).json()) as { canonicalSessionName?: string; seatPosture?: unknown }[];
      expect(nodes.find((n) => n.canonicalSessionName === SEAT)?.seatPosture).toMatchObject({ kind: "busy", tool: "exec", toolConfirmed: true });
      const detail = (await (await app.request(`/api/rigs/${rig.id}/nodes/cx1`)).json()) as { seatPosture?: unknown };
      expect(detail.seatPosture).toMatchObject({ kind: "busy", tool: "exec", toolConfirmed: true });
    } finally {
      db.close();
    }
  });
});
