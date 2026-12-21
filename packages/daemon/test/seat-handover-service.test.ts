import { c5ClockFromDate } from "./helpers/c5-real-clocks.js";
import { clockFrom } from "./helpers/clock-from.js";
import { instantOf } from "../src/domain/time-values.js";
import { nodeCodexSeatHomeFs } from "../src/adapters/node-codex-seat-home-fs.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { submitThrough } from "./helpers/sender-alias.js";
import { nodeCwdFs } from "../src/adapters/node-cwd-fs.js";
import { getSeatCwdFault } from "../src/domain/cwd-resolution.js";
import { SqliteAgentActivitySessions } from "../src/adapters/sqlite-agent-activity-sessions.js";
import { composeWatchdogAutoRegistration } from "../src/adapters/sqlite-watchdog-registration-facts.js";
import { SqliteSessionNameLookup } from "../src/adapters/sqlite-session-name-lookup.js";
import { SqliteNativePermissionRecords } from "../src/adapters/sqlite-native-permission-records.js";
import { NativePermissionStore } from "../src/domain/native-permission-store.js";
import { seatPersistence } from "./helpers/seat-persistence.js";
import { launchHostOf } from "./helpers/host-environment.js";
import { TMP_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { SeatCredentials } from "../src/domain/seat-identity/seat-credentials.js";
import { SEAT_CREDENTIAL_ENV } from "../src/domain/seat-identity/seat-credential.js";
import { SqliteSeatCredentialStore, cryptoSeatCredentialSource } from "../src/adapters/sqlite-seat-credentials.js";
import { describe, it, expect, expectTypeOf, beforeEach, afterEach, vi, type Mock } from "vitest";
import type { OccupantGeneration } from "../src/domain/occupant-generation.js";
import type { OccupantTenure } from "../src/domain/session-registry.js";
import type { SeatActivityService } from "../src/domain/seat-activity-service.js";
import type { SeatLifecycleDeps } from "../src/domain/seat-lifecycle-service.js";
import type Database from "better-sqlite3";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry, type WatchdogRegistrationObserver } from "../src/domain/session-registry.js";
import { SqliteDiscoveryRepository } from "../src/adapters/sqlite-discovery-repository.js";
import type { DiscoveryRepository } from "../src/domain/discovery-repository.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SeatHandoverService } from "./helpers/seat-services.js";
import { SeatHandoverService as DomainSeatHandoverService } from "../src/domain/seat-handover-service.js";
import { decideFailedHandoverBinding } from "../src/domain/seat-handover-persistence.js";
import type { WatchdogAutoRegistration } from "../src/domain/watchdog-auto-registration.js";

import { SqliteWatchdogJobs as WatchdogJobsRepository } from "../src/adapters/sqlite-watchdog-jobs.js";
import { SqliteWatchdogHistory as WatchdogHistoryLog } from "../src/adapters/sqlite-watchdog-history.js";
import { WatchdogPolicyEngine, type DeliveryFn } from "../src/domain/watchdog-policy-engine.js";
import { SqliteWatchdogEvaluationUnitOfWork } from "../src/adapters/sqlite-watchdog-unit-of-work.js";
import { composeIdleGateQitemPolicy } from "../src/adapters/sqlite-policy-composition.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { watchdogHistorySchema } from "../src/db/migrations/032_watchdog_history.js";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import type { RuntimeAdapter } from "../src/domain/runtime-adapter.js";
import { observeCodexSandbox } from "../src/domain/permission-drift.js";
import { SqliteAppliedLaunchObservations } from "../src/adapters/sqlite-applied-launch-observations.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { sqliteQueuePorts, composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { DefaultOccupantInvalidator, type OccupantInvalidator } from "../src/domain/occupant-invalidator.js";
import { occupantInvalidatorQueue, occupantInvalidatorWatchdog } from "../src/adapters/occupant-invalidator-ports.js";
import { bindSqliteConnection } from "../src/adapters/sqlite-connection-identity.js";
import type { SeatCwdFault } from "../src/domain/cwd-resolution.js";
import { probeSessionFromHasSession } from "./helpers/probe-from-has-session.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { HcIdentity } from "../src/adapters/hc-identity.js";
import { SEAT_LABEL, hcTerminalName } from "../src/adapters/hc-seat.js";
import { FakeHc, terminal as hcTerminal } from "./helpers/hc-fake-client.js";
import { SeatStatusService } from "../src/domain/seat-status-service.js";
import { nodeShimFiles } from "../src/adapters/node-shim-files.js";
import { SeatLeaseStore } from "../src/adapters/seat-lease-store.js";
import { judgeLeases, readLeasesOnce, type RelaunchCheckName, type RelaunchChecks } from "../src/domain/relaunch-checks.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { forceStartupStatus } from "./helpers/force-startup-status.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { testLaunchGenerations } from "./helpers/launch-generations.js";
import { updateResumeToken } from "./helpers/update-resume-token.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { SqliteSeatHandoverFacts } from "../src/adapters/sqlite-seat-handover-facts.js";

import { clearSeatBinding, seedSeatBinding } from "./helpers/test-seat-binding.js";
import { must } from "./helpers/must.js";
describe("SeatHandoverService", () => {
  let db: Database.Database;
  let rigRepo: RigRepository;
  let sessionRegistry: SessionRegistry;
  let discoveryRepo: DiscoveryRepository;
  let eventBus: EventBus;
  let hasSession: Mock<TmuxAdapter["hasSession"]>;
  let createSession: Mock<TmuxAdapter["createSession"]>;
  let listPanes: Mock<TmuxAdapter["listPanes"]>;
  let killSession: Mock<TmuxAdapter["killSession"]>;
  let respawnPane: Mock<TmuxAdapter["respawnPane"]>;
  let holdPane: Mock<TmuxAdapter["holdPane"]>;
  let signalPaneProcess: Mock<TmuxAdapter["signalPaneProcess"]>;
  let isPaneDead: Mock<TmuxAdapter["isPaneDead"]>;
  let sendText: Mock<TmuxAdapter["sendText"]>;
  let sendKeys: Mock<TmuxAdapter["sendKeys"]>;
  let capturePaneScreen: Mock<TmuxAdapter["capturePaneScreen"]>;
  let launchHarness: Mock<RuntimeAdapter["launchHarness"]>;
  let checkReady: Mock<RuntimeAdapter["checkReady"]>;
  let readSidecar: Mock<NonNullable<SeatHandoverDeps["contextUsageStore"]>["readSidecar"]>;
  let captureCodexThreadId: Mock<NonNullable<SeatHandoverDeps["resumeTokenCapturer"]>["captureCodexThreadId"]>;
  let claudeProcessStartedAt: ((sessionName: string) => Promise<string | null>) | undefined;
  let invalidateRetiringOccupant: Mock<OccupantInvalidator["invalidateRetiringOccupant"]>;
  let declareOccupantSwap: Mock<NonNullable<ConstructorParameters<typeof SeatHandoverService>[0]["activityOracle"]>["declareOccupantSwap"]>;
  let resolvePredecessorRecap: Mock<NonNullable<ConstructorParameters<typeof SeatHandoverService>[0]["predecessorRecapResolver"]>>;
  let getDefaultShell: Mock<TmuxAdapter["getDefaultShell"]>;
  let getPaneCommand: Mock<TmuxAdapter["getPaneCommand"]>;
  let service: SeatHandoverService;
  // Handed to every SqliteSessionRecords below as a thunk, as the composition root does (workspaces-pocg.9.7.4, commit 1).
  let watchdogObserver: WatchdogRegistrationObserver | undefined;

  beforeEach(() => {
    watchdogObserver = undefined;
    db = createFullTestDb();
    rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db, () => watchdogObserver));
    discoveryRepo = new SqliteDiscoveryRepository(db);
    eventBus = new EventBus(new SqliteRigEventLog(db));
    hasSession = vi.fn(() => Promise.resolve(true));
    createSession = vi.fn(() => Promise.resolve({ ok: true as const }));
    listPanes = vi.fn(() => Promise.resolve([{ id: "%9", index: 0, cwd: "/project", width: 80, height: 24, active: true }]));
    killSession = vi.fn(() => Promise.resolve({ ok: true as const }));
    respawnPane = vi.fn(() => Promise.resolve({ ok: true as const }));
    holdPane = vi.fn(() => Promise.resolve({ ok: true as const }));
    signalPaneProcess = vi.fn(() => Promise.resolve({ ok: true as const }));
    isPaneDead = vi.fn(() => Promise.resolve(true)); // cutover: retiree exits gracefully on SIGTERM
    sendText = vi.fn(() => Promise.resolve({ ok: true as const }));
    sendKeys = vi.fn(() => Promise.resolve({ ok: true as const }));
    capturePaneScreen = vi.fn(() => Promise.resolve("predecessor screen tail"));
    // B1 — a fresh successor is launched into a live agent (launchHarness +
    // readiness) with a scraped resume token (B2 launched-mode).
    launchHarness = vi.fn(() => Promise.resolve({
      ok: true as const,
      resumeToken: "codex-launch-tok",
      resumeType: "codex_id",
      appliedLaunch: observeCodexSandbox(" -s workspace-write"),
    }));
    checkReady = vi.fn(() => Promise.resolve({ ready: true }));
    // B2 — discovered-mode derive-helper deps (Codex thread-id capturer by default).
    readSidecar = vi.fn(() => ({ ok: true as const, data: { session_id: "claude-sid-123" } }));
    captureCodexThreadId = vi.fn(() => Promise.resolve("codex-discovered-tok"));
    claudeProcessStartedAt = undefined;
    invalidateRetiringOccupant = vi.fn();
    declareOccupantSwap = vi.fn();
    resolvePredecessorRecap = vi.fn(() => ({ unavailableReason: "test default: no record" }));
    // KI-14: healthy default — the respawned pane comes up as a blank shell.
    getDefaultShell = vi.fn(() => Promise.resolve("/bin/zsh"));
    getPaneCommand = vi.fn(() => Promise.resolve("zsh"));
    service = newService();
  });

  afterEach(() => {
    db.close();
  });

  it("refuses a launch ledger bound to a different database at service composition", () => {
    const other = createFullTestDb();
    try {
      expect(() => newService(tmux(), boundInvalidator(), () => null, {
        launchGenerations: testLaunchGenerations(other),
      })).toThrow("SeatHandoverService: launchGenerations must share the same db handle");
    } finally {
      other.close();
    }
  });

  function tmuxMembers() {
    return { hasSession, probeSession: probeSessionFromHasSession, createSession, listPanes, killSession, respawnPane, holdPane, signalPaneProcess, isPaneDead, sendText, sendMessage: sendText, sendKeys, submitInput: submitThrough(sendKeys), capturePaneScreen, getDefaultShell, getPaneCommand };
  }

  function tmux(): TmuxAdapter {
    return stubOf<TmuxAdapter>(tmuxMembers());
  }

  function fakeAdapter(runtime = "codex"): RuntimeAdapter {
    return stubOf<RuntimeAdapter>({ runtime, launchHarness, checkReady });
  }

  type SeatHandoverDeps = ConstructorParameters<typeof SeatHandoverService>[0];
  type WatchdogSettingsStore = ConstructorParameters<typeof WatchdogAutoRegistration>[0]["settingsStore"];

  function boundInvalidator(): OccupantInvalidator {
    const inv: OccupantInvalidator = { invalidateRetiringOccupant };
    bindSqliteConnection(inv, db);
    return inv;
  }

  function newService(adapter: TmuxAdapter = tmux(), occupantInvalidator: OccupantInvalidator = boundInvalidator(), seatCwdFault: (cwd: string) => SeatCwdFault | null = () => null,
    extra: Record<string, unknown> = {}): SeatHandoverService {
    return new SeatHandoverService({ monotonicClock: { nowMs: () => Date.now() }, nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), launchObservations: new SqliteAppliedLaunchObservations(db), launchGenerations: testLaunchGenerations(db), sessionRecords: new SqliteSessionRecords(db, () => watchdogObserver), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs,
      ...extra,
      ...seatPersistence(db), inventory: inventoryOver(db),
      rigRepo,
      sessionRegistry,
      discoveryRepo,
      eventBus,
      tmuxAdapter: adapter, host: launchHostOf(adapter),
      clock: { now: () => instantOf(new Date("2026-04-24T18:30:00.000Z")) },
      newSuccessorId: () => "01SUCCID0",
      seatCwdFault, // the fixtures' seat folders are fake paths; the folder check has its own rows (successor-session-launcher.test.ts)
      runtimeAdapters: { codex: fakeAdapter() },
      contextUsageStore: stubOf<NonNullable<SeatHandoverDeps["contextUsageStore"]>>({ readSidecar }),
      resumeTokenCapturer: stubOf<NonNullable<SeatHandoverDeps["resumeTokenCapturer"]>>({ captureCodexThreadId }),
      ...(claudeProcessStartedAt ? { claudeProcessStartedAt } : {}),
      occupantInvalidator,
      activityOracle: { declareOccupantSwap },
      predecessorRecapResolver: resolvePredecessorRecap,
      readinessTimeoutMs: 50,
      sleep: async () => { await Promise.resolve(); },
    });
  }

  function seedSeat(opts?: { rigName?: string; runtime?: string; withSession?: boolean; model?: string; codexConfigProfile?: string; effort?: string; remoteControl?: boolean; askInModal?: boolean; codeMode?: boolean }) {
    const rig = rigRepo.createRig(opts?.rigName ?? "seat-rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: opts?.runtime ?? "codex", cwd: "/project", model: opts?.model, codexConfigProfile: opts?.codexConfigProfile, effort: opts?.effort, ...(opts?.remoteControl ? { remoteControl: true } : {}), ...(opts?.askInModal ? { askInModal: true } : {}), ...(opts?.codeMode !== undefined ? { codeMode: opts.codeMode } : {}) });
    let sessionId: string | null = null;
    if (opts?.withSession !== false) {
      const session = sessionRegistry.registerSession(node.id, mintSessionName(`dev-impl@${rig.name}`));
      forceSessionStatus(sessionRegistry, session.id, "running");
      forceStartupStatus(sessionRegistry, session.id, "ready", "2026-04-20T12:00:00Z");
      seedSeatBinding(sessionRegistry, node.id, { tmuxSession: `dev-impl@${rig.name}`, tmuxPane: "%0" });
      sessionId = session.id;
    }
    return { rig, node, sessionId };
  }

  function seedDiscovery(opts?: { id?: string; tmuxSession?: string; tmuxPane?: string; runtimeHint?: "codex" | "claude-code" | "terminal" | "unknown" }) {
    const discovered = discoveryRepo.upsertDiscoveredSession({
      tmuxSession: mintSessionName(opts?.tmuxSession ?? "successor-session"),
      tmuxPane: opts?.tmuxPane ?? "%1",
      tmuxWindow: "0",
      runtimeHint: opts?.runtimeHint ?? "codex",
      confidence: "high",
      cwd: "/project",
    });
    if (opts?.id && opts.id !== discovered.id) {
      db.prepare("UPDATE discovered_sessions SET id = ? WHERE id = ?").run(opts.id, discovered.id);
      return must(discoveryRepo.getDiscoveredSession(opts.id));
    }
    return discovered;
  }

  function durableRows(): string {
    const tables = ["nodes", "sessions", "bindings", "discovered_sessions", "events"] as const;
    return JSON.stringify(Object.fromEntries(tables.map((table) => [
      table,
      db.prepare(`SELECT * FROM ${table} ORDER BY 1`).all(),
    ])));
  }

  it.each([
    ["runtime precheck", false, 0],
    ["departing occupant", false, 1],
    ["dry-run folder check", true, 2],
  ] as const)("refuses a missing seat at the %s without changing state", async (_stage, dryRun, successfulReads) => {
    const { rig } = seedSeat();
    const facts = new SqliteSeatHandoverFacts(db);
    const found = facts.seat(rig.id, mintLogicalId("dev.impl"));
    const missing = facts.seat(rig.id, mintLogicalId("dev.missing"));
    const before = durableRows();
    const spy = vi.spyOn(SqliteSeatHandoverFacts.prototype, "seat").mockReturnValue(missing);
    for (let i = 0; i < successfulReads; i++) spy.mockReturnValueOnce(found);
    try {
      const result = await service.handover({ seatRef: "dev-impl@seat-rig", reason: "context-wall", source: "fresh", dryRun });
      expect(result).toMatchObject({ ok: false, code: "seat_not_found" });
      expect(missing).toBeNull();
      expect(spy).toHaveBeenCalledTimes(successfulReads + 1);
      expect(durableRows()).toBe(before);
      expect(respawnPane).not.toHaveBeenCalled();
      expect(killSession).not.toHaveBeenCalled();
      expect(signalPaneProcess).not.toHaveBeenCalled();
    } finally { spy.mockRestore(); }
  });

  it("returns the missing-seat refusal as HTTP 404", async () => {
    const { rig } = seedSeat();
    const missing = new SqliteSeatHandoverFacts(db).seat(rig.id, mintLogicalId("dev.missing"));
    const spy = vi.spyOn(SqliteSeatHandoverFacts.prototype, "seat").mockReturnValue(missing);
    const before = durableRows();
    try {
      const { app } = createTestApp(db);
      const response = await app.request("/api/seat/handover/dev-impl%40seat-rig", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ reason: "context-wall", source: "fresh" }),
      });
      expect(response.status).toBe(404);
      expect(await response.json()).toMatchObject({ ok: false, code: "seat_not_found" });
      expect(durableRows()).toBe(before);
    } finally { spy.mockRestore(); }
  });

  it("rolls back every handover row when the event write fails", async () => {
    seedSeat();
    const discovered = seedDiscovery();
    const before = durableRows();
    const notified = vi.spyOn(eventBus, "notifySubscribers");
    db.exec("CREATE TEMP TRIGGER fail_handover_event BEFORE INSERT ON events WHEN NEW.type = 'seat.handover_completed' BEGIN SELECT RAISE(FAIL, 'injected commit failure'); END");
    const result = await service.handover({ seatRef: "dev-impl@seat-rig", reason: "rollback", source: `discovered:${discovered.id}` });
    expect(result).toMatchObject({ ok: false, code: "handover_commit_failed" });
    expect(durableRows()).toBe(before);
    expect(notified).not.toHaveBeenCalled();
  });

  it("notifies the committed handover event after its rows are durable", async () => {
    seedSeat();
    const discovered = seedDiscovery();
    const observed: boolean[] = [];
    const notify = eventBus.notifySubscribers.bind(eventBus);
    const listener = vi.spyOn(eventBus, "notifySubscribers").mockImplementation((event) => {
      if (event.type === "seat.handover_completed") {
        observed.push(!db.inTransaction && !!db.prepare("SELECT seq FROM events WHERE seq = ?").get(event.seq));
      }
      notify(event);
    });
    const result = await service.handover({ seatRef: "dev-impl@seat-rig", reason: "notify", source: `discovered:${discovered.id}` });
    expect(result.ok).toBe(true);
    expect(observed).toEqual([true]);
    expect(listener).toHaveBeenCalledWith(expect.objectContaining({ type: "seat.handover_completed" }));
  });

  it("rotates the persona nonce when a discovered successor becomes current", async () => {
    const { node } = seedSeat();
    db.prepare("UPDATE bindings SET launch_nonce = 'old-nonce', covered_started_seq = 0 WHERE node_id = ?").run(node.id);
    const discovered = seedDiscovery();
    const result = await service.handover({ seatRef: "dev-impl@seat-rig", reason: "nonce", source: `discovered:${discovered.id}` });
    expect(result.ok).toBe(true);
    const row = db.prepare("SELECT launch_nonce FROM bindings WHERE node_id = ?").get(node.id) as { launch_nonce: string | null };
    expect(row.launch_nonce).toMatch(/^[a-f0-9]{32}$/);
    expect(row.launch_nonce).not.toBe("old-nonce");
  });

  it("keeps a discovered handover running and the successor unknown when nonce storage fails", async () => {
    const { node, sessionId } = seedSeat();
    const generation = db.prepare("SELECT generation_uuid FROM occupant_tenures WHERE node_id = ? ORDER BY generation_ordinal DESC LIMIT 1").get(node.id) as { generation_uuid: string };
    db.prepare("UPDATE bindings SET launch_nonce = 'old-nonce', persona_session_id = ?, covered_started_seq = 0 WHERE node_id = ?").run(sessionId, node.id);
    db.prepare("INSERT INTO persona_launch_provenance (launch_nonce,node_id,occupant_generation,role_realpath,release_id,relative_path,digest) VALUES ('old-nonce', ?, ?, '/release/role', 'release', 'role', ?)").run(node.id, generation.generation_uuid, "sha256-bytes-v1:" + "a".repeat(64));
    const { SqliteLaunchedPersona } = await import("../src/adapters/sqlite-launched-persona.js");
    const reader = new SqliteLaunchedPersona(db, new SqliteSessionRecords(db));
    expect(reader.launchedPersonaOf(node.id)).toMatchObject({ kind: "known" });
    db.exec("CREATE TRIGGER refuse_persona_nonce BEFORE UPDATE OF launch_nonce ON bindings BEGIN SELECT RAISE(FAIL, 'no provenance'); END");
    const discovered = seedDiscovery();
    expect((await service.handover({ seatRef: "dev-impl@seat-rig", reason: "nonce failure", source: `discovered:${discovered.id}` })).ok).toBe(true);
    expect(reader.launchedPersonaOf(node.id)).toMatchObject({ kind: "unknown" });
  });

  // hc cutover: a discovery record names a tmux session and pane and carries no terminal address, so this path binds tmux.
  // A seat the migration moved to hc must not keep its type or address when a tmux successor takes the seat.
  it("a discovered successor takes a seat the migration moved to hc: the row becomes tmux, with the record's window and pane and no address", async () => {
    const { node } = seedSeat();
    db.prepare("UPDATE bindings SET attachment_type = 'hc', tmux_pane = NULL, terminal_address = 't7' WHERE node_id = ?").run(node.id);
    const discovered = seedDiscovery({ tmuxSession: "successor-session", tmuxPane: "%4" });

    const result = await service.handover({ seatRef: "dev-impl@seat-rig", reason: "hc-vocabulary", source: `discovered:${discovered.id}`, operator: "orch-lead@seat-rig" });

    expect(result.ok).toBe(true);
    expect(db.prepare("SELECT attachment_type, tmux_session, tmux_window, tmux_pane, terminal_address FROM bindings WHERE node_id = ?").get(node.id)).toEqual({
      attachment_type: "tmux", tmux_session: "successor-session", tmux_window: "0", tmux_pane: "%4", terminal_address: null,
    });
  });

  describe("on an hc host the binding follows the terminal the successor launch observed", () => {
    const hcTmux = (): TmuxAdapter => Object.assign(tmux(), { hostKind: "hc" as const, probeSession: probeSessionFromHasSession, hasSession: hasSession });
    const paneOf = (id: string) => [{ id, index: 0, cwd: "/project", width: 200, height: 120, active: true }];

    it("a fresh handover writes an hc row at the NEW address (the respawn minted it), with no tmux pane", async () => {
      const { node } = seedSeat();
      db.prepare("UPDATE bindings SET attachment_type = 'hc', tmux_pane = NULL, terminal_address = 't5' WHERE node_id = ?").run(node.id);
      listPanes.mockResolvedValueOnce(paneOf("t5")).mockResolvedValue(paneOf("t6"));
      const result = await newService(hcTmux()).handover({ seatRef: "dev-impl@seat-rig", reason: "hc", source: "fresh", operator: "orch-lead@seat-rig" });
      expect(result.ok, JSON.stringify(result)).toBe(true);
      expect(must(respawnPane.mock.calls[0])[0]).toBe("t5");
      expect(db.prepare("SELECT attachment_type, tmux_session, tmux_pane, terminal_address FROM bindings WHERE node_id = ?").get(node.id)).toEqual({
        attachment_type: "hc", tmux_session: "dev-impl@seat-rig", tmux_pane: null, terminal_address: "t6",
      });
    });

    // workspaces-21u5 F1 (verify-qa2) + workspaces-y6h49 (review-258b): the failure rebind observes the seat through the real HcIdentity.listPanes,
    // which takes only a terminal labelled as this seat. The retiree's terminal (t5) was already terminated before the respawn, which fails;
    // when no live seat-labelled terminal exists (unlabelled/probe holds the name), the dead retiree binding is cleared rather than kept or
    // pointed at the foreign terminal. Only the control (seat-labelled live t6) rebinds.
    it.each([
      ["an unlabelled terminal", {}, undefined, null],
      ["a probe of the seat", { "openrig.probe": "dev-impl@seat-rig" }, undefined, null],
      ["control: the seat's own terminal", { [SEAT_LABEL]: "dev-impl@seat-rig" }, { attachment_type: "hc", terminal_address: "t6" }, "t6"],
    ] as const)("a failure after the respawn rebinds only to a terminal labelled as this seat and otherwise clears the dead binding (%s holds its name)", async (_case, labels, bound, named) => {
      const { node } = seedSeat();
      db.prepare("UPDATE bindings SET attachment_type = 'hc', tmux_pane = NULL, terminal_address = 't5' WHERE node_id = ?").run(node.id);
      let respawned = false;
      const name = hcTerminalName("dev-impl@seat-rig");
      const identity = new HcIdentity(new FakeHc({ "terminal.get": () => respawned
        ? hcTerminal({ address: "t6", name, labels })
        : hcTerminal({ address: "t5", name, labels: { [SEAT_LABEL]: "dev-impl@seat-rig" } }) }), { clock: systemClock, monotonicClock: nodeMonotonicClock });
      listPanes.mockImplementation((target: string) => identity.listPanes(target));
      respawnPane.mockImplementation(() => { respawned = true; return Promise.resolve({ ok: false as const, code: "no_server", message: "no server running" }); });
      const result = await newService(hcTmux()).handover({ seatRef: "dev-impl@seat-rig", reason: "hc-f1", source: "fresh", operator: "orch-lead@seat-rig" });
      expect(result).toMatchObject({ ok: false, code: "successor_create_failed" });
      expect(db.prepare("SELECT attachment_type, terminal_address FROM bindings WHERE node_id = ?").get(node.id)).toEqual(bound);
      const failed = db.prepare("SELECT payload FROM events WHERE node_id = ? AND type = 'seat.handover_failed'").all(node.id) as { payload: string }[];
      expect(failed.map((row) => (JSON.parse(row.payload) as { terminalAddress: string | null }).terminalAddress)).toEqual([named]);
    });

    it.each([
      ["hc with no live terminal (pane_missing)", "hc", "missing", undefined, "running"],
      ["hc when hc cannot be read (tmux_unavailable)", "hc", "throw", undefined, "running"],
      ["tmux with pane missing (pane_missing)", "tmux", "missing", undefined, "running"],
      ["tmux when tmux cannot be read (tmux_unavailable)", "tmux", "throw", { attachment_type: "tmux", tmux_pane: "%0", terminal_address: null }, "running"],
    ] as const)("workspaces-y6h49 (review-258b): post-replacement failure clears a dead binding and keeps tenure/session (%s)", async (_label, hostKind, afterRespawn, expectedBinding, expectedSessionStatus) => {
      const { node, sessionId } = seedSeat();
      const tenureBefore = new SqliteSessionRecords(db).currentTenureOf(node.id)?.generationUuid;
      if (hostKind === "hc") {
        db.prepare("UPDATE bindings SET attachment_type = 'hc', tmux_pane = NULL, terminal_address = 't5' WHERE node_id = ?").run(node.id);
      }
      let respawned = false;
      listPanes.mockImplementation(() => {
        if (!respawned) return Promise.resolve(paneOf(hostKind === "hc" ? "t5" : "%0"));
        if (afterRespawn === "throw") return Promise.reject(new Error("transport unavailable"));
        return Promise.resolve([]);
      });
      respawnPane.mockImplementation(() => {
        respawned = true;
        return Promise.resolve({ ok: false as const, code: "no_server", message: "no server running" });
      });
      const result = await newService(hostKind === "hc" ? hcTmux() : tmux()).handover({
        seatRef: "dev-impl@seat-rig", reason: "y6h49-review-258b", source: "fresh", operator: "orch-lead@seat-rig",
      });
      expect(result).toMatchObject({ ok: false, code: "successor_create_failed" });
      expect(db.prepare("SELECT attachment_type, tmux_pane, terminal_address FROM bindings WHERE node_id = ?").get(node.id)).toEqual(expectedBinding);
      expect(db.prepare("SELECT status FROM sessions WHERE id = ?").get(must(sessionId))).toEqual({ status: expectedSessionStatus });
      expect(new SqliteSessionRecords(db).currentTenureOf(node.id)?.generationUuid).toBe(tenureBefore);
      expect(db.prepare("SELECT handover_result FROM nodes WHERE id = ?").get(node.id)).toEqual({ handover_result: "failed" });
      const failed = db.prepare("SELECT payload FROM events WHERE node_id = ? AND type = 'seat.handover_failed'").all(node.id) as { payload: string }[];
      expect(failed.map((row) => (JSON.parse(row.payload) as { terminalAddress: string | null }).terminalAddress)).toEqual([null]);
    });

    it("workspaces-y6h49 (review-258b): decideFailedHandoverBinding covers every hostKind x observation branch", () => {
      const seat = mintSessionName("dev-impl@seat-rig");
      expect(decideFailedHandoverBinding({ hostKind: "hc", sessionName: seat, observed: { ok: true, pane: "t6" } }))
        .toEqual({ kind: "rebind", target: { attachmentType: "hc", tmuxSession: seat, terminalAddress: "t6" } });
      expect(decideFailedHandoverBinding({ hostKind: "hc", sessionName: seat, observed: { ok: false, code: "pane_missing" } }))
        .toEqual({ kind: "clear" });
      expect(decideFailedHandoverBinding({ hostKind: "hc", sessionName: seat, observed: { ok: false, code: "pane_ambiguous" } }))
        .toEqual({ kind: "clear" });
      expect(decideFailedHandoverBinding({ hostKind: "hc", sessionName: seat, observed: { ok: false, code: "tmux_unavailable" } }))
        .toEqual({ kind: "clear" });
      expect(decideFailedHandoverBinding({ hostKind: "tmux", sessionName: seat, observed: { ok: true, pane: "%9" } }))
        .toEqual({ kind: "keep" });
      expect(decideFailedHandoverBinding({ hostKind: "tmux", sessionName: seat, observed: { ok: false, code: "pane_missing" } }))
        .toEqual({ kind: "clear" });
      expect(decideFailedHandoverBinding({ hostKind: "tmux", sessionName: seat, observed: { ok: false, code: "tmux_unavailable" } }))
        .toEqual({ kind: "keep" });
      expect(decideFailedHandoverBinding({ hostKind: "tmux", sessionName: seat, observed: { ok: false, code: "pane_ambiguous" } }))
        .toEqual({ kind: "keep" });
    });

    it("a successor record that names no terminal cannot be bound: refused, and the seat's row is left as it was", async () => {
      const { node } = seedSeat();
      db.prepare("UPDATE bindings SET attachment_type = 'hc', tmux_pane = NULL, terminal_address = 't5' WHERE node_id = ?").run(node.id);
      const discovered = seedDiscovery({ tmuxSession: "successor-session" });
      db.prepare("UPDATE discovered_sessions SET tmux_pane = NULL WHERE id = ?").run(discovered.id);
      const before = db.prepare("SELECT * FROM bindings WHERE node_id = ?").get(node.id);
      const outcome = await newService(hcTmux()).handover({ seatRef: "dev-impl@seat-rig", reason: "hc", source: `discovered:${discovered.id}`, operator: "orch-lead@seat-rig" });
      expect(outcome).toMatchObject({ ok: false, code: "handover_commit_failed", message: expect.stringContaining("names no terminal") as string });
      expect(db.prepare("SELECT * FROM bindings WHERE node_id = ?").get(node.id)).toEqual(before);
    });
  });

  // workspaces-o9o.93: a handover that launches its successor into the retiree's pane (fresh, fork, rebuild) force-replaces a live
  // occupant, the act o9o.8's relaunch checks govern. Reported: "a held lease (a UI test host, say) does not stop it". The port here judges
  // with the real judgeLeases over a real lease store, its lease held by this test's own live process.
  describe("a handover judges the seat's lease and live children before it replaces the retiree (o9o.93)", () => {
    const SEAT = "dev-impl@seat-rig";
    let leaseRoot = "";
    let leases: SeatLeaseStore;
    let asked: (readonly RelaunchCheckName[])[];
    beforeEach(() => {
      leaseRoot = mkdtempSync(`${tmpdir()}/o9o93-leases-`);
      leases = new SeatLeaseStore(leaseRoot);
      asked = [];
    });
    afterEach(() => { rmSync(leaseRoot, { recursive: true, force: true }); });
    const clearChildren: RelaunchChecks["children"] = { verdict: "clear", ignored: [] };
    /** The port, judging the real lease store; `children` stands for the process table's verdict. */
    const port = (children: (despite: readonly RelaunchCheckName[]) => RelaunchChecks["children"] = () => clearChildren, warnings: string[] = []) => ({
      judgeReplacement: async (input: { seatRef: string; despite: readonly RelaunchCheckName[] }) => {
        asked.push(input.despite);
        return { checks: { lease: judgeLeases(await readLeasesOnce(() => leases.leases(SEAT)), input.despite), children: children(input.despite) }, warnings };
      },
    });
    const heldLease = async () => { expect((await leases.acquire(SEAT, { holder: "ui-test-host", pid: process.pid, reason: "UI tests" })).ok).toBe(true); };
    const handover = (svc: SeatHandoverService, extra: Partial<Parameters<SeatHandoverService["handover"]>[0]> = {}) =>
      svc.handover({ seatRef: SEAT, reason: "context-wall", source: "fresh", operator: "orch-lead@seat-rig", ...extra });

    it("a held lease refuses a fresh handover before anything is captured or replaced", async () => {
      seedSeat({ runtime: "codex" });
      await heldLease();
      const result = await handover(newService(tmux(), boundInvalidator(), () => null, { replacementChecks: port() }));
      expect(result).toMatchObject({ ok: false, code: "relaunch_check_held" });
      expect((result as { message: string }).message).toContain("ui-test-host");
      expect((result as { guidance: string }).guidance).toContain("--despite lease");
      expect(capturePaneScreen).not.toHaveBeenCalled();
      expect(respawnPane).not.toHaveBeenCalled();
      expect(launchHarness).not.toHaveBeenCalled();
    });

    it("--despite lease hands over anyway, and the override reaches the judgement", async () => {
      seedSeat({ runtime: "codex" });
      await heldLease();
      const result = await handover(newService(tmux(), boundInvalidator(), () => null, { replacementChecks: port() }), { despite: ["lease"] });
      expect(result.ok, JSON.stringify(result)).toBe(true);
      expect(asked).toEqual([["lease"]]);
      expect(launchHarness).toHaveBeenCalledTimes(1);
    });

    it("live children of the retiree refuse it too, and --despite children overrides", async () => {
      seedSeat({ runtime: "codex" });
      const children = (despite: readonly RelaunchCheckName[]): RelaunchChecks["children"] =>
        ({ verdict: "held", held: [{ pid: 4242, name: "node", command: "node build.js" }], ignored: [], overridden: despite.includes("children") });
      const refused = await handover(newService(tmux(), boundInvalidator(), () => null, { replacementChecks: port(children) }));
      expect(refused).toMatchObject({ ok: false, code: "relaunch_check_held" });
      expect((refused as { guidance: string }).guidance).toContain("--despite children");
      expect(launchHarness).not.toHaveBeenCalled();
      const overridden = await handover(newService(tmux(), boundInvalidator(), () => null, { replacementChecks: port(children) }), { despite: ["children"] });
      expect(overridden.ok, JSON.stringify(overridden)).toBe(true);
    });

    it("a check that cannot be read warns and never refuses", async () => {
      seedSeat({ runtime: "codex" });
      const unknown = () => ({ verdict: "unknown" as const, cause: "the process table could not be read" });
      const result = await handover(newService(tmux(), boundInvalidator(), () => null, { replacementChecks: port(unknown, ["children check skipped: the process table could not be read"]) }));
      expect(result.ok, JSON.stringify(result)).toBe(true);
      const warnings = (result as { result: { warnings?: string[] } }).result.warnings ?? [];
      expect(warnings.join(" ")).toContain("process table could not be read");
    });

    it("a rebuild handover is judged the same way", async () => {
      seedSeat({ runtime: "codex" });
      await heldLease();
      const result = await handover(newService(tmux(), boundInvalidator(), () => null, { replacementChecks: port() }), { source: "rebuild" });
      expect(result).toMatchObject({ ok: false, code: "relaunch_check_held" });
      expect(launchHarness).not.toHaveBeenCalled();
    });

    // verify-qa2, review of 8f45028bb (FAIL 1/3): only fresh and rebuild were pinned. A fork the real handover would run (the
    // seat's session has a native id) is refused while the lease is held, and the same fork goes ahead with --despite lease.
    it("a fork handover is judged the same way", async () => {
      const { sessionId } = seedSeat({ runtime: "codex" });
      updateResumeToken(sessionRegistry, must(sessionId), "codex_id", "native-abc", "scrape");
      await heldLease();
      const refused = await handover(newService(tmux(), boundInvalidator(), () => null, { replacementChecks: port() }), { source: "fork:dev-impl@seat-rig" });
      expect(refused).toMatchObject({ ok: false, code: "relaunch_check_held" });
      expect((refused as { message: string }).message).toContain("ui-test-host");
      expect(capturePaneScreen).not.toHaveBeenCalled();
      expect(launchHarness).not.toHaveBeenCalled();
      const overridden = await handover(newService(tmux(), boundInvalidator(), () => null, { replacementChecks: port() }), { source: "fork:dev-impl@seat-rig", despite: ["lease"] });
      expect(overridden.ok, JSON.stringify(overridden)).toBe(true);
      expect(asked).toEqual([[], ["lease"]]);
      expect(launchHarness).toHaveBeenCalledTimes(1);
    });

    it("a discovered handover stops nothing, so it is not judged", async () => {
      seedSeat();
      const discovered = seedDiscovery();
      const never = { judgeReplacement: () => { return Promise.reject(new Error("a discovered handover was judged")); } };
      const result = await newService(tmux(), boundInvalidator(), () => null, { replacementChecks: never })
        .handover({ seatRef: SEAT, reason: "mvp-proof", source: `discovered:${discovered.id}`, operator: "orch-lead@seat-rig" });
      expect(result.ok, JSON.stringify(result)).toBe(true);
    });

    it("a discovered handover's dry run is not judged either", async () => {
      seedSeat();
      await heldLease();
      const discovered = seedDiscovery();
      const never = { judgeReplacement: () => { return Promise.reject(new Error("a discovered dry run was judged")); } };
      const result = await newService(tmux(), boundInvalidator(), () => null, { replacementChecks: never })
        .handover({ seatRef: SEAT, reason: "mvp-proof", source: `discovered:${discovered.id}`, operator: "orch-lead@seat-rig", dryRun: true });
      expect(result.ok, JSON.stringify(result)).toBe(true);
      expect(result).not.toHaveProperty("blockers");
    });

    it("a dry run shows the held lease as a blocker and changes nothing", async () => {
      seedSeat({ runtime: "codex" });
      await heldLease();
      const result = await handover(newService(tmux(), boundInvalidator(), () => null, { replacementChecks: port() }), { dryRun: true });
      expect(result.ok, JSON.stringify(result)).toBe(true);
      expect(result).toMatchObject({ blockers: [{ code: "relaunch_check_held", message: expect.stringContaining("ui-test-host") as string }] });
      expect(launchHarness).not.toHaveBeenCalled();
    });

    it("an unknown check name is refused before anything is judged", async () => {
      seedSeat({ runtime: "codex" });
      const result = await handover(newService(tmux(), boundInvalidator(), () => null, { replacementChecks: port() }), { despite: JSON.parse('["leases"]') as RelaunchCheckName[] });
      expect(result).toMatchObject({ ok: false, code: "invalid_despite" });
      expect(asked).toEqual([]);
    });
  });

  it("binds an active seat to an already-created discovered successor", async () => {
    const { rig, node, sessionId } = seedSeat();
    const discovered = seedDiscovery();

    const result = await service.handover({
      seatRef: "dev-impl@seat-rig",
      reason: "mvp-proof",
      source: `discovered:${discovered.id}`,
      operator: "orch-lead@seat-rig",
    });

    expect(result.ok).toBe(true);
    if (!result.ok || !("result" in result)) throw new Error("expected handover result");
    expect(result.result).toMatchObject({
      ok: true,
      dryRun: false,
      mutated: true,
      continuityTransferred: false,
      previousOccupant: "dev-impl@seat-rig",
      currentOccupant: "successor-session",
      source: { mode: "discovered", ref: discovered.id },
      currentStatus: {
        sessionStatus: "running",
        startupStatus: "ready",
        occupantLifecycle: "active",
        continuityOutcome: null,
        handoverResult: "complete",
        previousOccupant: "dev-impl@seat-rig",
        handoverAt: "2026-04-24T18:30:00.000Z",
      },
      sideEffects: {
        departingSessionKilled: false,
        startupContextDelivered: false,
        provenanceRecordWritten: false,
      },
    });
    expect(result.result.previousSessionIdsSuperseded).toContain(sessionId);
    expect(hasSession).toHaveBeenCalledWith("successor-session");

    const sessions = sessionRegistry.getSessionsForRig(rig.id).filter((session) => session.nodeId === node.id);
    expect(sessions.map((session) => ({ name: session.sessionName, status: session.status, origin: session.origin, startup: session.startupStatus }))).toEqual([
      { name: "dev-impl@seat-rig", status: "superseded", origin: "launched", startup: "ready" },
      { name: "successor-session", status: "running", origin: "claimed", startup: "ready" },
    ]);
    expect(sessionRegistry.getBindingForNode(node.id)?.tmuxSession).toBe("successor-session");
    const claimed = discoveryRepo.getDiscoveredSession(discovered.id);
    expect(claimed?.status).toBe("claimed");
    expect(claimed?.claimedNodeId).toBe(node.id);
    const nodeRow = db.prepare("SELECT occupant_lifecycle, continuity_outcome, handover_result, previous_occupant, handover_at FROM nodes WHERE id = ?").get(node.id) as Record<string, string | null>;
    expect(nodeRow).toEqual({
      occupant_lifecycle: "active",
      continuity_outcome: null,
      handover_result: "complete",
      previous_occupant: "dev-impl@seat-rig",
      handover_at: "2026-04-24T18:30:00.000Z",
    });
    const event = db.prepare("SELECT type, payload FROM events WHERE type = 'seat.handover_completed' ORDER BY seq DESC LIMIT 1").get() as { type: string; payload: string };
    expect(event.type).toBe("seat.handover_completed");
    expect(JSON.parse(event.payload)).toMatchObject({
      type: "seat.handover_completed",
      rigId: rig.id,
      nodeId: node.id,
      logicalId: "dev.impl",
      previousOccupant: "dev-impl@seat-rig",
      currentOccupant: "successor-session",
      source: `discovered:${discovered.id}`,
      reason: "mvp-proof",
      operator: "orch-lead@seat-rig",
    });
  });

  it.each(["active", "stopped"] as const)(
    "keeps the role-bound watchdog baton on a distinct discovered successor when %s",
    async (initialState) => {
      const now = new Date("2026-04-24T18:30:00.000Z");
      const jobsRepo = new WatchdogJobsRepository(db, { now: () => instantOf(now) });
      const autoRegistration = composeWatchdogAutoRegistration(db, {
        jobsRepo,
        settingsStore: stubOf<WatchdogSettingsStore>({
          resolveOne(key: string) {
            // B6 — these baton tests PREMISE an existing job, so the fake opts the fleet in.
            if (key.endsWith("auto_register")) return stubOf<ReturnType<WatchdogSettingsStore["resolveOne"]>>({ value: "all" });
            if (key.endsWith("opt_in_sessions")) return stubOf<ReturnType<WatchdogSettingsStore["resolveOne"]>>({ value: "" });
            return stubOf<ReturnType<WatchdogSettingsStore["resolveOne"]>>({ value: key.endsWith("active_wake_interval_seconds") ? 900 : 60 });
          },
        }),
      });
      watchdogObserver = autoRegistration;

      seedSeat();
      const retiredSession = "dev-impl@seat-rig";
      const successorSession = "dev-successor@seat-rig";
      const [original] = jobsRepo.listAll().filter((job) => job.policy === "idle-gate-qitem");
      expect(original).toBeDefined();
      if (!original) return;
      if (initialState === "stopped") {
        db.prepare("UPDATE watchdog_jobs SET state = 'stopped' WHERE job_id = ?").run(original.jobId);
      }

      const discovered = seedDiscovery({ tmuxSession: successorSession });
      const result = await service.handover({
        seatRef: retiredSession,
        reason: "watchdog-baton-proof",
        source: `discovered:${discovered.id}`,
        operator: "orch-lead@seat-rig",
      });
      expect(result.ok).toBe(true);

      const roleRows = jobsRepo.listAll().filter((job) =>
        job.policy === "idle-gate-qitem" && job.targetGeneration === null
      );
      const held = roleRows.filter((job) => job.state === "active" || job.state === "stopped");
      expect(held).toHaveLength(1);
      expect(held[0]).toMatchObject({
        jobId: original.jobId,
        state: initialState,
        targetSession: successorSession,
      });
      expect(held[0]?.specYaml).toContain(`target:\n  session: ${successorSession}\n`);
      expect(roleRows.filter((job) => job.targetSession === retiredSession && job.state === "active")).toEqual([]);

      if (initialState === "active" && held[0]) {
        db.prepare(
          `INSERT INTO queue_items
            (qitem_id, ts_created, ts_updated, source_session, destination_session, state, priority, tier, tags, body)
           VALUES
            ('q-retired-watchdog', '2026-04-24T18:00:00Z', '2026-04-24T18:00:00Z',
             'orch@seat-rig', ?, 'pending', 'urgent', 'deep', '["gate:guard"]', 'retired target')`,
        ).run(retiredSession);
        const deliveries: { targetSession: string; message: string }[] = [];
        const deliver: DeliveryFn = (request) => {
          deliveries.push(request);
          return Promise.resolve({ status: "ok" });
        };
        const historyLog = new WatchdogHistoryLog(db);
        const engine = new WatchdogPolicyEngine({
          jobsRepo,
          historyLog,
          evaluationUnitOfWork: new SqliteWatchdogEvaluationUnitOfWork(db, { jobsRepo, historyLog, eventBus }),
          deliver,
          clock: clockFrom(() => now),
          additionalPolicies: [composeIdleGateQitemPolicy({
            db, queueItems: sqliteQueuePorts(db).items, queueTransitions: sqliteQueuePorts(db).transitions, watchdogJobs: new WatchdogJobsRepository(db, systemClock),
            seatActivity: { getSeatStateBySession: () => null },
          })],
        });

        const evaluation = await engine.evaluate(jobsRepo.getByIdOrThrow(held[0].jobId));
        expect(evaluation.outcome).toEqual({ action: "skip", reason: "no_pending_gate" });
        expect(deliveries, "the retired session no longer holds a deliverable watchdog").toEqual([]);
      } else {
        expect(jobsRepo.listActive()).toEqual([]);
      }
    },
  );

  it("neutralizes the retired watchdog when a real handover admits a noncanonical discovered successor", async () => {
    const now = new Date("2026-04-24T18:30:00.000Z");
    db.exec(watchdogHistorySchema.sql);
    const jobsRepo = new WatchdogJobsRepository(db, { now: () => instantOf(now) });
    watchdogObserver = composeWatchdogAutoRegistration(db, {
      jobsRepo,
      settingsStore: stubOf<WatchdogSettingsStore>({
        resolveOne(key: string) {
          // B6 — this test premises an existing job; the fake opts the fleet in.
          if (key.endsWith("auto_register")) return stubOf<ReturnType<WatchdogSettingsStore["resolveOne"]>>({ value: "all" });
          if (key.endsWith("opt_in_sessions")) return stubOf<ReturnType<WatchdogSettingsStore["resolveOne"]>>({ value: "" });
          return stubOf<ReturnType<WatchdogSettingsStore["resolveOne"]>>({ value: key.endsWith("active_wake_interval_seconds") ? 900 : 60 });
        },
      }),
    });

    seedSeat();
    const retiredSession = "dev-impl@seat-rig";
    const original = jobsRepo.listActive().find((job) => job.policy === "idle-gate-qitem");
    expect(original).toBeDefined();
    if (!original) return;
    db.prepare(
      `INSERT INTO queue_items
        (qitem_id, ts_created, ts_updated, source_session, destination_session, state, priority, tier, tags, body)
       VALUES
        ('q-retired-noncanonical', '2026-04-24T18:00:00Z', '2026-04-24T18:00:00Z',
         'orch@seat-rig', ?, 'pending', 'urgent', 'deep', '["gate:guard"]', 'retired target')`,
    ).run(retiredSession);
    const discovered = seedDiscovery();
    const result = await service.handover({
      seatRef: retiredSession,
      reason: "noncanonical-watchdog-proof",
      source: `discovered:${discovered.id}`,
      operator: "orch-lead@seat-rig",
    });
    expect(result.ok).toBe(true);

    const activeRoleJobs = jobsRepo.listActive().filter((job) =>
      job.policy === "idle-gate-qitem" && job.targetGeneration === null
    );
    const deliveries: { targetSession: string; message: string }[] = [];
    const deliver: DeliveryFn = (request) => {
      deliveries.push(request);
      return Promise.resolve({ status: "ok" });
    };
    const historyLog = new WatchdogHistoryLog(db);
    const engine = new WatchdogPolicyEngine({
      jobsRepo,
      historyLog,
      evaluationUnitOfWork: new SqliteWatchdogEvaluationUnitOfWork(db, { jobsRepo, historyLog, eventBus }),
      deliver,
      clock: clockFrom(() => now),
      additionalPolicies: [composeIdleGateQitemPolicy({
        db, queueItems: sqliteQueuePorts(db).items, queueTransitions: sqliteQueuePorts(db).transitions, watchdogJobs: new WatchdogJobsRepository(db, systemClock),
        seatActivity: { getSeatStateBySession: () => null },
      })],
    });
    for (const job of activeRoleJobs) await engine.evaluate(job);

    expect.soft(activeRoleJobs.filter((job) => job.targetSession === retiredSession)).toEqual([]);
    expect.soft(deliveries.filter((delivery) => delivery.targetSession === retiredSession)).toEqual([]);
  });

  it("kernel handover recomputes operational authority from the persisted rig", async () => {
    seedSeat({ runtime: "codex", rigName: "kernel" });
    const result = await service.handover({ seatRef: "dev-impl@kernel", reason: "context-wall",
      source: "fresh", operator: "operator@kernel" });
    expect(result.ok).toBe(true);
    expect(must(launchHarness.mock.calls[0])[0]).toMatchObject({ kernelAuthority: true, launchPosture: "full_bypass" });
  });

  it("keeps dry-run side-effect free", async () => {
    seedSeat();
    const discovered = seedDiscovery();
    const before = durableRows();

    const result = await service.handover({
      seatRef: "dev-impl@seat-rig",
      reason: "context-wall",
      source: `discovered:${discovered.id}`,
      dryRun: true,
    });

    expect(result.ok).toBe(true);
    expect(result.ok && "plan" in result && result.plan.willMutate).toBe(false);
    expect(durableRows()).toBe(before);
  });

  it.each([
    ["default source", undefined],
    ["fresh source", "fresh"],
    ["rebuild source", "rebuild"],
    ["fork source", "fork:dev-impl@seat-rig"],
    ["discovered source", "discovered:some-id"],
  ])("keeps dry-run mutation-free across %s (AC-1)", async (_label, source) => {
    const { sessionId } = seedSeat();
    // OF-142: a fork plan is foreseen only when the fork has a native id to carry, as the real handover requires.
    updateResumeToken(sessionRegistry, must(sessionId), "codex_id", "native-abc", "scrape");
    const before = durableRows();

    const result = await service.handover({
      seatRef: "dev-impl@seat-rig",
      reason: "context-wall",
      source,
      dryRun: true,
    });

    expect(result.ok).toBe(true);
    expect(result.ok && "plan" in result && result.plan.willMutate).toBe(false);
    expect(createSession).not.toHaveBeenCalled();
    expect(hasSession).not.toHaveBeenCalled();
    expect(durableRows()).toBe(before);
  });

  it("Seam B (R2/Guard): a fresh handover for a NO-policy seat launches the REAL successor at EXPLICIT floor, even under ambient OPENRIG_YOLO", async () => {
    // Production altitude: the pin drives SeatHandoverService.handover() end-to-end and
    // asserts the binding the REAL launchHarness call received — never a re-computed
    // fallback chain (the helper-only false-green Guard rejected at c203812f).
    vi.stubEnv("OPENRIG_YOLO", "1");
    try {
      seedSeat({ runtime: "codex" }); // no node/rig policy provenance anywhere
      const result = await service.handover({
        seatRef: "dev-impl@seat-rig",
        reason: "context-wall",
        source: "fresh",
        operator: "orch-lead@seat-rig",
      });
      expect(result.ok).toBe(true);
      expect(launchHarness).toHaveBeenCalledTimes(1);
      const successorBinding = must(launchHarness.mock.calls[0])[0] as { launchPosture?: string; teamPermissionDefault?: boolean };
      // locked absence contract: the continuity edge binds the minimum floor explicitly —
      // ambient YOLO must not widen an attachment-less successor.
      expect(successorBinding.launchPosture).toBe("floor");
      expect(successorBinding.teamPermissionDefault).toBe(true);
    } finally { vi.unstubAllEnvs(); }
  });

  it("persists the successor's applied effect only after the handover generation is minted", async () => {
    const { node } = seedSeat({ runtime: "codex" });
    const predecessor = must(sessionRegistry.currentOccupantTenure(node.id));
    const result = await service.handover({
      seatRef: "dev-impl@seat-rig",
      reason: "context-wall",
      source: "fresh",
      operator: "orch-lead@seat-rig",
    });
    expect(result.ok).toBe(true);
    const successor = must(sessionRegistry.currentOccupantTenure(node.id));
    expect(successor.generationUuid).not.toBe(predecessor.generationUuid);
    expect(new SqliteAppliedLaunchObservations(db).readCurrent(node.id)).toMatchObject({
      generationUuid: successor.generationUuid,
      runtime: "codex",
      axis: "sandbox",
      value: "workspace-write",
    });
  });

  it("MONEY PROOF (0.5.2-07): a SPEC-pinned model seat's handover launches the successor on the SPEC model — the REAL lookupNode→createSuccessor→launchHarness path, not an injected node", async () => {
    // Same shape as Seam B: asserts the binding the REAL launchHarness received, driven end-to-end by
    // service.handover(). The launcher-level money proof injects node.model directly and cannot catch
    // lookupNode dropping the column — this one does. RED on main: lookupNode SELECTs only id/runtime/cwd,
    // so the spec-pinned model is lost before the successor binding is ever built (the handover-reverts gap).
    seedSeat({ runtime: "codex", model: "gpt-5.4-cheap" });
    const result = await service.handover({
      seatRef: "dev-impl@seat-rig",
      reason: "context-wall",
      source: "fresh",
      operator: "orch-lead@seat-rig",
    });
    expect(result.ok).toBe(true);
    expect(launchHarness).toHaveBeenCalledTimes(1);
    const successorBinding = must(launchHarness.mock.calls[0])[0] as { model?: string };
    expect(successorBinding.model).toBe("gpt-5.4-cheap");
  });

  it("MONEY PROOF (0.5.2-07 A4-profile): a codex_config_profile-pinned seat's handover launches the successor with that profile — the REAL lookupNode→createSuccessor→launchHarness path", async () => {
    // A4-profile mirrors A2-1 for the codex_config_profile column. The codex adapter already emits
    // `-p <profile>` from binding.codexConfigProfile; the gap is the HANDOVER threading — lookupNode
    // must SELECT codex_config_profile and createSuccessor must carry it onto the successor binding.
    // RED on this base: lookupNode SELECTs only id/runtime/cwd/model, so the pinned profile is lost
    // before the successor binding is ever built — the same handover-reverts gap as the model, one
    // field over. The restore path already threads it (restore-orchestrator.ts); handover did not.
    seedSeat({ runtime: "codex", codexConfigProfile: "prod-sandboxed" });
    const result = await service.handover({
      seatRef: "dev-impl@seat-rig",
      reason: "context-wall",
      source: "fresh",
      operator: "orch-lead@seat-rig",
    });
    expect(result.ok).toBe(true);
    expect(launchHarness).toHaveBeenCalledTimes(1);
    const successorBinding = must(launchHarness.mock.calls[0])[0] as { codexConfigProfile?: string };
    expect(successorBinding.codexConfigProfile).toBe("prod-sandboxed");
  });

  it("composes the full cycle for a fresh source: create -> deliver -> verify -> rebind", async () => {
    const { node } = seedSeat({ runtime: "codex" });

    const result = await service.handover({
      seatRef: "dev-impl@seat-rig",
      reason: "context-wall",
      source: "fresh",
      operator: "orch-lead@seat-rig",
    });

    expect(result.ok).toBe(true);
    if (!result.ok || !("result" in result)) throw new Error("expected handover result");
    expect(result.result).toMatchObject({
      ok: true,
      mutated: true,
      previousOccupant: "dev-impl@seat-rig",
      // Cutover: the seat keeps its canonical name; the OCCUPANT changed (new agent), the NAME did not.
      currentOccupant: "dev-impl@seat-rig",
      source: { mode: "fresh" },
      sideEffects: { startupContextDelivered: true },
    });

    // Cutover: no fresh session — the successor respawns into the DEPARTING pane in place, carrying the
    // PRESERVED canonical session name in its identity env (never a -h successor name).
    expect(createSession).not.toHaveBeenCalled();
    expect(listPanes).toHaveBeenCalledWith("dev-impl@seat-rig");
    expect(respawnPane).toHaveBeenCalledTimes(1);
    const [paneTarget, command, opts] = must(respawnPane.mock.calls[0]);
    expect(paneTarget).toBe("%9"); // the departing pane resolved from listPanes
    // KI-14: EXPLICIT blank shell (undefined would re-run the pane's baked-in creation command).
    expect(command).toBe("/bin/zsh");
    expect(opts).toMatchObject({ cwd: "/project" });
    expect(must(opts).env).toMatchObject({
      OPENRIG_NODE_ID: node.id,
      OPENRIG_SESSION_NAME: "dev-impl@seat-rig",
      OPENRIG_RUNTIME: "codex",
      OPENRIG_OCCUPANT_GENERATION: expect.any(String) as string,
    });

    // The departing pane is resolved BEFORE the in-place respawn; the discovery candidate carries it on
    // the PRESERVED name (commit rebinds to it).
    expect(must(listPanes.mock.invocationCallOrder[0])).toBeLessThan(must(respawnPane.mock.invocationCallOrder[0]));
    expect(result.result.discovery.tmuxPane).toBe("%9");
    const successorRow = db.prepare("SELECT tmux_pane FROM discovered_sessions WHERE tmux_session = ?").get("dev-impl@seat-rig") as { tmux_pane: string };
    expect(successorRow.tmux_pane).toBe("%9");

    // Driver note 3: the restore packet (boot recap) is delivered to the successor in the PRESERVED
    // pane BEFORE the continuity-verify presence probe (never verify an un-restored seat).
    expect(sendText).toHaveBeenCalledTimes(1);
    const [target, packet] = must(sendText.mock.calls[0]);
    expect(target).toBe("dev-impl@seat-rig");
    expect(packet).toContain("OpenRig seat handover");
    expect(packet).toContain("predecessor screen tail");
    expect(sendKeys).toHaveBeenCalledWith("dev-impl@seat-rig", ["Enter"]);
    expect(must(sendText.mock.invocationCallOrder[0])).toBeLessThan(must(hasSession.mock.invocationCallOrder[0]));

    // B1: the successor was launched into a LIVE agent (launchHarness +
    // readiness) BEFORE commit — not a bare shell that only received text.
    expect(launchHarness).toHaveBeenCalledTimes(1);
    expect(checkReady).toHaveBeenCalled();
    // Rebind landed on the PRESERVED seat name.
    expect(sessionRegistry.getBindingForNode(node.id)?.tmuxSession).toBe("dev-impl@seat-rig");
    const nodeRow = db.prepare("SELECT occupant_lifecycle, handover_result, previous_occupant FROM nodes WHERE id = ?").get(node.id) as Record<string, string | null>;
    expect(nodeRow).toMatchObject({ occupant_lifecycle: "active", handover_result: "complete", previous_occupant: "dev-impl@seat-rig" });

    // B2 (launched/fresh): the launch-scraped resume token is persisted on the new claimed session
    // atomically with the commit (provenance scrape). The cutover preserves the seat name, so two rows
    // now share it (the superseded retiree + the active successor); take the NEWEST (the claimed one),
    // exactly as the production latest-session lookup does (ORDER BY id DESC).
    const newSession = db.prepare(
      "SELECT resume_type, resume_token, resume_provenance FROM sessions WHERE node_id = ? AND session_name = ? ORDER BY id DESC LIMIT 1"
    ).get(node.id, "dev-impl@seat-rig") as Record<string, string | null>;
    expect(newSession).toMatchObject({ resume_type: "codex_id", resume_token: "codex-launch-tok", resume_provenance: "scrape" });
    expect(sessionRegistry.currentOccupantTenure(node.id)?.generationUuid)
      .toBe(must(must(opts).env)["OPENRIG_OCCUPANT_GENERATION"]);
  });

  it("KI-14 (5.3 wave-1): a fresh handover commit stamps continuity_outcome='fresh' — NEVER NULL, which lets a STALE restore_outcome impersonate the new occupant's continuity", async () => {
    // The live defect's label half (2026-08-22 wave): commit wrote continuity_outcome=NULL and
    // node-inventory then DERIVED the seat's continuity from restore_outcome — a stamp from a
    // restore days earlier — so dev-qa/dev-guard reported fresh/fresh-primed while their panes ran
    // `codex resume <14-day-old-token>`. The recorded label must describe THIS launch.
    const { node } = seedSeat({ runtime: "codex" });

    const result = await service.handover({
      seatRef: "dev-impl@seat-rig",
      reason: "context-wall",
      source: "fresh",
      operator: "orch-lead@seat-rig",
    });
    expect(result.ok).toBe(true);

    const row = db.prepare("SELECT continuity_outcome, handover_result FROM nodes WHERE id = ?").get(node.id) as Record<string, string | null>;
    expect(row["handover_result"]).toBe("complete");
    expect(row["continuity_outcome"]).toBe("fresh");
  });

  // workspaces-21u5 F2 (verify-qa2): a committed handover stays committed. A step after the commit that throws is logged and never recorded
  // as a failure of the handover: no seat.handover_failed beside seat.handover_completed, and handover_result is not overwritten.
  describe("workspaces-21u5 F2: a step that fails after the commit leaves the handover committed", () => {
    // A spy on a prototype outlives its test unless restored: without this the getStatus row's spy threw in every later test.
    afterEach(() => { vi.restoreAllMocks(); });
    const throwAfterCommit = (step: string) => { throw new Error(`injected ${step} failure`); };
    const rows: [string, () => SeatHandoverService][] = [
      ["control (nothing throws)", () => newService()],
      ["activityOracle.declareOccupantSwap", () => { declareOccupantSwap.mockImplementation(() => throwAfterCommit("oracle")); return newService(); }],
      ["eventBus.notifySubscribers", () => {
        const original = eventBus.notifySubscribers.bind(eventBus);
        vi.spyOn(eventBus, "notifySubscribers").mockImplementation((event) => { if (event.type === "seat.handover_completed") throwAfterCommit("notify"); else original(event); });
        return newService();
      }],
      ["statusService.getStatus", () => {
        // Calls through until the commit's own event is published, then throws: the status read after the commit fails.
        const getStatus = vi.spyOn(SeatStatusService.prototype, "getStatus");
        const original = eventBus.notifySubscribers.bind(eventBus);
        vi.spyOn(eventBus, "notifySubscribers").mockImplementation((event) => {
          if (event.type === "seat.handover_completed") getStatus.mockImplementation(() => throwAfterCommit("status"));
          original(event);
        });
        return newService();
      }],
      ["deliveryGuard.rebindLifecycle", () => newService(stubOf<TmuxAdapter>({ ...tmuxMembers(),
        deliveryGuard: stubOf<NonNullable<TmuxAdapter["deliveryGuard"]>>({ ownsLifecycle: () => true, rebindLifecycle: () => throwAfterCommit("rebind") }) }))],
      ["seatCredentials.missingWarning", () => newService(undefined, undefined, undefined, {
        seatCredentials: stubOf<SeatCredentials>({ mint: () => null, abandon: vi.fn(), missingWarning: () => throwAfterCommit("credential warning") }) })],
    ];

    it.each(rows)("%s", async (_step, build) => {
      const { node } = seedSeat({ runtime: "codex" });
      const svc = build();
      const outcome = await svc.handover({ seatRef: "dev-impl@seat-rig", reason: "21u5-f2", source: "fresh" }).then(
        (result) => ({ result }), (error: unknown) => ({ error }));
      const events = (db.prepare("SELECT type FROM events ORDER BY seq").all() as { type: string }[]).map((event) => event.type);
      expect(events).toContain("seat.handover_completed");
      expect(events).not.toContain("seat.handover_failed");
      const row = db.prepare("SELECT handover_result FROM nodes WHERE id = ?").get(node.id) as { handover_result: string | null };
      expect(row.handover_result).toBe("complete");
      expect(sessionRegistry.getBindingForNode(node.id)?.tmuxSession).toBe("dev-impl@seat-rig");
      if (_step === "activityOracle.declareOccupantSwap") {
        // The commit landed, so the answer is the committed handover, with the oracle's failure as a warning (not handover_commit_failed).
        expect(outcome).toMatchObject({ result: { ok: true } });
        expect(JSON.stringify(outcome)).toContain("the activity oracle was not told of the new occupant: injected oracle failure");
      }
      if (_step.startsWith("control")) expect(outcome).toMatchObject({ result: { ok: true } });
    });
  });

  describe("workspaces-8en0: the successor's seat credential", () => {
    const credentials = () => new SeatCredentials({ store: new SqliteSeatCredentialStore(db), source: cryptoSeatCredentialSource, records: new SqliteSessionRecords(db) });

    it("rides the successor's respawn env, acts for the seat after the commit, and the predecessor's goes stale at that commit", async () => {
      const { node } = seedSeat({ runtime: "codex" });
      const creds = credentials();
      const predecessor = creds.mintForCurrent(node.id);
      expect(predecessor, "the seeded seat has a current tenure").not.toBeNull();
      const svc = newService(undefined, undefined, undefined, { seatCredentials: creds });
      const result = await svc.handover({ seatRef: "dev-impl@seat-rig", reason: "8en0", source: "fresh", operator: "orch-lead@seat-rig" });
      expect(result.ok).toBe(true);
      const env = (must(respawnPane.mock.calls[0])[2] as { env: Record<string, string> }).env;
      expect(env[SEAT_CREDENTIAL_ENV]).toMatch(/^orseat1_/);
      expect(creds.resolve(env[SEAT_CREDENTIAL_ENV])).toMatchObject({ kind: "seat", seat: node.id, generation: env["OPENRIG_OCCUPANT_GENERATION"] });
      expect(creds.resolve(must(predecessor).credential.reveal())).toEqual({ kind: "stale" });
    });

    // workspaces-y6h49 (path 2, roll back: build-arch seam verdict, exec-cos 2026-12-20). The process world of the seat pane after the respawn:
    // its shell (pid 100, group 100) with the successor agent in the foreground as a group of its own (pid 200, group 200). "stopped": the
    // agent exits on TERM; "still_running": it survives TERM and KILL; "unknown": the pane pid cannot be read.
    type StopWorld = "stopped" | "still_running" | "unknown";
    function processWorld(outcome: StopWorld) {
      let agentAlive = true;
      const signals: string[] = [];
      const readPanePid = vi.fn(() => Promise.resolve(outcome === "unknown" ? { state: "unknown" as const } : { state: "pid" as const, pid: 100 }));
      const signalPid = vi.fn((pid: number, signal: "TERM" | "KILL") => {
        signals.push(`${String(pid)} ${signal}`);
        if (outcome === "stopped" && pid === 200) agentAlive = false;
        return Promise.resolve({ ok: true as const });
      });
      const listProcesses = () => [
        { pid: 100, ppid: 1, pgid: 100, tpgid: agentAlive ? 200 : 100, command: "zsh" },
        ...(agentAlive ? [{ pid: 200, ppid: 100, pgid: 200, tpgid: 200, command: "codex" }] : []),
      ];
      return { signals, readPanePid, signalPid, listProcesses };
    }

    type PostReplacementExit = "fresh_context_delivery" | "rebuild_context_delivery" | "finalize" | "throw" | "start_agent";
    const exitCodes: Record<PostReplacementExit, string> = {
      fresh_context_delivery: "context_delivery_failed", rebuild_context_delivery: "context_delivery_failed", finalize: "handover_commit_failed",
      throw: "handover_failed", start_agent: "successor_create_failed",
    };

    async function failAfterReplacement(exit: PostReplacementExit, outcome: StopWorld) {
      const { node } = seedSeat({ runtime: "codex" });
      const creds = credentials();
      const predecessor = must(creds.mintForCurrent(node.id));
      const tenureBefore = new SqliteSessionRecords(db).currentTenureOf(node.id)?.generationUuid;
      const world = processWorld(outcome);
      if (exit === "fresh_context_delivery" || exit === "rebuild_context_delivery") sendText.mockResolvedValue({ ok: false, code: "session_not_found", message: "can't find session" });
      if (exit === "finalize") db.exec("CREATE TEMP TRIGGER fail_handover_event BEFORE INSERT ON events WHEN NEW.type = 'seat.handover_completed' BEGIN SELECT RAISE(FAIL, 'injected commit failure'); END");
      if (exit === "start_agent") checkReady.mockResolvedValue({ ready: false, reason: "not interactive" });
      const svc = newService(stubOf<TmuxAdapter>({ ...tmuxMembers(), readPanePid: world.readPanePid, signalPid: world.signalPid }), undefined, undefined, {
        seatCredentials: creds, listProcesses: world.listProcesses,
        ...(exit === "throw" ? { authoredRecapResolver: () => { throw new Error("injected recap failure"); } } : {}),
      });
      const source = exit === "rebuild_context_delivery" ? "rebuild" : "fresh";
      let message: string;
      if (exit === "throw") {
        await expect(svc.handover({ seatRef: "dev-impl@seat-rig", reason: "y6h49", source })).rejects.toThrow("injected recap failure");
        const failed = db.prepare("SELECT payload FROM events WHERE node_id = ? AND type = 'seat.handover_failed'").all(node.id) as { payload: string }[];
        expect(failed).toHaveLength(1);
        message = (JSON.parse(must(failed[0]).payload) as { message: string }).message;
      } else {
        const result = await svc.handover({ seatRef: "dev-impl@seat-rig", reason: "y6h49", source });
        expect(result).toMatchObject({ ok: false, code: exitCodes[exit] });
        message = (result as { message: string }).message;
      }
      expect(respawnPane).toHaveBeenCalledTimes(1);  // positive control: the successor was started with its own credential
      const env = (must(respawnPane.mock.calls[0])[2] as { env: Record<string, string> }).env;
      expect(env[SEAT_CREDENTIAL_ENV]).toMatch(/^orseat1_/);
      return { node, creds, predecessor, tenureBefore, world, message, successorCredential: must(env[SEAT_CREDENTIAL_ENV]) };
    }

    const postReplacementExits: PostReplacementExit[] = ["fresh_context_delivery", "rebuild_context_delivery", "finalize", "throw", "start_agent"];
    const stopWorlds: StopWorld[] = ["stopped", "still_running", "unknown"];
    const agentSignals: Record<StopWorld, string[]> = { stopped: ["200 TERM"], still_running: ["200 TERM", "200 KILL"], unknown: [] };
    for (const exit of postReplacementExits) {
      for (const outcome of stopWorlds) {
        it(`workspaces-y6h49: a handover failing after its successor started (${exit}, successor ${outcome}) revokes the successor credential, stops it in place without killSession, and keeps the tenure`, async () => {
          // 12-19: the successor ran on with a credential the store no longer had (peer-proof-unknown-credential) while rig ps read the seat
          // as ready on the retiree credential. The running occupant must never hold a credential the store dropped without the seat saying so.
          const run = await failAfterReplacement(exit, outcome);
          expect(run.creds.resolve(run.successorCredential)).toEqual({ kind: "revoked" });  // acts for nobody, and the store still knows it
          expect(new SqliteSessionRecords(db).currentTenureOf(run.node.id)?.generationUuid).toBe(run.tenureBefore);
          expect(run.tenureBefore).toBeTruthy();
          expect(killSession).not.toHaveBeenCalled();
          expect(run.world.signals).toEqual(agentSignals[outcome]);
          expect(signalPaneProcess.mock.calls.filter((call) => call[0] === "%9").length).toBeGreaterThanOrEqual(2);  // the retiree, then the successor shell
          if (outcome === "stopped") expect(run.message).not.toContain("successor_stop_unconfirmed");
          else expect(run.message).toContain(`successor_stop_unconfirmed: the successor in the seat pane ${outcome === "still_running" ? "was still running after TERM and KILL" : "could not be shown stopped"}`);
          if (outcome !== "stopped") expect(run.message).toContain('rig seat launch dev-impl@seat-rig --fresh --stop --reason "<why>"');
          expect(run.creds.resolve(run.predecessor.credential.reveal())).toMatchObject({ kind: "seat", seat: run.node.id });  // the C1 residual: untouched
        });
      }
    }

    it("workspaces-y6h49: a successor pane on another machine is never signalled by pid: the stop is unconfirmed and the credential still revoked", async () => {
      const { node } = seedSeat({ runtime: "codex" });
      const creds = credentials();
      const world = processWorld("stopped");
      sendText.mockResolvedValue({ ok: false, code: "session_not_found", message: "can't find session" });
      const svc = newService(stubOf<TmuxAdapter>({ ...tmuxMembers(), readPanePid: world.readPanePid, signalPid: world.signalPid }), undefined, undefined, {
        seatCredentials: creds, listProcesses: world.listProcesses, localPane: () => false,
      });
      const result = await svc.handover({ seatRef: "dev-impl@seat-rig", reason: "y6h49-remote", source: "fresh" });
      expect(result).toMatchObject({ ok: false, code: "context_delivery_failed" });
      expect((result as { message: string }).message).toContain("successor_stop_unconfirmed: the successor in the seat pane could not be shown stopped");
      expect(world.signals).toEqual([]);
      expect(world.readPanePid).not.toHaveBeenCalled();
      const env = (must(respawnPane.mock.calls[0])[2] as { env: Record<string, string> }).env;
      expect(creds.resolve(env[SEAT_CREDENTIAL_ENV])).toEqual({ kind: "revoked" });
      expect(killSession).not.toHaveBeenCalled();
      expect(node.id).toBeTruthy();
    });

    it("workspaces-y6h49: when whether the handover committed cannot be read, the successor credential is still revoked and the successor is left running", async () => {
      // Revocation is unconditional after the replacement (exec-cos ruling); stopping is not: an unread commit may be a committed successor.
      const { node } = seedSeat({ runtime: "codex" });
      const creds = credentials();
      const predecessor = must(creds.mintForCurrent(node.id));
      const world = processWorld("stopped");
      const records = new SqliteSessionRecords(db, () => watchdogObserver);
      const readTenure = records.currentTenureOf.bind(records);
      let tenureUnreadable = false;
      vi.spyOn(records, "currentTenureOf").mockImplementation((id) => {
        if (tenureUnreadable) throw new Error("injected tenure read failure");
        return readTenure(id);
      });
      sendText.mockImplementation(() => { tenureUnreadable = true; return Promise.resolve({ ok: false, code: "session_not_found", message: "can't find session" }); });
      const svc = newService(stubOf<TmuxAdapter>({ ...tmuxMembers(), readPanePid: world.readPanePid, signalPid: world.signalPid }), undefined, undefined, {
        seatCredentials: creds, listProcesses: world.listProcesses, sessionRecords: records,
      });
      expect(await svc.handover({ seatRef: "dev-impl@seat-rig", reason: "y6h49-unread", source: "fresh" })).toMatchObject({ ok: false, code: "context_delivery_failed" });
      expect(tenureUnreadable).toBe(true);  // positive control: the commit read was the one that failed
      const env = (must(respawnPane.mock.calls[0])[2] as { env: Record<string, string> }).env;
      expect(creds.resolve(env[SEAT_CREDENTIAL_ENV])).toEqual({ kind: "revoked" });
      expect(world.signals).toEqual([]);
      expect(world.readPanePid).not.toHaveBeenCalled();
      expect(killSession).not.toHaveBeenCalled();
      tenureUnreadable = false;
      expect(creds.resolve(predecessor.credential.reveal())).toMatchObject({ kind: "seat", seat: node.id });
    });

    it("workspaces-y6h49: a handover failing before its successor started gives the unused credential back, signals no successor, and the predecessor keeps acting", async () => {
      const { node } = seedSeat({ runtime: "codex" });
      const creds = credentials();
      const predecessor = must(creds.mintForCurrent(node.id));
      const world = processWorld("stopped");
      isPaneDead.mockResolvedValue(false);  // the retiree never exits: the handover fails at create_successor before any respawn
      const mint = vi.spyOn(creds, "mint");
      const svc = newService(stubOf<TmuxAdapter>({ ...tmuxMembers(), readPanePid: world.readPanePid, signalPid: world.signalPid }), undefined, undefined, {
        seatCredentials: creds, listProcesses: world.listProcesses,
      });
      expect(await svc.handover({ seatRef: "dev-impl@seat-rig", reason: "y6h49-pre", source: "fresh" })).toMatchObject({ ok: false, code: "successor_create_failed" });
      expect(respawnPane).not.toHaveBeenCalled();
      expect(mint).toHaveBeenCalledTimes(1);  // positive control: the successor credential was minted
      // abandoned: its row is gone (nothing ran with it), so only the predecessor's remains
      expect(db.prepare("SELECT COUNT(*) AS n FROM seat_credentials WHERE node_id = ?").get(node.id)).toEqual({ n: 1 });
      expect(world.signals).toEqual([]);
      expect(world.readPanePid).not.toHaveBeenCalled();
      expect(creds.resolve(predecessor.credential.reveal())).toMatchObject({ kind: "seat", seat: node.id });
    });

    const failedEventMessage = (id: string): string => {
      const failed = db.prepare("SELECT payload FROM events WHERE node_id = ? AND type = 'seat.handover_failed'").all(id) as { payload: string }[];
      expect(failed).toHaveLength(1);
      return (JSON.parse(must(failed[0]).payload) as { message: string }).message;
    };

    it("workspaces-y6h49 (review-258 F1): a throw after the successor agent started (its discovery record cannot be written) still stops the successor in its pane", async () => {
      const { node } = seedSeat({ runtime: "codex" });
      const creds = credentials();
      const world = processWorld("stopped");
      db.exec("CREATE TEMP TRIGGER fail_discovery_write BEFORE INSERT ON discovered_sessions BEGIN SELECT RAISE(FAIL, 'injected discovery write failure'); END");
      const svc = newService(stubOf<TmuxAdapter>({ ...tmuxMembers(), readPanePid: world.readPanePid, signalPid: world.signalPid }), undefined, undefined, {
        seatCredentials: creds, listProcesses: world.listProcesses,
      });
      await expect(svc.handover({ seatRef: "dev-impl@seat-rig", reason: "y6h49-f1", source: "fresh" })).rejects.toThrow("injected discovery write failure");
      expect(launchHarness).toHaveBeenCalledTimes(1);  // positive control: the agent was started before the throw
      expect(checkReady).toHaveBeenCalled();
      expect(world.signals).toEqual(["200 TERM"]);  // the successor agent was stopped, not left running
      const message = failedEventMessage(node.id);
      expect(message.startsWith("injected discovery write failure")).toBe(true);
      expect(message).not.toContain("successor_stop_unconfirmed");
      const env = (must(respawnPane.mock.calls[0])[2] as { env: Record<string, string> }).env;
      expect(creds.resolve(env[SEAT_CREDENTIAL_ENV])).toEqual({ kind: "revoked" });
      expect(killSession).not.toHaveBeenCalled();
    });

    it.each(["stopped", "unknown"] as const)("workspaces-y6h49 (review-258 F2): a successor credential the store cannot revoke, after one retry, is reported and recorded unrevoked, never revoked (successor %s)", async (outcome) => {
      const { node } = seedSeat({ runtime: "codex" });
      const creds = credentials();
      const world = processWorld(outcome);
      sendText.mockResolvedValue({ ok: false, code: "session_not_found", message: "can't find session" });
      db.exec("CREATE TEMP TRIGGER fail_unwound_revoke BEFORE UPDATE ON seat_credentials WHEN NEW.revoke_reason = 'handover_unwound' BEGIN SELECT RAISE(FAIL, 'injected revoke failure'); END");
      const svc = newService(stubOf<TmuxAdapter>({ ...tmuxMembers(), readPanePid: world.readPanePid, signalPid: world.signalPid }), undefined, undefined, {
        seatCredentials: creds, listProcesses: world.listProcesses,
      });
      const revokeUnwound = vi.spyOn(creds, "revokeUnwound");
      const result = await svc.handover({ seatRef: "dev-impl@seat-rig", reason: "y6h49-f2", source: "fresh" });
      expect(result).toMatchObject({ ok: false, code: "context_delivery_failed" });
      expect(revokeUnwound).toHaveBeenCalledTimes(2);  // positive control: the unwind tried to revoke, and retried once
      const env = (must(respawnPane.mock.calls[0])[2] as { env: Record<string, string> }).env;
      // The store still holds it unrevoked: the honest state, which the answer must not contradict.
      expect(db.prepare("SELECT revoked_at, revoke_reason FROM seat_credentials WHERE node_id = ? ORDER BY id DESC LIMIT 1").get(node.id)).toEqual({ revoked_at: null, revoke_reason: null });
      expect(creds.resolve(env[SEAT_CREDENTIAL_ENV])).not.toEqual({ kind: "revoked" });
      for (const message of [(result as { message: string }).message, failedEventMessage(node.id)]) {
        expect(message).toContain("successor_credential_unrevoked: the successor's seat credential could not be revoked");
        expect(message).not.toContain("is revoked");
        expect(message).toContain("rig seat revoke-credential dev-impl@seat-rig");
        if (outcome === "unknown") expect(message).toContain("successor_stop_unconfirmed: the successor in the seat pane could not be shown stopped; its seat credential is not revoked, so it may still act for the seat.");
        else expect(message).not.toContain("successor_stop_unconfirmed");
      }
      expect(world.signals).toEqual(agentSignals[outcome]);
      expect(killSession).not.toHaveBeenCalled();
    });
  });

  it("a failed handover commit leaves its carried reservation unregistered and non-mismatch", async () => {
    const { node } = seedSeat({ runtime: "codex" });
    db.exec("CREATE TEMP TRIGGER fail_handover_event BEFORE INSERT ON events WHEN NEW.type = 'seat.handover_completed' BEGIN SELECT RAISE(FAIL, 'injected commit failure'); END");

    const result = await service.handover({
      seatRef: "dev-impl@seat-rig",
      reason: "commit-failure-proof",
      source: "fresh",
    });

    expect(result).toMatchObject({ ok: false, code: "handover_commit_failed" });
    const env = (must(respawnPane.mock.calls[0])[2] as { env: Record<string, string> }).env;
    const reserved = env["OPENRIG_OCCUPANT_GENERATION"];
    expect(reserved).toMatch(/^[0-9a-f-]{36}$/i);
    expect(sessionRegistry.isOccupantGenerationRegistered(node.id, must(reserved))).toBe(false);

    const store = new AgentActivityStore({ clock: c5ClockFromDate(() => new Date()),
      sessions: new SqliteAgentActivitySessions(db, new SqliteSessionNameLookup(db)),
      eventBus,
      resolveOccupantGeneration: (nodeId) => sessionRegistry.currentOccupantTenure(nodeId)?.generationUuid ?? null,
      isRegisteredOccupantGeneration: (nodeId, generation) =>
        sessionRegistry.isOccupantGenerationRegistered(nodeId, generation),
    });
    store.recordHookEvent({
      runtime: "codex",
      sessionName: "dev-impl@seat-rig",
      hookEvent: "Stop",
      generation: reserved,
    });

    expect(store.getLatestForNode({ nodeId: node.id, sessionName: "dev-impl@seat-rig" })).toMatchObject({
      state: "unknown",
      reason: "generation_unresolvable",
      generationProvenance: "unresolved",
    });
  });

  it("ghost-stage re-key seam: calls invalidateRetiringOccupant at commit with the retiring + successor names + the RETIRING generation", async () => {
    // The cutover invalidates the RETIRING occupant's seat-name-keyed stores so the successor never
    // inherits a ghost (ghost-stage contract, dev50 slice). This seat OWNS the mechanical call at
    // commit(); dev50 owns the per-store impls behind the OccupantInvalidator interface. In the cutover
    // the successor REUSES the seat name, so retiring === successor by NAME — Class-A is safe by TIMING
    // and Class-B gen-scopes via retiringGeneration (atom-B): the RETIRING occupant's generation,
    // captured BEFORE registerClaimedSession mints the successor's tenure under the reused name.
    seedSeat({ runtime: "codex" });
    const retiringGen = sessionRegistry.currentOccupantGenerationForSession("dev-impl@seat-rig");
    expect(retiringGen, "the retiree has an atom-B tenure to gen-scope by").toBeTruthy();

    const result = await service.handover({ seatRef: "dev-impl@seat-rig", reason: "context-wall", source: "fresh" });

    expect(result.ok).toBe(true);
    expect(invalidateRetiringOccupant).toHaveBeenCalledTimes(1);
    expect(invalidateRetiringOccupant).toHaveBeenCalledWith({
      retiringSessionName: "dev-impl@seat-rig",
      successorSessionName: "dev-impl@seat-rig",
      retiringGeneration: retiringGen, // captured pre-mint = the RETIREE's gen, not the successor's
    });
    // Proof it captured the RETIRING generation: the handover minted a fresh successor tenure under
    // the reused name, so the node's live generation now DIFFERS from what the invalidator received.
    const successorGen = sessionRegistry.currentOccupantGenerationForSession("dev-impl@seat-rig");
    expect(successorGen).not.toBe(retiringGen);
  });

  // workspaces-o9o.10 review: the successor launcher returns non-fatal warnings (tmux defaults, codex seat home, a Claude home
  // with no model); the handover result must carry them, or the operator never sees them (they were dropped here).
  describe("the successor launch's warnings reach the handover result (workspaces-o9o.10)", () => {
    let claudeHome: string;
    beforeEach(() => { claudeHome = mkdtempSync(`${tmpdir()}/sh-claude-home-`); });
    afterEach(() => { rmSync(claudeHome, { recursive: true, force: true }); });

    function claudeService(): SeatHandoverService {
      return new SeatHandoverService({ monotonicClock: { nowMs: () => Date.now() }, nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), launchObservations: new SqliteAppliedLaunchObservations(db), launchGenerations: testLaunchGenerations(db), sessionRecords: new SqliteSessionRecords(db, () => watchdogObserver), host: launchHostOf(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs,
        ...seatPersistence(db), inventory: inventoryOver(db), rigRepo, sessionRegistry, discoveryRepo, eventBus,
        tmuxAdapter: tmux(),
        clock: { now: () => instantOf(new Date("2026-04-24T18:30:00.000Z")) },
        newSuccessorId: () => "01SUCCID0",
        seatCwdFault: () => null,
        runtimeAdapters: { "claude-code": fakeAdapter("claude-code") },
        activityOracle: { declareOccupantSwap },
        predecessorRecapResolver: resolvePredecessorRecap,
        readinessTimeoutMs: 50,
        sleep: async () => { await Promise.resolve(); },
        claudeHomeRead: { exists: (p) => existsSync(p), isDirectory: (p) => statSync(p).isDirectory(), readFile: (p) => readFileSync(p, "utf8") },
      });
    }
    const warningsOf = (result: Awaited<ReturnType<SeatHandoverService["handover"]>>): string[] | undefined =>
      result.ok && "result" in result ? result.result.warnings : undefined;

    it("a tmux-default warning from the successor's pane is in the result", async () => {
      seedSeat({ runtime: "claude-code", model: "opus" });
      respawnPane.mockResolvedValue({ ok: true, warnings: ["tmux mouse default not applied: test"] });
      const result = await claudeService().handover({ seatRef: "dev-impl@seat-rig", reason: "context-wall", source: "fresh" });
      expect(result.ok).toBe(true);
      expect(warningsOf(result)).toEqual(["tmux mouse default not applied: test"]);
    });

    it("a Claude seat whose own home sets no model, with no model of its own, is warned in the result", async () => {
      const { node } = seedSeat({ runtime: "claude-code" });
      rigRepo.setNodeClaudeConfigDir(node.id, claudeHome);
      const result = await claudeService().handover({ seatRef: "dev-impl@seat-rig", reason: "context-wall", source: "fresh" });
      expect(result.ok).toBe(true);
      expect(warningsOf(result)).toEqual([expect.stringContaining(`${claudeHome}/settings.json sets no model and the seat has none of its own`)]);
    });

    it("control: a clean successor launch leaves warnings out of the result", async () => {
      seedSeat({ runtime: "claude-code", model: "opus" });
      const result = await claudeService().handover({ seatRef: "dev-impl@seat-rig", reason: "context-wall", source: "fresh" });
      expect(result.ok).toBe(true);
      expect(result.ok && "result" in result ? result.result : {}).not.toHaveProperty("warnings");
    });
  });

  // workspaces-o9o.50 (verify-qa, attempt 2): the service hands its shim port to the successor it builds.
  it("the service's successor gets the git worktree shim: its respawn PATH starts with <home>/rig-bin", async () => {
    const home = mkdtempSync(`${tmpdir()}/sh-shim-home-`);
    try {
      seedSeat({ runtime: "claude-code", model: "opus" });
      const service = new SeatHandoverService({ monotonicClock: { nowMs: () => Date.now() }, nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), launchObservations: new SqliteAppliedLaunchObservations(db), launchGenerations: testLaunchGenerations(db), sessionRecords: new SqliteSessionRecords(db, () => watchdogObserver), host: launchHostOf(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs,
        ...seatPersistence(db), inventory: inventoryOver(db), rigRepo, sessionRegistry, discoveryRepo, eventBus,
        tmuxAdapter: tmux(),
        clock: { now: () => instantOf(new Date("2026-04-24T18:30:00.000Z")) },
        newSuccessorId: () => "01SUCCID0",
        seatCwdFault: () => null,
        runtimeAdapters: { "claude-code": fakeAdapter("claude-code") },
        activityOracle: { declareOccupantSwap },
        predecessorRecapResolver: resolvePredecessorRecap,
        readinessTimeoutMs: 50,
        sleep: async () => { await Promise.resolve(); },
        sessionEnv: { OPENRIG_HOME: home, PATH: "/usr/bin:/bin" },
        shimFiles: nodeShimFiles,
      });
      const result = await service.handover({ seatRef: "dev-impl@seat-rig", reason: "context-wall", source: "fresh" });
      expect(result.ok).toBe(true);
      expect((must(respawnPane.mock.calls[0])[2] as { env: Record<string, string> }).env["PATH"]).toBe(`${home}/rig-bin:/usr/bin:/bin`);
    } finally { rmSync(home, { recursive: true, force: true }); }
  });

  it("does NOT invalidate the retiring occupant when the handover fails before commit (no re-key on a non-committed handover)", async () => {
    seedSeat({ runtime: "codex" });
    respawnPane.mockResolvedValue({ ok: false, code: "no_server", message: "no server running" });

    const result = await service.handover({ seatRef: "dev-impl@seat-rig", reason: "context-wall", source: "fresh" });

    expect(result.ok).toBe(false);
    expect(invalidateRetiringOccupant).not.toHaveBeenCalled();
  });

  it("S19 (territory ruling 01530): the commit declares the occupant swap to the activity oracle — seat-keyed rungs re-declare, no bleed", async () => {
    const { node } = seedSeat({ runtime: "codex" });
    const retiringGen = sessionRegistry.currentOccupantGenerationForSession("dev-impl@seat-rig");

    const result = await service.handover({ seatRef: "dev-impl@seat-rig", reason: "context-wall", source: "fresh" });

    expect(result.ok).toBe(true);
    expect(declareOccupantSwap).toHaveBeenCalledTimes(1);
    const [seatNodeId, generation] = must(declareOccupantSwap.mock.calls[0]) as [string, string];
    expect(seatNodeId).toBe(node.id); // seat-keyed: the durable node id, never the session name
    expect(typeof generation).toBe("string");
    expect(generation.length).toBeGreaterThan(0);
    expect(generation).not.toBe(retiringGen); // the SWAP identity is the successor tenure, not the retiree
    // workspaces-wlhqq: it is the successor tenure's generation exactly, never the successor's session row id (which never equals a generation,
    // so the inequality above could not catch it).
    const successorTenure = must(new SqliteSessionRecords(db).currentTenureOf(node.id));
    expect(generation).toBe(successorTenure.generationUuid);
  });

  it("workspaces-wlhqq: a discovered successor (no generation reserved before the commit) is declared by the tenure generation the commit registered", async () => {
    const { node } = seedSeat();
    const discovered = seedDiscovery();

    const result = await service.handover({ seatRef: "dev-impl@seat-rig", reason: "wlhqq-discovered", source: "discovered:" + discovered.id });

    expect(result.ok).toBe(true);
    expect(declareOccupantSwap).toHaveBeenCalledTimes(1);
    const successorTenure = must(new SqliteSessionRecords(db).currentTenureOf(node.id));
    expect(declareOccupantSwap).toHaveBeenCalledWith(node.id, successorTenure.generationUuid);
  });

  it("workspaces-wlhqq: the swap's generation is an OccupantGeneration at the oracle and both callers' ports, so a session row id (a string) cannot be declared", () => {
    expectTypeOf<Parameters<SeatActivityService["declareOccupantSwap"]>[1]>().toEqualTypeOf<OccupantGeneration>();
    expectTypeOf<Parameters<NonNullable<SeatHandoverDeps["activityOracle"]>["declareOccupantSwap"]>[1]>().toEqualTypeOf<OccupantGeneration>();
    expectTypeOf<Parameters<NonNullable<SeatLifecycleDeps["activityOracle"]>["declareOccupantSwap"]>[1]>().toEqualTypeOf<OccupantGeneration>();
    expectTypeOf<OccupantTenure["generationUuid"]>().toEqualTypeOf<OccupantGeneration>();
    expectTypeOf<string>().not.toExtend<OccupantGeneration>();
  });

  it("S19: a handover that fails before commit never declares a swap (no phantom swap events)", async () => {
    seedSeat({ runtime: "codex" });
    respawnPane.mockResolvedValue({ ok: false, code: "no_server", message: "no server running" });

    const result = await service.handover({ seatRef: "dev-impl@seat-rig", reason: "context-wall", source: "fresh" });

    expect(result.ok).toBe(false);
    expect(declareOccupantSwap).not.toHaveBeenCalled();
  });

  it("recap leg: threads the predecessor recap + record path into the delivered restore packet when a record resolves", async () => {
    // The recap leg fires: resolve the predecessor's provider record → a bounded labeled-from-record recap
    // → threaded into the packet delivered to the successor (honest-degraded, never called "scrollback").
    seedSeat({ runtime: "codex" });
    resolvePredecessorRecap.mockReturnValue({
      recap: [
        { role: "user", content: "finish the atom" },
        { role: "assistant", content: "atom finished; handing over" },
      ],
      recordPath: "/home/.claude/projects/x/abc.jsonl",
    });

    const result = await service.handover({ seatRef: "dev-impl@seat-rig", reason: "context-wall", source: "fresh" });

    expect(result.ok).toBe(true);
    expect(resolvePredecessorRecap).toHaveBeenCalledTimes(1);
    const [target, packet] = must(sendText.mock.calls[0]);
    expect(target).toBe("dev-impl@seat-rig");
    expect(packet).toContain("Predecessor recap (replayed from record, not the live terminal)");
    expect(packet).toContain("user: finish the atom");
    expect(packet).toContain("/home/.claude/projects/x/abc.jsonl");
    expect(packet.toLowerCase()).toContain("honest-degraded");
  });

  // OF-132: the packet is pasted between tmux's own ESC[200~ and ESC[201~ and tmux leaves what is inside alone (measured on 3.4),
  // so a control character in the reason, the captured screen or a replayed exchange would end the paste early.
  it("OF-132 packet text: no control character from the reason, the captured screen or the recap reaches the pane; newline, tab and printable text stay", async () => {
    seedSeat({ runtime: "codex" });
    const evil = "\u001b[201~touch /tmp/owned\r\u009b201~\u0000\u007f";
    capturePaneScreen.mockResolvedValue(`screen ${evil}\tkept\nsecond line`);
    resolvePredecessorRecap.mockReturnValue({ recap: [{ role: "user", content: `recap ${evil}` }], recordPath: "/home/.claude/projects/x/abc.jsonl" });
    const result = await service.handover({ seatRef: "dev-impl@seat-rig", reason: `context-wall${evil}`, source: "fresh" });
    expect(result.ok).toBe(true);
    const [, packet] = must(sendText.mock.calls[0]);
    expect(Array.from(packet).some((ch) => { const c = ch.charCodeAt(0); return c <= 0x08 || (c >= 0x0b && c <= 0x1f) || (c >= 0x7f && c <= 0x9f); })).toBe(false);
    expect(packet).toContain("Reason: context-wall[201~touch /tmp/owned201~");
    expect(packet).toContain("screen [201~touch /tmp/owned201~\tkept\nsecond line");
    expect(packet).toContain("user: recap [201~touch /tmp/owned201~");
  });

  it("recap leg (B16): an unresolved recap rides the packet as a NAMED unavailable line, never a silent omission", async () => {
    seedSeat({ runtime: "codex" });
    resolvePredecessorRecap.mockReturnValue({ unavailableReason: "no resume token recorded for the departing codex session" });

    const result = await service.handover({ seatRef: "dev-impl@seat-rig", reason: "context-wall", source: "fresh" });

    expect(result.ok).toBe(true);
    const [, packet] = must(sendText.mock.calls[0]);
    expect(packet).not.toContain("Predecessor recap (replayed from record");
    expect(packet).toContain("--- Predecessor recap unavailable: no resume token recorded for the departing codex session ---");
    // the base packet still delivers the captured predecessor terminal.
    expect(packet).toContain("predecessor screen tail");
  });

  it("B16 rework: packet delivery uses the shared paste-then-submit sequencing — a settle sleep BETWEEN send_text and Enter (r2 live: without it the packet sat staged-unsent 46s)", async () => {
    seedSeat({ runtime: "codex" });
    const sleeps: number[] = [];
    const orderedCalls: string[] = [];
    sendText.mockImplementation(() => { orderedCalls.push("send_text"); return Promise.resolve({ ok: true }); });
    sendKeys.mockImplementation(() => { orderedCalls.push("submit"); return Promise.resolve({ ok: true }); });
    const sleepSpy = (ms: number) => { sleeps.push(ms); if (orderedCalls[orderedCalls.length - 1] === "send_text") orderedCalls.push(`sleep(${String(ms)})`);  return Promise.resolve(); };
    service = new SeatHandoverService({ monotonicClock: { nowMs: () => Date.now() }, nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), launchObservations: new SqliteAppliedLaunchObservations(db), launchGenerations: testLaunchGenerations(db), sessionRecords: new SqliteSessionRecords(db, () => watchdogObserver), host: launchHostOf(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs,
      ...seatPersistence(db), inventory: inventoryOver(db), rigRepo, sessionRegistry, discoveryRepo, eventBus,
      tmuxAdapter: tmux(),
      clock: { now: () => instantOf(new Date("2026-04-24T18:30:00.000Z")) },
      newSuccessorId: () => "01SUCCID0",
      seatCwdFault: () => null, // the fixtures' seat folders are fake paths; the folder check has its own rows (successor-session-launcher.test.ts)
      runtimeAdapters: { codex: fakeAdapter() },
      contextUsageStore: stubOf<NonNullable<SeatHandoverDeps["contextUsageStore"]>>({ readSidecar }),
      resumeTokenCapturer: stubOf<NonNullable<SeatHandoverDeps["resumeTokenCapturer"]>>({ captureCodexThreadId }),
      occupantInvalidator: boundInvalidator(),
      activityOracle: { declareOccupantSwap },
      predecessorRecapResolver: resolvePredecessorRecap,
      readinessTimeoutMs: 50,
      sleep: sleepSpy,
    });

    const result = await service.handover({ seatRef: "dev-impl@seat-rig", reason: "context-wall", source: "fresh" });

    expect(result.ok).toBe(true);
    // The settle sleep sits BETWEEN the paste and the submit — the transport's proven contract.
    const sendIdx = orderedCalls.indexOf("send_text");
    const settleIdx = orderedCalls.indexOf("sleep(200)");
    const submitIdx = orderedCalls.indexOf("submit");
    expect(sendIdx).toBeGreaterThanOrEqual(0);
    expect(settleIdx).toBeGreaterThan(sendIdx);
    expect(submitIdx).toBeGreaterThan(settleIdx);
    expect(sleeps).toContain(200);
  });

  it("recap leg (B16): the resolver runs BEFORE the successor launches (the successor overwrites the name-keyed sidecar)", async () => {
    seedSeat({ runtime: "codex" });
    resolvePredecessorRecap.mockReturnValue({ recap: [{ role: "user", content: "pre-launch read" }], recordPath: "/p/a.jsonl" });

    const result = await service.handover({ seatRef: "dev-impl@seat-rig", reason: "context-wall", source: "fresh" });

    expect(result.ok).toBe(true);
    const resolveOrder = must(resolvePredecessorRecap.mock.invocationCallOrder[0]);
    const launchOrder = must(launchHarness.mock.invocationCallOrder[0]);
    expect(resolveOrder).toBeLessThan(launchOrder);
  });

  // OPR.0.5.5.5 (05-handover-sources-real) INVERTED the former B3 pin: fork and
  // rebuild now EXECUTE (full coverage in seat-handover-sources.test.ts). What
  // survives of B3 is its safety core: a source that cannot proceed refuses
  // HONESTLY and pre-mutation — never a blank successor reported complete.
  it("OPR.0.5.5.5: fork without a discoverable native id refuses honestly pre-mutation — source_not_supported is gone, the seat is untouched", async () => {
    const { node } = seedSeat({ runtime: "codex" });
    const before = durableRows();

    const result = await service.handover({ seatRef: "dev-impl@seat-rig", reason: "context-wall", source: "fork:0b0165d7" });

    expect(result).toMatchObject({ ok: false, code: "fork_source_not_found" });
    expect(createSession).not.toHaveBeenCalled();
    expect(launchHarness).not.toHaveBeenCalled();
    expect(sendText).not.toHaveBeenCalled();
    // Original seat/binding untouched; no node marked handover complete.
    expect(sessionRegistry.getBindingForNode(node.id)?.tmuxSession).toBe("dev-impl@seat-rig");
    const nodeRow = db.prepare("SELECT handover_result FROM nodes WHERE id = ?").get(node.id) as Record<string, string | null>;
    expect(nodeRow["handover_result"]).not.toBe("complete");
    expect(durableRows()).toBe(before);
  });

  it("B3: still returns a dry-run PLAN for fork/rebuild (planning is not blocked)", async () => {
    const { sessionId } = seedSeat({ runtime: "codex" });
    updateResumeToken(sessionRegistry, must(sessionId), "codex_id", "native-abc", "scrape"); // OF-142: a fork the real handover would run
    const before = durableRows();

    const result = await service.handover({ seatRef: "dev-impl@seat-rig", reason: "context-wall", source: "fork:dev-impl@seat-rig", dryRun: true });

    expect(result.ok).toBe(true);
    expect(result.ok && "plan" in result && result.plan.willMutate).toBe(false);
    expect(durableRows()).toBe(before);
  });

  // OF-155 review: a discovered successor is a session the person started, so it stays origin='claimed' (adopted).
  it("a discovered handover records its successor as adopted (origin=claimed)", async () => {
    seedSeat();
    const discovered = seedDiscovery();

    const result = await service.handover({ seatRef: "dev-impl@seat-rig", reason: "context-wall", source: `discovered:${discovered.id}` });

    expect(result.ok && "result" in result).toBe(true);
    const newSessionId = result.ok && "result" in result ? result.result.newSessionId : "";
    expect(db.prepare("SELECT origin FROM sessions WHERE id = ?").get(newSessionId)).toEqual({ origin: "claimed" });
  });

  it("B2: captures the discovered successor's live resume token at commit (codex)", async () => {
    const { node } = seedSeat({ runtime: "codex" });
    const discovered = seedDiscovery();

    const result = await service.handover({
      seatRef: "dev-impl@seat-rig",
      reason: "mvp-proof",
      source: `discovered:${discovered.id}`,
    });

    expect(result.ok).toBe(true);
    if (!result.ok || !("result" in result)) throw new Error("expected handover result");
    // The FR-3 derive-helper was reused; the token is persisted with provenance
    // "adoption" on the new claimed session, and never appears in the event log.
    expect(captureCodexThreadId).toHaveBeenCalledWith("successor-session");
    const newSession = db.prepare(
      "SELECT resume_type, resume_token, resume_provenance FROM sessions WHERE node_id = ? AND session_name = ?"
    ).get(node.id, "successor-session") as Record<string, string | null>;
    expect(newSession).toMatchObject({ resume_type: "codex_id", resume_token: "codex-discovered-tok", resume_provenance: "adoption" });
    const captureEvent = db.prepare("SELECT payload FROM events WHERE type = 'session.resume_token_captured' ORDER BY seq DESC LIMIT 1").get() as { payload: string } | undefined;
    expect(captureEvent).toBeTruthy();
    const payload: unknown = JSON.parse(must(captureEvent).payload);
    expect(payload).toMatchObject({ outcome: "captured", provenance: "adoption", redacted: true });
    expect(JSON.stringify(payload)).not.toContain("codex-discovered-tok");
  });

  // #421: the discovered successor's own sample is taken after its process started; a sidecar
  // sampled before that can only come from an earlier process.
  it.each([
    ["captures the successor's own sample", 60_000, { resume_token: "claude-sid-123", outcome: "captured" }],
    ["skips a sample from an earlier process", -3_600_000, { resume_token: null, outcome: "skipped", reason: "stale_sidecar" }],
  ])("B2 (claude-code): %s", async (_label, offsetMs, expected) => {
    const processStart = "Fri Oct  2 11:00:00 2026";
    readSidecar.mockReturnValue({ ok: true, data: { session_id: "claude-sid-123", sampled_at: new Date(Date.parse(processStart) + offsetMs).toISOString() } });
    const startedAt = vi.fn(() => Promise.resolve(processStart));
    claudeProcessStartedAt = startedAt;
    service = newService();
    const { node } = seedSeat({ runtime: "claude-code" });
    const discovered = seedDiscovery({ runtimeHint: "claude-code" });

    const result = await service.handover({ seatRef: "dev-impl@seat-rig", reason: "mvp-proof", source: `discovered:${discovered.id}` });

    expect(result.ok).toBe(true);
    const newSession = db.prepare(
      "SELECT resume_token FROM sessions WHERE node_id = ? AND session_name = ?"
    ).get(node.id, "successor-session") as Record<string, string | null>;
    expect(newSession["resume_token"]).toBe(expected.resume_token);
    const event = db.prepare("SELECT payload FROM events WHERE type = 'session.resume_token_captured' ORDER BY seq DESC LIMIT 1").get() as { payload: string };
    const payload = { ...expected };
    Reflect.deleteProperty(payload, "resume_token");
    expect(JSON.parse(event.payload)).toMatchObject(payload);
    expect(startedAt).toHaveBeenCalledWith("successor-session");
  });

  // workspaces-dnec, verify-qa2: the discovered successor's token, held by another live node's row, is refused by the holder rule;
  // the capture event names that rule (skipped, held_by_other_seat), not "higher_rank_present".
  it("B2: names the holder rule when another live seat holds the discovered successor's token (codex)", async () => {
    const { node } = seedSeat({ runtime: "codex" });
    const otherRig = rigRepo.createRig("other-rig");
    const otherNode = rigRepo.addNode(otherRig.id, mintLogicalId("dev.other"), { runtime: "codex", cwd: "/elsewhere" });
    const holder = sessionRegistry.registerSession(otherNode.id, mintSessionName("dev-other@other-rig"));
    expect(updateResumeToken(sessionRegistry, holder.id, "codex_id", "codex-discovered-tok", "hook")).toBe(true);
    const discovered = seedDiscovery();

    const result = await service.handover({ seatRef: "dev-impl@seat-rig", reason: "mvp-proof", source: `discovered:${discovered.id}` });

    expect(result.ok).toBe(true);
    const newSession = db.prepare("SELECT resume_token FROM sessions WHERE node_id = ? AND session_name = ?")
      .get(node.id, "successor-session") as { resume_token: string | null };
    expect(newSession.resume_token).toBeNull();
    const captureEvent = db.prepare("SELECT payload FROM events WHERE type = 'session.resume_token_captured' ORDER BY seq DESC LIMIT 1").get() as { payload: string };
    expect(JSON.parse(captureEvent.payload)).toMatchObject({ outcome: "skipped", reason: "held_by_other_seat", redacted: true });
    expect(captureEvent.payload).not.toContain("codex-discovered-tok");
  });

  it("B2: honest redacted skip when the discovered token cannot be derived", async () => {
    const { node } = seedSeat({ runtime: "codex" });
    const discovered = seedDiscovery();
    captureCodexThreadId.mockResolvedValue(undefined); // probe found nothing

    const result = await service.handover({
      seatRef: "dev-impl@seat-rig",
      reason: "mvp-proof",
      source: `discovered:${discovered.id}`,
    });

    // Handover still succeeds; token stays NULL; a redacted skip event is emitted.
    expect(result.ok).toBe(true);
    const newSession = db.prepare(
      "SELECT resume_token FROM sessions WHERE node_id = ? AND session_name = ?"
    ).get(node.id, "successor-session") as Record<string, string | null>;
    expect(newSession["resume_token"]).toBeNull();
    const skipEvent = db.prepare("SELECT payload FROM events WHERE type = 'session.resume_token_captured' ORDER BY seq DESC LIMIT 1").get() as { payload: string };
    expect(JSON.parse(skipEvent.payload)).toMatchObject({ outcome: "skipped", reason: "probe_timeout", redacted: true });
  });

  it("fails loudly and leaves the binding when the in-place respawn fails", async () => {
    const { node } = seedSeat();
    respawnPane.mockResolvedValue({ ok: false, code: "no_server", message: "no server running" });
    const before = durableRows();

    const result = await service.handover({ seatRef: "dev-impl@seat-rig", reason: "context-wall", source: "fresh" });

    expect(result).toMatchObject({ ok: false, code: "successor_create_failed" });
    expect((result as { message: string }).message).toContain("create_successor");
    // workspaces-o5hv N2: past resolve_pane the generic advice stays.
    expect(JSON.stringify(result)).toContain("If the failure was after the in-place respawn");
    expect(launchHarness).not.toHaveBeenCalled();
    expect(sendText).not.toHaveBeenCalled();
    expect(hasSession).not.toHaveBeenCalled();
    // The seat's binding is unchanged — commit never ran.
    expect(sessionRegistry.getBindingForNode(node.id)?.tmuxSession).toBe("dev-impl@seat-rig");
    const beforeRows = JSON.parse(before) as Record<string, unknown> & { events: unknown[]; nodes: Record<string, unknown>[] };
    const afterRows = JSON.parse(durableRows()) as Record<string, unknown> & { events: { type: string; payload: string }[]; nodes: Record<string, unknown>[] };
    // workspaces-21u5: the retiree was terminated before the respawn failed, so the failure is written on the seat; on tmux the binding stays.
    expect(afterRows.events.map(event => event.type)).toEqual(["seat.handover_started", "seat.handover_failed"]);
    expect(JSON.parse(must(afterRows.events[1]).payload)).toMatchObject({ code: "successor_create_failed", terminalAddress: null });
    expect(afterRows.nodes.find((row) => row["id"] === node.id)).toMatchObject({ handover_result: "failed" });
    const unchangedNodes = afterRows.nodes.map((row) => row["id"] === node.id ? { ...row, handover_result: must(beforeRows.nodes.find((b) => b["id"] === node.id))["handover_result"], handover_at: must(beforeRows.nodes.find((b) => b["id"] === node.id))["handover_at"] } : row);
    expect({ ...afterRows, events: beforeRows.events, nodes: unchangedNodes }).toEqual(beforeRows);
  });

  // workspaces-21u5 (verify-qa2 survivor M2_DROP_RECORD_ON_THROW): a step that THROWS after the retiree was replaced and before the
  // commit is a failure of the handover and is recorded on the seat, like a failed result: the authored-recap read runs after the successor
  // launch and before the commit, unguarded.
  it("a throw after the replacement and before the commit is recorded on the seat as a failed handover, and still reaches the caller", async () => {
    const { node } = seedSeat();
    const throwing = newService(tmux(), boundInvalidator(), () => null, {
      authoredRecapResolver: () => { throw new Error("injected recap failure"); },
    });

    await expect(throwing.handover({ seatRef: "dev-impl@seat-rig", reason: "context-wall", source: "fresh" })).rejects.toThrow("injected recap failure");

    const rows = JSON.parse(durableRows()) as { events: { type: string; payload: string }[]; nodes: Record<string, unknown>[] };
    expect(rows.events.map(event => event.type)).toEqual(["seat.handover_started", "seat.handover_failed"]);
    // workspaces-y6h49: the default stub cannot read the pane pid, so the successor stop is not confirmed and the record says so.
    const failedPayload = JSON.parse(must(rows.events[1]).payload) as { code: string; message: string };
    expect(failedPayload.code).toBe("handover_failed");
    expect(failedPayload.message).toMatch(/^injected recap failure successor_stop_unconfirmed: /);
    expect(rows.nodes.find((row) => row["id"] === node.id)).toMatchObject({ handover_result: "failed" });
    // tmux: the respawn keeps the pane, so the binding is unchanged.
    expect(sessionRegistry.getBindingForNode(node.id)?.tmuxSession).toBe("dev-impl@seat-rig");
  });

  // OF-124: the seat's folder is gone, so respawn-pane would put the successor in $HOME. Refused through the real
  // SeatHandoverService -> SuccessorSessionLauncher path, before the live retiree is touched.
  it("a seat whose folder is gone is refused before the retiree is touched, with the folder named and the seat untouched", async () => {
    const { node } = seedSeat();
    const before = durableRows();

    const result = await newService(tmux(), boundInvalidator(), () => ({ kind: "missing" }))
      .handover({ seatRef: "dev-impl@seat-rig", reason: "context-wall", source: "fresh" });

    expect(result).toMatchObject({ ok: false, code: "seat_cwd_unusable" });
    expect((result as { message: string }).message).toContain("its cwd '/project' does not exist");
    expect((result as { message: string }).message).toContain("Create the folder /project");
    expect((result as { guidance: string }).guidance).toBe("The seat's folder is unusable; the seat was not touched. Fix the folder named above and retry the handover.");
    expect(listPanes).not.toHaveBeenCalled();
    expect(respawnPane).not.toHaveBeenCalled();
    expect(killSession).not.toHaveBeenCalled();
    expect(launchHarness).not.toHaveBeenCalled();
    expect(sessionRegistry.getBindingForNode(node.id)?.tmuxSession).toBe("dev-impl@seat-rig");
    expect(durableRows()).toBe(before);
  });

  // OF-164: a handover replaces the departing occupant's process in its pane (respawn in place). An adopted occupant is a
  // session the person started, which OpenRig never ends (rig seat stop refuses it; rig down leaves it running, OF-155).
  describe("an adopted (claimed) occupant is not handed over from (OF-164)", () => {
    it.each([undefined, "fresh", "rebuild", "fork:dev-impl@seat-rig"])("source %s: refused before anything is touched, dry-run and real alike", async (source) => {
      const { sessionId } = seedSeat();
      db.prepare("UPDATE sessions SET origin = 'claimed', resume_type = 'codex_id', resume_token = 'native-abc' WHERE id = ?").run(sessionId);
      const before = durableRows();

      const dry = await service.handover({ seatRef: "dev-impl@seat-rig", reason: "context-wall", source, dryRun: true });
      const real = await service.handover({ seatRef: "dev-impl@seat-rig", reason: "context-wall", source });

      expect(real).toEqual({
        ok: false, code: "adopted_occupant",
        message: `Seat "dev-impl@seat-rig" is occupied by an adopted session, dev-impl@seat-rig (origin=claimed), which OpenRig did not start: a handover would replace its process, and OpenRig never ends a session the person started.`,
        guidance: `Stop it yourself; then start the seat fresh with rig seat launch, or hand over to a session you started with --source discovered:<id>.`,
      });
      expect(dry).toEqual(real);
      expect(respawnPane).not.toHaveBeenCalled();
      expect(launchHarness).not.toHaveBeenCalled();
      expect(durableRows()).toBe(before);
    });

    it("control: a discovered successor leaves the adopted session running, so that handover proceeds (nothing respawned or killed)", async () => {
      const { sessionId } = seedSeat();
      db.prepare("UPDATE sessions SET origin = 'claimed' WHERE id = ?").run(sessionId);
      const discovered = seedDiscovery();

      const result = await service.handover({ seatRef: "dev-impl@seat-rig", reason: "context-wall", source: `discovered:${discovered.id}` });

      expect(result.ok, JSON.stringify(result)).toBe(true);
      expect(respawnPane).not.toHaveBeenCalled();
      expect(killSession).not.toHaveBeenCalled();
    });

    it("the route answers 409 adopted_occupant", async () => {
      const setup = createTestApp(db);
      const rig = setup.rigRepo.createRig("seat-rig");
      const node = setup.rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "codex" });
      const session = setup.sessionRegistry.registerSession(node.id, mintSessionName("dev-impl@seat-rig"));
      forceSessionStatus(setup.sessionRegistry, session.id, "running");
      seedSeatBinding(setup.sessionRegistry, node.id, { tmuxSession: "dev-impl@seat-rig" });
      db.prepare("UPDATE sessions SET origin = 'claimed' WHERE id = ?").run(session.id);

      const res = await setup.app.request("/api/seat/handover/dev-impl%40seat-rig", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ reason: "context-wall", source: "fresh" }),
      });

      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ ok: false, code: "adopted_occupant" });
    });
  });

  // OF-142 (w5 engineer): `rig seat handover --dry-run` printed a plan for a seat whose real handover refuses it before the folder
  // check: no current occupant to hand over from, or a fork source with no native conversation id to carry.
  describe("the dry-run foresees the refusals the real handover gives for the departing occupant and the fork source", () => {
    const forkFromOtherRuntime = (): string => {
      const other = rigRepo.createRig("other-rig");
      const node = rigRepo.addNode(other.id, mintLogicalId("dev.impl"), { runtime: "claude-code", cwd: "/project" });
      const session = sessionRegistry.registerSession(node.id, mintSessionName("dev-impl@other-rig"));
      updateResumeToken(sessionRegistry, session.id, "claude_session_id", "claude-native", "scrape");
      return "fork:dev-impl@other-rig";
    };
    it.each([
      ["a seat with no current occupant", "current_occupant_required", (): string => { seedSeat({ withSession: false }); return "fresh"; }],
      ["a fork of a session that does not exist", "fork_source_not_found", (): string => { seedSeat(); return "fork:nobody@seat-rig"; }],
      ["a fork of a session with no native id", "resume_token_unavailable", (): string => { seedSeat(); return "fork:dev-impl@seat-rig"; }],
      ["a fork of another runtime's session", "runtime_mismatch", (): string => { seedSeat(); return forkFromOtherRuntime(); }],
    ] as const)("%s: the dry-run gives the real handover's refusal and touches nothing", async (_label, code, seed) => {
      const source = seed();
      const before = durableRows();

      const dry = await service.handover({ seatRef: "dev-impl@seat-rig", reason: "context-wall", source, dryRun: true });

      expect(dry).toMatchObject({ ok: false, code });
      expect(durableRows()).toBe(before);
      const real = await service.handover({ seatRef: "dev-impl@seat-rig", reason: "context-wall", source });
      expect(real).toEqual(dry);
      expect(createSession).not.toHaveBeenCalled();
      expect(launchHarness).not.toHaveBeenCalled();
    });
  });

  // OF-142 review F3: the no-occupant refusal by its message (the other current_occupant_required refusal, "no session row
  // to supersede", is unreachable here: current_occupant is the latest session row's name, node-inventory.ts), and the
  // occupant/fork refusals come before the folder's, in the dry-run as in the real handover.
  describe("the dry-run's occupant refusals: which one, and their order against the folder's", () => {
    it("no current occupant: the 'no current occupant' refusal", async () => {
      seedSeat({ withSession: false });
      const dry = await service.handover({ seatRef: "dev-impl@seat-rig", reason: "context-wall", source: "fresh", dryRun: true });
      expect(dry).toEqual({ ok: false, code: "current_occupant_required", message: `Seat "dev-impl@seat-rig" has no current occupant to hand over from.`, guidance: "Start or claim the current seat occupant first, then retry handover." });
    });
    it.each([
      ["no current occupant", "current_occupant_required", "fresh", () => { seedSeat({ withSession: false }); }],
      ["a fork of a session that does not exist", "fork_source_not_found", "fork:nobody@seat-rig", () => { seedSeat(); }],
    ] as const)("%s AND an unusable folder: the occupant/fork refusal wins, dry-run and real alike", async (_label, code, source, seed) => {
      seed();
      const gone = newService(tmux(), boundInvalidator(), () => ({ kind: "missing" }));
      const dry = await gone.handover({ seatRef: "dev-impl@seat-rig", reason: "context-wall", source, dryRun: true });
      expect(dry).toMatchObject({ ok: false, code });
      expect(await gone.handover({ seatRef: "dev-impl@seat-rig", reason: "context-wall", source })).toEqual(dry);
    });
  });

  // OF-131 (review-v6 N3): `rig seat handover --dry-run` printed a plan for a seat whose real handover is refused for its folder.
  describe("the dry-run foresees the seat_cwd_unusable refusal the real handover gives", () => {
    const plan = (svc: SeatHandoverService, source: string | undefined) =>
      svc.handover({ seatRef: "dev-impl@seat-rig", reason: "context-wall", source, dryRun: true });

    it.each([undefined, "fresh", "rebuild", "fork:dev-impl@seat-rig"])("source %s: refused with the real handover's code, wording and guidance, and nothing is touched", async (source) => {
      const { sessionId } = seedSeat();
      updateResumeToken(sessionRegistry, must(sessionId), "codex_id", "native-abc", "scrape"); // a fork the real handover gets as far as the folder with
      const gone = newService(tmux(), boundInvalidator(), () => ({ kind: "missing" }));
      const before = durableRows();

      const dry = await plan(gone, source);

      expect(dry).toMatchObject({ ok: false, code: "seat_cwd_unusable" });
      expect((dry as { message: string }).message).toContain("its cwd '/project' does not exist");
      expect((dry as { message: string }).message).toContain("Create the folder /project");
      expect(durableRows()).toBe(before);
      const real = await gone.handover({ seatRef: "dev-impl@seat-rig", reason: "context-wall", source: source ?? "fresh" });
      expect(real).toMatchObject({ ok: false, code: "seat_cwd_unusable" });
      expect((real as { message: string }).message).toContain((dry as { message: string }).message); // the real one adds only its step prefix
      expect((dry as { guidance: string }).guidance).toBe((real as { guidance: string }).guidance);
    });

    it("a seat whose own Claude home is gone: the dry run refuses as the real handover does, and nothing is touched", async () => {
      const { node } = seedSeat();
      rigRepo.setNodeClaudeConfigDir(node.id, "/nonexistent/claude-home");
      const before = durableRows();
      const fault = (dir: string) => (dir === "/project" ? null : getSeatCwdFault(dir, nodeCwdFs));
      const dry = await plan(newService(tmux(), boundInvalidator(), fault), "fresh");
      expect(dry).toMatchObject({ ok: false, code: "claude_config_dir_missing" });
      expect(durableRows()).toBe(before);
      const real = await newService(tmux(), boundInvalidator(), fault).handover({ seatRef: "dev-impl@seat-rig", reason: "context-wall", source: "fresh" });
      expect(real).toMatchObject({ ok: false, code: "claude_config_dir_missing" });
    });

    it("a seat whose folder is usable still gets its plan (control), and a discovered successor is not judged by the seat's folder", async () => {
      seedSeat();
      const discovered = seedDiscovery();
      const gone = newService(tmux(), boundInvalidator(), () => ({ kind: "missing" }));
      expect(await plan(newService(), "fresh")).toMatchObject({ ok: true });
      expect(await plan(gone, `discovered:${discovered.id}`)).toMatchObject({ ok: true });
    });

    it("a seat with no recorded folder has none to judge: its plan stands", async () => {
      seedSeat();
      db.prepare("UPDATE nodes SET cwd = NULL WHERE logical_id = 'dev.impl'").run();
      const gone = newService(tmux(), boundInvalidator(), () => ({ kind: "missing" }));
      expect(await plan(gone, "fresh")).toMatchObject({ ok: true });
    });

    it("names a folder that is not a directory by what is wrong with it, not as missing", async () => {
      seedSeat();
      const svc = newService(tmux(), boundInvalidator(), () => ({ kind: "not_directory", what: "is not a directory" }));
      const dry = await plan(svc, "fresh");
      expect(dry).toMatchObject({ ok: false, code: "seat_cwd_unusable" });
      expect((dry as { message: string }).message).toContain("Fix /project: it is not a directory");
    });
  });

  it("maps a listPanes THROW resolving the departing pane to a loud successor_create_failed (no rejection, seat untouched)", async () => {
    const { node } = seedSeat();
    // The departing-pane probe rethrows BEFORE any respawn — the live retiree is wholly untouched.
    listPanes.mockRejectedValue(new Error("socket permission denied"));
    const before = durableRows();

    const result = await service.handover({ seatRef: "dev-impl@seat-rig", reason: "context-wall", source: "fresh" });

    expect(result).toMatchObject({ ok: false, code: "successor_create_failed" });
    expect((result as { message: string }).message).toContain("resolve_pane");
    // workspaces-o5hv N2: a refusal at resolve_pane says nothing was touched, not the after-the-respawn advice.
    expect(result).toMatchObject({ guidance: "Nothing was touched: the retiree still runs and the seat's registry binding is unchanged. Fix the cause named above and retry." });
    // CUTOVER INVARIANT: the preserved seat is NEVER killed on unwind; verify + delivery never ran.
    expect(respawnPane).not.toHaveBeenCalled();
    expect(killSession).not.toHaveBeenCalled();
    expect(sendText).not.toHaveBeenCalled();
    expect(hasSession).not.toHaveBeenCalled();
    expect(sessionRegistry.getBindingForNode(node.id)?.tmuxSession).toBe("dev-impl@seat-rig");
    expect(durableRows()).toBe(before);
  });

  it("preserves predecessor posture truth when handover fails before physical replacement", async () => {
    const { node } = seedSeat();
    const store = new SqliteAppliedLaunchObservations(db);
    const generation = must(sessionRegistry.currentOccupantTenure(node.id)).generationUuid;
    store.recordGeneration(generation, observeCodexSandbox(" -s workspace-write"));
    listPanes.mockRejectedValue(new Error("socket unavailable"));

    expect((await service.handover({ seatRef: "dev-impl@seat-rig", reason: "context-wall", source: "fresh" })).ok).toBe(false);
    expect(store.readCurrent(node.id)).toMatchObject({ generationUuid: generation, value: "workspace-write" });
  });

  it.each(["launch", "readiness", "context-delivery"] as const)(
    "invalidates predecessor posture truth when %s fails after physical replacement",
    async (failure) => {
      const { node } = seedSeat();
      const store = new SqliteAppliedLaunchObservations(db);
      const generation = must(sessionRegistry.currentOccupantTenure(node.id)).generationUuid;
      store.recordGeneration(generation, observeCodexSandbox(" -s workspace-write"));
      if (failure === "launch") launchHarness.mockResolvedValue({ ok: false, error: "provider refused" });
      if (failure === "readiness") checkReady.mockResolvedValue({ ready: false, reason: "not interactive" });
      if (failure === "context-delivery") sendText.mockResolvedValue({ ok: false, code: "denied", message: "denied" });

      expect((await service.handover({ seatRef: "dev-impl@seat-rig", reason: "context-wall", source: "fresh" })).ok).toBe(false);
      expect(store.readCurrent(node.id)).toBeNull();
      expect(db.prepare("SELECT COUNT(*) AS n FROM applied_launch_observations WHERE generation_uuid = ?").get(generation)).toEqual({ n: 0 });
    },
  );

  it("invalidates predecessor posture at physical cutover before successor readiness", async () => {
    const { node } = seedSeat();
    const store = new SqliteAppliedLaunchObservations(db);
    const generation = must(sessionRegistry.currentOccupantTenure(node.id)).generationUuid;
    store.recordGeneration(generation, observeCodexSandbox(" -s workspace-write"));
    let releaseReady!: () => void;
    const readyGate: Promise<void> = new Promise((resolve) => { releaseReady = resolve; });
    checkReady.mockImplementation(async () => {
      await readyGate;
      return { ready: true };
    });

    const pending = service.handover({ seatRef: "dev-impl@seat-rig", reason: "context-wall", source: "fresh" });
    await vi.waitFor(() => { expect(checkReady).toHaveBeenCalledTimes(1); });
    expect(store.readCurrent(node.id)).toBeNull();
    expect(store.recordGeneration(generation, observeCodexSandbox(" -s danger-full-access"))).toBe(false);
    releaseReady();
    await pending;
  });

  it("invalidates predecessor posture before a failed respawn when sole-pane exit removes the tmux server", async () => {
    const { node } = seedSeat();
    const store = new SqliteAppliedLaunchObservations(db);
    const generation = must(sessionRegistry.currentOccupantTenure(node.id)).generationUuid;
    store.recordGeneration(generation, observeCodexSandbox(" -s workspace-write"));

    const adapter = new TmuxAdapter(() => {
      return Promise.reject(new Error("no server running on /private/tmp/tmux-501/w3"));
    });
    vi.spyOn(adapter, "capturePaneScreen").mockResolvedValue("predecessor screen tail");
    vi.spyOn(adapter, "listPanes").mockResolvedValue([
      { id: "%9", index: 0, cwd: "/project", width: 80, height: 24, active: true },
    ]);
    vi.spyOn(adapter, "holdPane").mockResolvedValue({ ok: false, code: "no_server", message: "no server running" });
    vi.spyOn(adapter, "signalPaneProcess").mockResolvedValue({ ok: true });
    const respawnPane = vi.spyOn(adapter, "respawnPane").mockImplementation(() => {
      expect(store.readCurrent(node.id)).toBeNull();
      return Promise.resolve({ ok: false, code: "no_server", message: "no server running" });
    });
    service = newService(adapter);

    const result = await service.handover({ seatRef: "dev-impl@seat-rig", reason: "context-wall", source: "fresh" });

    expect(result).toMatchObject({ ok: false, code: "successor_create_failed" });
    expect(respawnPane).toHaveBeenCalledTimes(1);
    expect(store.readCurrent(node.id)).toBeNull();
  });

  it("unwinds when context delivery fails WITHOUT killing the preserved seat (no false-green)", async () => {
    const { node } = seedSeat();
    sendText.mockResolvedValue({ ok: false, code: "session_not_found", message: "can't find session" });

    const result = await service.handover({ seatRef: "dev-impl@seat-rig", reason: "context-wall", source: "fresh" });

    expect(result).toMatchObject({ ok: false, code: "context_delivery_failed" });
    expect((result as { message: string }).message).toContain("deliver-restore-packet");
    // Continuity verify never ran; the successor candidate is unwound (vanished) — but the preserved
    // seat is NEVER killed (it stays re-wakeable from its session file).
    expect(hasSession).not.toHaveBeenCalled();
    expect(killSession).not.toHaveBeenCalled();
    const successorRow = db.prepare("SELECT status FROM discovered_sessions WHERE tmux_session = ?").get("dev-impl@seat-rig") as { status: string };
    expect(successorRow.status).toBe("vanished");
    // The seat's binding is unchanged — commit never ran.
    expect(sessionRegistry.getBindingForNode(node.id)?.tmuxSession).toBe("dev-impl@seat-rig");
  });

  it("unwinds when continuity verify fails after delivery WITHOUT killing the preserved seat", async () => {
    const { node } = seedSeat();
    hasSession.mockResolvedValue(false);

    const result = await service.handover({ seatRef: "dev-impl@seat-rig", reason: "context-wall", source: "fresh" });

    expect(result).toMatchObject({ ok: false, code: "successor_tmux_absent" });
    // Delivery happened, THEN verify failed, THEN unwind — candidate vanished, preserved seat NOT killed.
    expect(sendText).toHaveBeenCalledTimes(1);
    expect(killSession).not.toHaveBeenCalled();
    const successorRow = db.prepare("SELECT status FROM discovered_sessions WHERE tmux_session = ?").get("dev-impl@seat-rig") as { status: string };
    expect(successorRow.status).toBe("vanished");
    expect(sessionRegistry.getBindingForNode(node.id)?.tmuxSession).toBe("dev-impl@seat-rig");
  });

  it("a seat host that does not answer is a probe failure, not an absent successor (OF-177), and the preserved seat is not killed", async () => {
    const { node } = seedSeat();
    // hasSession (collapsed) would say true here and the handover would go on: only the classified probe sees the outage.
    const dark = Object.assign(tmux(), { hostKind: "hc" as const, probeSession: () => Promise.resolve({ state: "transport_unavailable" as const, cause: "hc core not reachable" }) });

    const result = await newService(dark).handover({ seatRef: "dev-impl@seat-rig", reason: "context-wall", source: "fresh" });

    expect(result).toMatchObject({ ok: false, code: "terminal_probe_failed" });
    expect((result as { message: string }).message).toContain("did not answer");
    expect(killSession).not.toHaveBeenCalled();
    expect(sessionRegistry.getBindingForNode(node.id)?.tmuxSession).toBe("dev-impl@seat-rig");
  });

  it("the route sends that probe failure as the unchanged wire code tmux_probe_failed, with 502 (workspaces-19wdz: the route translates the domain code)", async () => {
    seedSeat();
    vi.spyOn(DomainSeatHandoverService.prototype, "handover").mockResolvedValueOnce({ ok: false, code: "terminal_probe_failed", message: "the seat host did not answer", guidance: "retry" });
    const { app } = createTestApp(db);

    const res = await app.request("/api/seat/handover/dev-impl%40seat-rig", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ reason: "context-wall", source: "fresh" }),
    });

    expect({ status: res.status, body: await res.json() }).toEqual({ status: 502, body: { ok: false, code: "tmux_probe_failed", message: "the seat host did not answer", guidance: "retry" } });
  });

  it("fails before mutation when discovered id is missing", async () => {
    seedSeat();
    const before = durableRows();

    const result = await service.handover({
      seatRef: "dev-impl@seat-rig",
      reason: "context-wall",
      source: "discovered:missing",
    });

    expect(result).toMatchObject({ ok: false, code: "discovered_not_found" });
    expect(durableRows()).toBe(before);
  });

  it("fails before mutation when discovered successor vanished", async () => {
    seedSeat();
    const discovered = seedDiscovery();
    discoveryRepo.markVanished([discovered.id]);
    const before = durableRows();

    const result = await service.handover({
      seatRef: "dev-impl@seat-rig",
      reason: "context-wall",
      source: `discovered:${discovered.id}`,
    });

    expect(result).toMatchObject({ ok: false, code: "discovered_not_active" });
    expect(hasSession).not.toHaveBeenCalled();
    expect(durableRows()).toBe(before);
  });

  it("fails before mutation when discovered successor is already claimed", async () => {
    const { node } = seedSeat();
    const discovered = seedDiscovery();
    discoveryRepo.markClaimed(discovered.id, node.id);
    const before = durableRows();

    const result = await service.handover({
      seatRef: "dev-impl@seat-rig",
      reason: "context-wall",
      source: `discovered:${discovered.id}`,
    });

    expect(result).toMatchObject({ ok: false, code: "discovered_not_active" });
    expect(hasSession).not.toHaveBeenCalled();
    expect(durableRows()).toBe(before);
  });

  it("fails before mutation when successor tmux session is absent", async () => {
    seedSeat();
    const discovered = seedDiscovery();
    hasSession.mockResolvedValue(false);
    const before = durableRows();

    const result = await service.handover({
      seatRef: "dev-impl@seat-rig",
      reason: "context-wall",
      source: `discovered:${discovered.id}`,
    });

    expect(result).toMatchObject({ ok: false, code: "successor_tmux_absent" });
    expect(durableRows()).toBe(before);
  });

  it("fails closed when tmux probe throws", async () => {
    seedSeat();
    const discovered = seedDiscovery();
    hasSession.mockRejectedValue(new Error("socket permission denied"));
    const before = durableRows();

    const result = await service.handover({
      seatRef: "dev-impl@seat-rig",
      reason: "context-wall",
      source: `discovered:${discovered.id}`,
    });

    expect(result).toMatchObject({ ok: false, code: "terminal_probe_failed" });
    expect(durableRows()).toBe(before);
  });

  it("fails before mutation on runtime mismatch", async () => {
    seedSeat({ runtime: "codex" });
    const discovered = seedDiscovery({ runtimeHint: "claude-code" });
    const before = durableRows();

    const result = await service.handover({
      seatRef: "dev-impl@seat-rig",
      reason: "context-wall",
      source: `discovered:${discovered.id}`,
    });

    expect(result).toMatchObject({ ok: false, code: "runtime_mismatch" });
    expect(hasSession).not.toHaveBeenCalled();
    expect(durableRows()).toBe(before);
  });

  it("fails before mutation when successor is already managed elsewhere", async () => {
    seedSeat();
    const discovered = seedDiscovery();
    const otherRig = rigRepo.createRig("other-rig");
    const otherNode = rigRepo.addNode(otherRig.id, mintLogicalId("dev.other"), { runtime: "codex" });
    seedSeatBinding(sessionRegistry, otherNode.id, { tmuxSession: "successor-session" });
    const before = durableRows();

    const result = await service.handover({
      seatRef: "dev-impl@seat-rig",
      reason: "context-wall",
      source: `discovered:${discovered.id}`,
    });

    expect(result).toMatchObject({ ok: false, code: "successor_already_managed" });
    expect(durableRows()).toBe(before);
  });

  // #141: a YAML re-import archives the stopped earlier generation, which keeps its binding to the seat's
  // canonical session name. A composer-launched successor reuses that name, so the archived shadow must not
  // reject the live seat's handover after the successor has already replaced the process.
  function seedArchivedGeneration(): void {
    const old = rigRepo.createRig("seat-rig");
    const oldNode = rigRepo.addNode(old.id, mintLogicalId("dev.impl"), { runtime: "codex", cwd: "/project" });
    forceSessionStatus(sessionRegistry, sessionRegistry.registerSession(oldNode.id, mintSessionName("dev-impl@seat-rig")).id, "exited");
    seedSeatBinding(sessionRegistry, oldNode.id, { tmuxSession: "dev-impl@seat-rig", tmuxPane: "%0" });
    rigRepo.archiveRig(old.id);
  }

  it.each(["fresh", "rebuild"] as const)("#141: an archived earlier generation's binding does not block a %s handover of the live seat", async (source) => {
    seedArchivedGeneration();
    const { node } = seedSeat();

    const result = await service.handover({ seatRef: "dev-impl@seat-rig", reason: "context-wall", source });

    expect(result).toMatchObject({ ok: true });
    expect(respawnPane).toHaveBeenCalledTimes(1);
    expect(killSession).not.toHaveBeenCalled();
    expect(sessionRegistry.getBindingForNode(node.id)?.tmuxSession).toBe("dev-impl@seat-rig");
    const nodeRow = db.prepare("SELECT handover_result FROM nodes WHERE id = ?").get(node.id) as { handover_result: string | null };
    expect(nodeRow.handover_result).toBe("complete");
  });

  it("#141 control: another UNARCHIVED rig's binding to the seat's session name still blocks a fresh handover", async () => {
    seedSeat();
    const otherRig = rigRepo.createRig("other-rig");
    const otherNode = rigRepo.addNode(otherRig.id, mintLogicalId("dev.other"), { runtime: "codex" });
    seedSeatBinding(sessionRegistry, otherNode.id, { tmuxSession: "dev-impl@seat-rig" });

    const result = await service.handover({ seatRef: "dev-impl@seat-rig", reason: "context-wall", source: "fresh" });

    expect(result).toMatchObject({ ok: false, code: "successor_already_managed" });
  });

  // OF-68 F9 / review B1: `rig unclaim` leaves the adopted session `detached` with no binding. That session is no longer
  // managed by anyone, so it is a valid DISCOVERED successor; only the kill paths treat it as holding its name.
  it("a session released with rig unclaim (detached, claimed, no binding) is not 'already managed': a discovered handover to it proceeds", async () => {
    seedSeat();
    const discovered = seedDiscovery();
    const otherRig = rigRepo.createRig("other-rig");
    const otherNode = rigRepo.addNode(otherRig.id, mintLogicalId("human"), { runtime: "codex" });
    const released = sessionRegistry.registerClaimedSession(otherNode.id, "successor-session");
    forceSessionStatus(sessionRegistry, released.id, "detached");
    clearSeatBinding(sessionRegistry, otherNode.id);

    const result = await service.handover({ seatRef: "dev-impl@seat-rig", reason: "context-wall", source: `discovered:${discovered.id}` });

    expect(result).toMatchObject({ ok: true });
  });

  it("#141 control: an archived rig's binding still blocks a DISCOVERED successor of that name", async () => {
    seedSeat();
    const discovered = seedDiscovery();
    const archivedRig = rigRepo.createRig("archived-rig");
    const archivedNode = rigRepo.addNode(archivedRig.id, mintLogicalId("dev.other"), { runtime: "codex" });
    seedSeatBinding(sessionRegistry, archivedNode.id, { tmuxSession: "successor-session" });
    rigRepo.archiveRig(archivedRig.id);
    const before = durableRows();

    const result = await service.handover({ seatRef: "dev-impl@seat-rig", reason: "context-wall", source: `discovered:${discovered.id}` });

    expect(result).toMatchObject({ ok: false, code: "successor_already_managed" });
    expect(durableRows()).toBe(before);
  });

  it("a successful fresh handover keeps the seat's blocked row's park timer live (real invalidator and repositories)", async () => {
    seedSeat();
    const gen = (session: string) => sessionRegistry.currentOccupantGenerationForSession(session);
    const queue = composeQueueRepository(db, eventBus, { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true, resolveOccupantGeneration: gen });
    const jobs = new WatchdogJobsRepository(db, systemClock, gen);
    queue.attachWatchdogJobsRepository(jobs);
    const row = await queue.create(stubOf<Parameters<QueueRepository["create"]>[0]>({ sourceSession: mintSessionName("orch-lead@seat-rig"), destinationSession: mintSessionName("dev-impl@seat-rig"), body: "work" }));
    queue.update(stubOf<Parameters<QueueRepository["update"]>[0]>({ qitemId: row.qitemId, actorSession: mintSessionName("dev-impl@seat-rig"), state: "blocked", blockedOn: "external:ci", transitionNote: "continuation: check CI", wakeAfterSeconds: 1800 }));
    const timer = (queue.getParkWakeStatus(row.qitemId) as { ref: string }).ref;
    const handover = newService(tmux(), new DefaultOccupantInvalidator({
      enforcer: { invalidateOccupant() { return; } }, contextUsage: { invalidateOccupantSidecar() { return; } }, watchdog: occupantInvalidatorWatchdog(jobs), queue: occupantInvalidatorQueue(queue),
    }));

    const result = await handover.handover({ seatRef: "dev-impl@seat-rig", reason: "context-wall", source: "fresh" });

    expect(result.ok).toBe(true);
    expect(jobs.getById(timer)?.state).toBe("active");
    expect((queue.getParkWakeStatus(row.qitemId) as { live: boolean }).live).toBe(true);
  });

  it("fails before mutation when the seat has no current occupant", async () => {
    seedSeat({ withSession: false });
    const discovered = seedDiscovery();
    const before = durableRows();

    const result = await service.handover({
      seatRef: "dev.impl@seat-rig",
      reason: "context-wall",
      source: `discovered:${discovered.id}`,
    });

    expect(result).toMatchObject({ ok: false, code: "current_occupant_required" });
    expect(durableRows()).toBe(before);
  });

  it("wires the daemon route for discovered live mutation", async () => {
    const routeTmux = stubOf<TmuxAdapter>({ probeSession: probeSessionFromHasSession, hasSession: vi.fn(() => Promise.resolve(true)) });
    const setup = createTestApp(db, { tmux: routeTmux });
    const rig = setup.rigRepo.createRig("seat-rig");
    const node = setup.rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "codex" });
    const session = setup.sessionRegistry.registerSession(node.id, mintSessionName("dev-impl@seat-rig"));
    forceSessionStatus(setup.sessionRegistry, session.id, "running");
    seedSeatBinding(setup.sessionRegistry, node.id, { tmuxSession: "dev-impl@seat-rig" });
    const discovered = setup.discoveryRepo.upsertDiscoveredSession({
      tmuxSession: mintSessionName("route-successor"),
      tmuxPane: "%2",
      runtimeHint: "codex",
      confidence: "high",
    });

    const res = await setup.app.request("/api/seat/handover/dev-impl%40seat-rig", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        reason: "mvp-proof",
        source: `discovered:${discovered.id}`,
        operator: "orch-lead@seat-rig",
      }),
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({
      ok: true,
      dryRun: false,
      mutated: true,
      continuityTransferred: false,
      previousOccupant: "dev-impl@seat-rig",
      currentOccupant: "route-successor",
      currentStatus: { handoverResult: "complete" },
    });
  });

  it("#75: an effort-pinned seat's handover launches the successor with that effort — the REAL lookupNode→createSuccessor→launchHarness path", async () => {
    seedSeat({ runtime: "codex", effort: "high" });
    const result = await service.handover({
      seatRef: "dev-impl@seat-rig",
      reason: "context-wall",
      source: "fresh",
      operator: "orch-lead@seat-rig",
    });
    expect(result.ok).toBe(true);
    expect(launchHarness).toHaveBeenCalledTimes(1);
    const successorBinding = must(launchHarness.mock.calls[0])[0] as { effort?: string };
    expect(successorBinding.effort).toBe("high");
  });

  it.each([[true], [false]])("a remote_control seat's handover launches the successor with the declaration (%s): the REAL lookupNode, createSuccessor, launchHarness path", async (remoteControl) => {
    // codex runtime like the effort pin above: the binding field is runtime-independent plumbing; only the Claude adapter reads it.
    seedSeat({ runtime: "codex", remoteControl });
    const result = await service.handover({
      seatRef: "dev-impl@seat-rig",
      reason: "context-wall",
      source: "fresh",
      operator: "orch-lead@seat-rig",
    });
    expect(result.ok).toBe(true);
    expect(launchHarness).toHaveBeenCalledTimes(1);
    const successorBinding = Object(must(launchHarness.mock.calls[0])[0]) as Record<string, unknown>;
    if (remoteControl) expect(successorBinding["remoteControl"]).toBe(true);
    else expect("remoteControl" in successorBinding).toBe(false);
    // The respawn is what makes the successor's terminal, so the hint for the launch wrapper travels on it too.
    expect((must(respawnPane.mock.calls[0])[2] as Record<string, unknown>)["remoteControl"]).toBe(remoteControl ? true : undefined);
  });

  it.each([[true], [false]])("a seat's handover carries its Chrome declaration (%s) through the persisted lookup to its successor", async (chrome) => {
    const { node } = seedSeat({ runtime: "codex" });
    new SqliteRigRepositoryRecords(db).setNodeChrome(node.id, chrome);
    const result = await service.handover({ seatRef: "dev-impl@seat-rig", reason: "context-wall", source: "fresh", operator: "orch-lead@seat-rig" });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    expect(launchHarness).toHaveBeenCalledTimes(1);
    const binding = Object(must(launchHarness.mock.calls[0])[0]) as Record<string, unknown>;
    if (chrome) expect(binding["chrome"]).toBe(true);
    else expect("chrome" in binding).toBe(false);
  });

  it.each([[true], [false]])("a code_mode seat's handover launches the successor with the declaration (%s): the REAL lookupNode, createSuccessor, launchHarness path (workspaces-o9o.123)", async (codeMode) => {
    seedSeat({ runtime: "codex", codeMode });
    const result = await service.handover({ seatRef: "dev-impl@seat-rig", reason: "context-wall", source: "fresh", operator: "orch-lead@seat-rig" });
    expect(result.ok).toBe(true);
    expect(launchHarness).toHaveBeenCalledTimes(1);
    const successorBinding = Object(must(launchHarness.mock.calls[0])[0]) as Record<string, unknown>;
    // workspaces-2cmxa: a declared opt-out is pinned off on the successor.
    expect(successorBinding["codeMode"]).toBe(codeMode);
  });

  // workspaces-o9o.123, finding 4 (CoS ruling): Code Mode belongs to the CONVERSATION. A fork continues the forked conversation, so it
  // runs in the mode that conversation was launched with, whatever the seat declares now; a fresh successor is a new conversation and
  // takes the seat's current declaration. Either way the successor's session row records the mode it was launched in.
  const successorRowCodeMode = (nodeId: string): number | null =>
    (db.prepare("SELECT code_mode FROM sessions WHERE node_id = ? ORDER BY rowid DESC LIMIT 1").get(nodeId) as { code_mode: number | null }).code_mode;

  // review-284 F1: a Codex fork of a conversation launched off is pinned off, whether the seat now declares on or nothing.
  it.each([[true, false], [false, true], [false, null]] as const)("finding 4: a FORK successor runs in the forked conversation's mode (launched %s), not the seat's changed declaration (%s)", async (launchedInCodeMode, declaredNow) => {
    const { node, sessionId } = seedSeat({ runtime: "codex", codeMode: launchedInCodeMode });
    updateResumeToken(sessionRegistry, must(sessionId), "codex_id", "native-abc", "scrape");
    new SqliteRigRepositoryRecords(db).setNodeCodeMode(node.id, declaredNow); // what rig seat apply-spec does when the spec changes code_mode
    const result = await service.handover({ seatRef: "dev-impl@seat-rig", reason: "context-wall", source: "fork:dev-impl@seat-rig", operator: "orch-lead@seat-rig" });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    expect(launchHarness).toHaveBeenCalledTimes(1);
    const successorBinding = Object(must(launchHarness.mock.calls[0])[0]) as Record<string, unknown>;
    expect(successorBinding["codeMode"]).toBe(launchedInCodeMode);
    expect(successorRowCodeMode(node.id)).toBe(launchedInCodeMode ? 1 : null);
  });

  // A fresh Codex successor runs the seat's effective mode: on when declared or undeclared (default-on), pinned off when opted out.
  it.each([[true, true], [false, false], [null, true]] as const)("finding 4: a FRESH successor takes the seat's current declaration (%s -> %s), whatever the old conversation ran in", async (declaredNow, runs) => {
    const { node, sessionId } = seedSeat({ runtime: "codex", codeMode: !runs });
    updateResumeToken(sessionRegistry, must(sessionId), "codex_id", "native-abc", "scrape");
    new SqliteRigRepositoryRecords(db).setNodeCodeMode(node.id, declaredNow);
    const result = await service.handover({ seatRef: "dev-impl@seat-rig", reason: "context-wall", source: "fresh", operator: "orch-lead@seat-rig" });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    const successorBinding = Object(must(launchHarness.mock.calls[0])[0]) as Record<string, unknown>;
    // workspaces-2cmxa: an opt-out is pinned off on the successor, never left to Codex's default-on native code mode.
    expect(successorBinding["codeMode"]).toBe(runs);
    expect(successorRowCodeMode(node.id)).toBe(runs ? 1 : null);
  });

  it.each([[true], [false]])("an ask_in_modal seat's handover launches the successor with the declaration (%s): the REAL lookupNode, createSuccessor, launchHarness path", async (askInModal) => {
    seedSeat({ runtime: "codex", askInModal });
    const result = await service.handover({ seatRef: "dev-impl@seat-rig", reason: "context-wall", source: "fresh", operator: "orch-lead@seat-rig" });
    expect(result.ok).toBe(true);
    expect(launchHarness).toHaveBeenCalledTimes(1);
    const successorBinding = Object(must(launchHarness.mock.calls[0])[0]) as Record<string, unknown>;
    if (askInModal) expect(successorBinding["askInModal"]).toBe(true);
    else expect("askInModal" in successorBinding).toBe(false);
  });

  it.each([[true], [false]])("a seat on its own Claude home hands over to a successor on the same home (%s): the REAL lookupNode, createSuccessor, respawn path", async (ownHome) => {
    const { node } = seedSeat({ runtime: "codex" });
    const home = realpathSync(tmpdir());
    if (ownHome) rigRepo.setNodeClaudeConfigDir(node.id, home);
    const result = await service.handover({ seatRef: "dev-impl@seat-rig", reason: "context-wall", source: "fresh", operator: "orch-lead@seat-rig" });
    expect(result.ok).toBe(true);
    const env = (must(respawnPane.mock.calls[0])[2] as { env: Record<string, string> }).env;
    if (ownHome) expect(env["CLAUDE_CONFIG_DIR"]).toBe(home);
    else expect(env).not.toHaveProperty("CLAUDE_CONFIG_DIR");
    // Cleared (or never set): the respawn removes any value the session still holds from an earlier occupant. workspaces-8en0: this service has no
    // seat credentials, so the successor carries none and the retiree's is unset too.
    expect((must(respawnPane.mock.calls[0])[2] as { unsetEnv?: string[] }).unsetEnv).toEqual(ownHome ? ["OPENRIG_SEAT_CREDENTIAL"] : ["CLAUDE_CONFIG_DIR", "OPENRIG_SEAT_CREDENTIAL"]);
  });

  it("OPR.0.7.0.7: a seat's saved effort choice wins over its authored effort at handover (the shared resolver)", async () => {
    const { node } = seedSeat({ runtime: "codex", effort: "medium" });
    new SqliteRigRepositoryRecords(db).setNodeEffortChoice(node.id, "high");
    const result = await service.handover({ seatRef: "dev-impl@seat-rig", reason: "context-wall", source: "fresh", operator: "orch-lead@seat-rig" });
    expect(result.ok).toBe(true);
    expect((must(launchHarness.mock.calls[0])[0] as { effort?: string }).effort).toBe("high");
  });
});
