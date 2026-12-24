import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { daemonOutboxIdAuthority } from "../src/domain/outbox-handler.js";
import { c5ClockFromDate } from "./helpers/c5-real-clocks.js";
import { SqliteAgentActivitySessions } from "../src/adapters/sqlite-agent-activity-sessions.js";
import { parseInstant } from "../src/domain/time-values.js";
import { submitThrough } from "./helpers/sender-alias.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { SqliteSessionNameLookup } from "../src/adapters/sqlite-session-name-lookup.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
// OF-88: Pi and OMP `rig send` readiness comes from the runner's sidecar, not the pane classifier. Production
// consequence: a runner pane whose last reply ends in a question read as an interactive prompt, so `rig send`
// refused once the hook went 15 s stale and --wait-for-idle timed out after 5 minutes idle.
// Deployed chain: startup.ts builds runtimeAdapterMap (piAdapter, ompAdapter) and passes
// runnerSendReadinessFromAdapters(map) to SessionTransport; the runner (pi-runner.ts RunnerCore) writes the sidecar.
// Three layers here: the runner writes busy; the adapter reads it; the real transport acts on the answer.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SessionTransport } from "../src/domain/session-transport.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { EventBus } from "../src/domain/event-bus.js";
import { runnerSendReadinessFromAdapters, type RuntimeAdapter } from "../src/domain/runtime-adapter.js";
import { PiRuntimeAdapter } from "../src/adapters/pi-runtime-adapter.js";
import { buildPendingRunnerState, piSeatPaths, type PiRunnerState } from "../src/adapters/pi-runner-protocol.js";
import { RunnerCore, type RunnerIo } from "../src/adapters/pi-runner.js";
import { stubOf } from "./helpers/tmux-stub.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { HookSeenStore } from "../src/adapters/hook-seen-store.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { ModelDivergenceMonitor } from "../src/domain/model-divergence/model-divergence-monitor.js";
import { PumpHandOff } from "../src/domain/seat-messaging/hand-off.js";
import { MessagePump } from "../src/domain/seat-messaging/message-pump.js";
import { nodeSleep, nodeTimerPort } from "../src/adapters/node-timer.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { MessageStore } from "../src/adapters/sqlite-outbox-entries.js";
import { MessageObligations } from "../src/domain/seat-messaging/pump-ports.js";
import { RuntimeSeatPorts } from "../src/adapters/runtime-seat-ports.js";
import { piSeatRunner } from "../src/adapters/runner-seat-files.js";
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
import { must } from "./helpers/must.js";
const SEAT = "dev-pi@my-rig";
// A reply ending in a question: the pane classifier reads it as a permission prompt.
const F1_FRAME = ["you ▸ plan it", "Plan drafted.", "Do you want to proceed with the migration?", "── idle ──"].join("\n");
const SESSION_FILE = "/state/pi/dev-pi@my-rig/sessions/s.jsonl";

// ── Layer 1: what the runner writes ──
describe("OF-88 runner: the sidecar carries the runner's turn state", () => {
  function core(runtime: "pi") {
    const sidecars: PiRunnerState[] = [];
    const io: RunnerIo = {
      sendRpc: () => undefined, mirrorLine: () => undefined, mirrorAppend: () => undefined,
      postActivity: () => undefined, writeSidecar: (s) => sidecars.push(s), clock: { now: () => parseInstant("2026-10-27T10:00:00.000Z") },
    };
    const c = new RunnerCore(io, { sessionName: SEAT, launchId: "l1" }, { runtime });
    c.start();
    c.handlePiLine(JSON.stringify({ type: "response", id: "pi-runner-get-state", data: { sessionFile: SESSION_FILE, sessionId: "s" } }));
    return { c, last: () => must(sidecars.at(-1)) };
  }

  it("ready and idle at start; busy from agent_start until agent_end", () => {
    const { c, last } = core("pi");
    expect(last()).toMatchObject({ ready: true, busy: false });
    c.handlePiLine(JSON.stringify({ type: "agent_start" }));
    expect(last()).toMatchObject({ ready: true, busy: true });
    c.handlePiLine(JSON.stringify({ type: "agent_end" }));
    expect(last()).toMatchObject({ ready: true, busy: false });
  });

  it("Pi: attention is display-only. The sidecar never carries it (any write), and the next turn clears it (the turn's Stop is posted)", () => {
    const sidecars: PiRunnerState[] = [];
    const activity: Record<string, unknown>[] = [];
    const io: RunnerIo = {
      sendRpc: () => undefined, mirrorLine: () => undefined, mirrorAppend: () => undefined,
      postActivity: (p) => { activity.push(p); }, writeSidecar: (st) => sidecars.push(st), clock: { now: () => parseInstant("2026-10-27T10:00:00.000Z") },
    };
    const c = new RunnerCore(io, { sessionName: SEAT, launchId: "l1" }, { runtime: "pi" });
    c.start();
    c.handlePiLine(JSON.stringify({ type: "response", id: "pi-runner-get-state", data: { sessionFile: SESSION_FILE, sessionId: "s" } }));
    c.handlePiLine(JSON.stringify({ type: "agent_start" }));
    c.handlePiLine(JSON.stringify({ type: "extension_ui_request", method: "confirm", id: "a1" }));
    c.handlePiLine(JSON.stringify({ type: "agent_end" }));
    expect(activity.at(-1)).toMatchObject({ hookEvent: "Notification", subtype: "permission_prompt" }); // still visible as today
    c.handlePiLine(JSON.stringify({ type: "agent_start" }));
    c.handlePiLine(JSON.stringify({ type: "agent_end" }));
    expect(activity.at(-1)).toMatchObject({ hookEvent: "Stop" }); // cleared by the next turn
    expect(sidecars.length).toBeGreaterThan(2);
    for (const st of sidecars) expect(JSON.stringify(st)).not.toContain("attention");
  });
});

// ── Layer 2 and 3: the adapter and the real transport over a real sidecar file ──
describe("OF-88 adapter and transport: rig send to a Pi/OMP seat answered by the sidecar", () => {
  let db: Database.Database;
  let dir: string;
  let stateRoot: string;
  beforeEach(() => {
    db = createFullTestDb();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "of88-pi-send-"));
    stateRoot = path.join(dir, "state", "pi");
    fs.mkdirSync(piSeatPaths(stateRoot, SEAT).seatRoot, { recursive: true });
    const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    const rig = rigRepo.createRig("my-rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev.pi"), { role: "worker", runtime: "pi" });
    const sessions = new SessionRegistry(new SqliteSessionRecords(db));
    const session = sessions.registerSession(node.id, mintSessionName(SEAT));
    forceSessionStatus(sessions, session.id, "running");
    seedSeatBinding(sessions, node.id, { tmuxSession: SEAT });
  });
  afterEach(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  const sidecarPath = () => piSeatPaths(stateRoot, SEAT).runnerStatePath;
  function sidecar(over: Record<string, unknown> | null = {}): void {
    if (over === null) { fs.rmSync(sidecarPath(), { force: true }); return; }
    fs.writeFileSync(sidecarPath(), JSON.stringify({ ready: true, launchId: "l1", updatedAt: new Date().toISOString(), aliveAt: new Date().toISOString(), busy: false, ...over }));
  }

  function setup(paneCommand: string) {
    const sendText = vi.fn(() => Promise.resolve({ ok: true as const }));
    const sendKeys = vi.fn(() => Promise.resolve({ ok: true as const }));
    const tmux = stubOf<TmuxAdapter>({
      hasSession: () => Promise.resolve(true), probeSession: () => Promise.resolve({ state: "present" as const }), sendText, sendMessage: sendText, sendKeys, submitInput: submitThrough(sendKeys),
      capturePaneContent: () => Promise.resolve(F1_FRAME), createSession: () => Promise.resolve({ ok: true as const }), killSession: () => Promise.resolve({ ok: true as const }),
      listSessions: () => Promise.resolve([]), listWindows: () => Promise.resolve([]), listPanes: () => Promise.resolve([]),
      startPipePane: () => Promise.resolve({ ok: true as const }), stopPipePane: () => Promise.resolve({ ok: true as const }),
      getPanePid: () => Promise.resolve(null), getPaneCommand: () => Promise.resolve(paneCommand),
    });
    const deps = {
      tmux, stateRoot, runnerEntryPath: "/x/pi-runner.js", clock: systemClock,
      fsOps: { readFile: (p: string) => fs.readFileSync(p, "utf8"), exists: (p: string) => fs.existsSync(p),
        writeFile: () => undefined, mkdirp: () => undefined },
    };
    const pi = new PiRuntimeAdapter(deps);
    // As startup.ts builds it: the factory over the map holding every runtime.
    const map: Record<string, RuntimeAdapter> = { "claude-code": { runtime: "claude-code" } as RuntimeAdapter, pi };
    const transport = new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db),  seatWriter: new SqliteSeatWriter(db, new SessionRegistry(new SqliteSessionRecords(db))), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),
       rigRepo: new RigRepository(new SqliteRigRepositoryRecords(db)), sessionRecords: new SqliteSessionRecords(db), tmuxAdapter: tmux,
      agentActivityStore: new AgentActivityStore({ clock: c5ClockFromDate(() => new Date()), sessions: new SqliteAgentActivitySessions(db, new SqliteSessionNameLookup(db)), eventBus: new EventBus(new SqliteRigEventLog(db)) }), eventBus: new EventBus(new SqliteRigEventLog(db)), waitForIdlePollMs: 1,
      runnerSendReadiness: runnerSendReadinessFromAdapters(map),
    });
    return { pi, map, transport, sendText, sendMessage: sendText, sendKeys, tmux };
  }
  const target = { sessionName: SEAT, nodeId: null };

  it("the factory over the adapter map asks pi, and only the runner runtimes", () => {
    const { map } = setup("node");
    expect([...runnerSendReadinessFromAdapters(map).runtimes].sort()).toEqual(["pi"]);
  });

  it("adapter: idle and running read from the sidecar; an attention field is ignored (display-only)", async () => {
    const { pi } = setup("node");
    sidecar();
    expect(await pi.sendReadiness(target)).toMatchObject({ state: "idle", reason: "runner_idle", evidenceSource: "runner_sidecar", runtime: "pi" });
    sidecar({ busy: true });
    expect(await pi.sendReadiness(target)).toMatchObject({ state: "running", reason: "run_active" });
    sidecar({ attention: "runtime_error" });
    expect(await pi.sendReadiness(target)).toMatchObject({ state: "idle", reason: "runner_idle", runtime: "pi" });
    sidecar({ attention: "permission_prompt", busy: true });
    expect(await pi.sendReadiness(target)).toMatchObject({ state: "running", reason: "run_active", runtime: "pi" });
  });

  it.each([
    ["no sidecar", null],
    ["not ready", { ready: false }],
    ["exited", { exited: { code: 1, at: "2026-10-27T10:00:00Z" } }],
    ["a sidecar from a runner older than OF-88 (no busy field)", { busy: undefined }],
  ])("adapter: %s is no runner answer (null), so today's logic decides", async (_name, over) => {
    const { pi } = setup("node");
    sidecar(over);
    expect(await pi.sendReadiness(target)).toBeNull();
  });

  it("adapter: an unparseable sidecar is no answer, not a throw", async () => {
    const { pi } = setup("node");
    fs.writeFileSync(sidecarPath(), "{not json");
    expect(await pi.sendReadiness(target)).toBeNull();
  });

  it("transport: an idle runner decides; the question-ending frame on screen does not refuse the send", async () => {
    sidecar();
    const { transport, sendText } = setup("node");
    const r = await transport.send(SEAT, "hello");
    expect(r.ok).toBe(true);
    expect(sendText).toHaveBeenCalledTimes(1);
  });

  it("transport: a busy runner does not refuse a default send (the runner steers it); the adapter row above pins running", async () => {
    sidecar({ busy: true });
    const { transport, sendText } = setup("node");
    const r = await transport.send(SEAT, "hello");
    expect(r.ok).toBe(true);
    expect(sendText).toHaveBeenCalledTimes(1);
  });

  it("transport: the pane back at a shell (runner killed, sidecar still ready) refuses, 0 bytes", async () => {
    sidecar();
    const { transport, sendText, sendKeys } = setup("-zsh");
    const r = await transport.send(SEAT, "hello");
    expect(r.ok).toBe(false);
    expect(sendText).not.toHaveBeenCalled();
    expect(sendKeys).not.toHaveBeenCalled();
  });

  it("transport: a Pi seat with runner attention accepts a plain send and --dangerously-interact; the next turn clears the attention (end to end from a real RunnerCore)", async () => {
    const activity: Record<string, unknown>[] = [];
    const core = new RunnerCore({
      sendRpc: () => undefined, mirrorLine: () => undefined, mirrorAppend: () => undefined,
      postActivity: (p) => { activity.push(p); }, writeSidecar: (st) => { fs.writeFileSync(sidecarPath(), JSON.stringify(st)); }, clock: systemClock,
    }, { sessionName: SEAT, launchId: "l1" }, { runtime: "pi" });
    core.start();
    core.handlePiLine(JSON.stringify({ type: "response", id: "pi-runner-get-state", data: { sessionFile: SESSION_FILE, sessionId: "s" } }));
    core.handlePiLine(JSON.stringify({ type: "agent_start" }));
    core.handlePiLine(JSON.stringify({ type: "extension_ui_request", method: "confirm", id: "a1" }));
    core.handlePiLine(JSON.stringify({ type: "agent_end" }));
    expect(activity.at(-1)).toMatchObject({ subtype: "permission_prompt" }); // the attention is raised and still displayed
    const { transport, sendText } = setup("node");
    expect((await transport.send(SEAT, "re-send a safe instruction")).ok).toBe(true);
    expect((await transport.send(SEAT, "driven", { dangerouslyInteract: true, reason: "drive it" })).ok).toBe(true);
    expect(sendText).toHaveBeenCalledTimes(2);
    // The next turn clears the attention and the seat keeps accepting sends.
    core.handlePiLine(JSON.stringify({ type: "agent_start" }));
    core.handlePiLine(JSON.stringify({ type: "agent_end" }));
    expect(activity.at(-1)).toMatchObject({ hookEvent: "Stop" });
    expect((await transport.send(SEAT, "after the turn")).ok).toBe(true);
    expect(sendText).toHaveBeenCalledTimes(3);
  });

  // workspaces-d7l (verify-qa2): text typed before the runner reads its input arrives split, and the gate cannot stop a copy. The record the
  // launch writes before typing the runner's command is the runner's answer: starting. A path that types directly (a command, a shell
  // escape, a send with the pump off) refuses, and types nothing, until this launch's runner is ready.
  it("d7l: a seat whose launch is pending (the record the launch writes) refuses every direct send, 0 bytes; the ready runner takes it", async () => {
    for (const runtime of ["pi"] as const) {
      db.prepare("UPDATE nodes SET runtime = ?").run(runtime);
      fs.writeFileSync(sidecarPath(), JSON.stringify(buildPendingRunnerState("l1", new Date().toISOString(), null)));
      const { pi, transport, sendText, sendKeys } = setup("node");
      expect(await pi.sendReadiness(target)).toMatchObject({ state: "unknown", reason: "runner_starting", evidenceSource: "runner_sidecar", runtime });
      for (const text of ["hello", "/compact", "!ls"]) {
        const r = await transport.send(SEAT, text);
        expect(r.ok, `${runtime} ${text}`).toBe(false);
        expect(r.reason, `${runtime} ${text}`).toBe("target_runner_unverified");
      }
      expect(sendText).not.toHaveBeenCalled();
      expect(sendKeys).not.toHaveBeenCalled();
      sidecar();
      expect((await transport.send(SEAT, "hello")).ok).toBe(true);
      expect(sendText).toHaveBeenCalledTimes(1);
    }
  });

  it("d7l: a send that waits for idle waits on a pending launch, and types nothing if the runner is not ready in time", async () => {
    fs.writeFileSync(sidecarPath(), JSON.stringify(buildPendingRunnerState("l1", new Date().toISOString(), null)));
    const { transport, sendText, sendKeys } = setup("node");
    const r = await transport.send(SEAT, "hello", { waitForIdleMs: 50 });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("target_activity_unknown");
    expect(r.error).toContain("runner_starting");
    expect(sendText).not.toHaveBeenCalled();
    expect(sendKeys).not.toHaveBeenCalled();
  });

  /** The pump as startup.ts builds it over this seat: the real ports read the real sidecar. The hop's own input is recorded. */
  function pumpOn(tmux: TmuxAdapter) {
    migrate(db, ALL_MIGRATIONS); // the outbox: this file's database is the core-topology one
    const store = new MessageStore(db);
    const hopInput = vi.fn(() => Promise.resolve({ ok: true as const }));
    const ports = new RuntimeSeatPorts({ eventLog: new SqliteRigEventLog(db), piRunner: piSeatRunner,
      db, rows: store, hookStore: new HookSeenStore(path.join(dir, "gates"), systemClock), stateRoots: { pi: stateRoot },
      client: { call: () => Promise.reject(new Error("no core here")) }, guard: { target: (name: string) => ({ nodeId: mintNodeId("n"), session: name, occupant: null, pane: null }), operation: (_n, fn) => fn() }, input: { submitText: hopInput, sendKeys: hopInput },
      inbox: () => ({ eligibility: () => Promise.resolve({ ok: false, reason: "x" }), writeToSeat: () => Promise.resolve("none"), transcriptOf: () => null }), fileIncludes: () => Promise.resolve(false), rolloutOf: () => null, rolloutOfThread: () => ({ kind: "absent" as const }),
      clock: systemClock,
    });
    const pump = new MessagePump({
      store, ports, obligations: new MessageObligations(), clock: systemClock, log: () => undefined,
      directory: { fate: () => ({ kind: "live", occupantGeneration: null }) }, held: { status: () => "held" },
      senders: { returnToSender: () => Promise.resolve({ kind: "no_return_path", reason: "none" }) },
      sleep: nodeSleep,
      timers: nodeTimerPort,
    });
    tmux.messageHandOff = new PumpHandOff(store, pump, ports);
    return { pump, hopInput, rows: () => db.prepare("SELECT outbox_id, delivery_state, message_pump_owned FROM outbox_entries WHERE destination_session = ?").all(SEAT) };
  }

  // workspaces-d7l (verify-qa2 attempt 2): the model monitor's id carried its target, a session name, and `@` is not in the alphabet a gate
  // marker carries. So its proclamation skipped the pump, refused on the pending launch, and the settled generation never sent it again.
  it("d7l: the model monitor's proclamation to a seat whose launch is pending goes to the pump and is held, under an id a marker carries; 0 bytes", async () => {
    fs.writeFileSync(sidecarPath(), JSON.stringify(buildPendingRunnerState("l2", new Date().toISOString(), null)));
    const { transport, sendText, sendKeys, tmux } = setup("node");
    const { pump, hopInput, rows } = pumpOn(tmux);
    const monitor = new ModelDivergenceMonitor({
      listPinnedSeats: () => [{ nodeId: mintNodeId("n-x"), sessionName: mintSessionName("dev-x@other"), rigId: mintRigId("rig-x"), rigName: "other", runtime: "codex", pinnedModel: "gpt-a", generation: "g-1" }],
      readEffectiveModel: () => ({ ok: true as const, model: "gpt-b" }),
      // As startup.ts wires it.
      sendToSession: async (to, message, deliveryId) => {
        const result = await transport.send(to, message, { deliveryId, ...(deliveryId ? { daemonIdAuthority: daemonOutboxIdAuthority(deliveryId) } : {}), actorSession: "model-monitor@system", auditPointer: deliveryId, freezeBody: true });
        return result.ok ? { ok: true, outcome: result.outcome } : { ok: false, error: result.error };
      },
      resolveOrchSeats: () => [], resolveOperatorSeat: () => SEAT, resolveOversightSeat: () => null, recordProclamation: () => undefined, warn: () => undefined,
      clock: systemClock,
    });
    const [proclamation] = await monitor.checkOnce();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await pump.tick();
    pump.stop();
    expect(must(proclamation).channels.find((c) => c.channel === "operator")).toEqual({ channel: "operator", target: SEAT, status: "retained", detail: "Typing guard: retained, not delivered." });
    expect(rows()).toEqual([{ outbox_id: expect.stringMatching(/^guard-model-[0-9a-f]{64}-dev-pi_40my-rig$/) as unknown, delivery_state: "pending", message_pump_owned: 1 }]);
    expect(sendText).not.toHaveBeenCalled();
    expect(sendKeys).not.toHaveBeenCalled();
    expect(hopInput).not.toHaveBeenCalled();
  });

  it("d7l: a fan-out under a caller's id to a seat whose launch is pending goes to the pump and is held, under an id a marker carries; 0 bytes", async () => {
    fs.writeFileSync(sidecarPath(), JSON.stringify(buildPendingRunnerState("l2", new Date().toISOString(), null)));
    const { transport, sendText, sendKeys, tmux } = setup("node");
    const { pump, hopInput, rows } = pumpOn(tmux);
    const result = await transport.broadcast({ sessions: [SEAT] }, "to all", { envelopeSender: "boss@my-rig", deliveryId: "D1" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    await pump.tick();
    pump.stop();
    expect(result.results[0]).toMatchObject({ ok: true, reason: "handed_to_pump" });
    expect(rows()).toEqual([{ outbox_id: "D1:dev-pi_40my-rig", delivery_state: "pending", message_pump_owned: 1 }]);
    expect(sendText).not.toHaveBeenCalled();
    expect(sendKeys).not.toHaveBeenCalled();
    expect(hopInput).not.toHaveBeenCalled();
  });

  it("d7l: the runner's own not-ready records are not a pending launch: a transport restart (it ticks) and an exit are no runner answer, as before", async () => {
    const { pi } = setup("node");
    sidecar({ ready: false });
    expect(await pi.sendReadiness(target)).toBeNull();
    // As pi-runner main writes it when Pi cannot start: no aliveAt, an exit.
    fs.writeFileSync(sidecarPath(), JSON.stringify({ ready: false, launchId: "l1", updatedAt: new Date().toISOString(), exited: { code: 127, at: new Date().toISOString() } }));
    expect(await pi.sendReadiness(target)).toBeNull();
  });

  it("transport: an old-runner sidecar (no busy) falls back to the pane logic, which reads the question frame as a prompt (today's behaviour)", async () => {
    sidecar({ busy: undefined });
    const { transport, sendText } = setup("node");
    const r = await transport.send(SEAT, "hello");
    expect(r.ok).toBe(false);
    expect(r.activity?.evidenceSource).not.toBe("runner_sidecar");
    expect(sendText).not.toHaveBeenCalled();
  });
});
