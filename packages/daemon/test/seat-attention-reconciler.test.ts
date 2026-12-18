import { instantOf as c1InstantOf } from "../src/domain/time-values.js";
import { systemClock as c1SystemClock } from "../src/adapters/system-clock.js";
import { c5ClockFromDate } from "./helpers/c5-real-clocks.js";
import { SqliteSeatRotationStore } from "../src/adapters/sqlite-seat-attention-reconciler.js";
import { SqliteAgentActivitySessions } from "../src/adapters/sqlite-agent-activity-sessions.js";
import { SqliteSeatReader } from "../src/adapters/sqlite-seat-reader.js";
import { SqliteSessionNameLookup } from "../src/adapters/sqlite-session-name-lookup.js";
import { SqliteSeatStartupFacts } from "../src/adapters/sqlite-seat-startup-facts.js";
// OPR.0.3.4.10 — seat attention reconciler tests.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type Database from "better-sqlite3";
import { decodeTime } from "ulid";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { rebindAndVerifyPaneIdentity, SeatAttentionReconciler } from "../src/domain/seat-attention-reconciler.js";
import { seatId } from "../src/domain/seat/seat.js";
import { SeededSeatIdentityStore } from "./helpers/seeded-seat-identity-store.js";

import { createFullTestDb } from "./helpers/test-app.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { forceStartupStatus } from "./helpers/force-startup-status.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { activityTimeOf, instantOf, parseInstant, timeTextOf, type Clock } from "../src/domain/time-values.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { must } from "./helpers/must.js";
describe("SeatAttentionReconciler", () => {
  let db: Database.Database;
  let rigRepo: RigRepository;
  let sessionRegistry: SessionRegistry;
  let eventBus: EventBus;
  let activityStore: AgentActivityStore;
  let reconciler: SeatAttentionReconciler;

  beforeEach(() => {
    db = createFullTestDb();
    rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
    eventBus = new EventBus(new SqliteRigEventLog(db));
    activityStore = new AgentActivityStore({ clock: c5ClockFromDate(() => new Date()), sessions: new SqliteAgentActivitySessions(db, new SqliteSessionNameLookup(db)), eventBus });
    reconciler = basicReconciler(c1SystemClock);
  });

  function basicReconciler(clock: Clock): SeatAttentionReconciler {
    return new SeatAttentionReconciler({ clock, seatReader: new SqliteSeatReader(db), startupFacts: new SqliteSeatStartupFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, agentActivityStore: activityStore });
  }

  afterEach(() => { db.close(); });

  it.each([null, undefined, { malformed: true }])("keeps an ambiguous identity refusal when the runtime becomes unreadable during observation (%s)", async (unreadable) => {
    const rig = rigRepo.createRig("changing-runtime");
    const node = rigRepo.addNode(rig.id, mintLogicalId("worker"), { runtime: "claude-code" });
    const session = sessionRegistry.registerSession(node.id, mintSessionName("worker@changing-runtime"));
    const input: Parameters<typeof rebindAndVerifyPaneIdentity>[0] = { clock: c1SystemClock,
      rotationStore: new SqliteSeatRotationStore(db), sessionRecords: sessionRegistry.sessionRecords,
      seatWriter: new SqliteSeatWriter(db, sessionRegistry), seat: seatId(rig.id, node.logicalId), nodeId: node.id,
      sessionName: session.sessionName, runtime: "claude-code",
      tmux: {
        listPanes: () => Promise.resolve([{ id: "%new", index: 0, cwd: "/", width: 80, height: 24, active: true }]),
        getPanePid: () => Promise.resolve(4321), getPaneCommand: () => Promise.resolve("zsh"),
      },
      listProcesses: () => { Reflect.set(input, "runtime", unreadable); return Promise.resolve([]); },
    };
    const result = await rebindAndVerifyPaneIdentity(input);
    expect(result).toEqual({ ok: false, detail: "tmux pane '%new' foreground command 'zsh' does not positively identify the expected runtime; no runtime is declared" });
    expect(new SeededSeatIdentityStore(db).identityForNode(node.id)?.verdict).toBe("mismatch");
  });

  function seedAttentionSeat(rigName: string, sessionName: string): { rigId: string; nodeId: string; sessionId: string } {
    const rig = rigRepo.createRig(rigName);
    const node = rigRepo.addNode(rig.id, mintLogicalId("worker"), { role: "worker", runtime: "claude-code" });
    const session = sessionRegistry.registerSession(node.id, mintSessionName(sessionName));
    forceStartupStatus(sessionRegistry, session.id, "attention_required");
    return { rigId: rig.id, nodeId: node.id, sessionId: session.id };
  }

  // workspaces-pocg.11: every clear stamps startup_completed_at with the move to ready (the reconciler passes completedAt at three sites).
  const completedAtOf = (sessionId: string): string | null =>
    (db.prepare("SELECT startup_completed_at AS at FROM sessions WHERE id = ?").get(sessionId) as { at: string | null }).at;

  function emitActivity(rigId: string, nodeId: string, sessionName: string, state: string, opts?: { stale?: boolean; eventAt?: string }) {
    const now = new Date();
    const eventAt = opts?.eventAt ?? (opts?.stale ? new Date(now.getTime() - 10 * 60 * 1000).toISOString() : now.toISOString());
    eventBus.emit({
      type: "agent.activity",
      rigId: mintRigId(rigId),
      nodeId: mintNodeId(nodeId),
      sessionName,
      runtime: "claude-code",
      activity: {
        state: state as "running" | "needs_input" | "idle" | "unknown",
        reason: state === "unknown" ? "stale_runtime_hook" : `test-${state}`,
        evidenceSource: "runtime_hook",
        sampledAt: instantOf(now),
        evidence: null,
        eventAt: activityTimeOf(eventAt),
      },
    });
  }

  // AC#1: evidence-gated clear works for fresh running
  it("does not ask identity verdicts when the optional database is absent", async () => {
    const rig = rigRepo.createRig("no-db");
    const node = rigRepo.addNode(rig.id, mintLogicalId("worker"), { runtime: "claude-code" });
    const session = sessionRegistry.registerSession(node.id, mintSessionName("worker@no-db"));
    forceSessionStatus(sessionRegistry, session.id, "running");
    const seatReader = new SqliteSeatReader(db);
    const read = vi.spyOn(seatReader, "identityForNode");
    const service = new SeatAttentionReconciler({ clock: c1SystemClock, seatReader, startupFacts: new SqliteSeatStartupFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), sessionRegistry, sessionRecords: new SqliteSessionRecords(db), eventBus, agentActivityStore: activityStore });
    await service.clearAttention("worker@no-db");
    expect(read).not.toHaveBeenCalled();
  });

  it("uses the injected identity verdict when the database is present", async () => {
    const rig = rigRepo.createRig("with-db");
    const node = rigRepo.addNode(rig.id, mintLogicalId("worker"), { runtime: "claude-code" });
    const session = sessionRegistry.registerSession(node.id, mintSessionName("worker@with-db"));
    forceSessionStatus(sessionRegistry, session.id, "running");
    forceStartupStatus(sessionRegistry, session.id, "ready");
    seedSeatBinding(sessionRegistry, node.id, { tmuxSession: session.sessionName, tmuxPane: "%old" });
    const seatReader = new SqliteSeatReader(db);
    const read = vi.spyOn(seatReader, "identityForNode").mockReturnValue({ verdict: "pane_missing", evidenceSource: "tmux_session", reason: "session_missing", evidence: { registeredPane: "%old", observedPid: null, observedCommand: null, matchedLayer: null }, sessionName: session.sessionName, observedAt: timeTextOf("2026-01-01T00:00:00.000Z") });
    const service = new SeatAttentionReconciler({ clock: c1SystemClock, rotationStore: new SqliteSeatRotationStore(db), seatReader, startupFacts: new SqliteSeatStartupFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), sessionRegistry, sessionRecords: new SqliteSessionRecords(db), eventBus, agentActivityStore: activityStore });
    const result = await service.clearAttention("worker@with-db");
    expect(read).toHaveBeenCalledWith(node.id);
    expect(result).toMatchObject({ ok: false, code: "not_demonstrably_responsive" });
  });

  it("clears attention on fresh running activity", async () => {
    const { rigId, nodeId, sessionId } = seedAttentionSeat("r1", "worker@r1");
    emitActivity(rigId, nodeId, "worker@r1", "running");
    expect(completedAtOf(sessionId), "a seat in attention has no completion stamp yet").toBeNull();

    const stampedAt = instantOf(new Date(Date.now() + 60_000));
    const result = await basicReconciler({ now: () => stampedAt }).clearAttention("worker@r1");

    expect(result.ok).toBe(true);
    expect(completedAtOf(sessionId), "the evidence clear stamps startup_completed_at").toBe(stampedAt);
    expect(result.clearedBy).toBe("evidence");
    expect(result.from).toBe("attention_required");
    expect(result.to).toBe("ready");
    expect(result.evidence?.kind).toBe("fresh_activity");
    expect(result.evidence?.state).toBe("running");
  });

  // AC#1: evidence-gated clear works for fresh idle
  it("clears attention on fresh idle activity", async () => {
    const { rigId, nodeId } = seedAttentionSeat("r2", "worker@r2");
    emitActivity(rigId, nodeId, "worker@r2", "idle");

    const result = await reconciler.clearAttention("worker@r2");

    expect(result.ok).toBe(true);
    expect(result.evidence?.state).toBe("idle");
  });

  // needs_input does NOT clear
  it("does NOT clear on needs_input activity", async () => {
    const { rigId, nodeId } = seedAttentionSeat("r3", "worker@r3");
    emitActivity(rigId, nodeId, "worker@r3", "needs_input");

    const result = await reconciler.clearAttention("worker@r3");

    expect(result.ok).toBe(false);
    expect(result.code).toBe("not_demonstrably_responsive");
  });

  // unknown does NOT clear
  it("does NOT clear on unknown activity", async () => {
    const { rigId, nodeId } = seedAttentionSeat("r4", "worker@r4");
    emitActivity(rigId, nodeId, "worker@r4", "unknown");

    const result = await reconciler.clearAttention("worker@r4");

    expect(result.ok).toBe(false);
    expect(result.code).toBe("not_demonstrably_responsive");
  });

  // STALE activity does NOT clear (the production-reachable trap)
  it("does NOT clear on stale running activity (stale_runtime_hook)", async () => {
    const { rigId, nodeId } = seedAttentionSeat("r5", "worker@r5");
    emitActivity(rigId, nodeId, "worker@r5", "running", { stale: true });

    const result = await reconciler.clearAttention("worker@r5", undefined);

    expect(result.ok).toBe(false);
    expect(result.code).toBe("not_demonstrably_responsive");
  });

  // No activity at all does NOT clear
  it("does NOT clear with no activity", async () => {
    seedAttentionSeat("r6", "worker@r6");

    const result = await reconciler.clearAttention("worker@r6");

    expect(result.ok).toBe(false);
    expect(result.code).toBe("not_demonstrably_responsive");
    expect(result.detail).toContain("No recent agent activity");
  });

  // Operator attestation override
  it("clears with --reason (operator attestation, no evidence gate)", async () => {
    const { sessionId } = seedAttentionSeat("r7", "worker@r7");
    expect(completedAtOf(sessionId)).toBeNull();

    const stampedAt = instantOf(new Date("2001-02-03T04:05:06.000Z"));
    const result = await basicReconciler({ now: () => stampedAt }).clearAttention("worker@r7", { reason: "founder re-authed" });

    expect(result.ok).toBe(true);
    expect(completedAtOf(sessionId), "the operator-attestation clear stamps startup_completed_at").toBe(stampedAt);
    expect(result.clearedBy).toBe("operator_attestation");
    expect(result.reason).toBe("founder re-authed");
  });

  // Honest no-op: already ready
  it("returns not_in_attention for already-ready seat", async () => {
    const rig = rigRepo.createRig("r8");
    const node = rigRepo.addNode(rig.id, mintLogicalId("worker"), { role: "worker" });
    const session = sessionRegistry.registerSession(node.id, mintSessionName("worker@r8"));
    forceStartupStatus(sessionRegistry, session.id, "ready");

    const result = await reconciler.clearAttention("worker@r8");

    expect(result.ok).toBe(false);
    expect(result.code).toBe("not_in_attention");
  });

  it("rebinds a healthy replacement pane and clears the pane-identity attention class", async () => {
    const rig = rigRepo.createRig("r-pane-rebind");
    const node = rigRepo.addNode(rig.id, mintLogicalId("worker"), { role: "worker", runtime: "claude-code" });
    const session = sessionRegistry.registerSession(node.id, mintSessionName("worker@r-pane-rebind"));
    forceSessionStatus(sessionRegistry, session.id, "running");
    forceStartupStatus(sessionRegistry, session.id, "ready");
    seedSeatBinding(sessionRegistry, node.id, { tmuxSession: session.sessionName, tmuxPane: "%old" });
    new SeededSeatIdentityStore(db).upsert({
      nodeId: node.id,
      verdict: "pane_missing",
      evidenceSource: "pane_process",
      reason: "pane_pid_gone",
      evidence: { registeredPane: "%old", observedPid: null, observedCommand: null, matchedLayer: null },
      sessionName: session.sessionName,
      // The missing-pane observation belongs to this freshly registered occupant.
      observedAt: instantOf(new Date(Math.max(Date.now(), decodeTime(session.id)) + 1)),
    });
    expect(must(inventoryOver(db).ofRig(rig.id)[0]).lifecycleState).toBe("attention_required");

    const paneReconciler = new SeatAttentionReconciler({ clock: c1SystemClock, seatReader: new SqliteSeatReader(db), startupFacts: new SqliteSeatStartupFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry),
      sessionRegistry, sessionRecords: sessionRegistry.sessionRecords,
      eventBus,
      agentActivityStore: activityStore,
      rotationStore: new SqliteSeatRotationStore(db),
      tmux: {
        listPanes: vi.fn(() => Promise.resolve([{ id: "%new", index: 0, cwd: "/", width: 80, height: 24, active: true }])),
        getPanePid: vi.fn(() => Promise.resolve(4321)),
        getPaneCommand: vi.fn(() => Promise.resolve("claude")),
      },
    });
    const result = await paneReconciler.clearAttention(session.sessionName, { reason: "reattached" });

    expect(result.ok).toBe(true);
    expect(result.clearedClasses).toEqual(["pane_identity"]);
    expect(sessionRegistry.getBindingForNode(node.id)?.tmuxPane).toBe("%new");
    expect(new SeededSeatIdentityStore(db).identityForNode(node.id)?.verdict).toBe("verified");
    expect(must(inventoryOver(db).ofRig(rig.id)[0]).lifecycleState).toBe("running");
  });

  // workspaces-pocg.15 (verify-qa F2): a stored observed_at with no reading as a moment does not drop the verdict, so the
  // pane-identity class stays active and the clear asks for the tmux verifier rather than reporting the seat not in attention.
  it("keeps the pane-identity class active when the verdict's stored time has no reading", async () => {
    const rig = rigRepo.createRig("r-pane-unreadable-time");
    const node = rigRepo.addNode(rig.id, mintLogicalId("worker"), { role: "worker", runtime: "claude-code" });
    const session = sessionRegistry.registerSession(node.id, mintSessionName("worker@r-pane-unreadable-time"));
    forceSessionStatus(sessionRegistry, session.id, "running");
    forceStartupStatus(sessionRegistry, session.id, "ready");
    seedSeatBinding(sessionRegistry, node.id, { tmuxSession: session.sessionName, tmuxPane: "%old" });
    new SeededSeatIdentityStore(db).upsert({
      nodeId: node.id,
      verdict: "mismatch",
      evidenceSource: "pane_process",
      reason: "process_identity_mismatch",
      evidence: { registeredPane: "%old", observedPid: 1, observedCommand: "zsh", matchedLayer: null },
      sessionName: session.sessionName,
      observedAt: parseInstant("2026-07-02T12:00:00.000Z"),
    });
    db.prepare("UPDATE seat_identity_verdicts SET observed_at = 'not a time' WHERE node_id = ?").run(node.id);
    const noTmux = new SeatAttentionReconciler({ clock: c1SystemClock, seatReader: new SqliteSeatReader(db), startupFacts: new SqliteSeatStartupFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry),
      sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, agentActivityStore: activityStore, rotationStore: new SqliteSeatRotationStore(db) });

    const result = await noTmux.clearAttention(session.sessionName, { reason: "reattached" });

    expect(result).toMatchObject({ ok: false, code: "not_demonstrably_responsive" });
    expect(result.detail).toContain("Uncleared attention class pane_identity: tmux identity verifier is unavailable");
  });

  it("names pane_identity when the replacement terminal cannot be resolved exactly", async () => {
    const rig = rigRepo.createRig("r-pane-ambiguous");
    const node = rigRepo.addNode(rig.id, mintLogicalId("worker"), { role: "worker", runtime: "claude-code" });
    const session = sessionRegistry.registerSession(node.id, mintSessionName("worker@r-pane-ambiguous"));
    forceSessionStatus(sessionRegistry, session.id, "running");
    seedSeatBinding(sessionRegistry, node.id, { tmuxSession: session.sessionName, tmuxPane: "%old" });
    new SeededSeatIdentityStore(db).upsert({
      nodeId: node.id,
      verdict: "pane_missing",
      evidenceSource: "pane_process",
      reason: "pane_pid_gone",
      evidence: { registeredPane: "%old", observedPid: null, observedCommand: null, matchedLayer: null },
      sessionName: session.sessionName,
      // The missing-pane observation belongs to this freshly registered occupant.
      observedAt: instantOf(new Date(Math.max(Date.now(), decodeTime(session.id)) + 1)),
    });
    expect(must(inventoryOver(db).ofRig(rig.id)[0]).lifecycleState).toBe("attention_required");
    const paneReconciler = new SeatAttentionReconciler({ clock: c1SystemClock, seatReader: new SqliteSeatReader(db), startupFacts: new SqliteSeatStartupFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry),
      sessionRegistry, sessionRecords: sessionRegistry.sessionRecords,
      eventBus,
      agentActivityStore: activityStore,
      rotationStore: new SqliteSeatRotationStore(db),
      tmux: {
        listPanes: vi.fn(() => Promise.resolve([])),
        getPanePid: vi.fn(() => Promise.resolve(null)),
        getPaneCommand: vi.fn(() => Promise.resolve(null)),
      },
    });
    // clearAttention re-observes with the wall clock, and the inventory ignores a
    // verdict from the registration's own millisecond (applicableVerdict).
    while (Date.now() <= decodeTime(session.id)) await new Promise((resolve) => setTimeout(resolve, 1));

    const result = await paneReconciler.clearAttention(session.sessionName, { reason: "reattached" });

    expect(result.ok).toBe(false);
    expect(result.detail).toContain("Uncleared attention class pane_identity");
    expect(sessionRegistry.getBindingForNode(node.id)?.tmuxPane).toBe("%old");
    // Re-observation confirmed the whole session missing, rather than just
    // the registered pane process being gone. Preserve that stronger fact.
    expect(must(inventoryOver(db).ofRig(rig.id)[0])).toMatchObject({
      lifecycleState: "detached", sessionStatus: "detached",
      storedSessionStatus: "running", identityVerdict: { reason: "session_missing" },
    });
  });

  it.each(["evidence", "attestation"] as const)("does not emit attention cleared on a refused %s write", async (mode) => {
    const { rigId, nodeId } = seedAttentionSeat(`refused-${mode}`, `worker@refused-${mode}`);
    if (mode === "evidence") emitActivity(rigId, nodeId, `worker@refused-${mode}`, "running");
    const write = vi.spyOn(SqliteSeatWriter.prototype, "markStartup").mockReturnValue({ kind: "refused", reason: "fixture refusal" });
    try {
      await reconciler.clearAttention(`worker@refused-${mode}`, mode === "attestation" ? { reason: "manual check" } : undefined);
      expect(db.prepare("SELECT type FROM events WHERE node_id = ? AND type = 'seat.attention_cleared'").all(nodeId)).toEqual([]);
    } finally { write.mockRestore(); }
  });

  // Audit event emitted with distinct clearedBy
  it("emits seat.attention_cleared event on evidence-gated clear", async () => {
    const { rigId, nodeId } = seedAttentionSeat("r9", "worker@r9");
    emitActivity(rigId, nodeId, "worker@r9", "running");

    await reconciler.clearAttention("worker@r9");

    const events = db.prepare("SELECT payload FROM events WHERE type = 'seat.attention_cleared'").all() as { payload: string }[];
    expect(events).toHaveLength(1);
    const payload = JSON.parse(must(events[0]).payload) as { clearedBy: string; from: string; to: string };
    expect(payload.clearedBy).toBe("evidence");
    expect(payload.from).toBe("attention_required");
    expect(payload.to).toBe("ready");
  });

  it("emits seat.attention_cleared event on operator attestation with distinct clearedBy", async () => {
    seedAttentionSeat("r10", "worker@r10");

    await reconciler.clearAttention("worker@r10", { reason: "manual check" });

    const events = db.prepare("SELECT payload FROM events WHERE type = 'seat.attention_cleared'").all() as { payload: string }[];
    expect(events).toHaveLength(1);
    const payload = JSON.parse(must(events[0]).payload) as { clearedBy: string; reason: string };
    expect(payload.clearedBy).toBe("operator_attestation");
    expect(payload.reason).toBe("manual check");
  });

  // Send-verify evidence branch
  it("clears on positive send-verify (outcome:delivered) when no fresh activity", async () => {
    seedAttentionSeat("r-send", "worker@r-send");
    const sendVerify = vi.fn(() => Promise.resolve({ ok: true, outcome: "delivered" as const, verified: true }));
    const sendReconciler = new SeatAttentionReconciler({ clock: c1SystemClock, seatReader: new SqliteSeatReader(db), startupFacts: new SqliteSeatStartupFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry),
      sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, agentActivityStore: activityStore, sendVerify,
    });

    const result = await sendReconciler.clearAttention("worker@r-send");

    expect(result.ok).toBe(true);
    expect(result.clearedBy).toBe("evidence");
    expect(result.evidence?.kind).toBe("send_verify_roundtrip");
    expect(sendVerify).toHaveBeenCalledWith("worker@r-send", expect.stringContaining("liveness probe"), { verify: true });
  });

  it("does NOT clear on send-verify rendered-unconfirmed (without capture confirmation)", async () => {
    seedAttentionSeat("r-unconf", "worker@r-unconf");
    const sendVerify = vi.fn(() => Promise.resolve({ ok: true, outcome: "rendered-unconfirmed" as const, verified: false }));
    const sendReconciler = new SeatAttentionReconciler({ clock: c1SystemClock, seatReader: new SqliteSeatReader(db), startupFacts: new SqliteSeatStartupFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry),
      sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, agentActivityStore: activityStore, sendVerify,
    });

    const result = await sendReconciler.clearAttention("worker@r-unconf");

    expect(result.ok).toBe(false);
    expect(result.code).toBe("not_demonstrably_responsive");
  });

  it("does NOT clear on send-verify failure", async () => {
    seedAttentionSeat("r-fail", "worker@r-fail");
    const sendVerify = vi.fn(() => Promise.resolve({ ok: false, outcome: "failed" as const }));
    const sendReconciler = new SeatAttentionReconciler({ clock: c1SystemClock, seatReader: new SqliteSeatReader(db), startupFacts: new SqliteSeatStartupFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry),
      sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, agentActivityStore: activityStore, sendVerify,
    });

    const result = await sendReconciler.clearAttention("worker@r-fail");

    expect(result.ok).toBe(false);
    expect(result.code).toBe("not_demonstrably_responsive");
  });

  it("send-verify audit event has distinct evidence kind", async () => {
    seedAttentionSeat("r-audit-send", "worker@r-audit-send");
    const sendVerify = vi.fn(() => Promise.resolve({ ok: true, outcome: "delivered" as const, verified: true }));
    const sendReconciler = new SeatAttentionReconciler({ clock: c1SystemClock, seatReader: new SqliteSeatReader(db), startupFacts: new SqliteSeatStartupFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry),
      sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, agentActivityStore: activityStore, sendVerify,
    });

    await sendReconciler.clearAttention("worker@r-audit-send");

    const events = db.prepare("SELECT payload FROM events WHERE type = 'seat.attention_cleared'").all() as { payload: string }[];
    expect(events).toHaveLength(1);
    const payload = JSON.parse(must(events[0]).payload) as { clearedBy: string; evidence: { kind: string } };
    expect(payload.clearedBy).toBe("evidence");
    expect(payload.evidence.kind).toBe("send_verify_roundtrip");
  });

  // Capture-confirmed branch: rendered-unconfirmed + capture confirms exact probe text → clears
  it("clears on rendered-unconfirmed when capture confirms exact probe text", async () => {
    seedAttentionSeat("r-cap-ok", "worker@r-cap-ok");
    let sentProbe = "";
    const sendVerify = vi.fn((_session: string, text: string) => {
      sentProbe = text;
      return Promise.resolve({ ok: true, outcome: "rendered-unconfirmed" as const, verified: false });
    });
    const capture = vi.fn((session: string) => Promise.resolve({
      ok: true, sessionName: session, content: `some pane output\n${sentProbe}\nmore output`,
    }));
    const capReconciler = new SeatAttentionReconciler({ seatReader: new SqliteSeatReader(db), startupFacts: new SqliteSeatStartupFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry),
      sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, agentActivityStore: activityStore, sendVerify, capture,
      clock: { now: () => c1InstantOf((() => new Date(1111111111))()) },
    });

    const result = await capReconciler.clearAttention("worker@r-cap-ok");

    expect(result.ok).toBe(true);
    expect(result.clearedBy).toBe("evidence");
    expect(result.evidence?.kind).toBe("send_verify_capture_confirmed");
    expect(sentProbe).toBe("# OpenRig attention-clear liveness probe 1111111111");
    expect(capture).toHaveBeenCalledWith("worker@r-cap-ok", expect.objectContaining({ lines: expect.any(Number) as unknown }));
  });

  // Capture-confirmed branch: rendered-unconfirmed + capture does NOT contain probe text → does not clear
  it("does NOT clear on rendered-unconfirmed when capture lacks probe text", async () => {
    seedAttentionSeat("r-cap-miss", "worker@r-cap-miss");
    const sendVerify = vi.fn(() => Promise.resolve({ ok: true, outcome: "rendered-unconfirmed" as const, verified: false }));
    const capture = vi.fn((session: string) => Promise.resolve({
      ok: true, sessionName: session, content: "some unrelated pane output\nno probe here",
    }));
    const capReconciler = new SeatAttentionReconciler({ clock: c1SystemClock, seatReader: new SqliteSeatReader(db), startupFacts: new SqliteSeatStartupFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry),
      sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, agentActivityStore: activityStore, sendVerify, capture,
    });

    const result = await capReconciler.clearAttention("worker@r-cap-miss");

    expect(result.ok).toBe(false);
    expect(result.code).toBe("not_demonstrably_responsive");
  });

  // Capture-confirmed branch: rendered-unconfirmed + capture fails → does not clear
  it("does NOT clear on rendered-unconfirmed when capture fails", async () => {
    seedAttentionSeat("r-cap-fail", "worker@r-cap-fail");
    const sendVerify = vi.fn(() => Promise.resolve({ ok: true, outcome: "rendered-unconfirmed" as const, verified: false }));
    const capture = vi.fn((session: string) => Promise.resolve({
      ok: false, sessionName: session, error: "capture_failed",
    }));
    const capReconciler = new SeatAttentionReconciler({ clock: c1SystemClock, seatReader: new SqliteSeatReader(db), startupFacts: new SqliteSeatStartupFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry),
      sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, agentActivityStore: activityStore, sendVerify, capture,
    });

    const result = await capReconciler.clearAttention("worker@r-cap-fail");

    expect(result.ok).toBe(false);
    expect(result.code).toBe("not_demonstrably_responsive");
  });

  // Discriminator: stale probe in capture from a prior attempt does NOT clear
  it("does NOT clear when capture contains a stale probe from a prior attempt", async () => {
    seedAttentionSeat("r-cap-stale", "worker@r-cap-stale");
    const sendVerify = vi.fn(() => Promise.resolve({ ok: true, outcome: "rendered-unconfirmed" as const, verified: false }));
    const capture = vi.fn((session: string) => Promise.resolve({
      ok: true, sessionName: session, content: "# OpenRig attention-clear liveness probe 1111111111\nold scrollback",
    }));
    const capReconciler = new SeatAttentionReconciler({ clock: c1SystemClock, seatReader: new SqliteSeatReader(db), startupFacts: new SqliteSeatStartupFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry),
      sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, agentActivityStore: activityStore, sendVerify, capture,
    });

    const result = await capReconciler.clearAttention("worker@r-cap-stale");

    expect(result.ok).toBe(false);
    expect(result.code).toBe("not_demonstrably_responsive");
    const events = db.prepare("SELECT payload FROM events WHERE type = 'seat.attention_cleared'").all();
    expect(events).toHaveLength(0);
  });

  // Capture-confirmed audit event has distinct evidence kind
  it("capture-confirmed audit event has kind send_verify_capture_confirmed", async () => {
    seedAttentionSeat("r-cap-audit", "worker@r-cap-audit");
    let sentProbe = "";
    const sendVerify = vi.fn((_session: string, text: string) => {
      sentProbe = text;
      return Promise.resolve({ ok: true, outcome: "rendered-unconfirmed" as const, verified: false });
    });
    const capture = vi.fn((session: string) => Promise.resolve({
      ok: true, sessionName: session, content: `${sentProbe}\noutput`,
    }));
    const capReconciler = new SeatAttentionReconciler({ clock: c1SystemClock, seatReader: new SqliteSeatReader(db), startupFacts: new SqliteSeatStartupFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry),
      sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, agentActivityStore: activityStore, sendVerify, capture,
    });

    await capReconciler.clearAttention("worker@r-cap-audit");

    const events = db.prepare("SELECT payload FROM events WHERE type = 'seat.attention_cleared'").all() as { payload: string }[];
    expect(events).toHaveLength(1);
    const payload = JSON.parse(must(events[0]).payload) as { clearedBy: string; evidence: { kind: string } };
    expect(payload.clearedBy).toBe("evidence");
    expect(payload.evidence.kind).toBe("send_verify_capture_confirmed");
  });

  // No event on no-op
  it("does NOT emit event when not clearing", async () => {
    seedAttentionSeat("r11", "worker@r11");

    await reconciler.clearAttention("worker@r11");

    const events = db.prepare("SELECT payload FROM events WHERE type = 'seat.attention_cleared'").all();
    expect(events).toHaveLength(0);
  });

  // OPR.0.4.0.16 — derived-class tests
  function seedDerivedAttentionSeat(rigName: string, sessionName: string): { rigId: string; nodeId: string; sessionId: string; attemptId: number } {
    const rig = rigRepo.createRig(rigName);
    const node = rigRepo.addNode(rig.id, mintLogicalId("worker"), { role: "worker", runtime: "claude-code" });
    const session = sessionRegistry.registerSession(node.id, mintSessionName(sessionName));
    forceStartupStatus(sessionRegistry, session.id, "ready");
    forceSessionStatus(sessionRegistry, session.id, "running");
    const started = eventBus.emit({ type: "restore.started", rigId: rig.id, snapshotId: "snap-1" });
    // Seed a failed restore outcome
    eventBus.emit({
      type: "restore.completed",
      rigId: rig.id,
      snapshotId: "snap-1",
      result: { snapshotId: "snap-1", preRestoreSnapshotId: "snap-0", rigResult: "failed", nodes: [{ nodeId: node.id, logicalId: mintLogicalId("worker"), status: "failed" }], warnings: [] },
    });
    return { rigId: rig.id, nodeId: node.id, sessionId: session.id, attemptId: started.seq };
  }

  function strictDerivedReconciler(clock: Clock = c1SystemClock) {
    return new SeatAttentionReconciler({ clock, seatReader: new SqliteSeatReader(db), startupFacts: new SqliteSeatStartupFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry),
      sessionRegistry, sessionRecords: sessionRegistry.sessionRecords,
      eventBus,
      agentActivityStore: activityStore,
      rotationStore: new SqliteSeatRotationStore(db),
      reconcileRestoreOutcome: (rigId, nodeId) => {
        const started = db.prepare(
          "SELECT seq FROM events WHERE rig_id = ? AND type = 'restore.started' ORDER BY seq DESC LIMIT 1",
        ).get(rigId) as { seq: number };
        const completed = db.prepare(
          "SELECT payload FROM events WHERE rig_id = ? AND type = 'restore.completed' AND seq > ? ORDER BY seq DESC LIMIT 1",
        ).get(rigId, started.seq) as { payload: string };
        const node = must((JSON.parse(completed.payload) as { result: { nodes: { nodeId: string; status: "failed" | "attention_required" }[] } })
          .result.nodes.find((entry) => entry.nodeId === nodeId));
        const evidence = { tmux: true, fgProcess: "claude", resumeTokenUsed: true, paneState: "usable" as const };
        eventBus.emit({
          type: "restore.outcome_reconciled",
          rigId,
          nodeId,
          attemptId: started.seq,
          from: node.status,
          to: "operator_recovered",
          evidence,
        });
        return Promise.resolve({ ok: true as const, attemptId: started.seq, from: node.status, to: "operator_recovered" as const, evidence });
      },
    });
  }

  it("does not emit attention cleared when a strict restore seat write is refused", async () => {
    const { rigId, nodeId, sessionId } = seedDerivedAttentionSeat("refused-strict", "worker@refused-strict");
    forceStartupStatus(sessionRegistry, sessionId, "attention_required");
    emitActivity(rigId, nodeId, "worker@refused-strict", "running");
    const write = vi.spyOn(SqliteSeatWriter.prototype, "markStartup").mockReturnValue({ kind: "refused", reason: "fixture refusal" });
    try {
      await strictDerivedReconciler().clearAttention("worker@refused-strict");
      expect(db.prepare("SELECT type FROM events WHERE node_id = ? AND type = 'seat.attention_cleared'").all(nodeId)).toEqual([]);
    } finally { write.mockRestore(); }
  });

  it("OPR.0.5.9.14: scopes a derived clear to the real restore attempt", async () => {
    const { rigId, nodeId, attemptId } = seedDerivedAttentionSeat("r-attempt-scoped", "worker@r-attempt-scoped");
    emitActivity(rigId, nodeId, "worker@r-attempt-scoped", "running");
    const derivedReconciler = strictDerivedReconciler();

    const result = await derivedReconciler.clearAttention("worker@r-attempt-scoped");

    expect(result.ok).toBe(true);
    const events = db.prepare("SELECT payload FROM events WHERE type = 'restore.outcome_reconciled'").all() as { payload: string }[];
    expect(events).toHaveLength(1);
    expect((JSON.parse(must(events[0]).payload) as { attemptId: string }).attemptId).toBe(attemptId);
  });

  it("OPR.0.5.9.14: preserves generic reconciliation for a subset restore with no attempt receipt", async () => {
    const rig = rigRepo.createRig("r-subset-derived");
    const node = rigRepo.addNode(rig.id, mintLogicalId("worker"), { role: "worker", runtime: "claude-code" });
    const session = sessionRegistry.registerSession(node.id, mintSessionName("worker@r-subset-derived"));
    forceStartupStatus(sessionRegistry, session.id, "ready");
    forceSessionStatus(sessionRegistry, session.id, "running");
    eventBus.emit({
      type: "restore.subset_completed",
      rigId: rig.id,
      snapshotId: "snap-subset",
      result: {
        snapshotId: "snap-subset",
        preRestoreSnapshotId: null,
        rigResult: "partially_restored",
        nodes: [{ nodeId: node.id, logicalId: mintLogicalId("worker"), status: "attention_required" }],
        warnings: [],
      },
    });
    emitActivity(rig.id, node.id, "worker@r-subset-derived", "running");
    const strict = vi.fn();
    const subsetReconciler = new SeatAttentionReconciler({ clock: c1SystemClock, seatReader: new SqliteSeatReader(db), startupFacts: new SqliteSeatStartupFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry),
      sessionRegistry, sessionRecords: sessionRegistry.sessionRecords,
      eventBus,
      agentActivityStore: activityStore,
      rotationStore: new SqliteSeatRotationStore(db),
      reconcileRestoreOutcome: strict,
    });

    const result = await subsetReconciler.clearAttention("worker@r-subset-derived");

    expect(result.ok).toBe(true);
    expect(strict).not.toHaveBeenCalled();
    expect(result.clearedClasses).toContain("restore_outcome");
    const events = db.prepare("SELECT payload FROM events WHERE type = 'restore.outcome_reconciled'").all() as { payload: string }[];
    expect(events).toHaveLength(1);
    expect(JSON.parse(must(events[0]).payload)).toMatchObject({ attemptId: 0, from: "attention_required" });

    const repeated = await subsetReconciler.clearAttention("worker@r-subset-derived");
    expect(repeated).toMatchObject({ ok: false, code: "not_in_attention" });
    expect(db.prepare("SELECT payload FROM events WHERE type = 'restore.outcome_reconciled'").all()).toHaveLength(1);
  });

  it("OPR.0.4.0.16: clears derived-only class (startupStatus=ready + restoreOutcome=failed+running)", async () => {
    const { rigId, nodeId } = seedDerivedAttentionSeat("r-derived", "worker@r-derived");
    emitActivity(rigId, nodeId, "worker@r-derived", "running");
    const derivedReconciler = strictDerivedReconciler();

    const result = await derivedReconciler.clearAttention("worker@r-derived");

    expect(result.ok).toBe(true);
    expect(result.clearedClasses).toContain("restore_outcome");
    expect(result.clearedClasses).not.toContain("startup_status");

    const reconcileEvents = db.prepare("SELECT payload FROM events WHERE type = 'restore.outcome_reconciled'").all() as { payload: string }[];
    expect(reconcileEvents).toHaveLength(1);
    const payload = JSON.parse(must(reconcileEvents[0]).payload) as { to: string; from: string; nodeId: string };
    expect(payload.to).toBe("operator_recovered");
    expect(payload.from).toBe("failed");
    expect(payload.nodeId).toBe(nodeId);
  });

  it("OPR.0.5.9.14: refuses derived-class clear without strict evidence even with operator attestation", async () => {
    seedDerivedAttentionSeat("r-derived-refuse", "worker@r-derived-refuse");
    const derivedReconciler = new SeatAttentionReconciler({ clock: c1SystemClock, seatReader: new SqliteSeatReader(db), startupFacts: new SqliteSeatStartupFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry),
      sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, agentActivityStore: activityStore, rotationStore: new SqliteSeatRotationStore(db),
    });

    const result = await derivedReconciler.clearAttention("worker@r-derived-refuse", { reason: "operator verified" });

    expect(result.ok).toBe(false);
    expect(result.code).toBe("not_demonstrably_responsive");
    const events = db.prepare("SELECT payload FROM events WHERE type = 'restore.outcome_reconciled'").all();
    expect(events).toHaveLength(0);
  });

  it("OPR.0.4.0.16: clears both classes when startupStatus + restoreOutcome both in attention", async () => {
    const rig = rigRepo.createRig("r-both");
    const node = rigRepo.addNode(rig.id, mintLogicalId("worker"), { role: "worker", runtime: "claude-code" });
    const session = sessionRegistry.registerSession(node.id, mintSessionName("worker@r-both"));
    forceStartupStatus(sessionRegistry, session.id, "attention_required");
    forceSessionStatus(sessionRegistry, session.id, "running");
    eventBus.emit({ type: "restore.started", rigId: rig.id, snapshotId: "snap-1" });
    eventBus.emit({
      type: "restore.completed",
      rigId: rig.id, snapshotId: "snap-1",
      result: { snapshotId: "snap-1", preRestoreSnapshotId: "snap-0", rigResult: "failed", nodes: [{ nodeId: node.id, logicalId: mintLogicalId("worker"), status: "failed" }], warnings: [] },
    });
    emitActivity(rig.id, node.id, "worker@r-both", "running");
    const stampedAt = instantOf(new Date("2001-02-03T04:05:07.000Z"));
    const bothReconciler = strictDerivedReconciler({ now: () => stampedAt });

    expect(completedAtOf(session.id)).toBeNull();
    const result = await bothReconciler.clearAttention("worker@r-both");

    expect(result.ok).toBe(true);
    expect(completedAtOf(session.id), "the strict-restore clear stamps startup_completed_at").toBe(stampedAt);
    expect(result.clearedClasses).toContain("startup_status");
    expect(result.clearedClasses).toContain("restore_outcome");
  });

  it("OPR.0.5.9.14: operator attestation cannot bypass strict restore lineage", async () => {
    const { attemptId } = seedDerivedAttentionSeat("r-derived-attest", "worker@r-derived-attest");
    const derivedReconciler = strictDerivedReconciler();

    const result = await derivedReconciler.clearAttention("worker@r-derived-attest", { reason: "operator verified" });

    expect(result.ok).toBe(true);
    expect(result.clearedBy).toBe("evidence");
    expect(result.clearedClasses).toContain("restore_outcome");
    const events = db.prepare("SELECT payload FROM events WHERE type = 'restore.outcome_reconciled'").all() as { payload: string }[];
    expect(events).toHaveLength(1);
    const payload = JSON.parse(must(events[0]).payload) as { from: string; attemptId: string; evidence: { resumeTokenUsed: boolean } };
    expect(payload.from).toBe("failed");
    expect(payload.attemptId).toBe(attemptId);
    expect(payload.evidence.resumeTokenUsed).toBe(true);
  });

  it("OPR.0.5.9.14: clearAttention returns the strict attempt evidence on its JSON surface", async () => {
    const { rigId, nodeId, attemptId } = seedDerivedAttentionSeat("r-derived-surface", "worker@r-derived-surface");
    emitActivity(rigId, nodeId, "worker@r-derived-surface", "running");
    const surfaceReconciler = strictDerivedReconciler();

    const result = await surfaceReconciler.clearAttention("worker@r-derived-surface");

    expect(result.ok).toBe(true);
    expect(result.clearedClasses).toContain("restore_outcome");
    expect(result.derivedEvidence).toBeDefined();
    expect(result.derivedEvidence).toMatchObject({
      source: "restore_runtime_truth",
      attemptId,
      tmux: true,
      fgProcess: "claude",
      resumeTokenUsed: true,
      paneState: "usable",
    });
    expect(must(result.derivedEvidence).runtimeCwdVerified).toBeUndefined();
  });

  it("OPR.0.5.9.14: operator attestation still returns strict attempt evidence", async () => {
    const { attemptId } = seedDerivedAttentionSeat("r-derived-attest-surface", "worker@r-derived-attest-surface");
    const surfaceReconciler = strictDerivedReconciler();

    const result = await surfaceReconciler.clearAttention("worker@r-derived-attest-surface", { reason: "verified manually" });

    expect(result.ok).toBe(true);
    expect(result.clearedBy).toBe("evidence");
    expect(result.derivedEvidence).toMatchObject({ source: "restore_runtime_truth", attemptId });
  });

  it("OPR.0.5.9.14: refuses a non-running derived outcome when strict live lineage is absent", async () => {
    const rig = rigRepo.createRig("r-nonrun-attn");
    const node = rigRepo.addNode(rig.id, mintLogicalId("worker"), { role: "worker", runtime: "claude-code" });
    const session = sessionRegistry.registerSession(node.id, mintSessionName("worker@r-nonrun-attn"));
    forceStartupStatus(sessionRegistry, session.id, "ready");
    // Session is exited, not running
    forceSessionStatus(sessionRegistry, session.id, "exited");
    // Seed restoreOutcome=attention_required
    eventBus.emit({
      type: "restore.completed",
      rigId: rig.id, snapshotId: "snap-1",
      result: { snapshotId: "snap-1", preRestoreSnapshotId: "snap-0", rigResult: "failed",
        nodes: [{ nodeId: node.id, logicalId: mintLogicalId("worker"), status: "attention_required" }], warnings: [] },
    });
    const nonrunReconciler = new SeatAttentionReconciler({ clock: c1SystemClock, seatReader: new SqliteSeatReader(db), startupFacts: new SqliteSeatStartupFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry),
      sessionRegistry, sessionRecords: sessionRegistry.sessionRecords,
      eventBus,
      agentActivityStore: activityStore,
      rotationStore: new SqliteSeatRotationStore(db),
      reconcileRestoreOutcome: () => Promise.resolve({
        ok: false,
        code: "tmux_session_missing",
        detail: "Tmux session is not currently alive.",
      }),
    });

    const result = await nonrunReconciler.clearAttention("worker@r-nonrun-attn", { reason: "manually verified" });

    expect(result.ok).toBe(false);
    expect(result.detail).toContain("tmux_session_missing");
    const events = db.prepare("SELECT payload FROM events WHERE type = 'restore.outcome_reconciled'").all() as { payload: string }[];
    expect(events).toHaveLength(0);
  });

  it("OF-136: an unreadable saved reconciliation event is answered with its own guidance, not the resume-token recovery", async () => {
    const rig = rigRepo.createRig("r-unreadable-prior");
    const node = rigRepo.addNode(rig.id, mintLogicalId("worker"), { role: "worker", runtime: "claude-code" });
    const session = sessionRegistry.registerSession(node.id, mintSessionName("worker@r-unreadable-prior"));
    forceStartupStatus(sessionRegistry, session.id, "ready");
    forceSessionStatus(sessionRegistry, session.id, "exited");
    eventBus.emit({
      type: "restore.completed",
      rigId: rig.id, snapshotId: "snap-1",
      result: { snapshotId: "snap-1", preRestoreSnapshotId: "snap-0", rigResult: "failed",
        nodes: [{ nodeId: node.id, logicalId: mintLogicalId("worker"), status: "attention_required" }], warnings: [] },
    });
    const unreadableReconciler = new SeatAttentionReconciler({ clock: c1SystemClock, seatReader: new SqliteSeatReader(db), startupFacts: new SqliteSeatStartupFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry),
      sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, agentActivityStore: activityStore, rotationStore: new SqliteSeatRotationStore(db),
      reconcileRestoreOutcome: () => Promise.resolve({ ok: false, code: "prior_reconciliation_unreadable", detail: "Saved events row 7 is not readable JSON." }),
    });

    const result = await unreadableReconciler.clearAttention("worker@r-unreadable-prior", { reason: "manually verified" });

    expect(result.ok).toBe(false);
    expect(result.detail).toContain("prior_reconciliation_unreadable");
    expect(result.detail).toContain("Repair that event row, or run a new restore");
    expect(result.detail).not.toContain("set-resume-token");
  });

  // REV1 REGRESSION: non-running restoreOutcome=failed does NOT trigger derived class
  it("OPR.0.4.0.16: non-running restoreOutcome=failed does NOT clear derived class (mirrors deriveNodeLifecycleState)", async () => {
    const rig = rigRepo.createRig("r-nonrun-failed");
    const node = rigRepo.addNode(rig.id, mintLogicalId("worker"), { role: "worker", runtime: "claude-code" });
    const session = sessionRegistry.registerSession(node.id, mintSessionName("worker@r-nonrun-failed"));
    forceStartupStatus(sessionRegistry, session.id, "ready");
    forceSessionStatus(sessionRegistry, session.id, "exited");
    eventBus.emit({
      type: "restore.completed",
      rigId: rig.id, snapshotId: "snap-1",
      result: { snapshotId: "snap-1", preRestoreSnapshotId: "snap-0", rigResult: "failed",
        nodes: [{ nodeId: node.id, logicalId: mintLogicalId("worker"), status: "failed" }], warnings: [] },
    });
    const nonrunReconciler = new SeatAttentionReconciler({ clock: c1SystemClock, seatReader: new SqliteSeatReader(db), startupFacts: new SqliteSeatStartupFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry),
      sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, agentActivityStore: activityStore, rotationStore: new SqliteSeatRotationStore(db),
    });

    const result = await nonrunReconciler.clearAttention("worker@r-nonrun-failed", { reason: "test" });

    expect(result.ok).toBe(false);
    expect(result.code).toBe("not_in_attention");
  });
});
