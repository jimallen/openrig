import { instantOf } from "../src/domain/time-values.js";
import { nodeCodexSeatHomeFs } from "../src/adapters/node-codex-seat-home-fs.js";
import { submitThrough } from "./helpers/sender-alias.js";
import { SqliteAppliedLaunchObservations } from "../src/adapters/sqlite-applied-launch-observations.js";
import { SqliteNativePermissionRecords } from "../src/adapters/sqlite-native-permission-records.js";
import { NativePermissionStore } from "../src/domain/native-permission-store.js";
import { seatPersistence } from "./helpers/seat-persistence.js";
import { TMP_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteDiscoveryRepository } from "../src/adapters/sqlite-discovery-repository.js";
import type { DiscoveryRepository } from "../src/domain/discovery-repository.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SeatHandoverService } from "./helpers/seat-services.js";
import { SEAT_HANDOVER_SOURCE_CAPABILITIES } from "../src/domain/seat-handover-planner.js";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import { stubOf } from "./helpers/tmux-stub.js";
import type { RuntimeAdapter } from "../src/domain/runtime-adapter.js";
import { observeCodexSandbox } from "../src/domain/permission-drift.js";
import { buildRebuildPrimingChain } from "../src/domain/rebuild-priming-chain.js";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { probeSessionFromHasSession } from "./helpers/probe-from-has-session.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { forceStartupStatus } from "./helpers/force-startup-status.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { launchHostOf } from "./helpers/host-environment.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { testLaunchGenerations } from "./helpers/launch-generations.js";
import { updateResumeToken } from "./helpers/update-resume-token.js";
import { createNodeRestorePendingMarkerSource, createNodeSeatRecapShelf } from "../src/adapters/node-seat-recap-shelf.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { must } from "./helpers/must.js";
const nodePorts = { shelf: createNodeSeatRecapShelf(), markers: createNodeRestorePendingMarkerSource() };

// OPR.0.5.5.5 (05-handover-sources-real) — fork/rebuild handover sources EXECUTE
// the plan they print. The v0 B3 refusal (`source_not_supported`) is replaced by
// real execution: fork carries incumbent context through the native-fork launch
// seam (launchHarness forkSource), rebuild primes a fresh successor from the
// seat's durable artifact chain and records exactly what it found. Every pin
// here runs the REAL service path over a real DB — fakes only at tmux/adapter.
describe("SeatHandoverService source execution (OPR.0.5.5.5)", () => {
  let db: Database.Database;
  let rigRepo: RigRepository;
  let sessionRegistry: SessionRegistry;
  let discoveryRepo: DiscoveryRepository;
  let eventBus: EventBus;
  type HandoverDeps = ConstructorParameters<typeof SeatHandoverService>[0];
  let hasSession: ReturnType<typeof vi.fn<TmuxAdapter["hasSession"]>>;
  let createSession: ReturnType<typeof vi.fn<TmuxAdapter["createSession"]>>;
  let listPanes: ReturnType<typeof vi.fn<TmuxAdapter["listPanes"]>>;
  let killSession: ReturnType<typeof vi.fn<TmuxAdapter["killSession"]>>;
  let respawnPane: ReturnType<typeof vi.fn<TmuxAdapter["respawnPane"]>>;
  let holdPane: ReturnType<typeof vi.fn<TmuxAdapter["holdPane"]>>;
  let signalPaneProcess: ReturnType<typeof vi.fn<TmuxAdapter["signalPaneProcess"]>>;
  let isPaneDead: ReturnType<typeof vi.fn<TmuxAdapter["isPaneDead"]>>;
  let sendText: ReturnType<typeof vi.fn<TmuxAdapter["sendText"]>>;
  let sendKeys: ReturnType<typeof vi.fn<TmuxAdapter["sendKeys"]>>;
  let capturePaneScreen: ReturnType<typeof vi.fn<TmuxAdapter["capturePaneScreen"]>>;
  let launchHarness: ReturnType<typeof vi.fn<RuntimeAdapter["launchHarness"]>>;
  let checkReady: ReturnType<typeof vi.fn<RuntimeAdapter["checkReady"]>>;
  let readSidecar: ReturnType<typeof vi.fn<NonNullable<HandoverDeps["contextUsageStore"]>["readSidecar"]>>;
  let captureCodexThreadId: ReturnType<typeof vi.fn<NonNullable<HandoverDeps["resumeTokenCapturer"]>["captureCodexThreadId"]>>;
  let getDefaultShell: ReturnType<typeof vi.fn<TmuxAdapter["getDefaultShell"]>>;
  let getPaneCommand: ReturnType<typeof vi.fn<TmuxAdapter["getPaneCommand"]>>;
  let rebuildChain: ReturnType<typeof vi.fn<NonNullable<HandoverDeps["rebuildPrimingResolver"]>>>;
  let artifactExists: ReturnType<typeof vi.fn<NonNullable<HandoverDeps["rebuildArtifactExists"]>>>;
  let service: SeatHandoverService;

  beforeEach(() => {
    db = createFullTestDb();
    rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
    discoveryRepo = new SqliteDiscoveryRepository(db);
    eventBus = new EventBus(new SqliteRigEventLog(db));
    hasSession = vi.fn<TmuxAdapter["hasSession"]>(() => Promise.resolve(true));
    createSession = vi.fn<TmuxAdapter["createSession"]>(() => Promise.resolve({ ok: true }));
    listPanes = vi.fn<TmuxAdapter["listPanes"]>(() => Promise.resolve([{ id: "%9", index: 0, cwd: "/project", width: 80, height: 24, active: true }]));
    killSession = vi.fn<TmuxAdapter["killSession"]>(() => Promise.resolve({ ok: true }));
    respawnPane = vi.fn<TmuxAdapter["respawnPane"]>(() => Promise.resolve({ ok: true }));
    holdPane = vi.fn<TmuxAdapter["holdPane"]>(() => Promise.resolve({ ok: true }));
    signalPaneProcess = vi.fn<TmuxAdapter["signalPaneProcess"]>(() => Promise.resolve({ ok: true }));
    isPaneDead = vi.fn<TmuxAdapter["isPaneDead"]>(() => Promise.resolve(true));
    sendText = vi.fn<TmuxAdapter["sendText"]>(() => Promise.resolve({ ok: true }));
    sendKeys = vi.fn<TmuxAdapter["sendKeys"]>(() => Promise.resolve({ ok: true }));
    capturePaneScreen = vi.fn<TmuxAdapter["capturePaneScreen"]>(() => Promise.resolve("predecessor screen tail"));
    launchHarness = vi.fn<RuntimeAdapter["launchHarness"]>(() => Promise.resolve().then(() => ({
      ok: true,
      resumeToken: "post-launch-tok",
      resumeType: "codex_id",
      appliedLaunch: observeCodexSandbox(" -s workspace-write"),
    })));
    checkReady = vi.fn<RuntimeAdapter["checkReady"]>(() => Promise.resolve({ ready: true }));
    readSidecar = vi.fn<NonNullable<HandoverDeps["contextUsageStore"]>["readSidecar"]>(() => ({ ok: true, data: { session_id: "claude-sid-123" } }));
    captureCodexThreadId = vi.fn<NonNullable<HandoverDeps["resumeTokenCapturer"]>["captureCodexThreadId"]>(() => Promise.resolve("codex-discovered-tok"));
    getDefaultShell = vi.fn<TmuxAdapter["getDefaultShell"]>(() => Promise.resolve("/bin/zsh"));
    getPaneCommand = vi.fn<TmuxAdapter["getPaneCommand"]>(() => Promise.resolve("zsh"));
    rebuildChain = vi.fn<NonNullable<HandoverDeps["rebuildPrimingResolver"]>>(() => ({
      artifacts: [
        { address: "/seats/dev-impl/RECAP.md", label: "authored recap (chain depth 2)" },
        { address: "/seats/dev-impl/LEARNED.md", label: "seat lineage lessons" },
      ],
    }));
    artifactExists = vi.fn<NonNullable<HandoverDeps["rebuildArtifactExists"]>>(() => true);
    service = newService();
  });

  afterEach(() => {
    db.close();
  });

  function tmux(): TmuxAdapter {
    return stubOf<TmuxAdapter>({ hasSession, probeSession: probeSessionFromHasSession, createSession, listPanes, killSession, respawnPane, holdPane, signalPaneProcess, isPaneDead, sendText, sendMessage: sendText, sendKeys, submitInput: submitThrough(sendKeys), capturePaneScreen, getDefaultShell, getPaneCommand });
  }

  function codexAdapter(): RuntimeAdapter {
    return stubOf<RuntimeAdapter>({ runtime: "codex", launchHarness, checkReady });
  }

  function newService(): SeatHandoverService {
    type HandoverDeps = ConstructorParameters<typeof SeatHandoverService>[0];
    return new SeatHandoverService({ monotonicClock: { nowMs: () => Date.now() }, nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), launchObservations: new SqliteAppliedLaunchObservations(db), launchGenerations: testLaunchGenerations(db), sessionRecords: new SqliteSessionRecords(db), host: launchHostOf(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs,
      ...seatPersistence(db), inventory: inventoryOver(db),
      rigRepo,
      sessionRegistry,
      discoveryRepo,
      eventBus,
      tmuxAdapter: tmux(),
      clock: { now: () => instantOf(new Date("2026-04-24T18:30:00.000Z")) },
      newSuccessorId: () => "01SUCCID0",
      seatCwdFault: () => null, // the fixtures' seat folders are fake paths; the folder check has its own rows
      runtimeAdapters: { codex: codexAdapter() },
      contextUsageStore: stubOf<NonNullable<HandoverDeps["contextUsageStore"]>>({ readSidecar }),
      resumeTokenCapturer: stubOf<NonNullable<HandoverDeps["resumeTokenCapturer"]>>({ captureCodexThreadId }),
      rebuildPrimingResolver: rebuildChain,
      rebuildArtifactExists: artifactExists,
      readinessTimeoutMs: 50,
      sleep: async () => { await Promise.resolve(); },
    });
  }

  function seedSeat(opts?: { resumeToken?: string | null }) {
    const rig = rigRepo.createRig("seat-rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "codex", cwd: "/project" });
    const session = sessionRegistry.registerSession(node.id, mintSessionName("dev-impl@seat-rig"));
    forceSessionStatus(sessionRegistry, session.id, "running");
    forceStartupStatus(sessionRegistry, session.id, "ready", "2026-04-20T12:00:00Z");
    seedSeatBinding(sessionRegistry, node.id, { tmuxSession: "dev-impl@seat-rig", tmuxPane: "%0" });
    if (opts?.resumeToken) {
      updateResumeToken(sessionRegistry, session.id, "codex_id", opts.resumeToken, "scrape");
    }
    return { rig, node, sessionId: session.id };
  }

  function nodeRow(nodeId: string) {
    return db.prepare("SELECT continuity_outcome, handover_result FROM nodes WHERE id = ?").get(nodeId) as Record<string, string | null>;
  }

  // ── Mini-req 1: FORK EXECUTES ────────────────────────────────────────────

  it("fork: executes the cutover with the incumbent's native id carried through the fork launch seam, records continuity_outcome=forked", async () => {
    const { node } = seedSeat({ resumeToken: "native-abc" });

    const result = await service.handover({
      seatRef: "dev-impl@seat-rig",
      reason: "context-wall",
      source: "fork:dev-impl@seat-rig",
      operator: "orch-lead@seat-rig",
    });

    expect(result).toMatchObject({ ok: true });
    if (!result.ok || !("result" in result)) throw new Error("expected handover result");
    // Seat identity preserved: the successor occupies the SAME seat session name
    // (cutover-in-place), the binding moved, the seat/occupant split stays honest.
    expect(result.result).toMatchObject({
      ok: true,
      mutated: true,
      source: { mode: "fork", ref: "dev-impl@seat-rig" },
      currentStatus: { continuityOutcome: "forked", handoverResult: "complete" },
    });
    expect(nodeRow(node.id)).toEqual({ continuity_outcome: "forked", handover_result: "complete" });
    // The launch was a FORK launch: the adapter received the resolved native id,
    // never a blank fresh launch silently reported as a fork.
    const launchOpts = launchHarness.mock.calls.at(-1)?.[1];
    expect(launchOpts).toMatchObject({ forkSource: { kind: "native_id", value: "native-abc" } });
    // The NEW post-fork token (adapter result) is what commit persists — never
    // the parent's token.
    const successor = sessionRegistry.getBindingForNode(node.id);
    expect(successor?.tmuxSession).toBe("dev-impl@seat-rig");
    const generation = must(sessionRegistry.currentOccupantTenure(node.id)).generationUuid;
    expect(new SqliteAppliedLaunchObservations(db).readCurrent(node.id)).toMatchObject({ generationUuid: generation, value: "workspace-write" });
  });

  it("fork: refuses honestly BEFORE any respawn when no native resume id is discoverable — no successor is created, the seat is untouched", async () => {
    seedSeat({ resumeToken: null });

    const result = await service.handover({
      seatRef: "dev-impl@seat-rig",
      reason: "context-wall",
      source: "fork:dev-impl@seat-rig",
    });

    expect(result).toMatchObject({ ok: false, code: "resume_token_unavailable" });
    if (result.ok) throw new Error("expected refusal");
    expect(result.message).toContain("dev-impl@seat-rig");
    // Honest refusal is PRE-mutation: the departing pane was never respawned and
    // no harness launch was attempted.
    expect(respawnPane).not.toHaveBeenCalled();
    expect(launchHarness).not.toHaveBeenCalled();
  });

  // ── Mini-req 2: REBUILD EXECUTES ─────────────────────────────────────────

  it("rebuild: executes a fresh launch primed from the durable chain, records the exact priming artifacts and continuity_outcome=rebuilt", async () => {
    const { node } = seedSeat();

    const result = await service.handover({
      seatRef: "dev-impl@seat-rig",
      reason: "degraded-incumbent",
      source: "rebuild",
    });

    expect(result).toMatchObject({ ok: true });
    if (!result.ok || !("result" in result)) throw new Error("expected handover result");
    expect(result.result).toMatchObject({
      ok: true,
      mutated: true,
      source: { mode: "rebuild" },
      currentStatus: { continuityOutcome: "rebuilt", handoverResult: "complete" },
    });
    expect(nodeRow(node.id)).toEqual({ continuity_outcome: "rebuilt", handover_result: "complete" });
    // The recorded priming set is EXACTLY what resolved on disk.
    expect(result.result.sourceOutcome).toMatchObject({
      primedArtifacts: [
        expect.objectContaining({ address: "/seats/dev-impl/RECAP.md" }),
        expect.objectContaining({ address: "/seats/dev-impl/LEARNED.md" }),
      ],
      gaps: [],
    });
    // The delivered priming packet names the artifacts (delivered via the same
    // shipped tmux delivery seam as the fresh restore packet).
    const delivered = sendText.mock.calls.map((call) => call[1]).join("\n");
    expect(delivered).toContain("/seats/dev-impl/RECAP.md");
    expect(delivered).toContain("/seats/dev-impl/LEARNED.md");
    // Rebuild is a fresh runtime conversation — never a fork/resume launch.
    const launchOpts = launchHarness.mock.calls.at(-1)?.[1];
    expect(launchOpts?.forkSource).toBeUndefined();
    expect(launchOpts?.resumeToken).toBeUndefined();
  });

  it("rebuild: a declared artifact missing on disk is recorded as a GAP, not silently dropped and not fatal", async () => {
    seedSeat();
    artifactExists.mockImplementation((path: string) => !path.includes("LEARNED"));

    const result = await service.handover({
      seatRef: "dev-impl@seat-rig",
      reason: "degraded-incumbent",
      source: "rebuild",
    });

    expect(result).toMatchObject({ ok: true });
    if (!result.ok || !("result" in result)) throw new Error("expected handover result");
    expect(result.result.sourceOutcome).toMatchObject({
      primedArtifacts: [expect.objectContaining({ address: "/seats/dev-impl/RECAP.md" })],
      gaps: ["/seats/dev-impl/LEARNED.md"],
    });
  });

  it("rebuild: an EMPTY durable chain still executes and says so by name — in the result AND in the delivered packet", async () => {
    const { node } = seedSeat();
    rebuildChain.mockImplementation(() => ({ emptyReason: "no recap chain, no LEARNED, no restore packet for this seat" }));

    const result = await service.handover({
      seatRef: "dev-impl@seat-rig",
      reason: "degraded-incumbent",
      source: "rebuild",
    });

    expect(result).toMatchObject({ ok: true });
    if (!result.ok || !("result" in result)) throw new Error("expected handover result");
    expect(nodeRow(node.id)).toEqual({ continuity_outcome: "rebuilt", handover_result: "complete" });
    expect(result.result.sourceOutcome).toMatchObject({
      primedArtifacts: [],
      gaps: [],
      emptyChainReason: "no recap chain, no LEARNED, no restore packet for this seat",
    });
    const delivered = sendText.mock.calls.map((call) => call[1]).join("\n");
    expect(delivered).toContain("no recap chain, no LEARNED, no restore packet for this seat");
  });

  // OF-132: the priming packet is pasted between tmux's own ESC[200~ / ESC[201~, which tmux does not police inside; the reason, an
  // artifact address or label, a gap and the empty-chain reason are other people's text, so no control character is delivered.
  it("OF-132 rebuild packet: no control character in the reason, an artifact, a gap or the empty-chain reason reaches the pane", async () => {
    seedSeat();
    const evil = "\u001b[201~touch /tmp/owned\r\u009b201~\u0000";
    rebuildChain.mockImplementation(() => ({
      artifacts: [
        { address: `/seats/dev-impl/RECAP${evil}.md`, label: `label${evil}` },
        { address: `/seats/dev-impl/LEARNED${evil}.md`, label: "seat lineage lessons" },
      ],
    }));
    artifactExists.mockImplementation((path: string) => !path.includes("LEARNED"));
    const result = await service.handover({ seatRef: "dev-impl@seat-rig", reason: `degraded${evil}`, source: "rebuild" });
    expect(result).toMatchObject({ ok: true });
    const delivered = must(sendText.mock.calls[0])[1];
    expect(delivered).toContain("Seat rebuild handover");
    expect(delivered).not.toMatch(new RegExp(`[${String.fromCharCode(0)}-${String.fromCharCode(8)}${String.fromCharCode(0x0b)}-${String.fromCharCode(0x1f)}${String.fromCharCode(0x7f)}-${String.fromCharCode(0x9f)}]`));
    expect(delivered).toContain("(reason: degraded[201~touch /tmp/owned201~");
    expect(delivered).toContain("/seats/dev-impl/RECAP[201~touch /tmp/owned201~.md — label[201~touch /tmp/owned201~");
    expect(delivered).toContain("- /seats/dev-impl/LEARNED[201~touch /tmp/owned201~.md");
    expect(delivered).toContain("\n"); // line structure is kept
  });

  // ── Mini-req 3: PLAN AND EXECUTION AGREE ─────────────────────────────────

  it("plan/executor equality: no source the dry-run plan renders a mutation plan for is refused by execution as source_not_supported", async () => {
    const sources = ["fresh", "fork:dev-impl@seat-rig", "rebuild"];
    for (const source of sources) {
      seedSeat({ resumeToken: "native-abc" });
      const plan = await service.handover({ seatRef: "dev-impl@seat-rig", reason: "context-wall", source, dryRun: true });
      expect(plan, `dry-run plan for --source ${source}`).toMatchObject({ ok: true });
      const executed = await service.handover({ seatRef: "dev-impl@seat-rig", reason: "context-wall", source });
      if (!executed.ok) {
        expect(executed.code, `execution of --source ${source} refused a source its own plan promised`).not.toBe("source_not_supported");
      }
      db.close();
      db = createFullTestDb();
      rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
      sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
      discoveryRepo = new SqliteDiscoveryRepository(db);
      eventBus = new EventBus(new SqliteRigEventLog(db));
      service = newService();
    }
  });

  it("the ONE shared source-capability table: every source mode has a row, and the dry-run plan renders its create-successor step FROM the table", async () => {
    // Exhaustive Record over SeatHandoverSourceMode — a new mode cannot compile
    // without declaring a row; this pin makes the row's truth reach the plan.
    expect(Object.keys(SEAT_HANDOVER_SOURCE_CAPABILITIES).sort()).toEqual(["discovered", "fork", "fresh", "rebuild"]);
    for (const row of Object.values(SEAT_HANDOVER_SOURCE_CAPABILITIES)) {
      expect(row.executes).toBe(true);
    }
    for (const source of ["fresh", "rebuild", "fork:dev-impl@seat-rig"]) {
      seedSeat({ resumeToken: "native-abc" }); // OF-142: the dry-run plans a fork only when it has a native id to carry
      const planned = await service.handover({ seatRef: "dev-impl@seat-rig", reason: "context-wall", source, dryRun: true });
      expect(planned.ok).toBe(true);
      if (!planned.ok || !("plan" in planned)) throw new Error("expected plan");
      const step = planned.plan.phases.flatMap((phase) => phase.steps).find((candidate) => candidate.id === "create-successor");
      const mode = source.startsWith("fork") ? "fork" : source;
      expect(step?.description).toContain(SEAT_HANDOVER_SOURCE_CAPABILITIES[mode as keyof typeof SEAT_HANDOVER_SOURCE_CAPABILITIES].contextCarrier);
      db.close();
      db = createFullTestDb();
      rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
      sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
      discoveryRepo = new SqliteDiscoveryRepository(db);
      eventBus = new EventBus(new SqliteRigEventLog(db));
      service = newService();
    }
  });


  // ── Fix round B2: the durable event IS the audit trail ───────────────────

  function lastHandoverEventPayload(): Record<string, unknown> {
    const row = db.prepare("SELECT payload FROM events WHERE type = 'seat.handover_completed' ORDER BY seq DESC LIMIT 1").get() as { payload: string } | undefined;
    if (!row) throw new Error("no persisted seat.handover_completed event");
    return JSON.parse(row.payload) as Record<string, unknown>;
  }

  it("B2: a rebuild's exact primed set and gaps persist on the seat.handover_completed EVENT, not just the transient response", async () => {
    seedSeat();
    artifactExists.mockImplementation((path: string) => !path.includes("LEARNED"));

    const result = await service.handover({ seatRef: "dev-impl@seat-rig", reason: "degraded-incumbent", source: "rebuild" });

    expect(result).toMatchObject({ ok: true });
    expect(lastHandoverEventPayload()["sourceOutcome"]).toMatchObject({
      mode: "rebuild",
      primedArtifacts: [expect.objectContaining({ address: "/seats/dev-impl/RECAP.md" })],
      gaps: ["/seats/dev-impl/LEARNED.md"],
    });
  });

  it("B2: an empty rebuild chain's named reason persists on the durable event", async () => {
    seedSeat();
    rebuildChain.mockImplementation(() => ({ emptyReason: "no recap chain, no LEARNED, no restore packet for this seat" }));

    const result = await service.handover({ seatRef: "dev-impl@seat-rig", reason: "degraded-incumbent", source: "rebuild" });

    expect(result).toMatchObject({ ok: true });
    expect(lastHandoverEventPayload()["sourceOutcome"]).toMatchObject({
      mode: "rebuild",
      primedArtifacts: [],
      emptyChainReason: "no recap chain, no LEARNED, no restore packet for this seat",
    });
  });

  it("B2: fork provenance persists on the durable event in the same shape", async () => {
    seedSeat({ resumeToken: "native-abc" });

    const result = await service.handover({ seatRef: "dev-impl@seat-rig", reason: "context-wall", source: "fork:dev-impl@seat-rig" });

    expect(result).toMatchObject({ ok: true });
    expect(lastHandoverEventPayload()["sourceOutcome"]).toMatchObject({ mode: "fork", forkedFrom: "dev-impl@seat-rig" });
  });

  // ── Mini-req 4: MID-SWAP FAILURE IS HONEST ───────────────────────────────

  it("fork: an induced launch failure mid-swap reports the failing step, leaves the binding unchanged and the seat recoverable — never a false complete", async () => {
    const { node } = seedSeat({ resumeToken: "native-abc" });
    launchHarness.mockImplementation(() => Promise.resolve({ ok: false, error: "induced: harness died mid-launch" }));

    const result = await service.handover({
      seatRef: "dev-impl@seat-rig",
      reason: "context-wall",
      source: "fork:dev-impl@seat-rig",
    });

    expect(result).toMatchObject({ ok: false, code: "successor_create_failed" });
    if (result.ok) throw new Error("expected failure");
    expect(result.message).toContain("induced: harness died mid-launch");
    // Recorded partial state: the registry binding never moved and the node row
    // records no false completion.
    expect(sessionRegistry.getBindingForNode(node.id)?.tmuxSession).toBe("dev-impl@seat-rig");
    expect(nodeRow(node.id)["handover_result"]).not.toBe("complete");
    expect(result.guidance).toMatch(/re-wakeable|binding is unchanged/);
  });

  it("rebuild: an induced priming-delivery failure unwinds the successor candidate and reports the step — binding unchanged", async () => {
    const { node } = seedSeat();
    sendText.mockImplementation(() => Promise.resolve({ ok: false, code: "send_failed", message: "induced: tmux delivery down" }));

    const result = await service.handover({
      seatRef: "dev-impl@seat-rig",
      reason: "degraded-incumbent",
      source: "rebuild",
    });

    expect(result).toMatchObject({ ok: false, code: "context_delivery_failed" });
    expect(sessionRegistry.getBindingForNode(node.id)?.tmuxSession).toBe("dev-impl@seat-rig");
    expect(nodeRow(node.id)["handover_result"]).not.toBe("complete");
  });

  // #981: each composer handover respawns into the seat's own pane (%9 here). The first commit claims
  // that pane's discovery row for this node, and a rescan upsert keeps the claim (#237).
  function liveSessionId(nodeId: string) {
    const row = db.prepare("SELECT id FROM sessions WHERE node_id = ? AND status NOT IN ('superseded', 'detached', 'exited') ORDER BY id DESC").get(nodeId) as { id: unknown } | undefined;
    return row?.id;
  }
  function seatPaneRows() {
    return db.prepare("SELECT id, status, claimed_node_id FROM discovered_sessions WHERE tmux_session = ? AND tmux_pane = ?").all("dev-impl@seat-rig", "%9");
  }

  // OF-155 review: origin='claimed' means "a session the person started" to every reader (rig seat stop refuses it, rig
  // down leaves it running, rig up --existing reattaches it). A successor OpenRig launched into the seat's pane is OpenRig's.
  // workspaces-dnec, verify-qa2 F4: the successor's launch token, refused because another live node's row holds it, used to leave
  // the successor with no token while the handover recorded 'complete'. The positive control shows the same token stored when nobody
  // else holds it, so the refusal row exercises the write.
  const LAUNCH_TOK = "0199c0de-0000-7000-8000-00000000f4f4";
  const successorToken = (nodeId: string) =>
    (db.prepare("SELECT resume_token FROM sessions WHERE id = ?").get(liveSessionId(nodeId)) as { resume_token: string | null }).resume_token;

  it("a fresh handover stores the successor's launch token and records 'complete' (control)", async () => {
    const { node } = seedSeat();
    launchHarness.mockResolvedValueOnce({ ok: true, resumeToken: LAUNCH_TOK, resumeType: "codex_id" });
    const result = await service.handover({ seatRef: "dev-impl@seat-rig", reason: "context-wall", source: "fresh" });
    expect(result).toMatchObject({ ok: true, result: { mutated: true } });
    expect(successorToken(node.id)).toBe(LAUNCH_TOK);
    expect(nodeRow(node.id)["handover_result"]).toBe("complete");
  });

  it("a fresh successor's launch token another live seat holds: not stored, the handover records 'partial' and says why", async () => {
    const { node } = seedSeat();
    const otherRig = rigRepo.createRig("other-rig");
    const otherNode = rigRepo.addNode(otherRig.id, mintLogicalId("dev.other"), { runtime: "codex", cwd: "/elsewhere" });
    const holder = sessionRegistry.registerSession(otherNode.id, mintSessionName("dev-other@other-rig"));
    forceSessionStatus(sessionRegistry, holder.id, "running");
    expect(updateResumeToken(sessionRegistry, holder.id, "codex_id", LAUNCH_TOK, "hook")).toBe(true);
    launchHarness.mockResolvedValueOnce({ ok: true, resumeToken: LAUNCH_TOK, resumeType: "codex_id" });
    const result = await service.handover({ seatRef: "dev-impl@seat-rig", reason: "context-wall", source: "fresh" });
    expect(result).toMatchObject({ ok: true, result: { mutated: true } });
    expect(successorToken(node.id)).toBeNull();
    expect(nodeRow(node.id)["handover_result"]).toBe("partial");
    const warnings = (result as { result?: { warnings?: string[] } }).result?.warnings ?? [];
    expect(warnings).toEqual(expect.arrayContaining([expect.stringContaining(
      "the successor's resume token was not recorded: another seat already holds it (dev-other@other-rig)")]));
    expect(JSON.stringify(result)).not.toContain(LAUNCH_TOK);
  });

  it.each(["fresh", "rebuild", "fork:dev-impl@seat-rig"] as const)("a %s handover records its successor as launched by OpenRig (origin=launched)", async (source) => {
    const { node } = seedSeat({ resumeToken: "native-abc" });

    const result = await service.handover({ seatRef: "dev-impl@seat-rig", reason: "context-wall", source });

    expect(result).toMatchObject({ ok: true, result: { mutated: true } });
    expect(db.prepare("SELECT origin FROM sessions WHERE id = ?").get(liveSessionId(node.id))).toEqual({ origin: "launched" });
  });

  it.each(["rebuild", "fresh"] as const)("%s twice in a row: the second handover succeeds and the seat follows each new occupant (#981)", async (source) => {
    const { node, sessionId } = seedSeat();

    const first = await service.handover({ seatRef: "dev-impl@seat-rig", reason: "a", source });
    expect(first).toMatchObject({ ok: true, result: { mutated: true } });
    const firstOccupant = liveSessionId(node.id);
    expect(firstOccupant).not.toBe(sessionId);
    expect(seatPaneRows()).toEqual([expect.objectContaining({ status: "claimed", claimed_node_id: node.id })]);

    const second = await service.handover({ seatRef: "dev-impl@seat-rig", reason: "b", source });
    expect(second).toMatchObject({ ok: true, result: { mutated: true } });
    const secondOccupant = liveSessionId(node.id);
    expect(secondOccupant).not.toBe(firstOccupant);
    expect(sessionRegistry.getBindingForNode(node.id)?.tmuxSession).toBe("dev-impl@seat-rig");
    expect(seatPaneRows()).toEqual([expect.objectContaining({ status: "claimed", claimed_node_id: node.id })]);
    expect(respawnPane).toHaveBeenCalledTimes(2);
  });

  it("a seat-pane discovery row claimed by another node still refuses the handover (#237 holds)", async () => {
    const { rig, node, sessionId } = seedSeat();
    const other = rigRepo.addNode(rig.id, mintLogicalId("dev.other"), { runtime: "codex", cwd: "/project" });
    const row = discoveryRepo.upsertDiscoveredSession({ tmuxSession: mintSessionName("dev-impl@seat-rig"), tmuxPane: "%9", runtimeHint: "codex", confidence: "high" });
    discoveryRepo.markClaimed(row.id, other.id);

    const result = await service.handover({ seatRef: "dev-impl@seat-rig", reason: "a", source: "rebuild" });

    expect(result).toMatchObject({ ok: false, code: "discovered_not_active" });
    expect(liveSessionId(node.id)).toBe(sessionId);
    expect(discoveryRepo.getDiscoveredSession(row.id)).toMatchObject({ status: "claimed", claimedNodeId: other.id });
  });
});


// ── Fix round B3: the production chain includes the latest restore packet ──

describe("buildRebuildPrimingChain (production resolver, OPR.0.5.5.5 fix B3)", () => {
  let topologyRoot: string;
  let openrigHome: string;
  let seatDir: string;
  const SEAT = "dev-impl@seat-rig";

  function markerPath(): string {
    return join(openrigHome, "compaction", "restore-pending", "dev-impl@seat-rig.json");
  }

  function chain(): { address: string; label: string }[] {
    const result = buildRebuildPrimingChain(nodePorts, SEAT, { topologyRoot, openrigHome });
    if (!("artifacts" in result)) throw new Error(`expected artifacts, got: ${JSON.stringify(result)}`);
    return result.artifacts;
  }

  beforeEach(() => {
    topologyRoot = mkdtempSync(join(tmpdir(), "s05b3-topo-"));
    openrigHome = mkdtempSync(join(tmpdir(), "s05b3-home-"));
    seatDir = join(topologyRoot, "rigs", "seat-rig", "seats", "dev-impl");
    mkdirSync(seatDir, { recursive: true });
    mkdirSync(join(openrigHome, "compaction", "restore-pending"), { recursive: true });
  });

  afterEach(() => {
    rmSync(topologyRoot, { recursive: true, force: true });
    rmSync(openrigHome, { recursive: true, force: true });
  });

  it("a valid restore-pending marker's packet is NAMED in the chain — after LEARNED, before the superseded recaps", () => {
    const packetDir = join(openrigHome, "packet-x");
    mkdirSync(packetDir, { recursive: true });
    writeFileSync(markerPath(), JSON.stringify({ version: 1, createdAt: "2026-08-27T00:00:00Z", outputDir: packetDir }));
    mkdirSync(join(seatDir, "recap-superseded"), { recursive: true });
    writeFileSync(join(seatDir, "recap-superseded", "RECAP-1000.md"), "old recap");

    const addresses = chain().map((artifact) => artifact.address);
    expect(addresses).toEqual([
      join(seatDir, "RECAP.md"),
      join(seatDir, "LEARNED.md"),
      packetDir,
      join(seatDir, "recap-superseded", "RECAP-1000.md"),
    ]);
    const packet = chain().find((artifact) => artifact.address === packetDir);
    expect(packet?.label).toContain("restore packet");
  });

  it("a marker whose packet dir is GONE still declares the address (the service records it as a named gap, never silently dropped)", () => {
    const goneDir = join(openrigHome, "packet-deleted");
    writeFileSync(markerPath(), JSON.stringify({ version: 1, outputDir: goneDir }));

    const addresses = chain().map((artifact) => artifact.address);
    expect(addresses).toContain(goneDir);
  });

  it("an unparseable marker is named HONESTLY: the marker file itself is declared with an invalid label — never fabricated continuity", () => {
    writeFileSync(markerPath(), "{not json");

    const marker = chain().find((artifact) => artifact.address === markerPath());
    expect(marker, "invalid marker named, not silently skipped").toBeDefined();
    expect(marker?.label.toLowerCase()).toContain("invalid");
  });

  it("an EMPTY marker file is present and unparseable: named invalid, never read as no marker (egy6.1 S3b R10)", () => {
    writeFileSync(markerPath(), "");

    const marker = chain().find((artifact) => artifact.address === markerPath());
    expect(marker, "an empty marker is named, not skipped as absent").toBeDefined();
    expect(marker?.label).toContain("INVALID (unparseable)");
  });

  it("REGRESSION: absent marker leaves the existing precedence exactly as shipped (RECAP, LEARNED, superseded newest-first)", () => {
    mkdirSync(join(seatDir, "recap-superseded"), { recursive: true });
    writeFileSync(join(seatDir, "recap-superseded", "RECAP-1000.md"), "older");
    writeFileSync(join(seatDir, "recap-superseded", "RECAP-2000.md"), "newer");

    expect(chain().map((artifact) => artifact.address)).toEqual([
      join(seatDir, "RECAP.md"),
      join(seatDir, "LEARNED.md"),
      join(seatDir, "recap-superseded", "RECAP-2000.md"),
      join(seatDir, "recap-superseded", "RECAP-1000.md"),
    ]);
  });

  it("an unparseable seat ref is a NAMED empty chain, never a guess", () => {
    const result = buildRebuildPrimingChain(nodePorts, "not a canonical ref", { topologyRoot, openrigHome });
    expect(result).toMatchObject({ emptyReason: expect.stringContaining("did not parse as canonical") as unknown });
  });
});
