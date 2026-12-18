import { instantOf } from "../src/domain/time-values.js";
import { nodeCodexSeatHomeFs } from "../src/adapters/node-codex-seat-home-fs.js";
import { testSeatStartupPorts } from "./helpers/seat-startup-ports.js";
import { SqliteAppliedLaunchObservations } from "../src/adapters/sqlite-applied-launch-observations.js";
import { SqliteNativePermissionRecords } from "../src/adapters/sqlite-native-permission-records.js";
import { NativePermissionStore } from "../src/domain/native-permission-store.js";
import { seatPersistence } from "./helpers/seat-persistence.js";
import { targetNodeAtAdmission } from "../src/domain/seat-messaging/target-node.js";
import { FarSeatDirectory } from "../src/domain/seat-messaging/far-daemon.js";
// S4f, handover packets through the pump: the real SeatHandoverService, MessagePump, MessageStore and delivery guard on a real database; only the
// gate, the hop and the seat host are stubs. The real daemon on a private core is seat-handover-pump.real.test.ts.
import { TMP_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { probeSessionFromHasSession } from "./helpers/probe-from-has-session.js";
import { StubRuntimeAdapter } from "../src/adapters/stub-runtime-adapter.js";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import { SqliteDiscoveryRepository } from "../src/adapters/sqlite-discovery-repository.js";
import { EventBus } from "../src/domain/event-bus.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { composeSeatDeliveryGuard, resolveGuardTarget } from "../src/adapters/sqlite-seat-delivery-guard.js";
import { HANDOVER_PACKET_WAIT_MS } from "../src/domain/seat-handover-service.js";
import { SeatHandoverService } from "./helpers/seat-services.js";
import { PumpHandOff } from "../src/domain/seat-messaging/hand-off.js";
import { MessagePump, PUMP_PAUSE_RECHECK_MS } from "../src/domain/seat-messaging/message-pump.js";
import { nodeSleep, nodeTimerPort } from "../src/adapters/node-timer.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { MessageStore } from "../src/adapters/sqlite-outbox-entries.js";
import { messageId, type LastHopResult, type MessageId, type SeatGate, type SeatMessage } from "../src/domain/seat-messaging/ports.js";
import { DbSeatDirectory } from "../src/adapters/sqlite-seat-directory-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { forceStartupStatus } from "./helpers/force-startup-status.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { launchHostOf } from "./helpers/host-environment.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { createNodeWorkspaceRepository } from "../src/adapters/node-workspace-repository.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { gateRecordAt } from "./helpers/gate-record.js";
import { testLaunchGenerations } from "./helpers/launch-generations.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { must } from "./helpers/must.js";
const SEAT = "dev-impl@seat-rig";

describe("handover packets through the pump", () => {
  let db: Database.Database;
  let sessions: SessionRegistry;
  let store: MessageStore;
  let pump: MessagePump;
  let sendText: ReturnType<typeof vi.fn>;
  let seen: Set<MessageId>;
  let attempts: SeatMessage[];
  let onAttempt: (message: SeatMessage) => LastHopResult;
  let gated: boolean;
  let nodeId: string;
  let tenure: string;
  let launching: () => void;
  let startPump: (backoffMs: number) => void;

  beforeEach(() => {
    db = createDb();
    migrate(db, ALL_MIGRATIONS);
    const rigs = new RigRepository(new SqliteRigRepositoryRecords(db));
    sessions = new SessionRegistry(new SqliteSessionRecords(db));
    const rig = rigs.createRig("seat-rig");
    const node = rigs.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "codex", cwd: "/project" });
    nodeId = node.id;
    const session = sessions.registerSession(node.id, mintSessionName(SEAT));
    forceSessionStatus(sessions, session.id, "running");
    forceStartupStatus(sessions, session.id, "ready", "2026-04-20T12:00:00Z");
    seedSeatBinding(sessions, node.id, { tmuxSession: SEAT, tmuxPane: "%0" });
    tenure = sessions.mintOccupantTenure(node.id, "fresh").generationUuid;
    store = new MessageStore(db);
    seen = new Set();
    attempts = [];
    gated = true;
    launching = () => undefined;
    onAttempt = (message) => { for (const id of message.ids) seen.add(id); return { kind: "sent" }; };
    const gate: SeatGate = {
      version: 1,
      lookup: (_seat, id) => Promise.resolve((seen.has(id) ? { kind: "seen", record: gateRecordAt(id, "2026-04-24T18:30:01.000Z") } : { kind: "not_seen" })),
    };
    const hop = { attempt: (message: SeatMessage) => { attempts.push(message); return Promise.resolve(onAttempt(message)); } };
    const ports = { gateFor: () => (gated ? gate : null), hopFor: () => (gated ? hop : null) };
    startPump = (backoffMs) => {
      pump = new MessagePump({
        store, ports, directory: new DbSeatDirectory(db, new SqliteSessionRecords(db)), held: { status: () => "held" },
        senders: { returnToSender: () => Promise.resolve({ kind: "no_return_path", reason: "none in this test" }) },
        clock: systemClock, timing: { tickMs: 5, pauseRecheckMs: 60_000, backoffMs: [backoffMs] }, log: () => undefined,
        sleep: nodeSleep,
        timers: nodeTimerPort,
      });
      pump.start();
    };
    sendText = vi.fn(() => Promise.resolve({ ok: true }));
  });
  afterEach(() => { pump.stop(); db.close(); });

  function service(waitMs = 400, source = "fresh", backoffMs = 60_000, withRole = false): { run: () => ReturnType<SeatHandoverService["handover"]> } {
    startPump(backoffMs);
    const adapter = Object.assign(new TmuxAdapter(() => Promise.resolve("")), {
      probeSession: probeSessionFromHasSession, hasSession: () => Promise.resolve(true), createSession: () => Promise.resolve({ ok: true }),
      listPanes: () => Promise.resolve([{ id: "%9", index: 0, cwd: "/project", width: 80, height: 24, active: true }]),
      killSession: () => Promise.resolve({ ok: true }), respawnPane: () => Promise.resolve({ ok: true }), holdPane: () => Promise.resolve({ ok: true }), signalPaneProcess: () => Promise.resolve({ ok: true }),
      isPaneDead: () => Promise.resolve(true), sendText, sendKeys: vi.fn(() => Promise.resolve({ ok: true })), capturePaneScreen: () => Promise.resolve("predecessor screen tail"),
      getDefaultShell: () => Promise.resolve("/bin/zsh"), getPaneCommand: () => Promise.resolve("zsh"),
      deliveryGuard: composeSeatDeliveryGuard(db, (target) => resolveGuardTarget(db, target)),
      messageHandOff: new PumpHandOff(store, pump, { gateFor: () => (gated ? { version: 1, lookup: () => Promise.resolve({ kind: "not_seen" }) } : null), hopFor: () => (gated ? { attempt: () => Promise.resolve({ kind: "sent" }) } : null) }),
    });
    const runtime = Object.assign(new StubRuntimeAdapter({ workspaceRepository: createNodeWorkspaceRepository(), tmux: adapter, runtime: "codex" }), {
      launchHarness: () => { launching(); return Promise.resolve({ ok: true as const, resumeToken: "tok", resumeType: "codex_id" }); }, checkReady: () => Promise.resolve({ ready: true }),
    });
    if (withRole) {
      runtime.deliverStartup = async (files, _binding, send) => {
        for (const file of files) {
          if (!send) throw new Error("startup text requires a sender");
          await send("private role", file);
        }
        return { delivered: files.length, failed: [], deliveredRoleFiles: files.map((file) => file.absolutePath), deliveredFiles: files.map((file) => ({ absolutePath: file.absolutePath, realPath: file.absolutePath, digest: "a".repeat(64) })) };
      };
    }
    const handovers = new SeatHandoverService({ monotonicClock: { nowMs: () => Date.now() }, ...(withRole ? { startupRecords: testSeatStartupPorts(db).startupRecords } : {}), launchGenerations: testLaunchGenerations(db), sessionRecords: new SqliteSessionRecords(db), host: launchHostOf(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs,
      ...seatPersistence(db), inventory: inventoryOver(db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), launchObservations: new SqliteAppliedLaunchObservations(db), rigRepo: new RigRepository(new SqliteRigRepositoryRecords(db)), sessionRegistry: sessions, discoveryRepo: new SqliteDiscoveryRepository(db), eventBus: new EventBus(new SqliteRigEventLog(db)), tmuxAdapter: adapter,
      clock: { now: () => instantOf(new Date("2026-04-24T18:30:00.000Z")) }, seatCwdFault: () => null, runtimeAdapters: { codex: runtime }, readinessTimeoutMs: 50, sleep: async () => { await Promise.resolve(); },
      contextUsageStore: stubOf<NonNullable<ConstructorParameters<typeof SeatHandoverService>[0]["contextUsageStore"]>>({ readSidecar: () => ({ ok: false as const, reason: "absent" }) }), resumeTokenCapturer: stubOf<NonNullable<ConstructorParameters<typeof SeatHandoverService>[0]["resumeTokenCapturer"]>>({ captureCodexThreadId: () => Promise.resolve(undefined) }), packetWaitMs: waitMs,
    });
    return { run: () => handovers.handover({ seatRef: SEAT, reason: "s4f", source, operator: "orch-lead@seat-rig" }) };
  }

  const packetRow = (): Record<string, unknown> => {
    const rows = db.prepare("SELECT * FROM outbox_entries WHERE sender_session = 'handover@system'").all() as Record<string, unknown>[];
    expect(rows).toHaveLength(1);
    return must(rows[0]);
  };
  const latestTenure = () => must(sessions.currentOccupantTenure(mintNodeId(nodeId))).generationUuid;

  it("a gated seat takes the restore packet from the pump, in lane 0, under an id naming the successor, and nothing is typed past it", async () => {
    const result = await service().run();
    expect(result.ok, JSON.stringify(result)).toBe(true);
    expect(sendText).not.toHaveBeenCalled();
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toMatchObject({ seat: SEAT, messageClass: "lifecycle", lane: 0 });
    expect(must(attempts[0]).body).toContain("predecessor screen tail");
    const successor = latestTenure();
    expect(successor).not.toBe(tenure);
    expect(packetRow()).toMatchObject({ outbox_id: `seat-msg-handover-${successor}-restore`, message_state: "received", class: "lifecycle", lane: 0, occupant_generation: tenure });
  });

  it("refuses a role send that has not been recorded by the successor gate", async () => {
    const file = { orientation: "role", path: "role.md", absolutePath: "/release/a/role.md", ownerRoot: "/release/a", deliveryHint: "send_text", required: true, appliesOn: ["fresh_start"] };
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, '[]', ?, '[]', 'codex')").run(nodeId, JSON.stringify([file]));
    onAttempt = () => ({ kind: "sent" });
    const result = await service(40, "fresh", 60_000, true).run();
    expect(result).toMatchObject({ ok: false, code: "successor_create_failed" });
    expect(attempts).toHaveLength(1);
    expect(must(attempts[0]).ids[0]).toContain("-startup-");
    expect(must(attempts[0]).body).toBe("private role");
    expect(latestTenure()).toBe(tenure);
    expect(db.prepare("SELECT count(*) AS n FROM events WHERE type = 'seat.handover_completed'").get()).toEqual({ n: 0 });
  });

  it("a rebuild's priming packet goes the same way", async () => {
    const result = await service(400, "rebuild").run();
    expect(result.ok, JSON.stringify(result)).toBe(true);
    expect(sendText).not.toHaveBeenCalled();
    expect(packetRow()).toMatchObject({ outbox_id: `seat-msg-handover-${latestTenure()}-rebuild`, message_state: "received" });
  });

  it("does not run fresh startup delivery for a rebuild", async () => {
    const file = { orientation: "role", path: "role.md", absolutePath: "/release/a/role.md", ownerRoot: "/release/a", deliveryHint: "send_text", required: true, appliesOn: ["fresh_start"] };
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, '[]', ?, '[]', 'codex')").run(nodeId, JSON.stringify([file]));
    const result = await service(400, "rebuild", 60_000, true).run();
    expect(result.ok, JSON.stringify(result)).toBe(true);
    expect(attempts).toHaveLength(1);
    expect(must(attempts[0]).ids[0]).toContain("-rebuild");
    expect(must(attempts[0]).body).not.toContain("private role");
  });

  it("a seat with no gate keeps the paste, and writes no row", async () => {
    gated = false;
    const result = await service().run();
    expect(result.ok, JSON.stringify(result)).toBe(true);
    expect(sendText).toHaveBeenCalledTimes(1);
    expect(db.prepare("SELECT count(*) AS n FROM outbox_entries WHERE sender_session = 'handover@system'").get()).toEqual({ n: 0 });
  });

  it("bytes leaving are not arrival: with no gate record the handover fails, the candidate unwinds, the row ends, and nothing arrives later", async () => {
    onAttempt = () => ({ kind: "sent" });
    const result = await service(60, "fresh", 100).run();
    expect(result).toMatchObject({ ok: false, code: "context_delivery_failed" });
    expect(latestTenure()).toBe(tenure);
    expect(db.prepare("SELECT status FROM discovered_sessions WHERE tmux_session = ?").get(SEAT)).toEqual({ status: "vanished" });
    expect(packetRow()).toMatchObject({ message_state: "undeliverable", ack_evidence: "superseded", delivery_state: "failed" });
    const after = attempts.length;
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(attempts.length).toBe(after);
  });

  it("a record that lands as the wait ends is arrival, not a failure", async () => {
    const handOffAwait = vi.spyOn(PumpHandOff.prototype, "awaitReceived").mockImplementationOnce(async (id) => {
      seen.add(id);
      await vi.waitFor(() => { expect(store.outcomeOf(id)).toBe("received"); });
      return "open";
    });
    onAttempt = () => ({ kind: "sent" });
    const result = await service(60).run();
    handOffAwait.mockRestore();
    expect(result.ok, JSON.stringify(result)).toBe(true);
    expect(packetRow()).toMatchObject({ message_state: "received" });
  });

  it("a queued message waits for the packet, the hold covers the launch, and it goes once the handover ends", async () => {
    launching = () => { store.accept({ messageClass: "content", id: messageId("q1"), seat: SEAT, sender: "lead@seat-rig", body: "queued" }, targetNodeAtAdmission(new FarSeatDirectory(new DbSeatDirectory(db, new SqliteSessionRecords(db))), SEAT)); void pump.tick(); };
    const result = await service().run();
    expect(result.ok, JSON.stringify(result)).toBe(true);
    await vi.waitFor(() => { expect(attempts.map((a) => a.ids[0])).toContain("q1"); });
    expect(must(attempts[0]).lane).toBe(0);
    expect(must(attempts[1]).ids[0]).toBe("q1");
  });

  it("a rebuild holds the content lane through its launch too", async () => {
    launching = () => { store.accept({ messageClass: "content", id: messageId("q3"), seat: SEAT, sender: "lead@seat-rig", body: "queued" }, targetNodeAtAdmission(new FarSeatDirectory(new DbSeatDirectory(db, new SqliteSessionRecords(db))), SEAT)); void pump.tick(); };
    const result = await service(400, "rebuild").run();
    expect(result.ok, JSON.stringify(result)).toBe(true);
    await vi.waitFor(() => { expect(attempts.map((a) => a.ids[0])).toContain("q3"); });
    expect(must(attempts[0]).lane).toBe(0);
  });

  it("the hold ends on a failed handover too", async () => {
    onAttempt = (message) => { if (message.lane === 2) seen.add(message.ids[0]); return { kind: "sent" }; };
    launching = () => { store.accept({ messageClass: "content", id: messageId("q2"), seat: SEAT, sender: "lead@seat-rig", body: "queued" }, targetNodeAtAdmission(new FarSeatDirectory(new DbSeatDirectory(db, new SqliteSessionRecords(db))), SEAT)); };
    expect((await service(60).run()).ok).toBe(false);
    await vi.waitFor(() => { expect(store.outcomeOf(messageId("q2"))).toBe("received"); });
  });

  it("the wait stays under the pump's pause recheck, so no timer pass can type behind a cancelled packet", () => {
    expect(HANDOVER_PACKET_WAIT_MS).toBeLessThan(PUMP_PAUSE_RECHECK_MS);
    expect(HANDOVER_PACKET_WAIT_MS).toBeGreaterThan(0);
  });
});
