import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { clockFrom } from "./helpers/clock-from.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { composeNodeLauncher } from "../src/adapters/sqlite-lifecycle-a-composition.js";
import { nodeProjectRigFiles } from "../src/adapters/node-project-rig-files.js";
import { nodeCwdFs } from "../src/adapters/node-cwd-fs.js";
import { nodeCodexSeatHomeFs } from "../src/adapters/node-codex-seat-home-fs.js";
import { composeRigLifecycleService } from "../src/adapters/sqlite-lifecycle-b-composition.js";
import { nodeCompactionEnforcerFiles } from "../src/adapters/node-compaction-enforcer-files.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { SqliteNativePermissionRecords } from "../src/adapters/sqlite-native-permission-records.js";
import { NativePermissionStore } from "../src/domain/native-permission-store.js";
import { SqliteAppliedLaunchObservations } from "../src/adapters/sqlite-applied-launch-observations.js";
import { createTestApp } from "./helpers/test-app.js";
import { seatPersistence } from "./helpers/seat-persistence.js";
import { testSeatStartupPorts } from "./helpers/seat-startup-ports.js";
import { createDb } from "../src/db/connection.js";
import { failOverToTmux } from "../src/domain/native-inbox-settlement.js";
import { daemonOutboxIdAuthority, labelForTmuxSend, type OutboxEntry } from "../src/domain/outbox-handler.js";
import { targetNode } from "../src/domain/seat-messaging/target-node.js";
import { TMP_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { TerminalSessionBroker } from "../src/terminal/TerminalSessionBroker.js";
import { ClaudeCompactionEnforcer } from "../src/domain/claude-compaction-enforcer.js";
import { ModelDivergenceMonitor } from "../src/domain/model-divergence/model-divergence-monitor.js";
import { RigTeardownOrchestrator } from "../src/domain/rig-teardown.js";
import { SqliteRigTeardownStorage, nodeRigTeardownFiles } from "../src/adapters/sqlite-rig-teardown.js";
import { downRoutes } from "../src/routes/down.js";
import { rigsRoutes } from "../src/routes/rigs.js";

import { SqliteWatchdogJobs as WatchdogJobsRepository } from "../src/adapters/sqlite-watchdog-jobs.js";
import { SqliteWatchdogHistory as WatchdogHistoryLog } from "../src/adapters/sqlite-watchdog-history.js";
import { WatchdogPolicyEngine, formatWatchdogDeliveryMessage } from "../src/domain/watchdog-policy-engine.js";
import { SqliteWatchdogEvaluationUnitOfWork } from "../src/adapters/sqlite-watchdog-unit-of-work.js";
import { Hono } from "hono";
import { seatRoutes } from "../src/routes/seat.js";
import { transportRoutes } from "../src/routes/transport.js";
import { stubOf } from "./helpers/tmux-stub.js";

const pane = (id: string) => stubOf<Awaited<ReturnType<TmuxAdapter["listPanes"]>>[number]>({ id });
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { SqliteDiscoveryRepository } from "../src/adapters/sqlite-discovery-repository.js";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import { SessionTransport } from "../src/domain/session-transport.js";
import { composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { EventBus } from "../src/domain/event-bus.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { composeSeatDeliveryGuard, resolveGuardTarget } from "../src/adapters/sqlite-seat-delivery-guard.js";
import { describe, it, expect, vi } from "vitest";
import Database from "better-sqlite3";
import { type GuardTarget } from "../src/domain/seat-delivery-guard.js";
import { OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { outboxEntriesSchema } from "../src/db/migrations/027_outbox_entries.js";
import { outboxOutcomeLabelSchema } from "../src/db/migrations/117_outbox_outcome_label.js";
import { nativeInboxSchema } from "../src/db/migrations/118_native_inbox.js";
import { outboxTargetNodeSchema } from "../src/db/migrations/135_outbox_target_node.js";
import { seatDeliveryGuardSchema } from "../src/db/migrations/087_seat_delivery_guard.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteRigRecords } from "../src/adapters/sqlite-rig-records.js";
import { SqliteRigDirectory } from "../src/adapters/sqlite-rig-directory.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { testLaunchGenerations } from "./helpers/launch-generations.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";

function fixture() {
  const db = createDb();
  db.exec("CREATE TABLE nodes(id TEXT PRIMARY KEY); INSERT INTO nodes VALUES ('a'),('b');");
  db.exec(outboxEntriesSchema.sql); db.exec(outboxOutcomeLabelSchema.sql); db.exec(nativeInboxSchema.sql); db.exec(outboxTargetNodeSchema.sql); db.exec(seatDeliveryGuardSchema.sql);
  const targets: Record<string, GuardTarget> = {
    a: { nodeId: mintNodeId("a"), session: "a", occupant: "g1", pane: "%1" },
    b: { nodeId: mintNodeId("b"), session: "b", occupant: "g2", pane: "%2" },
  };
  return { db, targets, guard: composeSeatDeliveryGuard(db, name => Object.values(targets).find(t => t.nodeId === name || t.session === name || t.pane === name) ?? null), outbox: new OutboxHandler(db) };
}
function signal() { let release!: () => void; const ready: Promise<void> = new Promise(r => { release = r; }); return { ready, release }; }

describe("delivery pause and durable custody", () => {
  it("does not activate between paste/submit or before lifecycle finishes", async () => {
    const { db, guard } = fixture(); const pasted = signal(); const finish = signal(); const writes: string[] = [];
    const running = guard.operation("a", async () => {
      await guard.input("a", () => { writes.push("paste");  return Promise.resolve(); }); pasted.release(); await finish.ready;
      await guard.input("a", () => { writes.push("submit");  return Promise.resolve(); }); writes.push("lifecycle complete");
    });
    await pasted.ready;
    const pending = await guard.set(mintNodeId("a"), true, "actor", "protect draft", 1);
    expect(pending).toMatchObject({ desired: true, effective: false, pending: true });
    finish.release(); await running; await new Promise(r => setTimeout(r, 0));
    expect(writes).toEqual(["paste", "submit", "lifecycle complete"]);
    expect(guard.preference(mintNodeId("a"))).toMatchObject({ effective: true, pending: false });
    await expect(guard.input("a", () => { writes.push("bad");  return Promise.resolve(); })).rejects.toMatchObject({ code: "typing_guard_enabled" });
    db.close();
  });
  it("service-level strict pause permits only explicit human input and sibling", async () => {
    const { db, guard } = fixture(); await guard.set(mintNodeId("a"), true, "actor", "draft"); const writes: string[] = [];
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(guard.input("a", () => { writes.push("automated");  return Promise.resolve(); })).rejects.toMatchObject({ code: "typing_guard_enabled" });
    }
    await guard.humanInput("a", () => guard.input("a", () => { writes.push("human");  return Promise.resolve(); }));
    await guard.input("b", () => { writes.push("sibling");  return Promise.resolve(); });
    expect(writes).toEqual(["human", "sibling"]);
    await guard.set(mintNodeId("a"), false, "actor", "resume new delivery");
    await guard.input("a", () => { writes.push("off");  return Promise.resolve(); }); expect(writes.at(-1)).toBe("off"); db.close();
  });
  it("refuses stale occupants, unknown identity and escaped lease writes", async () => {
    const { db, guard, targets } = fixture();
    await guard.operation("a", async () => {
      targets["a"] = { ...must(targets["a"]), occupant: "replacement" };
      await expect(guard.input("a", async () => { await Promise.resolve(); })).rejects.toMatchObject({ code: "guard_target_changed" });
    });
    await expect(guard.input("unknown", async () => { await Promise.resolve(); })).rejects.toMatchObject({ code: "guard_target_unknown" });
    const go=signal(); let detached!: Promise<void>;
    await guard.operation("a", () => { detached = go.ready.then(() => guard.input("a", async () => { await Promise.resolve(); }));  return Promise.resolve(); });
    await guard.set(mintNodeId("a"), true, "actor", "pause");go.release();
    await expect(detached).rejects.toMatchObject({ code: "typing_guard_enabled" }); db.close();
  });
  it("retains one ID; detects mismatch; retirement frees quota without deleting evidence", () => {
    const { db, targets, outbox } = fixture(); const input = { outboxId: "id", senderSession: "sender", destinationSession: "a", body: "draft-safe", messageClass: "content" as const };
    expect(outbox.retain(input, must(targets["a"])).deliveryState).toBe("retained");
    expect(outbox.retain(input, must(targets["a"])).outboxId).toBe("id");
    expect(() => outbox.retain({ ...input, body: "different" }, must(targets["a"]))).toThrow("different content");
    expect(outbox.markDelivered("id").deliveryState).toBe("retained");
    expect(outbox.retire("id", mintNodeId("a"), "person", "read outside pane")).toMatchObject({ deliveryState: "retired", deliveredAt: null, body: "draft-safe", retiredBy: "person" });
    expect(outbox.heldForNode(mintNodeId("a")).total).toBe(0);
    expect(outbox.listPending("id")).toEqual([]); db.close();
  });
  it("rolls back rejected staging but retains committed overflow members with original bodies", () => {
    const { db, targets, outbox } = fixture();
    for(let i=0;i<100;i++) outbox.retain({ messageClass: "content", outboxId: `h${String(i)}`, senderSession: "s", destinationSession:"a", body:`body${String(i)}` },must(targets["a"]));
    const next={outboxId:"next",senderSession:"s",destinationSession:"a",body:"new",messageClass:"content" as const};
    expect(() => { db.transaction(() => { outbox.retain(next,must(targets["a"])); })(); }).toThrow("quota");
    expect(outbox.getById("next")).toBeNull();
    for(const id of ["committed1","committed2"]) { outbox.record({...next,outboxId:id,body:id}, targetNode.node(mintNodeId("a")));outbox.claimForDelivery(id);outbox.retain({...next,outboxId:id,body:id},must(targets["a"]),true); }
    expect(outbox.heldForNode(mintNodeId("a"),100).total).toBe(102);expect(outbox.heldForNode(mintNodeId("a"),100).truncated).toBe(true);
    expect(must(outbox.getById("committed2")).body).toBe("committed2");
    outbox.retire("h0",mintNodeId("a"),"person","ack");outbox.retire("h1",mintNodeId("a"),"person","ack");outbox.retire("h2",mintNodeId("a"),"person","ack");
    expect(outbox.retain(next,must(targets["a"])).deliveryState).toBe("retained");db.close();
  });
  it("guard DB failure cannot fall through to input; crash activation honors desired", async () => {
    const { db, guard } = fixture(); let writes=0;
    db.prepare("INSERT INTO seat_delivery_guards VALUES ('a',1,0,'actor','crash','now')").run();
    guard.recoverActivation();expect(guard.preference(mintNodeId("a"))).toMatchObject({desired:true,effective:true});
    db.exec("DROP TABLE seat_delivery_guards");await expect(guard.input("a", () => {writes++; return Promise.resolve(); })).rejects.toThrow();
    expect(writes).toBe(0);db.close();
  });
});

function transportFixture() {
  const f = fixture();
  const commands: string[] = [];
  const files: string[] = [];
  const tmux = new TmuxAdapter(command => { commands.push(command); return Promise.resolve(""); }, {
    writeFile: (_path, text) => { files.push(text);  return Promise.resolve(); }, unlink: async () => { await Promise.resolve(); },
    tmpName: () => "/inert/launch", bufferName: () => "inert-buffer",
  });
  tmux.deliveryGuard = f.guard;
  vi.spyOn(tmux, "listPanes").mockImplementation(name => {
    const target = f.guard.maybeTarget(name);
    return Promise.resolve(target?.pane ? [pane(target.pane)] : []);
  });
  const ports = { ...testOutboxPorts(f.db), seatDirectory: { fate: (seat: string) => {
    const target = f.targets[seat];
    return target ? { kind: "live" as const, nodeId: target.nodeId, occupantGeneration: target.occupant } : { kind: "gone" as const, reason: "fixture has no such seat" };
  } } };
  const transport = new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(f.db), seatInventoryFacts: testSeatInventoryFacts(f.db), seatWriter: new SqliteSeatWriter(f.db, new SessionRegistry(new SqliteSessionRecords(f.db))), outboxPorts: ports, host: fixedHostEnvironment(),  tmuxAdapter: tmux, rigRepo: new RigRepository(new SqliteRigRepositoryRecords(f.db)), sessionRecords: new SqliteSessionRecords(f.db), sleep: async () => { await Promise.resolve(); } });
  return { ...f, tmux, transport, commands, files };
}

describe("real adapter/transport guard boundaries with no external effects", () => {
  it.each(["delivered", "indeterminate"] as const)("a guard hold does not replace a %s retry's prior outcome", async (state) => {
    const f = transportFixture();
    f.outbox.record({ messageClass: "content", outboxId: "settled-guard", senderSession: "sender", destinationSession: "a", body: "body" }, targetNode.node(mintNodeId("a")));
    if (state === "delivered") f.outbox.markDelivered("settled-guard");
    else f.outbox.markIndeterminate("settled-guard");
    const before = must(f.outbox.getById("settled-guard"));
    await f.guard.set(mintNodeId("a"), true, "person", "draft");
    const result = await f.transport.send("a", "body", { deliveryId: "settled-guard", actorSession: "sender" });
    expect(result).toMatchObject({ ok: false, sent: false, reason: "delivery_outcome_unknown" });
    const after = must(f.outbox.getById("settled-guard"));
    expect(after).toMatchObject({ deliveryState: state, deliveredAtText: before.deliveredAtText });
    expect([after.deliveryPath, after.ackEvidence]).toEqual([before.deliveryPath, before.ackEvidence]);
    expect(f.commands).toEqual([]);
    f.db.close();
  });
  // workspaces-865n: the transport's held-row readback asks the Message aggregate's one rule, so class counts there as everywhere.
  it("a held row re-sent under its id reads back as retained, but not with another class", async () => {
    const f = transportFixture();
    await f.guard.set(mintNodeId("a"), true, "person", "draft");
    expect(await f.transport.send("a", "body", { deliveryId: "held-865n", actorSession: "sender" })).toMatchObject({ ok: true, outcome: "retained" });
    expect(await f.transport.send("a", "body", { deliveryId: "held-865n", actorSession: "sender" })).toMatchObject({ ok: true, outcome: "retained" });
    expect(await f.transport.send("a", "body", { deliveryId: "held-865n", actorSession: "sender", messageClass: "nudge" }))
      .toMatchObject({ ok: false, sent: false, reason: "delivery_identity_conflict" });
    // A caller that owns its row skips the ledger and reaches the attempt's held-row readback directly: the same rule answers there.
    expect(await f.transport.send("a", "body", { deliveryId: "held-865n", actorSession: "sender", ownsOutboxRow: true }))
      .toMatchObject({ ok: true, outcome: "retained" });
    expect(await f.transport.send("a", "body", { deliveryId: "held-865n", actorSession: "sender", ownsOutboxRow: true, messageClass: "nudge" }))
      .toMatchObject({ ok: false, sent: false, reason: "delivery_identity_conflict" });
    expect(f.commands).toEqual([]);
    f.db.close();
  });
  // workspaces-865n N1 (verify-qa): the held-row readback's sender and frozen terms, through the attempt's readback (ownsOutboxRow skips the
  // ledger). The unreadable-stored-class case needs migration 122's `class` column, which this fixture's database does not have.
  it("the held-row readback: another sender conflicts, and a frozen re-send keeps its stored body", async () => {
    const f = transportFixture();
    await f.guard.set(mintNodeId("a"), true, "person", "draft");
    expect(await f.transport.send("a", "body", { deliveryId: "held-n1", actorSession: "sender" })).toMatchObject({ ok: true, outcome: "retained" });
    expect(await f.transport.send("a", "body", { deliveryId: "held-n1", actorSession: "other", ownsOutboxRow: true }))
      .toMatchObject({ ok: false, sent: false, reason: "delivery_identity_conflict" });
    expect(await f.transport.send("a", "rebuilt body", { deliveryId: "held-n1", actorSession: "sender", ownsOutboxRow: true, freezeBody: true }))
      .toMatchObject({ ok: true, outcome: "retained" });
    expect(f.commands).toEqual([]);
    f.db.close();
  });
  it("refuses a replay if the node behind the name changed before the guard was acquired", async () => {
    const f = transportFixture();
    const result = await f.transport.send("a", "old text", { ownsOutboxRow: true, expectedNodeId: mintNodeId("b") });
    expect(result).toMatchObject({ ok: false, sent: false, reason: "guard_target_changed" });
    expect(f.commands).toEqual([]);
    expect(f.files).toEqual([]);
    f.db.close();
  });
  it.each(["guard_target_unknown", "unexpected_failure"])("keeps %s after delivery starts indeterminate instead of retrying it", async (code) => {
    const f = transportFixture();
    const error = Object.assign(new Error("guard lost"), { code });
    f.transport["sendUnguarded"] = () => Promise.reject(error);
    const result = await f.transport.send("a", "text", { ownsOutboxRow: true, forceTmux: true, expectedNodeId: mintNodeId("a") });
    expect(result).toMatchObject({ ok: false, reason: "delivery_outcome_unknown" });
    f.db.close();
  });
  it("reports an ambiguous replay fate as unknown delivery before any write", async () => {
    const f = transportFixture();
    f.outbox.record({ messageClass: "content", outboxId: "wake-intent-unknown", daemonIdAuthority: daemonOutboxIdAuthority("wake-intent-unknown"), senderSession: "queue@system", destinationSession: "a", body: "wake" }, targetNode.node(mintNodeId("a")));
    vi.spyOn(f.transport["outboxPorts"].seatDirectory, "fate").mockReturnValue({ kind: "ambiguous" });
    const result = await f.transport.send("a", "wake", { ownsOutboxRow: true, forceTmux: true, deliveryId: "wake-intent-unknown", daemonIdAuthority: daemonOutboxIdAuthority("wake-intent-unknown"), expectedNodeId: mintNodeId("a") });
    expect(result).toMatchObject({ ok: false, sent: false, reason: "guard_target_unknown" });
    expect(f.commands).toEqual([]);
    f.db.close();
  });
  it("keeps a recorded-node direct row open when guard refusal meets an ambiguous name", async () => {
    const f = transportFixture();
    f.outbox.record({ messageClass: "content", outboxId: "ambiguous-direct", senderSession: "unknown", destinationSession: "a", body: "wake" }, targetNode.node(mintNodeId("a")));
    vi.spyOn(f.transport["outboxPorts"].seatDirectory, "fate").mockReturnValue({ kind: "ambiguous" });
    f.transport["attempt"] = () => Promise.resolve({ ok: false, sessionName: "a", sent: false, reason: "guard_target_unknown", error: "name is ambiguous" });
    const result = await f.transport.send("a", "wake", { deliveryId: "ambiguous-direct" });
    expect(result).toMatchObject({ ok: true, sent: false, outcome: "retained", reason: "target_ambiguous" });
    expect(f.commands).toEqual([]);
    f.db.close();
  });
  it("workspaces-qat8 N1: the native fail-over sends with the node it checked, so a node replaced after that check is never typed into", async () => {
    // The fail-over's fate check sees node b behind seat "a"; by the send, the seat's guard target is node a (a replacement). The send
    // is wired exactly as startup.ts wires it, so the transport refuses at the guard for that reason. Q13 (never passing expectedNodeId)
    // gets past that check. This fixture's database has no sessions table, so no send here can type (a matching node fails there instead):
    // the refusal reason is the observable, and the existing "refuses a replay if the node behind the name changed" row pins the refusal.
    const f = transportFixture();
    const row: OutboxEntry = { outboxId: "wake-intent-n1", senderSession: "queue@system", destinationSession: "a", body: "wake", tags: null, urgency: "routine",
      tsDispatched: "2026-11-28T12:00:00.000Z", deliveryState: "failed", deliveredAt: null, deliveredAtText: null, auditPointer: "qitem-n1",
      targetNode: targetNode.noLocalNode(), previousOccupant: null };
    const settled: [string, string][] = [];
    const results: { ok: boolean; reason?: string }[] = [];
    await failOverToTmux({ recordNudgeAttempt: () => { return; }, recordNativeTargetReplaced: () => { return; }, sendNotice: () => Promise.resolve(undefined), isAgentSeat: () => false }, {
      reportHandlerError: (_id, error) => { throw error; },
      seatDirectory: { fate: () => ({ kind: "live" as const, nodeId: mintNodeId("b"), occupantGeneration: null }) },
      send: async (fb) => {
        const res = await f.transport.send(fb.sessionName, fb.body, { forceTmux: true, ownsOutboxRow: true, verify: true, actorSession: fb.senderSession, auditPointer: fb.auditPointer ?? undefined, expectedNodeId: fb.expectedNodeId });
        results.push(res);
        return res;
      },
      labelFor: labelForTmuxSend,
      settleFallback: (id, state) => { settled.push([id, state]); return true; },
      getById: (id) => (id === row.outboxId ? row : null),
    }, [{ outboxId: row.outboxId, outboxIds: [row.outboxId], sessionName: "a", senderSession: "queue@system", body: "wake", auditPointer: "qitem-n1", wake: true }]);
    expect(results).toEqual([expect.objectContaining({ ok: false, reason: "guard_target_changed" })]);
    expect(f.commands).toEqual([]);
    expect(f.files).toEqual([]);
    expect(settled.map(([id, state]) => [id, state === "delivered"])).toEqual([["wake-intent-n1", false]]);
    f.db.close();
  });
  it("retains raw/force/verify/danger sends without even capturing or writing; submit-only refuses", async () => {
    const f = transportFixture(); await f.guard.set(mintNodeId("a"), true, "person", "draft");
    for (const options of [{}, {force:true}, {verify:true}, {dangerouslyInteract:true,reason:"explicit"}, {waitForIdleMs:10}]) {
      const result = await f.transport.send("a", "message", options);
      expect(result).toMatchObject({ok:true,outcome:"retained",sent:false,verified:false});
      expect(result.outboxIds).toHaveLength(1);
    }
    expect(await f.transport.send("a", "", {submitOnly:true,expectedStagedText:"message"})).toMatchObject({ok:false,reason:"typing_guard_enabled",sent:false});
    expect(f.commands).toEqual([]);expect(f.files).toEqual([]);expect(Reflect.get(f.tmux,"listPanes")).not.toHaveBeenCalled();
    expect(f.outbox.heldForNode(mintNodeId("a")).total).toBe(5);f.db.close();
  });
  it("constructs a ledger per send and sees an outbox table removed between sends", async () => {
    const f = transportFixture();
    const ports = Reflect.get(f.transport, "outboxPorts") as ReturnType<typeof testOutboxPorts>;
    const factory = vi.spyOn(ports.outbox, "messageLedger");
    Reflect.set(f.transport, "attempt", vi.fn(() => Promise.resolve({ ok: true, sessionName: "a", sent: true })));
    expect(await f.transport.send("a", "first", { deliveryId: "schema-first" })).toMatchObject({ ok: true });
    f.db.exec("DROP TABLE outbox_entries");
    expect(await f.transport.send("a", "second", { deliveryId: "schema-second" })).toMatchObject({ ok: true });
    expect(factory).toHaveBeenCalledTimes(2);
    f.db.close();
  });
  it("rolls back the first retained wake when the second retain throws", async () => {
    const f = transportFixture();
    await f.guard.set(mintNodeId("a"), true, "person", "draft");
    for (const id of ["wake-first", "wake-second"]) {
      f.outbox.record({ messageClass: "content", outboxId: id, senderSession: "s", destinationSession: "a", body: id }, targetNode.node(mintNodeId("a")));
    }
    const deliveryCustody = must(f.outbox.claimDelivery(["wake-first", "wake-second"], "wake"));
    const before = f.outbox.getById("wake-first");
    const ports = Reflect.get(f.transport, "outboxPorts") as ReturnType<typeof testOutboxPorts>;
    const retain = ports.outbox.retain.bind(ports.outbox);
    let calls = 0;
    const spy = vi.spyOn(ports.outbox, "retain").mockImplementation((...args) => {
      if (++calls === 2) throw new Error("second retain failed");
      return retain(...args);
    });
    const result = await f.transport.send("a", "coalesced", { committedOutboxIds: ["wake-first", "wake-second"], deliveryCustody });
    expect(spy).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({ ok: false, sent: false, error: "second retain failed" });
    expect(f.outbox.getById("wake-first")).toEqual(before);
    expect(f.commands).toEqual([]);
    expect(f.files).toEqual([]);
    f.db.close();
  });
  it("one retained ID stays not-delivered after disable/retirement, and preserves committed coalesced IDs", async () => {
    const f = transportFixture();await f.guard.set(mintNodeId("a"),true,"person","draft");
    const opts={deliveryId:"exact",actorSession:"sender"};
    await f.transport.send("a","body",opts);await f.transport.send("a","body",opts);
    expect(f.outbox.heldForNode(mintNodeId("a")).total).toBe(1);
    expect(await f.transport.send("a","changed",opts)).toMatchObject({ok:false,reason:"delivery_identity_conflict"});
    for (const id of ["wake1","wake2"]) { f.outbox.record({ messageClass: "content",outboxId:id,senderSession:"sender",destinationSession:"a",body:`original ${id}`}, targetNode.node(mintNodeId("a"))); }
    const deliveryCustody = must(f.outbox.claimDelivery(["wake1", "wake2"], "wake"));
    expect(await f.transport.send("a","combined",{committedOutboxIds:["wake1","wake2"],deliveryCustody})).toMatchObject({outcome:"retained",outboxIds:["wake1","wake2"]});
    expect(must(f.outbox.getById("wake2")).body).toBe("original wake2");
    await f.guard.set(mintNodeId("a"),false,"person","new sends only");f.outbox.retire("exact",mintNodeId("a"),"person","acknowledge");
    expect(await f.transport.send("a","body",opts)).toMatchObject({ok:false,reason:"delivery_outcome_unknown"});
    expect(f.commands).toEqual([]);expect(f.db.prepare("SELECT count(*) AS n FROM outbox_entries").get()).toEqual({n:3});f.db.close();
  });
  it("automatic low-level keys/text/shell and lifecycle creation refuse, human broker path and sibling write", async () => {
    const f=transportFixture();await f.guard.set(mintNodeId("a"),true,"person","draft");
    expect(await f.tmux.sendText("a","automatic")).toMatchObject({ok:false,code:"typing_guard_enabled"});
    expect(await f.tmux.sendKeys("%1",["Enter"])).toMatchObject({ok:false,code:"typing_guard_enabled"});
    expect(await f.tmux.sendShellCommand("a","command")).toMatchObject({ok:false,code:"typing_guard_enabled"});
    expect(await f.tmux.createSession("a",undefined,{OPENRIG_NODE_ID:"a"})).toMatchObject({ok:false,code:"guard_lease_required"});
    expect(f.commands).toEqual([]);
    expect(await f.tmux.humanInput("a",()=>f.tmux.sendKeys("a",["x"]))).toEqual({ok:true});
    expect(await f.tmux.sendKeys("b",["Enter"])).toEqual({ok:true});
    expect(f.commands).toHaveLength(2);expect(f.commands[0]).toContain("%1");expect(f.commands[1]).toContain("%2");f.db.close();
  });
  it("checks actual pane identity after asynchronous observation and refuses replacement/unknown targets", async () => {
    const f=transportFixture();
    (Reflect.get(f.tmux,"listPanes") as ReturnType<typeof vi.fn<TmuxAdapter["listPanes"]>>).mockResolvedValue([pane("%replacement")]);
    expect(await f.tmux.sendText("a","bad")).toMatchObject({ok:false,code:"guard_target_unknown"});
    expect(await f.tmux.sendKeys("unknown",["Enter"])).toMatchObject({ok:false,code:"guard_target_unknown"});
    (Reflect.get(f.tmux,"listPanes") as ReturnType<typeof vi.fn<TmuxAdapter["listPanes"]>>).mockImplementation(() => { f.targets["a"]={...must(f.targets["a"]),occupant:"other"};return Promise.resolve([pane("%1")]); });
    expect(await f.tmux.sendKeys("a",["Enter"])).toMatchObject({ok:false,code:"guard_target_changed"});
    expect(f.commands).toEqual([]);expect(f.files).toEqual([]);f.db.close();
  });
  it("whole multi-node lifecycle keeps activation pending through rebind and final submit", async () => {
    const f=transportFixture();const started=signal(),finish=signal();
    const work=f.guard.lifecycle([mintNodeId("b"),mintNodeId("a")],async()=>{
      started.release();await finish.ready;
      f.targets["a"]={...must(f.targets["a"]),occupant:"new",pane:"%3"};f.guard.rebindLifecycle(mintNodeId("a"));
      await f.guard.lifecycle([mintNodeId("a")],async()=>{expect(await f.tmux.sendKeys("a",["Enter"])).toEqual({ok:true});});
    });
    await started.ready;expect(await f.guard.set(mintNodeId("a"),true,"person","draft",1)).toMatchObject({pending:true,effective:false});
    finish.release();await work;await new Promise(r=>setTimeout(r,0));
    expect(f.guard.preference(mintNodeId("a")).effective).toBe(true);expect(f.commands).toHaveLength(1);expect(f.commands[0]).toContain("%3");f.db.close();
  });
  it("private probe exemption requires fresh allocation, never an existing managed or recycled pane", async () => {
    const f=transportFixture();await f.guard.set(mintNodeId("a"),true,"person","draft");
    expect(await f.tmux.createProbeSession("a")).toMatchObject({ok:false,code:"guard_target_managed"});
    expect(f.commands).toEqual([]);
    (Reflect.get(f.tmux,"listPanes") as ReturnType<typeof vi.fn<TmuxAdapter["listPanes"]>>).mockResolvedValue([pane("%probe")]);
    expect(await f.tmux.createProbeSession("private-probe")).toEqual({ok:true});
    expect(await f.tmux.sendKeys("private-probe",["Enter"])).toEqual({ok:true});
    const count=f.commands.length;
    (Reflect.get(f.tmux,"listPanes") as ReturnType<typeof vi.fn<TmuxAdapter["listPanes"]>>).mockResolvedValue([pane("%recycled")]);
    expect(await f.tmux.sendText("private-probe","bad")).toMatchObject({ok:false});
    expect(await f.tmux.killSession("private-probe")).toMatchObject({ok:false});
    expect(f.commands).toHaveLength(count);f.db.close();
  });
  it("refuses a nested operation on an inherited lease when the seat target or occupant changes mid-lease (workspaces-39r49 L756)", async () => {
    const f = transportFixture();
    let nestedRan = false;
    try {
      await f.guard.operation("a", async () => {
        f.targets["a"] = { ...must(f.targets["a"]), occupant: "replaced-occupant" };
        await expect(
          f.guard.operation("a", () => {
            nestedRan = true;
            return Promise.resolve("unexpected");
          }),
        ).rejects.toMatchObject({ code: "guard_target_changed" });
      });
      expect(nestedRan).toBe(false);
    } finally {
      f.db.close();
    }
  });
});

function queueFixture() {
  const db = createDb(); migrate(db, ALL_MIGRATIONS);
  db.exec(`INSERT INTO rigs(id,name) VALUES ('rig','test');
    INSERT INTO nodes(id,rig_id,logical_id) VALUES ('a','rig','worker'),('b','rig','sibling');
    INSERT INTO bindings(id,node_id,tmux_session,tmux_pane) VALUES ('ba','a','worker@test','%1'),('bb','b','sibling@test','%2');
    INSERT INTO occupant_tenures(id,node_id,generation_ordinal,generation_uuid,kind) VALUES ('ga','a',1,'g1','fresh'),('gb','b',1,'g2','fresh');`);
  const guard = composeSeatDeliveryGuard(db, name=>resolveGuardTarget(db,name));
  const writes:string[]=[];
  const tmux = new TmuxAdapter(command=>{writes.push(command);return Promise.resolve("");}); tmux.deliveryGuard=guard;
  const composedRigRepo=composeRigRepository(db), rigRepo=composedRigRepo.repository, sessionRegistry=new SessionRegistry(new SqliteSessionRecords(db));
  db.exec("INSERT INTO sessions(id,node_id,session_name,status) VALUES ('sa','a','worker@test','running'),('sb','b','sibling@test','running');");
  vi.spyOn(tmux,"probeSession").mockResolvedValue({state:"present"});
  vi.spyOn(tmux,"getPaneCommand").mockResolvedValue("bash");
  vi.spyOn(tmux,"listPanes").mockImplementation(name=>Promise.resolve([pane(must(guard.target(name).pane))]));
  const transport=new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),tmuxAdapter:tmux,rigRepo,sessionRecords: sessionRegistry.sessionRecords,sleep:async()=>{ await Promise.resolve(); }});
  const bus=new EventBus(new SqliteRigEventLog(db)), outbox=new OutboxHandler(db);
  const repo=composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock,validateRig:()=>true,transport,loadHumanRegistry:()=>({ok:true,entities:[],warnings:[]})});
  repo.attachOutbox(outbox, testOutboxPorts(db).seatDirectory);
  return {db,guard,transport,outbox,bus,repo,writes,tmux,rigRepo,composedRigRepo,sessionRegistry};
}

it("refuses a repeated direct send whose recorded node has been removed", async () => {
  const f = queueFixture();
  f.outbox.record({ messageClass: "content", outboxId: "old-direct", senderSession: "sender@test", destinationSession: "worker@test", body: "old text" }, targetNode.node(mintNodeId("removed")));
  const result = await f.transport.send("worker@test", "old text", { deliveryId: "old-direct", actorSession: "sender@test" });
  expect(result).toMatchObject({ ok: false, sent: false, reason: "guard_target_changed" });
  expect(f.writes).toEqual([]);
  f.db.close();
});

// workspaces-39r49 (L499, 865n): transport held-row readback fails closed when the stored row's class is unreadable (storedIdentityOf returns null).
it("the held-row readback fails closed on a row whose stored class is unreadable", async () => {
  const f = queueFixture();
  await f.guard.set(mintNodeId("a"), true, "person", "draft");
  expect(await f.transport.send("worker@test", "body", { deliveryId: "held-unreadable-class", actorSession: "sender@test" }))
    .toMatchObject({ ok: true, outcome: "retained" });
  f.db.prepare("UPDATE outbox_entries SET class = 'unreadable-class' WHERE outbox_id = 'held-unreadable-class'").run();
  expect(await f.transport.send("worker@test", "body", { deliveryId: "held-unreadable-class", actorSession: "sender@test", ownsOutboxRow: true }))
    .toMatchObject({ ok: false, sent: false, reason: "delivery_identity_conflict" });
  expect(f.writes).toEqual([]);
  f.db.close();
});

describe("real queue transaction and retained delivery",()=>{
  async function createWithFullHeldQuota() {
    const f=queueFixture();
    try {
      await f.guard.set(mintNodeId("a"),true,"person","draft");
      for(let i=0;i<100;i++) f.outbox.retain({ messageClass: "content",outboxId:`full${String(i)}`,senderSession:"sender@test",destinationSession:"worker@test",body:"held"},f.guard.target("a"));
      const row=await f.repo.create({sourceSession:"sender@test",destinationSession:"worker@test",body:"keep this task"});
      expect(must(f.repo.getById(row.qitemId)).body).toBe("keep this task");
      expect(row.lastNudgeResult).toMatch(/^failed:.*quota/i);
      expect(f.db.prepare("SELECT count(*) n FROM queue_items").get()).toEqual({n:1});
      expect(f.outbox.heldForNode(mintNodeId("a")).total).toBe(100);
      expect(f.outbox.getById(`wake-intent-${row.qitemId}`)).toBeNull();
      expect(f.writes).toEqual([]);
      return row;
    } finally { f.db.close(); }
  }
  it("ordinary create survives full held quota without bypassing retention limits",async()=>{
    await createWithFullHeldQuota();
  });
  it("ordinary create full-quota receipt names the unretained wake",async()=>{
    const row=await createWithFullHeldQuota();
    expect(row.lastNudgeResult).toContain("wake not retained");
  });
  it("precommit quota refusal rolls back closure, successor, transitions and events",async()=>{
    const f=queueFixture();const source=await f.repo.create({sourceSession:"sender@test",destinationSession:"relay@test",body:"work",nudge:false});
    await f.guard.set(mintNodeId("a"),true,"person","draft");
    for(let i=0;i<100;i++) f.outbox.retain({ messageClass: "content",outboxId:`full${String(i)}`,senderSession:"sender@test",destinationSession:"worker@test",body:"held"},f.guard.target("a"));
    const before=JSON.stringify(f.db.prepare("SELECT * FROM queue_transitions").all());
    const events=JSON.stringify(f.db.prepare("SELECT * FROM events").all());
    await expect(f.repo.handoff({qitemId:source.qitemId,fromSession:"relay@test",toSession:"worker@test"})).rejects.toThrow("quota");
    expect(must(f.repo.getById(source.qitemId)).state).toBe("pending");
    expect(f.db.prepare("SELECT count(*) n FROM queue_items").get()).toEqual({n:1});
    expect(JSON.stringify(f.db.prepare("SELECT * FROM queue_transitions").all())).toBe(before);
    expect(JSON.stringify(f.db.prepare("SELECT * FROM events").all())).toBe(events);
    expect(f.writes).toEqual([]);f.db.close();
  });
  it("handoff retains one audited intent without duplicate transport record or delivered label",async()=>{
    const f=queueFixture();const source=await f.repo.create({sourceSession:"sender@test",destinationSession:"relay@test",body:"work",nudge:false});
    await f.guard.set(mintNodeId("a"),true,"person","draft");
    const {created,closed}=await f.repo.handoff({qitemId:source.qitemId,fromSession:"relay@test",toSession:"worker@test"});
    expect(closed.state).toBe("handed-off");expect(created.state).toBe("pending");
    await vi.waitFor(()=> { expect(must(f.repo.getById(created.qitemId)).lastNudgeResult).toBe("retained:typing_guard"); });
    const held=f.outbox.heldForNode(mintNodeId("a"));expect(held.total).toBe(1);
    expect(held.items[0]).toMatchObject({outboxId:`wake-intent-${created.qitemId}`,auditPointer:created.qitemId,deliveryState:"retained",deliveredAt:null,guardBinding:{nodeId:"a",occupant:"g1",pane:"%1"}});
    expect(must(held.items[0]).body).toContain(created.qitemId);
    await f.repo.deliverWakeForSuccessor(created.qitemId,"worker@test",true,"relay@test");
    await f.guard.set(mintNodeId("a"),false,"person","new sends");
    expect(await f.repo.drainPendingWakeIntents()).toEqual({delivered:0,indeterminate:0,failed:0,retained:0});
    f.outbox.retire(must(held.items[0]).outboxId,mintNodeId("a"),"person","read");
    expect(must(f.repo.getById(created.qitemId)).state).toBe("pending");expect(f.writes).toEqual([]);f.db.close();
  });
  it("postcommit activation retains exact staged intent beyond quota, without fictional rollback",async()=>{
    const f=queueFixture();const source=await f.repo.create({sourceSession:"sender@test",destinationSession:"relay@test",body:"work",nudge:false});
    for(let i=0;i<100;i++) f.outbox.retain({ messageClass: "content",outboxId:`full${String(i)}`,senderSession:"sender@test",destinationSession:"worker@test",body:"held"},f.guard.target("a"));
    let activation:Promise<unknown>|undefined;
    const off=f.bus.subscribe(event=>{if(event.type==="queue.handed_off") activation=f.guard.set(mintNodeId("a"),true,"person","postcommit");});
    const {created,closed}=await f.repo.handoff({qitemId:source.qitemId,fromSession:"relay@test",toSession:"worker@test"});
    await activation;off();expect(closed.state).toBe("handed-off");
    await vi.waitFor(()=> { expect(must(f.repo.getById(created.qitemId)).lastNudgeResult).toBe("retained:typing_guard"); });
    expect(f.outbox.heldForNode(mintNodeId("a")).total).toBe(101);expect(must(f.outbox.getById(`wake-intent-${created.qitemId}`)).body).toContain(created.qitemId);
    expect(f.writes).toEqual([]);f.db.close();
  });
  it("pending coalesced members retain individual frozen bodies and refuse a changed occupant",async()=>{
    const f=queueFixture();const ids:string[]=[];
    for(let i=0;i<2;i++) {
      const item=await f.repo.create({sourceSession:"sender@test",destinationSession:"worker@test",body:`work${String(i)}`,nudge:false});
      f.repo.stageWakeIntent(item.qitemId,"sender@test","worker@test",null,true);ids.push(`wake-intent-${item.qitemId}`);
      f.db.prepare("UPDATE outbox_entries SET tags=? WHERE outbox_id=?").run(JSON.stringify(["queue:return:common"]),ids[i]);
    }
    const bodies=ids.map(id=>must(f.outbox.getById(id)).body);
    await f.guard.set(mintNodeId("a"),true,"person","pause");await f.repo.drainPendingWakeIntents();
    for(let i=0;i<2;i++) expect(must(f.outbox.getById(must(ids[i])))).toMatchObject({body:bodies[i],deliveryState:"retained",deliveredAt:null});
    expect(f.outbox.heldForNode(mintNodeId("a")).total).toBe(2);expect(f.writes).toEqual([]);
    const item=await f.repo.create({sourceSession:"sender@test",destinationSession:"sibling@test",body:"old generation",nudge:false});
    f.repo.stageWakeIntent(item.qitemId,"sender@test","sibling@test",null,true);
    f.db.prepare("INSERT INTO occupant_tenures(id,node_id,generation_ordinal,generation_uuid,kind) VALUES ('gb2','b',2,'new','fresh')").run();
    await f.repo.drainPendingWakeIntents();
    expect(must(f.outbox.getById(`wake-intent-${item.qitemId}`)).deliveryState).toBe("pending");
    expect(must(f.repo.getById(item.qitemId)).lastNudgeResult).toBeNull();expect(f.writes).toEqual([]);f.db.close();
  });
});

/** A context value set by key: method syntax so Hono's Context (typed keys) is assignable without a cast. */
function setContextValue(c:{ set(key:string,value:unknown):void },key:string,value:unknown){c.set(key,value);}
function httpFixture(withOutbox = true) {
  const f=queueFixture();const app=new Hono();
  const { rigEdges } = createTestApp(f.db, { tmux: f.tmux });
  app.use("*",async(c,next)=>{
    setContextValue(c,"daemonStartedAt",new Date("2020-01-01T00:00:00.000Z"));
    setContextValue(c,"rigEdges",rigEdges);
    setContextValue(c,"tmuxAdapter",f.tmux);setContextValue(c,"rigRepo",f.rigRepo);setContextValue(c,"nativePermissions",new NativePermissionStore(new SqliteNativePermissionRecords(f.db)));setContextValue(c,"launchObservations",new SqliteAppliedLaunchObservations(f.db));
    setContextValue(c,"seatStatusService",new SeatStatusService({rigRepo:f.rigRepo,eventLog:f.bus.eventLog,inventory:inventoryOver(f.db),nativePermissions:new NativePermissionStore(new SqliteNativePermissionRecords(f.db)),launchObservations:new SqliteAppliedLaunchObservations(f.db)}));
    setContextValue(c,"sessionRegistry",f.sessionRegistry);setContextValue(c,"eventBus",f.bus);setContextValue(c,"rigRecords",new SqliteRigRecords(f.db,f.composedRigRepo));setContextValue(c,"seatInventory",inventoryOver(f.db));setContextValue(c,"seatWriter",new SqliteSeatWriter(f.db,f.sessionRegistry));setContextValue(c,"startupReadPorts",testSeatStartupPorts(f.db).startupStore);setContextValue(c,"sessionRecords",new SqliteSessionRecords(f.db));setContextValue(c,"seatLifecycleStore",seatPersistence(f.db).seatLifecycleStoreFor({rigRepo:f.rigRepo,sessionRecords:new SqliteSessionRecords(f.db),eventBus:f.bus,seatWriter:new SqliteSeatWriter(f.db,f.sessionRegistry)}));
    setContextValue(c,"sessionTransport",f.transport);if(withOutbox)setContextValue(c,"outboxHandler",f.outbox);await next();
  });
  app.route("/api/rigs",rigsRoutes);app.route("/api/seat",seatRoutes);app.route("/api/transport",transportRoutes());
  const post=async(path:string,body:unknown)=>app.request(path,{method:"POST",headers:{"content-type":"application/json","x-openrig-session":"human@test"},body:JSON.stringify(body)});
  return {...f,app,post};
}
it("the delivery fixture can add a rig edge through its configured route ports", async () => {
  const f = httpFixture();
  try {
    const response = await f.post("/api/rigs/rig/edges", { from: "worker", to: "sibling", kind: "delegates_to" });
    expect(response.status).toBe(201);
  } finally { f.db.close(); }
});
describe("the seat routes read held messages through the outbox in their context, not a handle borrowed from the guard (U13a)",()=>{
  it("held-messages and retire-held-message answer 503 where no outbox is wired, and status leaves heldCount out (the guard's own fields stay)",async()=>{
    const f=httpFixture(false);
    expect((await f.post("/api/seat/set-typing-guard/worker@test",{enabled:true,reason:"draft"})).status).toBe(200);
    const held=await f.app.request("/api/seat/held-messages/worker@test");
    expect(held.status).toBe(503);expect(await held.json()).toEqual({error:"Outbox unavailable"});
    const retire=await f.post("/api/seat/retire-held-message/worker@test/any-id",{reason:"x"});
    expect(retire.status).toBe(503);expect(await retire.json()).toEqual({error:"Outbox unavailable"});
    const status=(await (await f.app.request("/api/seat/status/worker@test")).json()) as {typingGuard:object};
    expect(status.typingGuard).toMatchObject({desired:true,effective:true});expect(status.typingGuard).not.toHaveProperty("heldCount");
  });
  it("with the outbox wired the same three answer from it (control)",async()=>{
    const f=httpFixture(true);
    expect((await f.post("/api/seat/set-typing-guard/worker@test",{enabled:true,reason:"draft"})).status).toBe(200);
    expect((await f.app.request("/api/seat/held-messages/worker@test")).status).toBe(200);
    expect(((await (await f.app.request("/api/seat/status/worker@test")).json()) as {typingGuard:object}).typingGuard).toMatchObject({heldCount:0});
  });
});
describe("supported route effects and lifecycle preflight",()=>{
  // OF-168: a retained message whose guard binding is not JSON names no seat; the quota refusal tells the operator to retire it by id.
  it("retire-held-message releases a held message whose binding is not JSON by id (any seat), recording that the binding was unreadable",async()=>{
    const f=httpFixture();
    await f.post("/api/seat/set-typing-guard/worker@test",{enabled:true,reason:"draft"});
    expect((await f.post("/api/transport/send",{session:"worker@test",text:"message",deliveryId:"damaged-id",verify:true,force:true})).status).toBe(200);
    f.db.prepare("UPDATE outbox_entries SET guard_binding=? WHERE outbox_id='damaged-id'").run("{not json");

    const retired=await f.post("/api/seat/retire-held-message/sibling@test/damaged-id",{reason:"operator cleared it"});

    expect(retired.status).toBe(200);
    expect(f.db.prepare("SELECT delivery_state AS s, retired_by AS by, retirement_reason AS why FROM outbox_entries WHERE outbox_id='damaged-id'").get())
      .toEqual({s:"retired",by:"human@test",why:"operator cleared it [guard_binding was not readable JSON when retired]"});
    f.db.close();
  });
  it("retire-held-message still answers 404 for another seat's readable held message, and for an id that is not held at all",async()=>{
    const f=httpFixture();
    await f.post("/api/seat/set-typing-guard/worker@test",{enabled:true,reason:"draft"});
    expect((await f.post("/api/transport/send",{session:"worker@test",text:"message",deliveryId:"readable-id",verify:true,force:true})).status).toBe(200);

    expect((await f.post("/api/seat/retire-held-message/sibling@test/readable-id",{reason:"not mine"})).status).toBe(404);
    expect(f.db.prepare("SELECT delivery_state AS s FROM outbox_entries WHERE outbox_id='readable-id'").get()).toEqual({s:"retained"});
    expect((await f.post("/api/seat/retire-held-message/worker@test/no-such-id",{reason:"x"})).status).toBeGreaterThanOrEqual(400);
    f.db.close();
  });
  it("enable/read/send/retire/read-by-ID/disable exposes actual custody once, no body actor override",async()=>{
    const f=httpFixture();
    expect((await f.post("/api/seat/set-typing-guard/worker@test",{enabled:true,reason:"draft"})).status).toBe(200);
    const status=(await (await f.app.request("/api/seat/status/worker@test")).json()) as { typingGuard: unknown };expect(status.typingGuard).toMatchObject({desired:true,effective:true,heldCount:0});
    for(let i=0;i<2;i++) {
      const r=await f.post("/api/transport/send",{session:"worker@test",text:"message",deliveryId:"http-id",actorSession:"spoof@test",verify:true,force:true});
      expect(r.status).toBe(200);expect(await r.json()).toMatchObject({outcome:"retained",sent:false,outboxIds:["http-id"]});
    }
    expect(must(f.outbox.getById("http-id"))).toMatchObject({senderSession:"human@test",deliveryState:"retained",deliveredAt:null});
    expect(f.db.prepare("SELECT count(*) n FROM outbox_entries").get()).toEqual({n:1});
    expect((await f.post("/api/transport/send",{session:"worker@test",text:"",submitOnly:true})).status).toBe(409);
    const list=(await (await f.app.request("/api/seat/held-messages/worker@test")).json()) as { total: number };expect(list.total).toBe(1);
    expect((await f.post("/api/seat/retire-held-message/sibling@test/http-id",{reason:"read"})).status).toBe(404);
    expect((await f.post("/api/seat/retire-held-message/worker@test/http-id",{reason:"read outside pane"})).status).toBe(200);
    // workspaces-jxjk: a held body is shown only to the seat it is held for, so the read-back is made as worker@test.
    const retired=(await (await f.app.request("/api/seat/held-messages/worker@test?id=http-id",{headers:{"x-openrig-session":"worker@test"}})).json()) as { entry: unknown };
    expect(retired.entry).toMatchObject({deliveryState:"retired",body:"message",retiredBy:"human@test",retirementReason:"read outside pane",deliveredAt:null});
    await f.post("/api/seat/set-typing-guard/worker@test",{enabled:false,reason:"new sends"});
    expect(f.writes).toEqual([]);expect(f.db.prepare("SELECT count(*) n FROM seat_delivery_guard_changes").get()).toEqual({n:2});f.db.close();
  });
  it("broadcast and concurrent senders retain protected targets while sibling normal send remains active",async()=>{
    const f=httpFixture();await f.guard.set(mintNodeId("a"),true,"person","draft");
    const r=await f.post("/api/transport/broadcast",{sessions:["worker@test","sibling@test"],text:"broadcast",force:true});
    expect(r.status).toBe(200);expect(await r.json()).toMatchObject({total:2,sent:1,retained:1,failed:0});
    expect(f.writes.some(x=>x.includes("%2"))).toBe(true);expect(f.writes.some(x=>x.includes("%1"))).toBe(false);
    await Promise.all(["first","second"].map(actor=>f.transport.send("worker@test",actor,{actorSession:actor,deliveryId:actor})));
    expect(f.outbox.heldForNode(mintNodeId("a")).total).toBe(3);f.db.close();
  });
  it("remove refuses before fallback queue mutation and any terminal effect",async()=>{
    const f=queueFixture();const work=await f.repo.create({sourceSession:"sender@test",destinationSession:"worker@test",body:"owned",nudge:false});
    const lifecycle=composeRigLifecycleService(f.composedRigRepo, { sessionRecords: new SqliteSessionRecords(f.db), host: fixedHostEnvironment(),db:f.db,rigRecords: new SqliteRigRecords(f.db, f.composedRigRepo), rigDirectory: new SqliteRigDirectory(f.db),discoveryRepo:new SqliteDiscoveryRepository(f.db),eventBus:f.bus,queueRepo:f.repo,tmuxAdapter:f.tmux});
    await f.guard.set(mintNodeId("a"),true,"person","draft");
    await expect(lifecycle.removeNode(mintRigId("rig"),"a",{fallbackDestination:"sibling@test"})).rejects.toMatchObject({code:"typing_guard_enabled"});
    expect(must(f.repo.getById(work.qitemId)).destinationSession).toBe("worker@test");
    expect(must(f.rigRepo.getRig(mintRigId("rig"))).nodes).toHaveLength(2);expect(f.writes).toEqual([]);f.db.close();
  });
  it("reopens persisted preference/retention and reconciles attempted wakes without replay",async()=>{
    const f=queueFixture();await f.guard.set(mintNodeId("a"),true,"person","draft");await f.transport.send("worker@test","held",{deliveryId:"survivor"});
    f.outbox.record({ messageClass: "content",outboxId:"wake-intent-crash",daemonIdAuthority:daemonOutboxIdAuthority("wake-intent-crash"),senderSession:"s",destinationSession:"worker@test",body:"attempted"}, targetNode.node(mintNodeId("a")));f.outbox.claimForDelivery("wake-intent-crash");
    const db=new Database(f.db.serialize());f.db.close();
    const guard=composeSeatDeliveryGuard(db,name=>resolveGuardTarget(db,name));guard.recoverActivation();
    const outbox=new OutboxHandler(db);expect(guard.preference(mintNodeId("a"))).toMatchObject({desired:true,effective:true});
    outbox.reconcileAbandonedSending("wake-intent-");expect(must(outbox.getById("wake-intent-crash")).deliveryState).toBe("indeterminate");
    expect(must(outbox.getById("survivor"))).toMatchObject({deliveryState:"retained",body:"held"});expect(outbox.listPending("")).toEqual([]);db.close();
  });
});

it("automatic reminder records retained custody and no delivered fire or input",async()=>{
  const f=queueFixture();await f.guard.set(mintNodeId("a"),true,"person","draft");
  const jobs=new WatchdogJobsRepository(f.db, systemClock), history=new WatchdogHistoryLog(f.db);
  const job=jobs.register({policy:"periodic-reminder",targetSession:"worker@test",specYaml:"target:\n  session: worker@test\nmessage: reminder\n",intervalSeconds:60,registeredBySession:"sender@test"});
  const attempts:string[]=[];
  const engine=new WatchdogPolicyEngine({ clock: clockFrom(() => new Date()),jobsRepo:jobs,historyLog:history,evaluationUnitOfWork:new SqliteWatchdogEvaluationUnitOfWork(f.db,{jobsRepo:jobs,historyLog:history,eventBus:f.bus}),resolveTargetGeneration:()=>"g1",onWakeAttempt:x=>{attempts.push(x.deliveryStatus);},
    deliver:async(request,source)=>{
      if(source.occurrenceId===undefined)throw new Error("missing watchdog occurrence ID");
      const id=`guard-watchdog-${source.occurrenceId}`;
      const body=f.outbox.getById(id)?.body??formatWatchdogDeliveryMessage(source,request.message);
      const result=await f.transport.send(request.targetSession,body,{deliveryId:id,daemonIdAuthority:daemonOutboxIdAuthority(id),actorSession:"watchdog@system",auditPointer:source.jobId});
      return {status:result.outcome==="retained"?"retained":result.ok?"ok":"failed",outboxIds:result.outboxIds};
    }});
  const result=await engine.evaluate(job);
  expect(result.delivery?.status).toBe("retained");expect(result.history).toMatchObject({outcome:"skipped",skipReason:"typing_guard_retained",deliveryStatus:"retained"});
  expect(must(result.history).evaluationNotes).toMatchObject({retainedNotDelivered:true});
  expect(attempts).toEqual(["retained"]);expect(must(f.outbox.heldForNode(mintNodeId("a")).items[0]).auditPointer).toBe(job.jobId);
  expect(f.writes).toEqual([]);f.db.close();
});

 it("whole lifecycle refuses launch, teardown, stop, clean and delete before effects with typed HTTP refusal",async()=>{
  const f=httpFixture();await f.guard.set(mintNodeId("a"),true,"person","draft");
  const capture = vi.fn();
  const snapshot = Object.assign(stubOf<ConstructorParameters<typeof RigTeardownOrchestrator>[0]["snapshotCapture"]>({}), { capture });
  const launcher=composeNodeLauncher(composeRigRepository(f.db), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(f.db, f.sessionRegistry), launchGenerations: testLaunchGenerations(f.db), host: fixedHostEnvironment(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry:f.sessionRegistry, sessionRecords: f.sessionRegistry.sessionRecords, eventBus:f.bus, tmuxAdapter:f.tmux, db: f.db });
  const teardown=new RigTeardownOrchestrator({ platform: process.platform, sessionRecords: new SqliteSessionRecords(f.db), storage: new SqliteRigTeardownStorage(f.db), files: nodeRigTeardownFiles,rigRepo:f.rigRepo, rigRecords: new SqliteRigRecords(f.db, f.composedRigRepo),eventBus:f.bus,tmuxAdapter:f.tmux,snapshotCapture:snapshot});
  await expect(launcher.launchNode(mintRigId("rig"),mintLogicalId("worker"))).rejects.toMatchObject({code:"typing_guard_enabled"});
  await expect(teardown.teardown(mintRigId("rig"),{delete:true,force:true})).rejects.toMatchObject({code:"typing_guard_enabled"});
  for(const verb of ["stop","clean","launch"]) {
    const res=await f.post(`/api/seat/${verb}/worker@test`,{reason:"test",fresh:true,stop:true});
    expect(res.status).toBe(409);expect(await res.json()).toMatchObject({code:"typing_guard_enabled"});
  }
  const down=new Hono();down.use("*",async(c,next)=>{setContextValue(c,"teardownOrchestrator",teardown);await next();});down.route("/",downRoutes);
  expect((await down.request("/",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({rigId:"rig",delete:true,force:true})})).status).toBe(409);
  expect((await f.app.request("/api/rigs/rig",{method:"DELETE"})).status).toBe(409);
  expect(must(f.rigRepo.getRig(mintRigId("rig"))).nodes).toHaveLength(2);expect(f.writes).toEqual([]);expect(capture).not.toHaveBeenCalled();f.db.close();
 });
 it("fresh launch off rebinds the original lease, then protection prevents lifecycle and stale writes",async()=>{
  const f=queueFixture();f.db.exec("INSERT INTO nodes(id,rig_id,logical_id) VALUES ('c','rig','fresh');");
  (Reflect.get(f.tmux,"listPanes") as ReturnType<typeof vi.fn<TmuxAdapter["listPanes"]>>).mockImplementation(name=>Promise.resolve([pane(name==="r00-test-fresh"?"%3":must(f.guard.target(name).pane))]));
  const launcher=composeNodeLauncher(composeRigRepository(f.db), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(f.db, f.sessionRegistry), launchGenerations: testLaunchGenerations(f.db), host: fixedHostEnvironment(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry:f.sessionRegistry, sessionRecords: f.sessionRegistry.sessionRecords, eventBus:f.bus, tmuxAdapter:f.tmux, db: f.db });
  const launched=await launcher.launchNode(mintRigId("rig"),mintLogicalId("fresh"));expect(launched.ok).toBe(true);
  expect(f.guard.target("c")).toMatchObject({pane:"%3",session:"r00-test-fresh"});
  await f.guard.set(mintNodeId("c"),true,"person","draft");const count=f.writes.length;
  expect(await f.tmux.sendText("r00-test-fresh","no")).toMatchObject({ok:false,code:"typing_guard_enabled"});expect(f.writes).toHaveLength(count);f.db.close();
 });
 it("guarded session termination binds the immutable session ID, never recycled name",async()=>{
  const {db,guard}=fixture();const commands:string[]=[];
  const tmux=new TmuxAdapter(command=>{commands.push(command);return Promise.resolve(command.includes("display-message")?"$123\n":"");});tmux.deliveryGuard=guard;
  vi.spyOn(tmux,"listPanes").mockResolvedValue([pane("%1")]);
  expect(await guard.lifecycle([mintNodeId("a")],()=>tmux.killSession("a"))).toEqual({ok:true});
  expect(commands.at(-1)).toBe("tmux kill-session -t '$123'");db.close();
 });

 it("failed first binding compensates only its proven fresh session under the same lifecycle lease",async()=>{
  const f=queueFixture();f.db.exec("INSERT INTO nodes(id,rig_id,logical_id) VALUES ('c','rig','fresh');");
  const commands:string[]=[];const tmux=new TmuxAdapter(command=>{commands.push(command);return Promise.resolve(command.includes("display-message")?"$44\n":"");});tmux.deliveryGuard=f.guard;
  vi.spyOn(tmux,"listPanes").mockResolvedValue([pane("%3")]);
  f.db.exec("CREATE TRIGGER abort_launch_event BEFORE INSERT ON events WHEN NEW.type = 'node.launched' BEGIN SELECT RAISE(ABORT, 'injected DB failure'); END;");
  const launcher=composeNodeLauncher(composeRigRepository(f.db), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(f.db, f.sessionRegistry), launchGenerations: testLaunchGenerations(f.db), host: fixedHostEnvironment(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry:f.sessionRegistry, sessionRecords: f.sessionRegistry.sessionRecords, eventBus:f.bus, tmuxAdapter:tmux, db: f.db });
  expect(await launcher.launchNode(mintRigId("rig"),mintLogicalId("fresh"))).toMatchObject({ok:false,code:"db_error"});
  expect(commands.at(-1)).toBe("tmux kill-session -t '$44'");expect(f.guard.target("c").pane).toBeNull();f.db.close();
 });
 it("private probe termination uses only its positively allocated session identity",async()=>{
  const {db,guard}=fixture();const commands:string[]=[];
  const tmux=new TmuxAdapter(command=>{commands.push(command);return Promise.resolve(command.includes("display-message")?"$55\n":"");});tmux.deliveryGuard=guard;
  vi.spyOn(tmux,"listPanes").mockResolvedValue([pane("%55")]);
  expect(await tmux.createProbeSession("probe")).toEqual({ok:true});expect(await tmux.killSession("probe")).toEqual({ok:true});
  expect(commands.at(-1)).toBe("tmux kill-session -t '$55'");const count=commands.length;
  expect(await tmux.sendKeys("probe",["Enter"])).toMatchObject({ok:false});expect(commands).toHaveLength(count);db.close();
 });

 it("broker explicit human text survives while its automatic redraw and compaction refuse",async()=>{
  const f=queueFixture();await f.guard.set(mintNodeId("a"),true,"person","draft");
  const broker=new TerminalSessionBroker(mintSessionName("worker@test"),f.tmux);
  await broker.input({type:"text",text:"human draft"});
  expect(f.writes.filter(command=>command.includes("paste-buffer"))).toHaveLength(1);
  expect(f.writes.some(command=>command.includes("send-keys"))).toBe(false);const count=f.writes.length;
  expect(await f.tmux.sendKeys("worker@test",["",""])).toMatchObject({ok:false,code:"typing_guard_enabled"});
  const settings=stubOf<ConstructorParameters<typeof ClaudeCompactionEnforcer>[0]>({
    resolveClaudeCompactionPolicy:()=>({enabled:true,thresholdPercent:80,preCompactInstruction:"prep",compactInstruction:"",messageInline:"",messageFilePath:"",postRestoreAuditInstruction:"audit"}),
    resolveOne:()=>{throw Error("unexpected individual setting read while guarded");},
  });
  const enforcer=new ClaudeCompactionEnforcer(settings,f.transport,fixedHostEnvironment(), { monotonicClock: { nowMs: () => Date.now() }, clock: systemClock, files: nodeCompactionEnforcerFiles,openrigHome:process.env["OPENRIG_HOME"]});
  const input={sessionName:"worker@test",runtime:"claude-code",usedPercentage:99};
  expect(await enforcer.maybeAutoCompact(input)).toMatchObject({triggered:false,reason:"typing_guard_enabled"});
  expect(await enforcer.triggerManualCompact(input,{operatorInitiated:true})).toMatchObject({triggered:false,reason:"typing_guard_enabled"});
  expect(f.writes).toHaveLength(count);f.db.close();
 });
 it("model notice channels label retained custody and reuse producer identity without delivery claim",async()=>{
  const f=queueFixture();await f.guard.set(mintNodeId("a"),true,"person","draft");const recorded:{channels:unknown[]}[]=[];
  const monitor=new ModelDivergenceMonitor({listPinnedSeats:()=>[{nodeId:mintNodeId("b"),sessionName:mintSessionName("sibling@test"),rigId:mintRigId("rig"),rigName:"test",runtime:"codex",pinnedModel:"gpt-5.1-codex-mini",generation:"g2"}],
   readEffectiveModel:()=>({ok:true,model:"gpt-5.4-mini"}),resolveOrchSeats:()=>["worker@test"],resolveOperatorSeat:()=>null,resolveOversightSeat:()=>null,recordProclamation:p=>recorded.push(p),warn:()=>{ return; },
   sendToSession:async(target,message,id)=>{
    const result=await f.transport.send(target,f.outbox.getById(must(id))?.body??message,{deliveryId:id,...(id?{daemonIdAuthority:daemonOutboxIdAuthority(id)}:{}),actorSession:"model-monitor@system",auditPointer:id});return {ok:result.ok,outcome:result.outcome};
   },
   clock: systemClock,});
  await monitor.checkOnce();expect(recorded).toHaveLength(1);expect(must(recorded[0]).channels[0]).toMatchObject({status:"retained",target:"worker@test"});
  await monitor.checkOnce();expect(f.outbox.heldForNode(mintNodeId("a")).total).toBe(1);expect(f.writes).toEqual([]);f.db.close();
 });

 it("two wake drainers preserve one original intent without duplicate retained ownership",async()=>{
  const f=queueFixture();const item=await f.repo.create({sourceSession:"sender@test",destinationSession:"worker@test",body:"work",nudge:false});
  f.repo.stageWakeIntent(item.qitemId,"sender@test","worker@test",null,true);const id=`wake-intent-${item.qitemId}`;const body=must(f.outbox.getById(id)).body;
  await f.guard.set(mintNodeId("a"),true,"person","draft");await Promise.all([f.repo.drainPendingWakeIntents(),f.repo.drainPendingWakeIntents()]);
  expect(f.outbox.heldForNode(mintNodeId("a")).items.map(entry=>entry.outboxId)).toEqual([id]);expect(f.outbox.getById(id)).toMatchObject({body,deliveryState:"retained",deliveredAt:null});expect(f.writes).toEqual([]);f.db.close();
 });
import { SeatStatusService } from "../src/domain/seat-status-service.js";
import { must } from "./helpers/must.js";
