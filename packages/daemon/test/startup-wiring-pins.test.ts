import { restoreDaemonFixtureEnvironment } from "./helpers/restore-daemon-fixture-env.js";
import { OutboxHandler, MessageStore } from "../src/adapters/sqlite-outbox-entries.js";
import { daemonOutboxIdAuthority } from "../src/domain/outbox-handler.js";
import { SqliteReplacementReturns } from "../src/adapters/sqlite-replacement-returns.js";
import { createHash } from "node:crypto";
import { parseInstant, timeTextOf } from "../src/domain/time-values.js";
import { messageId } from "../src/domain/seat-messaging/ports.js";
import type { NodeBinding, ResolvedStartupFile } from "../src/domain/runtime-adapter.js";
// P16 — STARTUP-WIRING PIN GRADUATION (the UNINJECTED-SERVICE class, twice
// recurred: validateRig-uninjected + the dead occupant-invalidator). A service
// with an optional safety dep passes every unit test while production startup
// silently never injects it — the feature is OFF in prod and nothing notices.
//
// These pins drive the REAL createDaemon composition ONCE and assert, per
// SAFETY-classified optional dep, that the production injection actually
// happened. A pin here failing means a startup edit un-wired a safety feature.
//
// The census (P16 sweep, 2026-08-07) also found FIVE deps that were UNINJECTED
// then (A1-A5) plus the 51-08 telemetry wiring. All are fixed: A5 and 51-08 are
// pins in this file, and A1-A4 are pinned where they live (see the ledger below).
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { hermeticGitEnv } from "./helpers/hermetic-git-env.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createDaemon } from "../src/startup.js";
import * as nativeSettlement from "../src/domain/native-inbox-settlement.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteSessionNameLookup } from "../src/adapters/sqlite-session-name-lookup.js";
import { SettingsStore } from "../src/domain/user-settings/settings-store.js";
import type { AppDeps } from "../src/server.js";
import type { ExecFn } from "../src/adapters/tmux.js";
import type Database from "better-sqlite3";
import type { ContextMonitor } from "../src/domain/context-monitor.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { SqliteUsageSamples } from "../src/adapters/sqlite-usage-samples.js";
import { PARKED_OWNER_POLICY_NAME } from "../src/domain/policies/parked-owner-consumer.js";
import * as parkedOwnerPolicy from "../src/domain/policies/parked-owner-consumer.js";
import type { PolicyJob } from "../src/domain/policies/types.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { targetNode } from "../src/domain/seat-messaging/target-node.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { must } from "./helpers/must.js";

let db: Database.Database;
let openDb: Database.Database | undefined;
let deps: AppDeps;
let contextMonitor: ContextMonitor;
let scratch: string;
const savedEnv: Record<string, string | undefined> = {};

beforeAll(async () => {
  // D15 isolation: the composition writes real state — anchor it in scratch.
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "p16-wiring-"));
  for (const k of ["OPENRIG_HOME", "OPENRIG_DB", "OPENRIG_URL", "OPENRIG_PORT", "OPENRIG_NO_KERNEL"]) {
    savedEnv[k] = process.env[k];
  }
  process.env["OPENRIG_HOME"] = path.join(scratch, "home");
  process.env["OPENRIG_DB"] = path.join(scratch, "wiring.sqlite");
  delete process.env["OPENRIG_URL"];
  delete process.env["OPENRIG_PORT"];
  process.env["OPENRIG_NO_KERNEL"] = "1";
  const tmuxExec: ExecFn = () => Promise.resolve("");
  // production passes the RESOLVED file dbPath (index.ts) — :memory: is the
  // test-friendly default that deliberately skips the slow-op recorder; the
  // wiring pin must compose like production.
  const result = await createDaemon({ tmuxExec, dbPath: process.env["OPENRIG_DB"] });
  openDb = result.db;
  db = openDb;
  deps = result.deps;
  contextMonitor = result.contextMonitor;
}, 60000);

afterAll(() => {
  openDb?.close();
  restoreDaemonFixtureEnvironment(new Map(Object.entries(savedEnv)));
  fs.rmSync(scratch, { recursive: true, force: true });
});

/** Reach a private field for a WIRING assertion (presence, never behavior). */
function priv(obj: unknown, key: string): unknown {
  return (obj as Record<string, unknown>)[key];
}

describe("P16 — AppDeps members with safety semantics are composed (definedness pins)", () => {
  it("wires guarded role-byte evidence into every production runtime adapter", async () => {
    const release = path.join(scratch, "guarded-wiring-release");
    const current = path.join(scratch, "guarded-wiring-current");
    fs.mkdirSync(release, { recursive: true });
    fs.symlinkSync(release, current);
    const role = path.join(current, "role.md");
    const content = "wiring role bytes";
    fs.writeFileSync(role, content);
    const file: ResolvedStartupFile = { orientation: "role", path: "role.md", absolutePath: role, ownerRoot: scratch, deliveryHint: "send_text", required: true, appliesOn: ["fresh_start"] };
    const binding: NodeBinding = { id: "private-binding", nodeId: mintNodeId("private-node"), tmuxSession: mintSessionName("wiring@private"), tmuxWindow: null, tmuxPane: null, cwd: scratch, updatedAt: timeTextOf("") };
    for (const runtime of ["claude-code", "codex", "pi", "stub"]) {
      const adapter = deps.runtimeAdapters?.[runtime];
      if (!adapter) throw new Error(`missing ${runtime} runtime adapter`);
      const sent: string[] = [];
      const result = await adapter.deliverStartup([file], binding, (text) => { sent.push(text); return Promise.resolve(); });
      expect(result.failed, runtime).toEqual([]);
      expect(sent, runtime).toEqual([content]);
      expect(result.deliveredFiles, runtime).toEqual([{ absolutePath: role, realPath: fs.realpathSync(role), digest: createHash("sha256").update(content).digest("hex") }]);
    }
  });

  const MEMBERS: (keyof AppDeps)[] = [
    "queueRepo", "inboxHandler", "outboxHandler", "sessionTransport",
    "transcriptStore", "providerService", "seatIdentityReconciler",
    "seatActivityService", "watchdogJobsRepo", "watchdogHistoryLog",
    "watchdogPolicyEngine", "watchdogScheduler", "periodicSnapshotScheduler",
    "workflowRuntime", "rigLifecycleService",
    "resumeMetadataRefresher", "runtimeAdapters",
    "seatStructuralActivityService",
    "streamStore", "askService", "wakeResolveService", "projectClassifier",
    "classifierLeaseManager", "classificationAttemptLedger", "viewProjector", "tmuxOptionDefaults",
  ];
  for (const member of MEMBERS) {
    it(`deps.${member} is constructed by production startup`, () => {
      expect(deps[member], `AppDeps.${member} must be composed by createDaemon`).toBeDefined();
    });
  }
});

describe("P16 — domain-internal safety injections (the recurred class, pinned at the wire)", () => {
  it("wires native settlement failures to the startup warning", async () => {
    const failure = new Error("handler storage failed");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => { return; });
    const failover = vi.spyOn(nativeSettlement, "failOverToTmux").mockImplementation((_deps, io) => {
      io.reportHandlerError("wake-intent-wiring", failure);
      return Promise.resolve();
    });
    const savedHome = process.env["OPENRIG_HOME"];
    process.env["OPENRIG_HOME"] = path.join(scratch, "native-error-home");
    try {
      const daemon = await createDaemon({ tmuxExec: () => Promise.resolve(""), dbPath: path.join(scratch, "native-error.sqlite") });
      try {
        expect(failover).toHaveBeenCalled();
        expect(warn).toHaveBeenCalledWith("[native-inbox] settlement handler failed for wake-intent-wiring", failure);
      } finally {
        daemon.contextMonitor.stop();
        daemon.eventLoopMonitor.stop();
        daemon.db.close();
      }
    } finally {
      failover.mockRestore();
      warn.mockRestore();
      if (savedHome === undefined) delete process.env["OPENRIG_HOME"]; else process.env["OPENRIG_HOME"] = savedHome;
    }
  }, 60000);
  it("routes a replaced native target through the real startup settlement wiring", async () => {
    db.prepare("INSERT INTO rigs (id, name) VALUES ('lzzv-rig', 'lzzv')").run();
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime) VALUES ('lzzv-new', 'lzzv-rig', 'dev.impl', 'claude-code')").run();
    db.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES ('lzzv-session', 'lzzv-new', 'dev-impl@lzzv', 'running')").run();
    db.prepare("INSERT INTO bindings (id, node_id, attachment_type, tmux_session) VALUES ('lzzv-binding', 'lzzv-new', 'tmux', 'dev-impl@lzzv')").run();
    const queue = must(deps.queueRepo);
    const outbox = must(deps.outboxHandler);
    const inbox = must(deps.claudeNativeInbox);
    const item = await queue.create({ nudge: false, sourceSession: "queue@system", destinationSession: "dev-impl@lzzv", body: "wake" });
    const row = outbox.record({ messageClass: "content", outboxId: "wake-intent-lzzv", daemonIdAuthority: daemonOutboxIdAuthority("wake-intent-lzzv"), senderSession: "queue@system", destinationSession: "dev-impl@lzzv", body: "wake", auditPointer: item.qitemId }, targetNode.node(mintNodeId("lzzv-old")));
    const nativeSetup = new OutboxHandler(db);
    expect(nativeSetup.claimNative(row.outboxId, "a".repeat(24), "2000-01-01T00:00:00.000Z", null, must(outbox.claimDelivery([row.outboxId], "wake")))).toBe(true);
    expect(nativeSetup.completeNativeWrite(row.outboxId)).toBe(true);
    const result = inbox.sweep();
    expect(result.settled).toContainEqual(expect.objectContaining({ outboxId: row.outboxId, evidence: "target_replaced" }));
    expect(outbox.getById(row.outboxId)).toMatchObject({ deliveryState: "indeterminate", deliveryPath: "native", ackEvidence: "target_replaced" });
    expect(queue.getById(item.qitemId)?.lastNudgeWireResult).toBe("indeterminate:native_target_replaced");
    expect(queue.listTransitions(item.qitemId).filter((t) => t.transitionNote === "delivery unconfirmed: target replaced after a native write")).toHaveLength(1);
  });
  it("composes one SQLite watchdog history for both application and policy engine", () => {
    expect(deps.watchdogHistoryLog?.constructor.name).toBe("SqliteWatchdogHistory");
    expect(priv(deps.watchdogPolicyEngine, "historyLog")).toBe(deps.watchdogHistoryLog);
  });

  it("shares the library service's context-pack shelf with the library profile source", () => {
    expect(deps.contextPackLibrary).toBeDefined();
    expect(deps.libraryProfileSource).toBeDefined();
    const libraryShelf: unknown = Reflect.get(must(deps.contextPackLibrary), "shelf");
    const profileShelf: unknown = Reflect.get(must(deps.libraryProfileSource), "shelf");
    expect(libraryShelf).toBeDefined();
    expect(profileShelf).toBe(libraryShelf);
  });

  it("QueueRepository.validateRig is the topology gate, not the permissive default (recurrence #1)", async () => {
    // behavioral probe through the composed object: an unknown-rig destination must refuse.
    await expect(
      must(deps.queueRepo).create({
        sourceSession: "a@known-nowhere",
        destinationSession: "b@definitely-unregistered-rig",
        body: "wiring probe",
      }),
    ).rejects.toThrow(/unknown rig/);
  });

  it("QueueRepository.workflowFrontierPredicate is injected (the close-path guard)", () => {
    expect(priv(deps.queueRepo, "workflowFrontierPredicate")).toBeTruthy();
  });

  it("SessionTransport carries the eventBus (dangerous-override audit fails closed without it)", () => {
    expect(priv(deps.sessionTransport, "eventBus")).toBeTruthy();
  });

  it("SessionTransport carries the slow-op recorder (composed conditionally at startup:238 — a real-db daemon must have it)", () => {
    expect(priv(deps.sessionTransport, "slowOpRecorder")).toBeTruthy();
  });

  it("ContextMonitor carries the compaction enforcer (threshold->action detector)", () => {
    expect(priv(contextMonitor, "compactionEnforcer")).toBeTruthy();
  });

  it("51-08 GRADUATED: ContextMonitor carries the usage-samples store and the provider-window sampler (the telemetry it appends each poll)", () => {
    // Both are optional constructor deps: without them runPoll appends no context sample and drainProviderWindowSamples returns at once.
    expect(priv(contextMonitor, "usageSamples"), "startup passes the SqliteUsageSamples").toBeInstanceOf(SqliteUsageSamples);
    const sampler = priv(contextMonitor, "providerWindowSampler") as (() => unknown) | null;
    expect(sampler, "startup passes the provider-window sampler").toBeTypeOf("function");
    // It reads this daemon's provider-usage directory (none in the fixture home yet): a list, not a throw.
    expect(Array.isArray(must(sampler)())).toBe(true);
  });

  it("ClassifierLeaseManager.isAlive is attached post-construction (the lease-liveness seam)", () => {
    expect(priv(deps.classifierLeaseManager, "isAlive")).toBeTruthy();
  });

  it("QueueRepository transport is attached post-construction (the wake path)", () => {
    expect(priv(deps.queueRepo, "transport")).toBeTruthy();
  });
});

// The findings A1-A4 of the P16 census are fixed and pinned where they live: A1 (the occupant invalidator) by startup.test.ts
// ("wires a concrete OccupantInvalidator") and seat-route-oracle-injection.test.ts (both seat route constructions receive it);
// A2 (resolveTargetPath) by projection-planner.test.ts ("WIRING PIN (the P16 class)"); A3 is gone by design (P18: InboxHandler has
// no authenticate predicate, the sender is the X-OpenRig-Session header; queue-routes.test.ts "records the TRANSPORT-DERIVED
// sender"); A4 (seatLivenessCheck) is WorkflowRuntime's own default probe (latest-row-live-first.test.ts).
describe("P16 — UNINJECTED-SERVICE findings ledger (graduated pins)", () => {
  it("A5 GRADUATED (P19): AskService's PsProjectionService carries seatActivity — one terminalActive truth across both paths", () => {
    const ps = priv(deps.askService, "deps") as { psProjectionService: unknown };
    expect(priv(ps.psProjectionService, "seatActivity"), "the ask path must inject seatActivity like the attention path does").toBeTruthy();
  });

  it("SLOW-OP REQUEST MIDDLEWARE WIRED: server.ts app.use's the createSlowOpRequestMiddleware seam", () => {
    // The middleware CONTRACT moved to hermetic unit tests (slow-op-recorder.test), which cannot cover
    // 'the real server actually uses this middleware' — the uninjected-service enable-path gap. This pin
    // closes it at the source: the seam must be imported AND app.use'd (an import alone leaves the
    // request observer dead in prod).
    const src = fs.readFileSync(new URL("../src/server.ts", import.meta.url), "utf8");
    expect(src, "server.ts must import the extracted seam").toContain("createSlowOpRequestMiddleware");
    expect(src, "server.ts must app.use the seam, not just import it").toMatch(
      /app\.use\(\s*["']\*["']\s*,\s*createSlowOpRequestMiddleware\(/,
    );
  });

  it("REQUEST-PHASE MIDDLEWARE WIRED (workspaces-egy6.2): server.ts app.use's requestPhaseMiddleware over the daemon's observer", () => {
    const src = fs.readFileSync(new URL("../src/server.ts", import.meta.url), "utf8");
    expect(src, "server.ts must app.use the request-phase edge, not just import it").toMatch(
      /app\.use\(\s*["']\*["']\s*,\s*requestPhaseMiddleware\(\s*deps\.requestPhaseObserver\s*\)/,
    );
  });
});

// OF-2 — the two startup closures that resolve a session NAME must resolve it live-first. The helper
// functions are pinned in latest-row-live-first.test.ts; these rows pin that createDaemon actually wires them.
describe("OF-2 — startup wiring of name-keyed lookups is live-first (composed createDaemon)", () => {
  const NAME = "dev-impl@of2wire";
  let seeded: { liveNodeId: string; liveSessionId: string } | undefined;
  function seedLiveAndArchived() {
    if (seeded) return seeded;
    const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    const registry = new SessionRegistry(new SqliteSessionRecords(db));
    const liveRig = rigRepo.createRig("of2wire");
    const liveNode = rigRepo.addNode(liveRig.id, mintLogicalId("dev.impl"), { role: "worker", runtime: "codex" });
    const liveSession = registry.registerSession(liveNode.id, mintSessionName(NAME));
    db.prepare("UPDATE sessions SET resume_token = 'LIVE-TOKEN' WHERE id = ?").run(liveSession.id);
    const oldRig = rigRepo.createRig("of2wire-old");
    const oldNode = rigRepo.addNode(oldRig.id, mintLogicalId("dev.impl"), { role: "worker", runtime: "claude-code" });
    const oldSession = registry.registerSession(oldNode.id, mintSessionName(NAME));
    db.prepare("UPDATE sessions SET resume_token = 'ARCHIVED-TOKEN' WHERE id = ?").run(oldSession.id);
    expect(rigRepo.archiveRig(oldRig.id)).toBe(true);
    seeded = { liveNodeId: liveNode.id, liveSessionId: liveSession.id };
    return seeded;
  }

  it("deps.wakeResolveService resolves the live seat's resume token, not the archived predecessor's", () => {
    const { liveSessionId } = seedLiveAndArchived();
    const resolution = must(deps.wakeResolveService).resolve(NAME);
    expect(resolution).toMatchObject({ resolved: true, token: "LIVE-TOKEN", runtime: "codex", sessionId: liveSessionId });
  });

  it("the queue's waiting-activity reader reads the live node's seat state", () => {
    const { liveNodeId } = seedLiveAndArchived();
    const spy = vi.spyOn(must(deps.seatActivityService), "getSeatState");
    const reader = priv(deps.queueRepo, "activityReader") as ((session: string) => unknown) | undefined;
    expect(reader, "startup must attach the queue activity reader").toBeDefined();
    must(reader)(NAME);
    expect(spy).toHaveBeenCalledWith(liveNodeId);
    spy.mockRestore();
  });

  it("routes the composed rollout and liveness lookups through the SQLite lookup", () => {
    seedLiveAndArchived();
    const latest = vi.spyOn(SqliteSessionNameLookup.prototype, "latest");
    const running = vi.spyOn(SqliteSessionNameLookup.prototype, "running");
    try {
      const rolloutOf = priv(deps.codexOpenCalls, "rolloutOf") as (name: string) => string | null;
      rolloutOf(NAME);
      expect(latest).toHaveBeenCalledWith(NAME);
      const isAlive = priv(deps.classifierLeaseManager, "isAlive") as (name: string) => boolean;
      isAlive(NAME);
      expect(running).toHaveBeenCalledWith(NAME);
    } finally {
      latest.mockRestore();
      running.mockRestore();
    }
  });

  it("wires the composed model-divergence population to real stored session facts", () => {
    const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    const registry = new SessionRegistry(new SqliteSessionRecords(db));
    const rig = rigRepo.createRig("divergence-wire");
    const node = rigRepo.addNode(rig.id, mintLogicalId("orch.lead"), { runtime: "codex", model: "gpt" });
    const record = registry.registerSession(node.id, mintSessionName("orch-lead@divergence-wire"));
    db.prepare("UPDATE sessions SET status = ? WHERE id = ?").run("running", record.id);
    const monitorDeps = priv(deps.modelDivergenceMonitor, "deps") as { listPinnedSeats: () => { nodeId: string; sessionName: string }[]; resolveOrchSeats: (name: string) => string[]; populationSnapshot: () => { pinnedSeats(): { nodeId: string; sessionName: string }[]; orchestratorSeats(name: string): string[] } };
    const generation = vi.spyOn(SqliteSessionRecords.prototype, "currentGenerationOfSessionName").mockReturnValue("wired-generation");
    try {
      const snapshot = monitorDeps.populationSnapshot();
      expect(snapshot.pinnedSeats()).toContainEqual(expect.objectContaining({ nodeId: node.id, sessionName: "orch-lead@divergence-wire", generation: "wired-generation" }));
      expect(snapshot.orchestratorSeats("divergence-wire")).toEqual(["orch-lead@divergence-wire"]);
      expect(generation).toHaveBeenCalledWith("orch-lead@divergence-wire");
    } finally { generation.mockRestore(); }
    expect(monitorDeps.resolveOrchSeats("divergence-wire")).toEqual(["orch-lead@divergence-wire"]);
    db.prepare("UPDATE sessions SET status = ? WHERE id = ?").run("idle", record.id);
    expect(monitorDeps.listPinnedSeats().some((entry) => entry.nodeId === node.id)).toBe(false);
    expect(monitorDeps.resolveOrchSeats("divergence-wire")).toEqual([]);
  });

  // 43k2.65 F428 (battery M5 survivor): the monitor's operator channel is the seat workspace.operator_seat_name names, under the one
  // domain rule (configuredOperatorSeat: trimmed, blank is none), read from the composed settings store.
  it("routes the divergence monitor's operator seat through the configured setting", () => {
    const monitorDeps = priv(deps.modelDivergenceMonitor, "deps") as { resolveOperatorSeat: () => string | null };
    const operatorSetting = (value: string) => vi.spyOn(SettingsStore.prototype, "resolveOne").mockImplementation(
      (key) => ({ value: key === "workspace.operator_seat_name" ? value : "", source: "file", defaultValue: "" }));
    let spy = operatorSetting(" op-wired@kernel ");
    try { expect(monitorDeps.resolveOperatorSeat()).toBe("op-wired@kernel"); } finally { spy.mockRestore(); }
    spy = operatorSetting("   ");
    try { expect(monitorDeps.resolveOperatorSeat()).toBeNull(); } finally { spy.mockRestore(); }
  });

  it("routes the oversight target through the composed running-seat lookup", () => {
    expect(deps.modelDivergenceMonitor).toBeDefined();
    const runningSeat = vi.spyOn(SqliteSessionNameLookup.prototype, "runningSeat");
    try {
      const monitorDeps = priv(deps.modelDivergenceMonitor, "deps") as { resolveOversightSeat: () => string | null };
      expect(monitorDeps.resolveOversightSeat()).toBeNull();
      expect(runningSeat).toHaveBeenCalledWith("watch-lead@oversight");
    } finally {
      runningSeat.mockRestore();
    }
  });

  it("the classifier lease's liveness probe judges the live seat, not a stale running archived row", () => {
    const { liveSessionId } = seedLiveAndArchived();
    db.prepare("UPDATE sessions SET status = 'running' WHERE session_name = ?").run(NAME);
    const isAlive = priv(deps.classifierLeaseManager, "isAlive") as (session: string) => boolean;
    expect(isAlive(NAME)).toBe(true);
    db.prepare("UPDATE sessions SET status = 'exited' WHERE id = ?").run(liveSessionId);
    expect(isAlive(NAME)).toBe(false);
  });
});

describe("OF-235 — the identity reconciler is wired to the delivery guard's lifecycle leases (composed createDaemon)", () => {
  it("the reconciler excuses a seat exactly while the guard the lifecycle services use holds it", async () => {
    const guard = priv(priv(deps.rigLifecycleService, "tmuxAdapter"), "deliveryGuard") as { lifecycle: (ids: string[], fn: () => Promise<void>) => Promise<void> };
    expect(guard, "the services' adapter carries the daemon's delivery guard").toBeTruthy();
    db.prepare("INSERT INTO rigs (id, name) VALUES ('of235-rig', 'of235-rig')").run();
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id) VALUES ('of235-node', 'of235-rig', 'dev.a')").run();
    const held = priv(deps.seatIdentityReconciler, "lifecycleHeld") as (nodeId: string) => boolean;
    expect(held, "SeatIdentityReconciler.lifecycleHeld is injected by startup").toBeTypeOf("function");
    expect(held("of235-node")).toBe(false);
    let release!: () => void;
    const op = guard.lifecycle(["of235-node"], () => new Promise<void>((resolve) => { release = resolve; }));
    await new Promise((r) => setImmediate(r));
    // Asked from here, outside the lease's async context, as the reconciler's timer asks: ownsLifecycle would say false.
    expect(held("of235-node"), "while the lease is held").toBe(true);
    release(); await op;
    expect(held("of235-node"), "after it is released").toBe(false);
    const count = priv(deps.seatIdentityReconciler, "lifecycleHeldCount") as () => number;
    expect(count, "SeatIdentityReconciler.lifecycleHeldCount is injected by startup").toBeTypeOf("function");
    let during = -1;
    await guard.lifecycle(["of235-node"], () => { during = count();  return Promise.resolve(); });
    expect(during, "the lease table's count, as the ceiling reads it").toBe(1);
    expect(count()).toBe(0);
  });
});

describe("OF-270 — a Pi seat's stored model_overrides reach BOTH launch adapters through the composed createDaemon", () => {
  const OVERRIDES = { "openai-codex": { "gpt-6-luna": { contextWindow: 820000 } } };
  const SESSION = "verify-qa@of270wire";

  it("the launch adapter and the resume adapter each look up the seat's overrides by session name; a seat without them gets undefined", () => {
    const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    const registry = new SessionRegistry(new SqliteSessionRecords(db));
    const rig = rigRepo.createRig("of270wire");
    const node = rigRepo.addNode(rig.id, mintLogicalId("verify.qa"), { runtime: "pi", modelOverrides: OVERRIDES });
    registry.registerSession(node.id, mintSessionName(SESSION));
    const bare = rigRepo.addNode(rig.id, mintLogicalId("verify.sec"), { runtime: "pi" });
    registry.registerSession(bare.id, mintSessionName("verify-sec@of270wire"));

    const launch = priv(must(deps.runtimeAdapters)["pi"], "modelOverridesFor") as (s: string) => unknown;
    const resume = priv(priv(priv(deps.restoreOrchestrator.orchestrator, "piResume"), "options"), "modelOverridesFor") as (s: string) => unknown;
    expect(launch, "PiRuntimeAdapter carries a lookup (startup hands it over)").toBeTypeOf("function");
    expect(resume, "PiResumeAdapter carries a lookup (startup hands it over)").toBeTypeOf("function");
    for (const [name, lookup] of [["launch adapter", launch], ["resume adapter", resume]] as const) {
      expect(lookup(SESSION), `${name}: the stored overrides`).toEqual(OVERRIDES);
      expect(lookup("verify-sec@of270wire"), `${name}: a seat without overrides`).toBeUndefined();
      expect(lookup("nobody@of270wire"), `${name}: an unknown session`).toBeUndefined();
    }
  });
});

describe("OF-279 — the host's operator login folder and a Pi seat's models-link declaration reach BOTH launch adapters through the composed createDaemon", () => {
  const SESSION = "build-arch@of279wire";

  it("each adapter reads pi.operator_login_dir at call time (env here) and looks up the seat's declaration by session name", () => {
    const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    const registry = new SessionRegistry(new SqliteSessionRecords(db));
    const rig = rigRepo.createRig("of279wire");
    const node = rigRepo.addNode(rig.id, mintLogicalId("build.arch"), { runtime: "pi", piLinkOperatorModels: true });
    registry.registerSession(node.id, mintSessionName(SESSION));
    const bare = rigRepo.addNode(rig.id, mintLogicalId("verify.sec"), { runtime: "pi" });
    registry.registerSession(bare.id, mintSessionName("verify-sec@of279wire"));

    const launchOptions = must(deps.runtimeAdapters)["pi"];
    const resumeOptions = priv(priv(deps.restoreOrchestrator.orchestrator, "piResume"), "options");
    const dirs = [["launch adapter", priv(launchOptions, "operatorLoginDirFor") as () => unknown], ["resume adapter", priv(resumeOptions, "operatorLoginDirFor") as () => unknown]] as const;
    const links = [["launch adapter", priv(launchOptions, "linkOperatorModelsFor") as (s: string) => unknown], ["resume adapter", priv(resumeOptions, "linkOperatorModelsFor") as (s: string) => unknown]] as const;
    const saved = process.env["OPENRIG_PI_OPERATOR_LOGIN_DIR"];
    try {
      for (const [name, lookup] of dirs) {
        expect(lookup, `${name} carries the setting lookup (startup hands it over)`).toBeTypeOf("function");
        delete process.env["OPENRIG_PI_OPERATOR_LOGIN_DIR"];
        expect(lookup(), `${name}: unset reads as no link`).toBeUndefined();
        process.env["OPENRIG_PI_OPERATOR_LOGIN_DIR"] = "/home/me/.pi/agent";
        expect(lookup(), `${name}: the setting, read at call time`).toBe("/home/me/.pi/agent");
        process.env["OPENRIG_PI_OPERATOR_LOGIN_DIR"] = "relative/dir";
        expect(lookup(), `${name}: an invalid stored value reads as no link`).toBeUndefined();
      }
    } finally { if (saved === undefined) delete process.env["OPENRIG_PI_OPERATOR_LOGIN_DIR"]; else process.env["OPENRIG_PI_OPERATOR_LOGIN_DIR"] = saved; }
    for (const [name, lookup] of links) {
      expect(lookup, `${name} carries the declaration lookup (startup hands it over)`).toBeTypeOf("function");
      expect(lookup(SESSION), `${name}: the declaring seat`).toBe(true);
      expect(lookup("verify-sec@of279wire"), `${name}: a seat without it`).toBe(false);
      expect(lookup("nobody@of279wire"), `${name}: an unknown session`).toBe(false);
    }
  });
});

describe("workspaces-cit5 — the parked-owner consumer's diagnosis reads the real structural activity (composed createDaemon)", () => {
  it("evaluating the composed parked-owner policy reads each running seat's structural observation from seatStructuralActivityService", async () => {
    const SESSION = "dev-impl@cit5wire";
    const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    const registry = new SessionRegistry(new SqliteSessionRecords(db));
    const rig = rigRepo.createRig("cit5wire");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { role: "worker", runtime: "claude-code" });
    registry.registerSession(node.id, mintSessionName(SESSION));
    db.prepare("UPDATE sessions SET status = 'running' WHERE session_name = ?").run(SESSION);
    // The diagnosis reads the structural observation only for a seat the oracle has a state for: give it one (idle at the prompt).
    const seat = { seatNodeId: node.id, sessionName: mintSessionName(SESSION) };
    must(deps.seatActivityService).declareRungInventory(seat, {
      adapterId: "claude-code-adapter", runtime: "claude-code",
      rungs: [{ rung: "lifecycle-hooks", lifecycleCoverage: "full", initialTrust: "authoritative" }],
    });
    must(deps.seatActivityService).reportEvidence({
      ...seat, rung: "lifecycle-hooks", sourceId: "claude-code:hooks", seq: 1, observedAt: new Date().toISOString(), activity: "idle-at-prompt",
    });
    expect(must(deps.seatActivityService).getSeatState(node.id), "the seeded seat has an arbitrated state").not.toBeNull();
    const spy = vi.spyOn(must(deps.seatStructuralActivityService), "getStructuralActivity");
    try {
      const policy = must(deps.watchdogPolicyEngine).resolvePolicy(PARKED_OWNER_POLICY_NAME);
      expect(policy, "startup must register the parked-owner consumer").toBeDefined();
      await must(policy).evaluate(stubOf<PolicyJob>({ jobId: "cit5-wire-job", policy: PARKED_OWNER_POLICY_NAME, target: { session: `${PARKED_OWNER_POLICY_NAME}@cit5wire` } }));
      expect(spy).toHaveBeenCalledWith(SESSION);
    } finally {
      spy.mockRestore();
    }
  });

  it("wires NodeGuardedExecutableResolver into workflowRuntime so guarded_exec validation resolves real executables and refuses shell symlinks (workspaces-q0ygw.11 / q0ygw.3.2 M7)", () => {
    const m7Root = path.join(scratch, "m7-guarded-exec");
    const binDir = path.join(m7Root, "bin");
    const repoDir = path.join(m7Root, "repo");
    const specsRoot = path.join(repoDir, "specs");
    const workflowsDir = path.join(specsRoot, "workflows");
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(workflowsDir, { recursive: true });

    const safeGate = path.join(binDir, "safe-gate");
    fs.writeFileSync(safeGate, "#!/usr/bin/env true\n", "utf8");
    fs.chmodSync(safeGate, 0o755);
    const realSafeGate = fs.realpathSync(safeGate);

    const shellAlias = path.join(binDir, "shell-alias");
    fs.symlinkSync("/bin/sh", shellAlias);

    const makeSpecYaml = (id: string, exePath: string): string => [
      "workflow:",
      `  id: ${id}`,
      '  version: "1.0"',
      "  target:",
      "    rig: m7-rig",
      "  roles:",
      "    builder:",
      '      preferred_targets: ["impl@m7-rig"]',
      "    reviewer:",
      '      preferred_targets: ["qa@m7-rig"]',
      "  loop_guards:",
      "    max_hops: 4",
      "  steps:",
      "    - id: implement",
      "      actor_role: builder",
      "      next_hop:",
      "        on:",
      "          handoff: verify_gate",
      "    - id: verify_gate",
      "      executor: guarded_exec",
      "      guarded_exec:",
      `        argv: [${JSON.stringify(exePath)}]`,
      "        outcomes:",
      "          - guard: { op: exit_code, node: self, eq: 0 }",
      "            exit: handoff",
      '            summary: "gate passed"',
      "        default_exit: failed",
      "      next_hop:",
      "        on:",
      "          handoff: review",
      "          failed: implement",
      "    - id: review",
      "      actor_role: reviewer",
      "      allowed_exits: [done]",
      "",
    ].join("\n");

    const validSpecPath = path.join(workflowsDir, "m7-valid.yaml");
    const shellAliasSpecPath = path.join(workflowsDir, "m7-shell-alias.yaml");
    fs.writeFileSync(validSpecPath, makeSpecYaml("m7-valid", realSafeGate), "utf8");
    fs.writeFileSync(shellAliasSpecPath, makeSpecYaml("m7-shell-alias", shellAlias), "utf8");

    const gitEnv = {
      ...hermeticGitEnv(),
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    };
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repoDir, env: gitEnv });
    execFileSync("git", ["add", "specs/workflows/m7-valid.yaml", "specs/workflows/m7-shell-alias.yaml"], { cwd: repoDir, env: gitEnv });
    execFileSync("git", ["commit", "-q", "--no-gpg-sign", "-m", "commit m7 guarded_exec specs"], { cwd: repoDir, env: gitEnv });
    expect(execFileSync("git", ["log", "-1", "--format=%an|%ae|%cn|%ce"], { cwd: repoDir, env: gitEnv, encoding: "utf8" }).trim()).toBe("Test|test@example.com|Test|test@example.com");

    const prevSpecsRoot = process.env["OPENRIG_WORKSPACE_SPECS_ROOT"];
    const prevGuardedEnabled = process.env["OPENRIG_POLICIES_EDG_GUARDED_EXEC_ENABLED"];
    const prevAllowedCommands = process.env["OPENRIG_POLICIES_EDG_ALLOWED_COMMANDS"];
    process.env["OPENRIG_WORKSPACE_SPECS_ROOT"] = specsRoot;
    process.env["OPENRIG_POLICIES_EDG_GUARDED_EXEC_ENABLED"] = "true";
    process.env["OPENRIG_POLICIES_EDG_ALLOWED_COMMANDS"] = JSON.stringify({
      "m7-rig": [[realSafeGate], [shellAlias]],
    });
    try {
      const validRes = must(deps.workflowRuntime).validate(validSpecPath, () => ({ alive: true }));
      expect(validRes.ok, JSON.stringify(validRes.issues)).toBe(true);

      const shellRes = must(deps.workflowRuntime).validate(shellAliasSpecPath, () => ({ alive: true }));
      expect(shellRes.ok).toBe(false);
      expect(shellRes.issues.map((i) => i.code)).toContain("guarded_exec_policy_denied");
    } finally {
      if (prevSpecsRoot === undefined) delete process.env["OPENRIG_WORKSPACE_SPECS_ROOT"];
      else process.env["OPENRIG_WORKSPACE_SPECS_ROOT"] = prevSpecsRoot;
      if (prevGuardedEnabled === undefined) delete process.env["OPENRIG_POLICIES_EDG_GUARDED_EXEC_ENABLED"];
      else process.env["OPENRIG_POLICIES_EDG_GUARDED_EXEC_ENABLED"] = prevGuardedEnabled;
      if (prevAllowedCommands === undefined) delete process.env["OPENRIG_POLICIES_EDG_ALLOWED_COMMANDS"];
      else process.env["OPENRIG_POLICIES_EDG_ALLOWED_COMMANDS"] = prevAllowedCommands;
    }
  });
});

// workspaces-tb12y — the two startup wirings that carry a nudge failure's typed evidence to the queue row. The repository's evidence
// parameter is optional, so a wiring that dropped it would compile and pass every unit test while production stored "unknown".
describe("tb12y — startup carries a nudge failure's typed evidence to the stored class", () => {
  let daemon: Awaited<ReturnType<typeof createDaemon>>;
  let native: nativeSettlement.NativeSettlementDeps | undefined;
  let parked: parkedOwnerPolicy.ParkedOwnerConsumerDeps | undefined;
  let savedHome: string | undefined;

  beforeAll(async () => {
    savedHome = process.env["OPENRIG_HOME"];
    process.env["OPENRIG_HOME"] = path.join(scratch, "tb12y-home");
    const failover = vi.spyOn(nativeSettlement, "failOverToTmux").mockImplementation((settlementDeps) => {
      native = settlementDeps;
      return Promise.resolve();
    });
    const factory = vi.spyOn(parkedOwnerPolicy, "makeParkedOwnerConsumerPolicy");
    try {
      daemon = await createDaemon({ tmuxExec: () => Promise.resolve(""), dbPath: path.join(scratch, "tb12y.sqlite") });
      parked = factory.mock.calls[0]?.[0];
    } finally {
      failover.mockRestore();
      factory.mockRestore();
    }
    daemon.db.prepare("INSERT INTO rigs (id, name) VALUES ('tb12y-rig', 'tb12y')").run();
    daemon.db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime) VALUES ('tb12y-node', 'tb12y-rig', 'dev.impl', 'claude-code')").run();
    daemon.db.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES ('tb12y-session', 'tb12y-node', 'dev-impl@tb12y', 'running')").run();
  }, 60000);

  afterAll(() => {
    daemon.contextMonitor.stop();
    daemon.eventLoopMonitor.stop();
    daemon.db.close();
    if (savedHome === undefined) delete process.env["OPENRIG_HOME"]; else process.env["OPENRIG_HOME"] = savedHome;
  });

  const storedClass = (qitemId: string) =>
    (daemon.db.prepare("SELECT last_nudge_failure_class AS c FROM queue_items WHERE qitem_id = ?").get(qitemId) as { c: string | null }).c;
  const newItem = () => must(daemon.deps.queueRepo).create({ nudge: false, sourceSession: "queue@system", destinationSession: "dev-impl@tb12y", body: "wake" });

  it("the native settlement deps pass the failure's typed reason through", async () => {
    expect(native, "startup must hand its settlement deps to the native failover").toBeDefined();
    const item = await newItem();
    must(native).recordNudgeAttempt(item.qitemId, "failed:fallback send refused", { transportReason: "session_missing" });
    expect(storedClass(item.qitemId)).toBe("permanent-topology");
  });

  it("the parked-owner consumer's row port passes the failure's typed reason through", async () => {
    expect(parked, "startup must build the parked-owner consumer").toBeDefined();
    const item = await newItem();
    must(parked).rows.recordNudgeResult(item.qitemId, "failed: parked-owner wake delivery — refused", { transportReason: "wait_for_idle_timeout" });
    expect(storedClass(item.qitemId)).toBe("transient");
  });

  // workspaces-ay9ya: the watchdog blocked the daemon because both of its obligation reads were the full queue listing.
  it("the parked-owner consumer reads a seat's obligations narrowly, never through the full queue listing", async () => {
    const queueRepo = must(daemon.deps.queueRepo);
    const item = await queueRepo.create({ nudge: false, sourceSession: "queue@system", destinationSession: "dev-impl@tb12y", body: "wake", summary: "owed work" });
    const fullListing = vi.spyOn(queueRepo, "list");
    try {
      const seat = must(must(parked).diagnoseRig("tb12y")).seats.find((s) => s.sessionName === "dev-impl@tb12y");
      expect(must(seat).obligations.items).toContainEqual({ qitemId: item.qitemId, state: "pending", summary: "owed work" });
      expect(must(parked).rows.listOpenIds("dev-impl@tb12y")).toContain(item.qitemId);
      expect(fullListing).not.toHaveBeenCalled();
    } finally {
      fullListing.mockRestore();
    }
  });
});

describe("chat port startup composition", () => {
  it("routes chat and AskService search through an injected port", async () => {
    const { rigId } = await import("../src/domain/rig-id.js");
    const { storedTimeOf } = await import("../src/domain/time-values.js");
    const messages: import("../src/domain/chat-repository.js").ChatMessage[] = [];
    const searchChat = vi.fn((id: import("../src/domain/rig-id.js").RigId, pattern: string) => messages.filter(m => m.rigId === id && m.body.includes(pattern)));
    const port: import("../src/domain/chat-repository.js").ChatMessages = {
      send: (id, sender, body) => { const m = { id: "chat-1", rigId: id, sender, kind: "message", body, topic: null, createdAt: storedTimeOf("2026-01-01 10:00:00") }; messages.push(m); return m; },
      sendTopic: (id, sender, topic, body = "") => ({ id: "topic-1", rigId: id, sender, kind: "topic", body, topic, createdAt: storedTimeOf("2026-01-01 10:00:00") }),
      topicStarted: () => false, history: (id) => messages.filter(m => m.rigId === id),
      timestampParses: () => true, latest: (id) => messages.filter(m => m.rigId === id),
      searchChat,
      clear: () => ({ deleted: 0 }),
    };
    const savedHome = process.env["OPENRIG_HOME"];
    process.env["OPENRIG_HOME"] = path.join(scratch, "chat-home");
    const result = await createDaemon({ tmuxExec: () => Promise.resolve(""), dbPath: path.join(scratch, "chat-wiring.sqlite"), chatMessages: port });
    try {
      const rig = result.deps.rigRepo.createRig("chat-wiring");
      port.send(rigId(rig.id), "alice", "needle report");
      const response = await result.app.request(`/api/rigs/${rig.id}/chat/history`);
      expect(response.status).toBe(200);
      expect(await response.json()).toHaveLength(1);
      if (!result.deps.askService) throw new Error("ask service missing");
      const answer = await result.deps.askService.ask("chat-wiring", "needle");
      expect(answer.evidence.chatExcerpts).toEqual([expect.stringContaining("needle report")]);
      expect(searchChat).toHaveBeenCalledWith(rig.id, "needle");
    } finally {
      result.contextMonitor.stop();
      result.eventLoopMonitor.stop();
      result.db.close();
      if (savedHome === undefined) delete process.env["OPENRIG_HOME"]; else process.env["OPENRIG_HOME"] = savedHome;
    }
  }, 60000);
});

describe("projection manifest startup composition", () => {
  it("warns when the composed manifest is unreadable", async () => {
    const { SqliteProjectionManifest } = await import("../src/adapters/sqlite-projection-manifest.js");
    const readable = vi.spyOn(SqliteProjectionManifest.prototype, "isReadable").mockReturnValue(false);
    const warning = vi.spyOn(console, "warn").mockImplementation(() => { return; });
    const savedHome = process.env["OPENRIG_HOME"];
    process.env["OPENRIG_HOME"] = path.join(scratch, "projection-unreadable");
    try {
      const result = await createDaemon({ tmuxExec: () => Promise.resolve(""), dbPath: path.join(scratch, "projection-unreadable.sqlite") });
      try {
        expect(warning).toHaveBeenCalledWith(expect.stringContaining("projection-manifest UNREADABLE at boot"));
      } finally {
        result.contextMonitor.stop();
        result.eventLoopMonitor.stop();
        result.db.close();
      }
    } finally {
      readable.mockRestore();
      warning.mockRestore();
      if (savedHome === undefined) delete process.env["OPENRIG_HOME"]; else process.env["OPENRIG_HOME"] = savedHome;
    }
  }, 60000);
});

describe("pocg.34 M19 — pump-off transport cancel wiring in composed createDaemon", () => {
  it("wires tmuxAdapter.messageCancel when the message pump is off so cancel-message seals the replacement return cohort", async () => {
    const savedHome = process.env["OPENRIG_HOME"];
    const savedPump = process.env["OPENRIG_TRANSPORT_MESSAGE_PUMP"];
    process.env["OPENRIG_HOME"] = path.join(scratch, "pocg34-m19-home");
    process.env["OPENRIG_TRANSPORT_MESSAGE_PUMP"] = "0";
    try {
      const result = await createDaemon({ tmuxExec: () => Promise.resolve(""), dbPath: path.join(scratch, "pocg34-m19.sqlite") });
      try {
        expect(result.deps.sessionTransport?.messageHandOff, "pump must be off for this pin").toBeUndefined();
        expect(result.deps.sessionTransport?.messageCancel, "startup must wire tmuxAdapter.messageCancel when pump is off").toBeTypeOf("function");

        const rig = result.deps.rigRepo.createRig("m19");
        result.deps.rigRepo.addNode(rig.id, mintLogicalId("orch.lead"), { runtime: "codex" });
        const store = new MessageStore(result.db);
        const target = targetNode.node(mintNodeId("m19-old-node"));
        store.accept({ id: messageId("m19-first"), seat: "worker@m19", sender: "orch-lead@m19", body: "first", messageClass: "content" }, target);
        store.accept({ id: messageId("m19-last"), seat: "worker@m19", sender: "orch-lead@m19", body: "last", messageClass: "content" }, target);

        const returns = new SqliteReplacementReturns(result.db);
        returns.settle(
          { id: messageId("m19-first"), seat: "worker@m19", sender: "orch-lead@m19", target, generation: null, verdict: "absent" },
          () => store.recordUndeliverable(messageId("m19-first"), "retired", null, parseInstant("2026-12-15T10:00:00.000Z"), "target_replaced"),
          () => "created",
        );
        expect(result.db.prepare("SELECT state, qitem_id FROM replacement_returns WHERE sender = 'orch-lead@m19'").get()).toEqual({ state: "open", qitem_id: null });
        expect(result.db.prepare("SELECT count(*) AS n FROM queue_items WHERE destination_session = 'orch-lead@m19'").get()).toEqual({ n: 0 });

        const response = await result.app.request("/api/transport/cancel-message/worker@m19/m19-last", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ reason: "pocg34-m19" }),
        });
        expect(response.status).toBe(200);
        expect(store.outcomeOf(messageId("m19-last"))).toBe("undeliverable");
        const cohort = result.db.prepare("SELECT state, qitem_id FROM replacement_returns WHERE sender = 'orch-lead@m19'").get() as { state: string; qitem_id: string | null } | undefined;
        expect(cohort?.state).toBe("sealed");
        expect(cohort?.qitem_id).toBeTypeOf("string");
        expect(result.db.prepare("SELECT count(*) AS n FROM queue_items WHERE destination_session = 'orch-lead@m19'").get()).toEqual({ n: 1 });
      } finally {
        result.contextMonitor.stop();
        result.eventLoopMonitor.stop();
        result.db.close();
      }
    } finally {
      if (savedHome === undefined) delete process.env["OPENRIG_HOME"]; else process.env["OPENRIG_HOME"] = savedHome;
      if (savedPump === undefined) delete process.env["OPENRIG_TRANSPORT_MESSAGE_PUMP"]; else process.env["OPENRIG_TRANSPORT_MESSAGE_PUMP"] = savedPump;
    }
  }, 60000);
});
