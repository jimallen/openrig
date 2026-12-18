import { systemClock } from "../src/adapters/system-clock.js";
import { composeNodeLauncher } from "../src/adapters/sqlite-lifecycle-a-composition.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { nodeProjectRigFiles } from "../src/adapters/node-project-rig-files.js";
import { nodeCwdFs } from "../src/adapters/node-cwd-fs.js";
import { nodeCodexSeatHomeFs } from "../src/adapters/node-codex-seat-home-fs.js";
import { SqlitePsProjectionFacts } from "../src/adapters/sqlite-ps-projection-facts.js";
import { testLifecycleDeps } from "./helpers/seat-persistence.js";
import { seatPersistence } from "./helpers/seat-persistence.js";
import { testSeatStartupPorts } from "./helpers/seat-startup-ports.js";
// S5 (OPR.0.5.4.5) — seat-lifecycle verb surface: set-model / stop / clean.
// RED-first pins for the three KI-5.3-9 gaps. The gap-3 defect (a dead managed
// seat is permanently `already_bound`) is demonstrated inside the P5 pin against
// the real NodeLauncher, so the committed RED models the runtime relation, not a
// fixture of the author's imagination.
import { TMP_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { TmuxAdapter, type TmuxResult } from "../src/adapters/tmux.js";
import { SeatLifecycleService } from "../src/domain/seat-lifecycle-service.js";
import { PsProjectionService } from "../src/domain/ps-projection.js";

import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { forceStartupStatus } from "./helpers/force-startup-status.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { testLaunchGenerations } from "./helpers/launch-generations.js";
import { updateResumeToken } from "./helpers/update-resume-token.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { stubOf } from "./helpers/tmux-stub.js";

import { clearSeatBinding, seedSeatBinding } from "./helpers/test-seat-binding.js";
import { must } from "./helpers/must.js";
interface FakeTmux {
  adapter: TmuxAdapter;
  killed: string[];
  setAlive(name: string, alive: boolean): void;
  failProbeFor(name: string): void;
}

function fakeTmux(): FakeTmux {
  const alive: Map<string, boolean> = new Map();
  const failing: Set<string> = new Set();
  const killed: string[] = [];
  const adapter = stubOf<TmuxAdapter>({
    createSession: () => Promise.resolve({ ok: true as const }),
    killSession: (name: string): Promise<TmuxResult> => {
      killed.push(name);
      alive.set(name, false);
      return Promise.resolve({ ok: true as const });
    },
    hasSession: (name: string): Promise<boolean> => {
      if (failing.has(name)) return Promise.reject(new Error("tmux probe failed (injected)"));
      return Promise.resolve(alive.get(name) ?? false);
    },
    // Classified probe (OPR.0.5.4.2): this fake models POSITIVE evidence only —
    // present/absent from the liveness map, and an UNEXPECTED throw for the
    // injected-failure set (the service must fail closed on it). The
    // transport_unavailable class is deliberately NOT expressible here; blip
    // behavior is pinned against the REAL adapter below (fix r1, row 9baac99f).
    probeSession: (name: string): Promise<{ state: "present" } | { state: "absent" }> => {
      if (failing.has(name)) return Promise.reject(new Error("tmux probe failed (injected)"));
      return Promise.resolve((alive.get(name) ?? false) ? { state: "present" } : { state: "absent" });
    },
    listSessions: () => Promise.resolve([]),
    listWindows: () => Promise.resolve([]),
    listPanes: () => Promise.resolve([]),
    sendText: () => Promise.resolve({ ok: true as const }),
    sendKeys: () => Promise.resolve({ ok: true as const }),
    setSessionOption: () => Promise.resolve({ ok: true as const }),
  });
  return {
    adapter,
    killed,
    setAlive: (name, isAlive) => alive.set(name, isAlive),
    failProbeFor: (name) => failing.add(name),
  };
}

/** Byte-level lineage snapshot: everything the clean/set-model verbs must never touch. */
function lineageSnapshot(db: Database.Database, nodeId: string) {
  return {
    sessionRows: db.prepare(
      "SELECT id, session_name, resume_token, resume_type FROM sessions WHERE node_id = ? ORDER BY id",
    ).all(nodeId),
    tenureCount: (db.prepare(
      "SELECT COUNT(*) AS c FROM occupant_tenures WHERE node_id = ?",
    ).get(nodeId) as { c: number }).c,
    nodeRow: db.prepare("SELECT id, logical_id, model FROM nodes WHERE id = ?").get(nodeId),
  };
}

function eventsOfType(db: Database.Database, type: string): Record<string, unknown>[] {
  const rows = db.prepare("SELECT payload FROM events WHERE type = ? ORDER BY seq").all(type) as { payload: string }[];
  return rows.map((r) => JSON.parse(r.payload) as Record<string, unknown>);
}

describe("SeatLifecycleService", () => {
  let db: Database.Database;
  let rigRepo: RigRepository;
  let sessionRegistry: SessionRegistry;
  let eventBus: EventBus;
  let tmux: FakeTmux;
  let service: SeatLifecycleService;

  beforeEach(() => {
    db = createFullTestDb();
    rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
    eventBus = new EventBus(new SqliteRigEventLog(db));
    tmux = fakeTmux();
    service = new SeatLifecycleService(testLifecycleDeps({ ...seatPersistence(db), ...testSeatStartupPorts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), sessionRecords: new SqliteSessionRecords(db), host: fixedHostEnvironment(),
      inventory: inventoryOver(db),
      rigRepo,
      eventBus,
      tmuxAdapter: tmux.adapter,
    }));
  });

  afterEach(() => {
    db.close();
  });

  /** One live managed seat: node + running session + binding + live tmux. */
  function seatFixture(rigName: string, logicalId: string, opts?: { model?: string; origin?: "claimed" }) {
    const existing = rigRepo.findRigsByName(rigName)[0] ?? rigRepo.createRig(rigName);
    const sessionName = `${logicalId.replace(".", "-")}@${rigName}`;
    const node = rigRepo.addNode(existing.id, mintLogicalId(logicalId), {
      runtime: "claude-code",
      cwd: "/project",
      model: opts?.model ?? "fable",
    });
    const session = opts?.origin === "claimed"
      ? sessionRegistry.registerClaimedSession(node.id, sessionName)
      : sessionRegistry.registerSession(node.id, mintSessionName(sessionName));
    forceSessionStatus(sessionRegistry, session.id, "running");
    updateResumeToken(sessionRegistry, session.id, "claude_session_id", "resume-uuid-1234", "hook");
    seedSeatBinding(sessionRegistry, node.id, { attachmentType: "tmux", tmuxSession: sessionName, tmuxPane: "%1" });
    tmux.setAlive(sessionName, true);
    return { rig: existing, node, session, sessionName };
  }

  // ---- P1 / P2 — set-model ----

  it("P1: set-model persists nodes.model and emits one audited node.model_changed event", async () => {
    const { rig, node, sessionName } = seatFixture("s5-rig", "dev.impl", { model: "fable" });

    const result = await service.setModel({
      seatRef: sessionName,
      model: "claude-fable-5",
      reason: "alias migration to canonical id",
      operator: "orch-lead@s5-rig",
    });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.message);
    expect(result.from).toBe("fable");
    expect(result.to).toBe("claude-fable-5");
    expect(result.changed).toBe(true);

    const persisted = must(must(rigRepo.getRig(rig.id)).nodes.find((n) => n.id === node.id));
    expect(persisted.model).toBe("claude-fable-5");

    const events = eventsOfType(db, "node.model_changed");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      rigId: rig.id,
      nodeId: node.id,
      logicalId: "dev.impl",
      from: "fable",
      to: "claude-fable-5",
      reason: "alias migration to canonical id",
      operator: "orch-lead@s5-rig",
    });
  });

  it("set-model refuses if the seat disappears after resolution", async () => {
    const { sessionName } = seatFixture("s5-rig", "dev.impl", { model: "fable" });
    const changeModel = vi.spyOn(SqliteSeatWriter.prototype, "changeModel").mockReturnValueOnce({ kind: "no-seat" });
    try {
      const result = await service.setModel({ seatRef: sessionName, model: "new-model", reason: "change model" });
      expect(changeModel).toHaveBeenCalledOnce();
      expect(result).toMatchObject({ ok: false, code: "seat_not_found", message: `Seat "${sessionName}" resolved to a node that no longer exists.` });
      expect(eventsOfType(db, "node.model_changed")).toHaveLength(0);
    } finally {
      changeModel.mockRestore();
    }
  });

  it("P1: set-model with the already-persisted value is changed:false and emits nothing", async () => {
    const { sessionName } = seatFixture("s5-rig", "dev.impl", { model: "claude-fable-5" });

    const result = await service.setModel({ seatRef: sessionName, model: "claude-fable-5", reason: "no-op check" });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.message);
    expect(result.changed).toBe(false);
    expect(eventsOfType(db, "node.model_changed")).toHaveLength(0);
  });

  it("P2: set-model leaves session lineage byte-identical (sessions + occupant_tenures + resume token)", async () => {
    const { node, sessionName } = seatFixture("s5-rig", "dev.impl", { model: "fable" });
    const before = lineageSnapshot(db, node.id);

    const result = await service.setModel({ seatRef: sessionName, model: "claude-fable-5", reason: "alias migration" });
    expect(result.ok).toBe(true);

    const after = lineageSnapshot(db, node.id);
    expect(after.sessionRows).toEqual(before.sessionRows);
    expect(after.tenureCount).toBe(before.tenureCount);
    // The ONLY node-row change is the model column.
    expect(after.nodeRow).toEqual({ ...(before.nodeRow as Record<string, unknown>), model: "claude-fable-5" });
  });

  it("set-model refusals are loud and mutation-free", async () => {
    const { rig, node, sessionName } = seatFixture("s5-rig", "dev.impl", { model: "fable" });

    const missingModel = await service.setModel({ seatRef: sessionName, model: "   ", reason: "x" });
    expect(missingModel.ok).toBe(false);
    if (missingModel.ok) throw new Error("expected refusal");
    expect(missingModel.code).toBe("missing_model");

    for (const badModel of [
      "claude opus 4",
      "claude\topus",
      "claude\nopus",
      "claude-opus-4-6 --fork-session --session-id 99999999-9999-4999-8999-999999999999",
      "--fork-session",
    ]) {
      const invalidModel = await service.setModel({ seatRef: sessionName, model: badModel, reason: "x" });
      expect(invalidModel.ok, badModel).toBe(false);
      if (invalidModel.ok) throw new Error("expected refusal");
      expect(invalidModel.code).toBe("invalid_model");
      expect(invalidModel.message).toMatch(/whitespace|start with "-"/i);
    }

    const missingReason = await service.setModel({ seatRef: sessionName, model: "claude-fable-5", reason: "" });
    expect(missingReason.ok).toBe(false);
    if (missingReason.ok) throw new Error("expected refusal");
    expect(missingReason.code).toBe("missing_reason");

    const notFound = await service.setModel({ seatRef: "ghost-seat@s5-rig", model: "claude-fable-5", reason: "x" });
    expect(notFound.ok).toBe(false);
    if (notFound.ok) throw new Error("expected refusal");
    expect(notFound.code).toBe("seat_not_found");

    // Same logical id in two rigs, bare ref → ambiguous, with the matches listed.
    seatFixture("s5-rig-b", "dev.impl", { model: "fable" });
    const ambiguous = await service.setModel({ seatRef: "dev.impl", model: "claude-fable-5", reason: "x" });
    expect(ambiguous.ok).toBe(false);
    if (ambiguous.ok) throw new Error("expected refusal");
    expect(ambiguous.code).toBe("seat_ambiguous");
    expect(ambiguous.matches?.length).toBe(2);

    // No mutation happened anywhere along the refusals.
    const persisted = must(must(rigRepo.getRig(rig.id)).nodes.find((n) => n.id === node.id));
    expect(persisted.model).toBe("fable");
    expect(eventsOfType(db, "node.model_changed")).toHaveLength(0);
  });

  // ---- P3 / P4 — stop ----

  it("P3: stop kills exactly the target seat; the sibling's session, binding and tmux survive", async () => {
    const a = seatFixture("s5-rig", "dev.impla");
    const b = seatFixture("s5-rig", "dev.implb");

    const result = await service.stopSeat({ seatRef: a.sessionName, reason: "single-seat stop test", operator: "op@rig" });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.message);
    expect(tmux.killed).toEqual([a.sessionName]);

    const aSession = db.prepare("SELECT status FROM sessions WHERE id = ?").get(a.session.id) as { status: string };
    expect(aSession.status).toBe("exited");
    expect(sessionRegistry.getBindingForNode(a.node.id)).toBeNull();

    const bSession = db.prepare("SELECT status FROM sessions WHERE id = ?").get(b.session.id) as { status: string };
    expect(bSession.status).toBe("running");
    expect(sessionRegistry.getBindingForNode(b.node.id)).not.toBeNull();

    const events = eventsOfType(db, "session.stopped");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ nodeId: a.node.id, sessionName: a.sessionName, reason: "single-seat stop test", operator: "op@rig" });
  });

  describe("intentional stop in the rig lifecycle", () => {
    function summary(rigId: string) {
      return must(new PsProjectionService({ clock: systemClock, facts: new SqlitePsProjectionFacts(db), inventory: inventoryOver(db) }).getEntries().find((entry) => entry.rigId === rigId));
    }

    it("keeps a rig running after stopping an on-demand seat, with truthful process counts", async () => {
      const stopped = seatFixture("on-demand", "dev.qa");
      seatFixture("on-demand", "dev.impl");
      const lineage = lineageSnapshot(db, stopped.node.id);

      expect((await service.stopSeat({ seatRef: stopped.sessionName, reason: "wait for the next review" })).ok).toBe(true);

      expect(summary(stopped.rig.id)).toMatchObject({
        lifecycleState: "running", status: "partial", nodeCount: 2, runningCount: 1,
      });
      expect(inventoryOver(db).ofRig(stopped.rig.id).find((entry) => entry.nodeId === stopped.node.id)).toMatchObject({
        sessionStatus: "exited", intentionallyStopped: true,
      });
      expect(lineageSnapshot(db, stopped.node.id)).toEqual(lineage);
      // Reconstruct the reader after pruning audit events: intent is durable state.
      db.prepare("DELETE FROM events").run();
      expect(summary(stopped.rig.id).lifecycleState).toBe("running");
    });

    it("does not hide an exit between the live probe and the kill", async () => {
      const stopped = seatFixture("stop-race", "dev.qa");
      seatFixture("stop-race", "dev.impl");
      const killSession = vi.spyOn(tmux.adapter, "killSession").mockImplementationOnce(() => {
        tmux.setAlive(stopped.sessionName, false);
        return Promise.resolve({ ok: false, code: "session_not_found", message: "session exited before kill" });
      });

      expect((await service.stopSeat({ seatRef: stopped.sessionName, reason: "pause review" })).ok).toBe(true);
      expect(killSession).toHaveBeenCalledWith(stopped.sessionName);
      expect(summary(stopped.rig.id)).toMatchObject({
        lifecycleState: "degraded", status: "partial", nodeCount: 2, runningCount: 1,
      });
      expect(inventoryOver(db).ofRig(stopped.rig.id).find((entry) => entry.nodeId === stopped.node.id)).toMatchObject({
        sessionStatus: "exited", intentionallyStopped: false,
      });
      expect(sessionRegistry.getBindingForNode(stopped.node.id)).toBeNull();
    });

    it("does not leave a stopped seat's old startup prompt in the rig lifecycle", async () => {
      const stopped = seatFixture("stop-prompt", "dev.qa");
      seatFixture("stop-prompt", "dev.impl");
      forceStartupStatus(sessionRegistry, stopped.session.id, "attention_required");
      expect(summary(stopped.rig.id).lifecycleState).toBe("attention_required");

      expect((await service.stopSeat({ seatRef: stopped.sessionName, reason: "do not run this seat now" })).ok).toBe(true);
      expect(summary(stopped.rig.id).lifecycleState).toBe("running");
    });

    it("keeps the whole rig stopped when every seat was intentionally stopped", async () => {
      const first = seatFixture("all-stopped", "dev.qa");
      const second = seatFixture("all-stopped", "dev.impl");
      await service.stopSeat({ seatRef: first.sessionName, reason: "pause review" });
      await service.stopSeat({ seatRef: second.sessionName, reason: "pause implementation" });
      expect(summary(first.rig.id)).toMatchObject({ lifecycleState: "stopped", status: "stopped", runningCount: 0 });
    });

    it("still reports a crashed sibling and a live sibling needing attention", async () => {
      const stopped = seatFixture("mixed-stops", "dev.qa");
      const crashed = seatFixture("mixed-stops", "dev.impl");
      const live = seatFixture("mixed-stops", "dev.lead");
      await service.stopSeat({ seatRef: stopped.sessionName, reason: "pause review" });
      sessionRegistry.markDetached(crashed.session.id);
      clearSeatBinding(sessionRegistry, crashed.node.id);

      expect(summary(stopped.rig.id).lifecycleState).toBe("degraded");
      forceStartupStatus(sessionRegistry, live.session.id, "attention_required");
      expect(summary(stopped.rig.id).lifecycleState).toBe("attention_required");
    });

    it("does not carry stop intent into a new session on the same seat", async () => {
      const stopped = seatFixture("new-occupant", "dev.qa");
      seatFixture("new-occupant", "dev.impl");
      await service.stopSeat({ seatRef: stopped.sessionName, reason: "pause review" });
      expect(summary(stopped.rig.id).lifecycleState).toBe("running");

      const replacement = sessionRegistry.registerSession(stopped.node.id, mintSessionName(stopped.sessionName));
      forceSessionStatus(sessionRegistry, replacement.id, "running");
      sessionRegistry.markDetached(replacement.id);
      expect(summary(stopped.rig.id).lifecycleState).toBe("degraded");
      expect(inventoryOver(db).ofRig(stopped.rig.id).find((entry) => entry.nodeId === stopped.node.id)?.intentionallyStopped).not.toBe(true);
    });

    it("does not reuse stop intent for an ordinary exit after resuming the same session", async () => {
      const stopped = seatFixture("same-session", "dev.qa");
      seatFixture("same-session", "dev.impl");
      await service.stopSeat({ seatRef: stopped.sessionName, reason: "pause review" });
      expect(summary(stopped.rig.id).lifecycleState).toBe("running");

      forceSessionStatus(sessionRegistry, stopped.session.id, "running");
      forceSessionStatus(sessionRegistry, stopped.session.id, "exited");
      expect(summary(stopped.rig.id).lifecycleState).toBe("degraded");
      expect(inventoryOver(db).ofRig(stopped.rig.id).find((entry) => entry.nodeId === stopped.node.id)?.intentionallyStopped).not.toBe(true);
    });

    it("does not exempt a stopped session after a replacement binding appears", async () => {
      const stopped = seatFixture("rebound-seat", "dev.qa");
      seatFixture("rebound-seat", "dev.impl");
      await service.stopSeat({ seatRef: stopped.sessionName, reason: "pause review" });
      seedSeatBinding(sessionRegistry, stopped.node.id, {
        attachmentType: "tmux", tmuxSession: stopped.sessionName, tmuxPane: "%replacement",
      });

      expect(summary(stopped.rig.id).lifecycleState).toBe("degraded");
      expect(inventoryOver(db).ofRig(stopped.rig.id).find((entry) => entry.nodeId === stopped.node.id)?.intentionallyStopped).toBe(false);
    });

    it("does not turn cleaning an already-dead seat into an intentional stop", async () => {
      const dead = seatFixture("dead-clean", "dev.qa");
      seatFixture("dead-clean", "dev.impl");
      tmux.setAlive(dead.sessionName, false);
      expect((await service.cleanSeat({ seatRef: dead.sessionName, reason: "clean stale binding" })).ok).toBe(true);
      expect(summary(dead.rig.id).lifecycleState).toBe("degraded");
      expect(inventoryOver(db).ofRig(dead.rig.id).find((entry) => entry.nodeId === dead.node.id)?.intentionallyStopped).not.toBe(true);
    });

    it("does not persist stop intent when the audited stop transaction fails", async () => {
      const stopped = seatFixture("failed-stop", "dev.qa");
      seatFixture("failed-stop", "dev.impl");
      // pocg.9.25b2: the audit append now runs in the seat writer's transaction; the failure is injected there, at the events table.
      db.exec("CREATE TRIGGER test_fail_events BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END;");

      await expect(service.stopSeat({ seatRef: stopped.sessionName, reason: "pause review" })).rejects.toThrow("audit unavailable");
      const entry = must(inventoryOver(db).ofRig(stopped.rig.id).find((node) => node.nodeId === stopped.node.id));
      expect(entry.sessionStatus).toBe("running");
      expect(entry.intentionallyStopped).not.toBe(true);
      expect(sessionRegistry.getBindingForNode(stopped.node.id)).not.toBeNull();
    });
  });

  it("P4: stop refuses a dead seat (session_not_live → guidance names clean), no mutation", async () => {
    const a = seatFixture("s5-rig", "dev.impl");
    tmux.setAlive(a.sessionName, false);

    const result = await service.stopSeat({ seatRef: a.sessionName, reason: "x" });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected refusal");
    expect(result.code).toBe("session_not_live");
    expect(result.guidance).toContain("clean");
    expect(tmux.killed).toEqual([]);
    expect((db.prepare("SELECT status FROM sessions WHERE id = ?").get(a.session.id) as { status: string }).status).toBe("running");
    expect(sessionRegistry.getBindingForNode(a.node.id)).not.toBeNull();
  });

  it("OF-144: clean refuses an adopted row and says OpenRig does not end it", async () => {
    const claimed = seatFixture("s5-rig", "dev.adopted", { origin: "claimed" });
    tmux.setAlive(claimed.sessionName, false);
    const result = await service.cleanSeat({ seatRef: claimed.sessionName, reason: "x" });
    expect(result).toMatchObject({ ok: false, code: "claimed_session", guidance: "End the adopted session yourself; OpenRig does not stop a session it did not start" });
    expect(eventsOfType(db, "session.cleaned")).toHaveLength(0);
  });

  it("P4: stop refuses a claimed (adopted) session, an indeterminate probe, and a no-session node", async () => {
    const claimed = seatFixture("s5-rig", "dev.adopted", { origin: "claimed" });
    const claimedResult = await service.stopSeat({ seatRef: claimed.sessionName, reason: "x" });
    expect(claimedResult.ok).toBe(false);
    if (claimedResult.ok) throw new Error("expected refusal");
    expect(claimedResult.code).toBe("claimed_session");
    // hc-w7: rig unclaim is gone; the advice says the session is the person's to end.
    expect(claimedResult.guidance).toBe("End the adopted session yourself; OpenRig does not stop a session it did not start");

    const probed = seatFixture("s5-rig", "dev.flaky");
    tmux.failProbeFor(probed.sessionName);
    const probeResult = await service.stopSeat({ seatRef: probed.sessionName, reason: "x" });
    expect(probeResult.ok).toBe(false);
    if (probeResult.ok) throw new Error("expected refusal");
    expect(probeResult.code).toBe("terminal_probe_failed");
    expect(tmux.killed).toEqual([]);

    const rig = must(rigRepo.findRigsByName("s5-rig")[0]);
    rigRepo.addNode(rig.id, mintLogicalId("dev.bare"), { runtime: "claude-code" });
    const bare = await service.stopSeat({ seatRef: "dev.bare", reason: "x" });
    expect(bare.ok).toBe(false);
    if (bare.ok) throw new Error("expected refusal");
    expect(bare.code).toBe("no_session");
  });

  // ---- P5 / P6 — clean ----

  it("P5: clean returns a dead seat to launchable WITHOUT deleting owner state (the already_bound defect, pinned)", async () => {
    const a = seatFixture("s5-rig", "dev.impl");
    // The seat dies outside any supported verb (clean exit): tmux gone, DB stale.
    tmux.setAlive(a.sessionName, false);

    const launcher = composeNodeLauncher(composeRigRepository(db), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(db, sessionRegistry), launchGenerations: testLaunchGenerations(db), host: fixedHostEnvironment(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux.adapter, db });

    // The gap-3 defect at base: the binding survives death, so launch refuses forever.
    const blocked = await launcher.launchNode(a.rig.id, mintLogicalId("dev.impl"));
    expect(blocked.ok).toBe(false);
    if (blocked.ok) throw new Error("expected already_bound");
    expect(blocked.code).toBe("already_bound");

    const before = lineageSnapshot(db, a.node.id);
    const cleaned = await service.cleanSeat({ seatRef: a.sessionName, reason: "clean exit observed", operator: "op@rig" });
    expect(cleaned.ok).toBe(true);
    if (!cleaned.ok) throw new Error(cleaned.message);
    expect(cleaned.actions.bindingCleared).toBe(true);
    expect(cleaned.actions.sessionsExited).toEqual([a.sessionName]);

    // Owner state preserved: node row, session history (incl. resume token), tenure ledger.
    const after = lineageSnapshot(db, a.node.id);
    expect(after.nodeRow).toEqual(before.nodeRow);
    expect(after.tenureCount).toBe(before.tenureCount);
    expect(after.sessionRows.length).toBe(before.sessionRows.length);
    expect((after.sessionRows[0] as { resume_token: string | null }).resume_token).toBe("resume-uuid-1234");

    // Binding cleared; session terminal; audit event persisted.
    expect(sessionRegistry.getBindingForNode(a.node.id)).toBeNull();
    expect((db.prepare("SELECT status FROM sessions WHERE id = ?").get(a.session.id) as { status: string }).status).toBe("exited");
    expect(eventsOfType(db, "session.cleaned")).toHaveLength(1);

    // The post-condition that defines the verb: launch no longer refuses already_bound.
    const relaunch = await launcher.launchNode(a.rig.id, mintLogicalId("dev.impl"));
    expect(!relaunch.ok && relaunch.code === "already_bound").toBe(false);
  });

  it("P5: clean of a reconciler-detached seat clears only the stale binding", async () => {
    const a = seatFixture("s5-rig", "dev.impl");
    tmux.setAlive(a.sessionName, false);
    sessionRegistry.markDetached(a.session.id); // what the reconciler records on death

    const cleaned = await service.cleanSeat({ seatRef: a.sessionName, reason: "post-reconcile clean" });
    expect(cleaned.ok).toBe(true);
    if (!cleaned.ok) throw new Error(cleaned.message);
    expect(cleaned.actions.bindingCleared).toBe(true);
    expect(cleaned.actions.sessionsExited).toEqual([]); // detached is already terminal
    expect(sessionRegistry.getBindingForNode(a.node.id)).toBeNull();
  });

  it("P6: clean refuses a LIVE seat (session_live → guidance names stop), an indeterminate probe, and a clean seat (nothing_to_clean names both checks)", async () => {
    const live = seatFixture("s5-rig", "dev.live");
    const liveResult = await service.cleanSeat({ seatRef: live.sessionName, reason: "x" });
    expect(liveResult.ok).toBe(false);
    if (liveResult.ok) throw new Error("expected refusal");
    expect(liveResult.code).toBe("session_live");
    expect(liveResult.guidance).toBe("Stop a live seat first with: rig seat stop");
    expect(sessionRegistry.getBindingForNode(live.node.id)).not.toBeNull();

    const probed = seatFixture("s5-rig", "dev.flaky");
    tmux.failProbeFor(probed.sessionName);
    const probeResult = await service.cleanSeat({ seatRef: probed.sessionName, reason: "x" });
    expect(probeResult.ok).toBe(false);
    if (probeResult.ok) throw new Error("expected refusal");
    expect(probeResult.code).toBe("terminal_probe_failed");

    const done = seatFixture("s5-rig", "dev.done");
    tmux.setAlive(done.sessionName, false);
    sessionRegistry.markDetached(done.session.id);
    clearSeatBinding(sessionRegistry, done.node.id);
    const nothing = await service.cleanSeat({ seatRef: done.sessionName, reason: "x" });
    expect(nothing.ok).toBe(false);
    if (nothing.ok) throw new Error("expected refusal");
    expect(nothing.code).toBe("nothing_to_clean");
    expect(nothing.message).toMatch(/binding/i);
    expect(nothing.message).toMatch(/session/i);
  });

  it.each([true, false])("clean names the older live blocker when the latest session is live=%s", async (latestAlive) => {
    // Distinct registration times make the same ordering used by stop deterministic.
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() - 1000);
    let older: ReturnType<typeof seatFixture>;
    try { older = seatFixture("s5-rig", "dev.impl"); } finally { clock.mockRestore(); }
    const newerName = "dev-impl-v2@s5-rig";
    const newer = sessionRegistry.registerSession(older.node.id, mintSessionName(newerName));
    forceSessionStatus(sessionRegistry, newer.id, "running");
    seedSeatBinding(sessionRegistry, older.node.id, { attachmentType: "tmux", tmuxSession: newerName, tmuxPane: "%2" });
    tmux.setAlive(newerName, latestAlive);
    const snapshot = () => ({
      sessions: db.prepare("SELECT * FROM sessions WHERE node_id = ? ORDER BY id").all(older.node.id),
      binding: sessionRegistry.getBindingForNode(older.node.id),
      lineage: lineageSnapshot(db, older.node.id),
    });
    const before = snapshot();

    const result = await service.cleanSeat({ seatRef: newerName, reason: "inspect stale history" });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected live-session refusal");
    expect(result.code).toBe("session_live");
    expect(result.message).toContain(older.sessionName);
    expect(snapshot()).toEqual(before);
    expect(eventsOfType(db, "session.cleaned")).toHaveLength(0);
    expect(tmux.killed).toEqual([]);

    // OF-54: stop now ends the older live row too, so the advice clean gives is true.
    expect(result.guidance).toBe("Stop a live seat first with: rig seat stop");
    const stopped = await service.stopSeat({ seatRef: newerName, reason: "end the older live row too" });
    expect(stopped).toMatchObject({ ok: true, latestSessionStopped: latestAlive });
    if (!stopped.ok) throw new Error(stopped.message);
    expect(stopped.olderSessionsEnded).toEqual([{ sessionId: older.session.id, sessionName: older.sessionName, killed: true, staleCleanup: false }]);
    expect(tmux.killed).toEqual(latestAlive ? [newerName, older.sessionName] : [older.sessionName]);
    expect(await tmux.adapter.hasSession(older.sessionName)).toBe(false);
    expect(db.prepare("SELECT status, intentionally_stopped FROM sessions WHERE id = ?").get(older.session.id))
      .toEqual({ status: "exited", intentionally_stopped: 1 });
    const retry = await service.cleanSeat({ seatRef: newerName, reason: "retry after stop" });
    // clean no longer refuses session_live: a live-latest seat is now fully stopped (nothing left to clean),
    // a dead-latest seat has only its dead row to clean.
    if (latestAlive) expect(retry).toMatchObject({ ok: false, code: "nothing_to_clean" });
    else expect(retry.ok).toBe(true);
  });

  it("clean keeps the end-it-yourself advice for an older live name another node owns (stop would leave it alone)", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() - 1000);
    let older: ReturnType<typeof seatFixture>;
    try { older = seatFixture("s5-rig", "dev.impl"); } finally { clock.mockRestore(); }
    const newerName = "dev-impl-v2@s5-rig";
    const newer = sessionRegistry.registerSession(older.node.id, mintSessionName(newerName));
    forceSessionStatus(sessionRegistry, newer.id, "running");
    tmux.setAlive(newerName, false);
    const otherNode = rigRepo.addNode(rigRepo.createRig("s5-other").id, mintLogicalId("dev.other"), { runtime: "claude-code", cwd: "/project" });
    const otherSession = sessionRegistry.registerSession(otherNode.id, mintSessionName(older.sessionName));
    forceSessionStatus(sessionRegistry, otherSession.id, "running");

    const result = await service.cleanSeat({ seatRef: newerName, reason: "inspect stale history" });
    expect(result).toMatchObject({ ok: false, code: "session_live" });
    if (result.ok) throw new Error("expected live-session refusal");
    expect(result.guidance).toContain(`rig capture -- '${older.sessionName}'`);
    expect(result.guidance).toContain("end it yourself if it is no longer needed");
    expect(result.guidance).not.toContain("Stop a live seat first");
  });

  it("clean also names a live binding target that stop cannot select", async () => {
    const seat = seatFixture("s5-rig", "dev.impl");
    forceSessionStatus(sessionRegistry, seat.session.id, "exited");
    tmux.setAlive(seat.sessionName, false);
    const bindingName = "dev-impl-bound@s5-rig";
    seedSeatBinding(sessionRegistry, seat.node.id, { attachmentType: "tmux", tmuxSession: bindingName, tmuxPane: "%2" });
    tmux.setAlive(bindingName, true);

    const result = await service.cleanSeat({ seatRef: "dev.impl", reason: "inspect stale binding" });
    expect(result).toMatchObject({ ok: false, code: "session_live" });
    if (result.ok) throw new Error("expected live-binding refusal");
    expect(result.guidance).toContain(`rig capture -- '${bindingName}'`);
    expect(result.guidance).not.toContain("Stop a live seat first");
    expect(sessionRegistry.getBindingForNode(seat.node.id)?.tmuxSession).toBe(bindingName);
    expect(tmux.killed).toEqual([]);
    expect(eventsOfType(db, "session.cleaned")).toHaveLength(0);
  });

  it.each([
    ["personal terminal", "'personal terminal'"],
    ["personal'terminal", "'personal'\"'\"'terminal'"],
    ["-old", "'-old'"],
  ])("clean quotes adopted live binding %s whose latest row is terminal", async (name, quoted) => {
    const seat = seatFixture("s5-rig", "dev.impl", { origin: "claimed" });
    db.prepare("UPDATE sessions SET session_name = ?, status = 'exited' WHERE id = ?").run(name, seat.session.id);
    seedSeatBinding(sessionRegistry, seat.node.id, { attachmentType: "tmux", tmuxSession: name, tmuxPane: "%1" });
    tmux.setAlive(seat.sessionName, false);
    tmux.setAlive(name, true);
    const result = await service.cleanSeat({ seatRef: "dev.impl", reason: "inspect adopted binding" });
    expect(result).toMatchObject({ ok: false, code: "session_live" });
    if (result.ok) throw new Error("expected live-binding refusal");
    expect(result.guidance).toContain(`rig capture -- ${quoted}`);
    expect(result.guidance).not.toContain("Stop a live seat first");
    expect(sessionRegistry.getBindingForNode(seat.node.id)?.tmuxSession).toBe(name);
    const stopped = await service.stopSeat({ seatRef: "dev.impl", reason: "demonstrate adopted refusal" });
    expect(stopped).toMatchObject({ ok: false, code: "claimed_session" });
    expect(tmux.killed).toEqual([]);
    expect(eventsOfType(db, "session.cleaned")).toHaveLength(0);
  });

  // ---- Wave-2 fix round 1 (r1 BLOCKING, row 9baac99f) — transport blip vs the REAL adapter ----
  //
  // The r1 evidence (inverted here as the RED): the real TmuxAdapter under a
  // no-server blip classifies probeSession() = transport_unavailable, while its
  // COLLAPSED hasSession() view returns false. Verbs that consume the collapsed
  // view read the blip as absence — the KI-5.3-8 fabricated-absence class, in
  // the destructive direction: clean would clear a LIVE seat's state.
  describe("transport blip (real TmuxAdapter, injected no-server exec)", () => {
    function blipWorld() {
      const realTmux = new TmuxAdapter(() => {
        return Promise.reject(new Error("no server running on /private/tmp/tmux-501/default"));
      });
      const svc = new SeatLifecycleService(testLifecycleDeps({ ...seatPersistence(db), ...testSeatStartupPorts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), sessionRecords: new SqliteSessionRecords(db), host: fixedHostEnvironment(), inventory: inventoryOver(db), rigRepo, eventBus, tmuxAdapter: realTmux }));
      const seat = seatFixture("s5-rig", "dev.impl");
      return { realTmux, svc, seat };
    }

    it("the adapter itself distinguishes the blip (control: probe says transport_unavailable)", async () => {
      const { realTmux, seat } = blipWorld();
      const probe = await realTmux.probeSession(seat.sessionName);
      expect(probe.state).toBe("transport_unavailable");
    });

    it("clean under a blip REFUSES indeterminate and leaves the live seat's state byte-identical", async () => {
      const { svc, seat } = blipWorld();
      const before = lineageSnapshot(db, seat.node.id);

      const res = await svc.cleanSeat({ seatRef: seat.sessionName, reason: "blip pin" });

      expect(res.ok).toBe(false);
      if (res.ok) throw new Error("DEFECT: cleanSeat proceeded under a transport blip against a live seat");
      expect(res.code).toBe("terminal_probe_failed");
      expect(res.message).toMatch(/not determined|indeterminate/i);

      // Nothing was destroyed: binding intact, session still running, no event.
      expect(sessionRegistry.getBindingForNode(seat.node.id)).not.toBeNull();
      expect((db.prepare("SELECT status FROM sessions WHERE id = ?").get(seat.session.id) as { status: string }).status).toBe("running");
      expect(eventsOfType(db, "session.cleaned")).toHaveLength(0);
      expect(lineageSnapshot(db, seat.node.id)).toEqual(before);
    });

    it("F3 pin (r2 row 30045f39): older-LIVE / newer-dead sessions — clean must refuse, not terminalize the live older session", async () => {
      // Canonical-name churn can leave one node with several non-terminal session
      // rows under DIFFERENT names (staged/legacy renames). clean mutates ALL
      // non-terminal rows, so its safety probe must cover every row it will
      // touch — probing only the newest fabricates safety for the others.
      const tmuxLocal = fakeTmux();
      const svcLocal = new SeatLifecycleService(testLifecycleDeps({ ...seatPersistence(db), ...testSeatStartupPorts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), sessionRecords: new SqliteSessionRecords(db), host: fixedHostEnvironment(), inventory: inventoryOver(db), rigRepo, eventBus, tmuxAdapter: tmuxLocal.adapter }));
      // The fixture session is the OLDER row and stays LIVE in tmux.
      // (seatFixture marks liveness on the OUTER fake; mirror it on this test's own.)
      const seat = seatFixture("s5-rig", "dev.impl");
      tmuxLocal.setAlive(seat.sessionName, true);
      // A NEWER session row under a successor name, dead in tmux.
      const newerName = "dev-impl-v2@s5-rig";
      const newer = sessionRegistry.registerSession(seat.node.id, mintSessionName(newerName));
      forceSessionStatus(sessionRegistry, newer.id, "running");
      tmuxLocal.setAlive(newerName, false);
      // Ordering guard from the DB itself: the dead row IS the newest.
      const newest = db.prepare("SELECT id FROM sessions WHERE node_id = ? ORDER BY id DESC LIMIT 1").get(seat.node.id) as { id: string };
      expect(newest.id).toBe(newer.id);

      // Addressed by the CURRENT canonical name (the newest session's) — the
      // realistic operator ref; the older live session hides behind it.
      const res = await svcLocal.cleanSeat({ seatRef: newerName, reason: "F3 pin" });

      expect(res.ok).toBe(false);
      if (res.ok) throw new Error(`DEFECT (F3): clean proceeded and terminalized sessions ${JSON.stringify(res.actions)} while "${seat.sessionName}" is LIVE`);
      expect(res.code).toBe("session_live");
      expect(res.message).toContain(seat.sessionName);
      // The live older session row is untouched.
      expect((db.prepare("SELECT status FROM sessions WHERE id = ?").get(seat.session.id) as { status: string }).status).toBe("running");
      expect(sessionRegistry.getBindingForNode(seat.node.id)).not.toBeNull();
    });

    it("stop under a blip REFUSES indeterminate — and does NOT route the operator to clean", async () => {
      const { svc, seat } = blipWorld();

      const res = await svc.stopSeat({ seatRef: seat.sessionName, reason: "blip pin" });

      expect(res.ok).toBe(false);
      if (res.ok) throw new Error("DEFECT: stopSeat acted under a transport blip");
      // The blip must be the INDETERMINATE refusal, never the positive-absence one.
      expect(res.code).toBe("terminal_probe_failed");
      // The unsafe routing r1 flagged: under a blip the refusal must not point
      // at the destructive verb.
      expect(res.guidance ?? "").not.toContain("clean");
      expect(res.message).not.toContain("rig seat clean");
      // Session untouched.
      expect((db.prepare("SELECT status FROM sessions WHERE id = ?").get(seat.session.id) as { status: string }).status).toBe("running");
    });
  });

  // OF-54 — stop acted only on the seat's latest session row, so an older still-live row survived it and no rig
  // command could end that row (restore kept refusing rig_not_stopped).
  describe("stop ends the seat's older live rows (OF-54)", () => {
    const NEWER = "dev-impl-v2@s5-rig";

    /** An older live managed row (registered a second earlier, so it is not the latest) plus a newer row. */
    function olderLiveSeat(newer: { status: "exited" | "running"; alive: boolean }) {
      const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() - 1000);
      let older: ReturnType<typeof seatFixture>;
      try { older = seatFixture("s5-rig", "dev.impl"); } finally { clock.mockRestore(); }
      const newerSession = sessionRegistry.registerSession(older.node.id, mintSessionName(NEWER));
      forceSessionStatus(sessionRegistry, newerSession.id, newer.status);
      tmux.setAlive(NEWER, newer.alive);
      return { older, newerSession };
    }
    const row = (id: string) => db.prepare("SELECT status, intentionally_stopped FROM sessions WHERE id = ?").get(id);

    it("Q3: newest row exited, older row live: stop ends the older row instead of refusing session_not_live", async () => {
      const { older, newerSession } = olderLiveSeat({ status: "exited", alive: false });

      const result = await service.stopSeat({ seatRef: "dev.impl", reason: "end the older occupant", operator: "op@rig" });

      expect(result).toMatchObject({ ok: true, latestSessionStopped: false });
      if (!result.ok) throw new Error(result.message);
      expect(result.olderSessionsEnded).toEqual([{ sessionId: older.session.id, sessionName: older.sessionName, killed: true, staleCleanup: false }]);
      expect(tmux.killed).toEqual([older.sessionName]);
      expect(row(older.session.id)).toEqual({ status: "exited", intentionally_stopped: 1 });
      expect(row(newerSession.id)).toMatchObject({ status: "exited" });
      expect(eventsOfType(db, "session.stopped")).toEqual([
        expect.objectContaining({ sessionName: older.sessionName, reason: "end the older occupant", operator: "op@rig" }),
      ]);
    });

    it("T6: newest row running but dead, older row live: stop ends the older row, leaving the dead newest row to clean", async () => {
      const { older, newerSession } = olderLiveSeat({ status: "running", alive: false });

      const result = await service.stopSeat({ seatRef: "dev.impl", reason: "end the older occupant" });

      expect(result).toMatchObject({ ok: true, latestSessionStopped: false });
      expect(tmux.killed).toEqual([older.sessionName]);
      expect(row(older.session.id)).toEqual({ status: "exited", intentionally_stopped: 1 });
      expect(row(newerSession.id)).toMatchObject({ status: "running" });
    });

    it("both live: stop ends the latest row and the older row, one session.stopped event each", async () => {
      const { older, newerSession } = olderLiveSeat({ status: "running", alive: true });

      const result = await service.stopSeat({ seatRef: "dev.impl", reason: "stop everything" });

      expect(result).toMatchObject({ ok: true, sessionName: NEWER, latestSessionStopped: true });
      if (!result.ok) throw new Error(result.message);
      expect(result.olderSessionsEnded.map((e) => e.sessionName)).toEqual([older.sessionName]);
      expect(tmux.killed).toEqual([NEWER, older.sessionName]);
      expect(row(older.session.id)).toEqual({ status: "exited", intentionally_stopped: 1 });
      expect(row(newerSession.id)).toEqual({ status: "exited", intentionally_stopped: 1 });
      expect(eventsOfType(db, "session.stopped").map((e) => e["sessionName"])).toEqual([NEWER, older.sessionName]);
    });

    it.each(["exited", "running"] as const)("OF-54 F5: a dead latest row (%s) and an older row with no tmux session: stale cleanup, no stop intent recorded", async (latestStatus) => {
      const { older, newerSession } = olderLiveSeat({ status: latestStatus, alive: false });
      tmux.setAlive(older.sessionName, false);

      const result = await service.stopSeat({ seatRef: "dev.impl", reason: "end stale older row", operator: "op@rig" });

      expect(result).toMatchObject({ ok: true, latestSessionStopped: false });
      if (!result.ok) throw new Error(result.message);
      expect(result.olderSessionsEnded).toEqual([{ sessionId: older.session.id, sessionName: older.sessionName, killed: false, staleCleanup: true }]);
      expect(tmux.killed).toEqual([]);
      // Marked ended, but nothing stopped it: no intentionally_stopped, no session.stopped.
      expect(row(older.session.id)).toEqual({ status: "exited", intentionally_stopped: 0 });
      expect(row(newerSession.id)).toMatchObject({ status: latestStatus });
      expect(eventsOfType(db, "session.stopped")).toEqual([]);
      expect(eventsOfType(db, "session.cleaned")).toEqual([
        expect.objectContaining({ sessionName: older.sessionName, reason: "end stale older row", operator: "op@rig",
          actions: { sessionsExited: [older.sessionName], bindingCleared: false } }),
      ]);
    });

    it("never kills a tmux session another node owns: the older row is ended, the session left alone", async () => {
      const { older } = olderLiveSeat({ status: "exited", alive: false });
      const otherNode = rigRepo.addNode(rigRepo.createRig("s5-other").id, mintLogicalId("dev.other"), { runtime: "claude-code", cwd: "/project" });
      const otherSession = sessionRegistry.registerSession(otherNode.id, mintSessionName(older.sessionName));
      forceSessionStatus(sessionRegistry, otherSession.id, "running");

      const result = await service.stopSeat({ seatRef: "dev.impl", reason: "end the older occupant" });

      expect(result).toMatchObject({ ok: true });
      if (!result.ok) throw new Error(result.message);
      expect(result.olderSessionsEnded).toEqual([{ sessionId: older.session.id, sessionName: older.sessionName, killed: false, staleCleanup: true }]);
      expect(tmux.killed).toEqual([]);
      expect(await tmux.adapter.hasSession(older.sessionName)).toBe(true);
      expect(row(older.session.id)).toEqual({ status: "exited", intentionally_stopped: 0 });
      expect(row(otherSession.id)).toMatchObject({ status: "running" });
    });

    it("never kills a session a person released with rig unclaim (detached, claimed): the older row is ended, the session left alone (OF-68 F9)", async () => {
      const { older } = olderLiveSeat({ status: "exited", alive: false });
      const otherNode = rigRepo.addNode(rigRepo.createRig("s5-other").id, mintLogicalId("human"), { runtime: "claude-code", cwd: "/project" });
      const released = sessionRegistry.registerSession(otherNode.id, mintSessionName(older.sessionName));
      db.prepare("UPDATE sessions SET status = 'detached', origin = 'claimed' WHERE id = ?").run(released.id);

      const result = await service.stopSeat({ seatRef: "dev.impl", reason: "end the older occupant" });

      expect(result).toMatchObject({ ok: true });
      if (!result.ok) throw new Error(result.message);
      expect(result.olderSessionsEnded).toEqual([{ sessionId: older.session.id, sessionName: older.sessionName, killed: false, staleCleanup: true }]);
      expect(tmux.killed).toEqual([]);
      expect(await tmux.adapter.hasSession(older.sessionName)).toBe(true);
    });

    it("an older row sharing the latest row's tmux name is ended by the one kill of that name", async () => {
      const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() - 1000);
      let older: ReturnType<typeof seatFixture>;
      try { older = seatFixture("s5-rig", "dev.impl"); } finally { clock.mockRestore(); }
      const newerSession = sessionRegistry.registerSession(older.node.id, mintSessionName(older.sessionName));
      forceSessionStatus(sessionRegistry, newerSession.id, "running");

      const result = await service.stopSeat({ seatRef: "dev.impl", reason: "same name twice" });

      expect(result).toMatchObject({ ok: true, latestSessionStopped: true });
      if (!result.ok) throw new Error(result.message);
      expect(result.olderSessionsEnded).toEqual([{ sessionId: older.session.id, sessionName: older.sessionName, killed: false, staleCleanup: false }]);
      expect(tmux.killed).toEqual([older.sessionName]);
      expect(row(older.session.id)).toEqual({ status: "exited", intentionally_stopped: 1 });
      expect(row(newerSession.id)).toEqual({ status: "exited", intentionally_stopped: 1 });
    });

    it("an older adopted (claimed) row refuses the whole stop before anything is killed", async () => {
      const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() - 1000);
      let older: ReturnType<typeof seatFixture>;
      try { older = seatFixture("s5-rig", "dev.impl", { origin: "claimed" }); } finally { clock.mockRestore(); }
      const newerSession = sessionRegistry.registerSession(older.node.id, mintSessionName(NEWER));
      forceSessionStatus(sessionRegistry, newerSession.id, "running");
      tmux.setAlive(NEWER, true);

      const result = await service.stopSeat({ seatRef: "dev.impl", reason: "x" });

      expect(result).toMatchObject({ ok: false, code: "claimed_session" });
      // OF-144: the older adopted row, by its own id (releasing it leaves the seat's newer occupant alone).
      expect((result as { guidance: string }).guidance).toBe("End the adopted session yourself; OpenRig does not stop a session it did not start");
      expect(tmux.killed).toEqual([]);
      expect(row(older.session.id)).toMatchObject({ status: "running" });
      expect(row(newerSession.id)).toMatchObject({ status: "running" });
    });

    it("an indeterminate probe of an older row refuses before the latest row is killed", async () => {
      const { older, newerSession } = olderLiveSeat({ status: "running", alive: true });
      tmux.failProbeFor(older.sessionName);

      const result = await service.stopSeat({ seatRef: "dev.impl", reason: "x" });

      expect(result).toMatchObject({ ok: false, code: "terminal_probe_failed" });
      expect(tmux.killed).toEqual([]);
      expect(row(newerSession.id)).toMatchObject({ status: "running" });
      expect(row(older.session.id)).toMatchObject({ status: "running" });
    });

    it("a failed kill of an older session leaves that row running and says so", async () => {
      const { older } = olderLiveSeat({ status: "exited", alive: false });
      tmux.adapter.killSession = () => Promise.resolve({ ok: false as const, code: "kill_failed", message: "boom" });

      const result = await service.stopSeat({ seatRef: "dev.impl", reason: "x" });

      expect(result).toMatchObject({ ok: false, code: "terminal_probe_failed" });
      if (result.ok) throw new Error("expected refusal");
      expect(result.message).toContain(older.sessionName);
      expect(result.message).toContain("boom");
      expect(result.message).toBe(`tmux kill-session for older session "${older.sessionName}" failed: boom. "${older.sessionName}" is still running; run rig seat stop again to end it.`);
      expect(result.message).not.toContain("WAS stopped");
      expect(row(older.session.id)).toMatchObject({ status: "running" });
    });

    it("reports an older-session kill failure whose adapter omitted its reason", async () => {
      const { older } = olderLiveSeat({ status: "exited", alive: false });
      tmux.adapter.killSession = () => Promise.resolve(stubOf<TmuxResult>({ ok: false }));

      const result = await service.stopSeat({ seatRef: "dev.impl", reason: "x" });

      expect(result).toMatchObject({ ok: false, code: "terminal_probe_failed" });
      if (result.ok) throw new Error("expected refusal");
      expect(result.message).toBe(`tmux kill-session for older session "${older.sessionName}" failed without a reported reason. "${older.sessionName}" is still running; run rig seat stop again to end it.`);
      expect(row(older.session.id)).toMatchObject({ status: "running" });
    });

    it("a kill that finds the older session already gone (it vanished after the probe) is stale cleanup: no stop intent, no session.stopped, killed:false", async () => {
      const { older, newerSession } = olderLiveSeat({ status: "exited", alive: false });
      tmux.adapter.killSession = () => Promise.resolve({ ok: false as const, code: "session_not_found", message: "can't find session" });

      const result = await service.stopSeat({ seatRef: "dev.impl", reason: "raced" });

      expect(result).toMatchObject({ ok: true, latestSessionStopped: false });
      if (!result.ok) throw new Error(result.message);
      expect(result.olderSessionsEnded).toEqual([{ sessionId: older.session.id, sessionName: older.sessionName, killed: false, staleCleanup: true }]);
      expect(row(older.session.id)).toEqual({ status: "exited", intentionally_stopped: 0 });
      expect(row(newerSession.id)).toMatchObject({ status: "exited" });
      expect(eventsOfType(db, "session.stopped")).toEqual([]);
      expect(eventsOfType(db, "session.cleaned")).toHaveLength(1);
    });

    it("OF-54 F4: an older kill that fails after the latest was stopped says the latest WAS stopped", async () => {
      const { older, newerSession } = olderLiveSeat({ status: "running", alive: true });
      seedSeatBinding(sessionRegistry, older.node.id, { attachmentType: "tmux", tmuxSession: NEWER, tmuxPane: "%2" });
      const realKill = tmux.adapter.killSession.bind(tmux.adapter);
      tmux.adapter.killSession = async (name: string) =>
        name === older.sessionName ? { ok: false as const, code: "kill_failed", message: "boom" } : realKill(name);

      const result = await service.stopSeat({ seatRef: "dev.impl", reason: "partial" });

      expect(result).toMatchObject({ ok: false, code: "terminal_probe_failed" });
      if (result.ok) throw new Error("expected refusal");
      expect(result.message).toContain(`"${older.sessionName}" failed: boom`);
      expect(result.message).toContain(`The seat's latest session "${NEWER}" WAS stopped`);
      expect(result.message).toContain("binding cleared");
      expect(result.message).toContain("rig seat stop again");
      // What the message claims is what happened.
      expect(row(newerSession.id)).toEqual({ status: "exited", intentionally_stopped: 1 });
      expect(sessionRegistry.getBindingForNode(older.node.id)).toBeNull();
      expect(eventsOfType(db, "session.stopped").map((e) => e["sessionName"])).toEqual([NEWER]);
      expect(row(older.session.id)).toMatchObject({ status: "running" });
    });

    it("a seat with no older live row and a dead latest row still refuses session_not_live", async () => {
      const seat = seatFixture("s5-rig", "dev.impl");
      tmux.setAlive(seat.sessionName, false);

      const result = await service.stopSeat({ seatRef: "dev.impl", reason: "x" });

      expect(result).toMatchObject({ ok: false, code: "session_not_live" });
      expect(row(seat.session.id)).toMatchObject({ status: "running" });
    });
  });
});
