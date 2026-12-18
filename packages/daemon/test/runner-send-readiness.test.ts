import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { c5ClockFromDate } from "./helpers/c5-real-clocks.js";
import { SqliteAgentActivitySessions } from "../src/adapters/sqlite-agent-activity-sessions.js";
import { submitThrough } from "./helpers/sender-alias.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { SqliteSessionNameLookup } from "../src/adapters/sqlite-session-name-lookup.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
// fixture L0 (fixture-runtime-design-9l Rev 2 D7/A3; review nits D1 and A3): the runner send-readiness seam in
// SessionTransport. A runner-hosted seat's readiness comes from its runner (RuntimeAdapter.sendReadiness,
// wired as the `runnerSendReadiness` dep), consulted before any hook or pane heuristic, and believed only
// while the pane's foreground is not a shell. No runtime answers in production until L2a wires the dep, so
// these rows drive the seam with a fake dep.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type Database from "better-sqlite3";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SessionTransport, classifyPaneActivity } from "../src/domain/session-transport.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { EventBus } from "../src/domain/event-bus.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { stubOf } from "./helpers/tmux-stub.js";
import type { AgentActivity } from "../src/domain/agent-activity.js";
import { parseInstant } from "../src/domain/time-values.js";
import * as runtimeAdapter from "../src/domain/runtime-adapter.js";
import type { RunnerSendReadinessSource } from "../src/domain/runtime-adapter.js";
import { createFullTestDb } from "./helpers/test-app.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
const SEAT = "dev-fixture@my-rig";
// The review's frame F1, verbatim from its probe: a runner pane whose last reply ends in a question. The
// pane classifier reads it as a permission prompt (pinned below as the control), which is why the runner
// must decide.
const F1_FRAME = [
  "you ▸ plan the migration", "I have drafted the plan in PLAN.md.", "Do you want to proceed with the migration?",
  "── idle ── tokens in/out/cache +812/+144/+0",
].join("\n");

function runnerAnswer(state: AgentActivity["state"], reason: string): AgentActivity {
  return { state, reason, evidenceSource: "runtime_hook", sampledAt: parseInstant("2026-10-23T12:00:00.000Z"), evidence: null };
}

describe("fixture L0: runner send readiness at the SessionTransport seam", () => {
  let db: Database.Database;
  let rigRepo: RigRepository;
  let sessionRegistry: SessionRegistry;
  let eventBus: EventBus;
  let agentActivityStore: AgentActivityStore;
  let rigId: string;

  beforeEach(() => {
    db = createFullTestDb();
    rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
    eventBus = new EventBus(new SqliteRigEventLog(db));
    agentActivityStore = new AgentActivityStore({ clock: c5ClockFromDate(() => new Date()), sessions: new SqliteAgentActivitySessions(db, new SqliteSessionNameLookup(db)), eventBus });
    rigId = rigRepo.createRig("my-rig").id;
    seat(SEAT, "dev.fixture", "fixture");
  });
  afterEach(() => db.close());

  function seat(name: string, logicalId: string, runtime: string | undefined) {
    const node = rigRepo.addNode(mintRigId(rigId), mintLogicalId(logicalId), { role: "worker", runtime });
    const session = sessionRegistry.registerSession(node.id, mintSessionName(name));
    forceSessionStatus(sessionRegistry, session.id, "running");
    seedSeatBinding(sessionRegistry, node.id, { tmuxSession: name });
  }

  function tmux(opts: { paneCommand: () => string | null; pane?: string }) {
    const sendText = vi.fn(() => Promise.resolve({ ok: true as const }));
    const sendKeys = vi.fn(() => Promise.resolve({ ok: true as const }));
    const adapter = stubOf<TmuxAdapter>({
      hasSession: () => Promise.resolve(true),
      probeSession: () => Promise.resolve({ state: "present" as const }),
      sendText, sendMessage: sendText, sendKeys, submitInput: submitThrough(sendKeys),
      capturePaneContent: () => Promise.resolve(opts.pane ?? F1_FRAME),
      createSession: () => Promise.resolve({ ok: true as const }),
      killSession: () => Promise.resolve({ ok: true as const }),
      listSessions: () => Promise.resolve([]), listWindows: () => Promise.resolve([]), listPanes: () => Promise.resolve([]),
      startPipePane: () => Promise.resolve({ ok: true as const }), stopPipePane: () => Promise.resolve({ ok: true as const }),
      getPanePid: () => Promise.resolve(null),
      getPaneCommand: () => Promise.resolve(opts.paneCommand()),
    });
    return { adapter, sendText, sendKeys };
  }

  type Ask = (t: { sessionName: string; runtime: string; nodeId: string | null }) => Promise<AgentActivity | null>;
  /** A source declaring `runtimes`. It is also callable, so the same rows ran against ccbdc005's
   *  function-shaped dep for the red-at-ccbdc005 run (that dep ignores `runtimes`). */
  function source(ask: Ask, runtimes: ReadonlySet<string> = new Set(["fixture"])): RunnerSendReadinessSource {
    return Object.assign(ask, { runtimes, ask });
  }
  function transport(adapter: TmuxAdapter, dep?: Ask | RunnerSendReadinessSource) {
    // A bare ask is wrapped as a fixture source. A built source is passed as is: it is callable too, so test for
    // `runtimes`, not for a function (battery R5 survived while this re-wrapped every source as fixture-only).
    const runnerSendReadiness = dep === undefined ? undefined : "runtimes" in dep ? dep : source(dep);
    return new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),
       rigRepo, sessionRecords: sessionRegistry.sessionRecords, tmuxAdapter: adapter, agentActivityStore, eventBus,
      waitForIdlePollMs: 1,
      ...(runnerSendReadiness ? { runnerSendReadiness } : {}),
    });
  }

  it("control: the F1 frame is positive needs-input evidence to the pane classifier", () => {
    expect(classifyPaneActivity(F1_FRAME)).toMatchObject({ state: "attention", reason: "permission_prompt" });
  });

  it("A3: an idle, alive runner decides a default send; the F1 frame on screen does not refuse it", async () => {
    const t = tmux({ paneCommand: () => "node" });
    const r = await transport(t.adapter, ({ runtime }) => Promise.resolve(runtime === "fixture" ? runnerAnswer("idle", "runner_idle") : null))
      .send(SEAT, "hello");
    expect(r.ok).toBe(true);
    expect(r.reason).toBeUndefined();
    expect(t.sendText).toHaveBeenCalledTimes(1);
  });

  it("A3: --wait-for-idle returns on the runner's idle at once, with no hook at all", async () => {
    const t = tmux({ paneCommand: () => "node" });
    const r = await transport(t.adapter, () => Promise.resolve(runnerAnswer("idle", "runner_idle"))).send(SEAT, "hello", { waitForIdleMs: 2_000 });
    expect(r.ok).toBe(true);
    expect(r.attempts).toBe(1);
    expect(r.activity?.evidenceSource).toBe("runner_sidecar");
    expect(t.sendText).toHaveBeenCalledTimes(1);
  });

  it("control: with no runner answer (null) the same seat keeps today's pane verdict and refuses", async () => {
    const t = tmux({ paneCommand: () => "node" });
    const r = await transport(t.adapter, () => Promise.resolve(null)).send(SEAT, "hello");
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("target_needs_input");
    expect(r.activity?.evidenceSource).toBe("pane_heuristic");
    expect(t.sendText).not.toHaveBeenCalled();
  });

  // Review D1. The runner is SIGKILLed during a --wait-for-idle send: no `exited` record is written and its
  // sidecar still reads alive and idle, but the pane is back at zsh. The shell refusal ran once, before the
  // wait, when the runner (node) was still the foreground. 0 bytes may reach the shell.
  it("D1: a runner killed mid --wait-for-idle cannot make the send paste into zsh", async () => {
    let killed = false;
    let calls = 0;
    const t = tmux({ paneCommand: () => killed ? "zsh" : "node", pane: "$ " });
    const dep = (): Promise<AgentActivity | null> => {
      calls += 1;
      if (calls === 1) { killed = true; return Promise.resolve(runnerAnswer("running", "run_active")); }
      return Promise.resolve(runnerAnswer("idle", "runner_idle")); // the dead runner's sidecar, still inside its alive window
    };
    const r = await transport(t.adapter, dep).send(SEAT, "rm -rf ./build", { waitForIdleMs: 300 });
    expect(calls).toBeGreaterThan(1);
    expect(r.ok).toBe(false);
    expect(r.sent).toBe(false);
    expect(r.reason).toBe("target_activity_unknown");
    expect(r.activity).toMatchObject({ state: "unknown", reason: "runner_not_foreground", evidenceSource: "runner_sidecar" });
    expect(t.sendText).not.toHaveBeenCalled();
    expect(t.sendKeys).not.toHaveBeenCalled();
  });

  it("D1 control: the same sequence with the runner still in the foreground sends once it is idle", async () => {
    let calls = 0;
    const t = tmux({ paneCommand: () => "node", pane: "$ " });
    const dep = (): Promise<AgentActivity | null> => {
      calls += 1;
      return Promise.resolve(calls === 1 ? runnerAnswer("running", "run_active") : runnerAnswer("idle", "runner_idle"));
    };
    const r = await transport(t.adapter, dep).send(SEAT, "hello", { waitForIdleMs: 2_000 });
    expect(r.ok).toBe(true);
    expect(calls).toBe(2);
    expect(t.sendText).toHaveBeenCalledTimes(1);
  });

  it("A3: --dangerously-interact on a runner's needs-input is refused, and the refusal never offers it", async () => {
    const t = tmux({ paneCommand: () => "node" });
    const r = await transport(t.adapter, () => Promise.resolve(runnerAnswer("needs_input", "runner_message_held")))
      .send(SEAT, "1", { dangerouslyInteract: true, reason: "drive it" });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("runner_input_no_override");
    expect(r.error).toContain("runner_message_held");
    expect(r.error).not.toContain("dangerously-interact");
    expect(t.sendText).not.toHaveBeenCalled();
    expect(t.sendKeys).not.toHaveBeenCalled();
    const overrides = db.prepare("SELECT COUNT(*) AS n FROM events WHERE type = 'transport.prompt_override'").get() as { n: number };
    expect(overrides.n).toBe(0);
  });

  it("A3: a plain send to a runner's needs-input is refused without suggesting the override", async () => {
    const t = tmux({ paneCommand: () => "node" });
    const r = await transport(t.adapter, () => Promise.resolve(runnerAnswer("needs_input", "runner_message_held"))).send(SEAT, "hello");
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("target_needs_input");
    expect(r.error).toContain("runner_message_held");
    expect(r.error).not.toContain("dangerously-interact");
  });

  it("control: a pane-sourced needs-input still offers the audited override (today's text, unchanged)", async () => {
    const t = tmux({ paneCommand: () => "node" });
    const r = await transport(t.adapter).send(SEAT, "hello");
    expect(r.reason).toBe("target_needs_input");
    expect(r.error).toContain("--dangerously-interact");
  });

  it("the dep is asked with the seat's identity and runtime", async () => {
    const t = tmux({ paneCommand: () => "node" });
    const asked: unknown[] = [];
    await transport(t.adapter, (target) => { asked.push(target); return Promise.resolve(runnerAnswer("idle", "runner_idle")); }).send(SEAT, "hello");
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ sessionName: SEAT, runtime: "fixture" });
  });

  // ── Review round 2 (ccbdc005 verdict, N1-N3 and the seam guard) ─────────────────────────────────

  const idleAsk: Ask = () => Promise.resolve(runnerAnswer("idle", "runner_idle"));

  it("N1 (default send): an unobservable pane foreground is not believed; refused, 0 bytes", async () => {
    const t = tmux({ paneCommand: () => null });
    const r = await transport(t.adapter, idleAsk).send(SEAT, "hello");
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("target_runner_unverified");
    expect(r.activity).toMatchObject({ state: "unknown", reason: "runner_foreground_unobserved", evidenceSource: "runner_sidecar" });
    expect(t.sendText).not.toHaveBeenCalled();
    expect(t.sendKeys).not.toHaveBeenCalled();
  });

  it("N1 (--wait-for-idle): an unobservable pane foreground never reads idle; the wait times out unsent", async () => {
    const t = tmux({ paneCommand: () => null });
    const r = await transport(t.adapter, idleAsk).send(SEAT, "hello", { waitForIdleMs: 200 });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("target_activity_unknown");
    expect(r.activity).toMatchObject({ state: "unknown", reason: "runner_foreground_unobserved" });
    expect(t.sendText).not.toHaveBeenCalled();
  });

  it("N2: a runner answer that throws fails closed to unknown; refused, 0 bytes, never today's pane logic", async () => {
    const t = tmux({ paneCommand: () => "node" });
    const r = await transport(t.adapter, () => { return Promise.reject(new Error("sidecar read failed")); }).send(SEAT, "hello");
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("target_runner_unverified");
    expect(r.activity).toMatchObject({ state: "unknown", reason: "runner_readiness_unavailable", evidenceSource: "runner_sidecar" });
    expect(t.sendText).not.toHaveBeenCalled();
    expect(t.sendKeys).not.toHaveBeenCalled();
  });

  it("N2: a pane-command lookup that throws fails closed to unknown; refused, 0 bytes", async () => {
    const t = tmux({ paneCommand: () => { throw new Error("tmux gone"); } });
    const r = await transport(t.adapter, idleAsk).send(SEAT, "hello");
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("target_runner_unverified");
    expect(r.activity).toMatchObject({ state: "unknown", reason: "runner_foreground_unobserved", evidenceSource: "runner_sidecar" });
    expect(t.sendText).not.toHaveBeenCalled();
    expect(t.sendKeys).not.toHaveBeenCalled();
  });

  it("N3: pane-only readiness never asks the runner", async () => {
    const t = tmux({ paneCommand: () => "node" });
    const ask = vi.fn(idleAsk);
    const r = await transport(t.adapter, ask).send(SEAT, "hello", { waitForIdleMs: 200, readinessFromPaneOnly: true });
    expect(ask).not.toHaveBeenCalled();
    expect(r.ok).toBe(false); // the F1 frame, read from the pane alone
    expect(r.activity?.evidenceSource).toBe("pane_heuristic");
  });

  it("N3: a seat with no runtime never asks the runner, even of a source that claims every runtime", async () => {
    seat("dev-none@my-rig", "dev.none", undefined);
    const t = tmux({ paneCommand: () => "node" });
    const ask = vi.fn(idleAsk);
    const claimsAll = source(ask, stubOf<ReadonlySet<string>>({ has: () => true }));
    await transport(t.adapter, claimsAll).send("dev-none@my-rig", "hello");
    expect(ask).not.toHaveBeenCalled();
  });

  // Seam guard: a source that declares only fixture, but whose ask would answer idle for anything, cannot touch
  // any other runtime. Each runtime's outcome equals the no-dep outcome, and its runner is never asked.
  it.each(["claude-code", "codex", "pi", "omp", "terminal", "stub"])("seam guard: %s is never asked and never affected", async (runtime) => {
    const name = `dev-${runtime}@my-rig`;
    seat(name, `dev.${runtime.replace("-", "")}`, runtime);
    const outcome = async (dep?: RunnerSendReadinessSource) => {
      const t = tmux({ paneCommand: () => "node" });
      const r = await transport(t.adapter, dep).send(name, "hello");
      return { ok: r.ok, reason: r.reason ?? null, sent: r.sent ?? null, bytes: t.sendText.mock.calls.length, source: r.activity?.evidenceSource ?? null };
    };
    const ask = vi.fn(idleAsk);
    const withSource = await outcome(source(ask, new Set(["fixture"])));
    expect(ask).not.toHaveBeenCalled();
    expect(withSource).toEqual(await outcome());
  });

  it("runnerSendReadinessFromAdapters declares exactly the adapters that define sendReadiness", async () => {
    const calls: unknown[] = [];
    const fixture = { sendReadiness: (target: unknown) => { calls.push(target); return Promise.resolve(runnerAnswer("idle", "runner_idle")); } };
    const built = runtimeAdapter.runnerSendReadinessFromAdapters({
      "claude-code": {}, codex: {}, pi: {}, omp: {}, terminal: {}, stub: {}, fixture,
    });
    expect([...built.runtimes]).toEqual(["fixture"]);
    expect(await built.ask({ sessionName: "x@r", nodeId: null, runtime: "codex" })).toBeNull();
    expect(calls).toHaveLength(0);
    expect(await built.ask({ sessionName: SEAT, nodeId: mintNodeId("n1"), runtime: "fixture" })).toMatchObject({ state: "idle" });
    expect(calls).toEqual([{ sessionName: SEAT, nodeId: "n1" }]);
  });
});
