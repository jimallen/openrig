import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { SqliteNativeEndpoints } from "../src/adapters/sqlite-native-endpoints.js";
import { timeTextOf } from "../src/domain/time-values.js";
import { describe, expect, it, vi } from "vitest";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { ClaudeNativeInbox } from "../src/domain/claude-native-inbox.js";
import { logicalId } from "../src/domain/logical-id.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { composeSeatDeliveryGuard, resolveGuardTarget } from "../src/adapters/sqlite-seat-delivery-guard.js";
import { sessionName } from "../src/domain/session-name.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SessionTransport } from "../src/domain/session-transport.js";
import { targetNode } from "../src/domain/seat-messaging/target-node.js";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
describe("direct delivery when a name becomes ambiguous", () => {
  it.each(["no-write", "replacement", "native-prewrite", "native-uncertain", "unique"] as const)("keeps node identity through direct delivery: %s", async (scenario) => {
    const db = createDb();
    migrate(db, ALL_MIGRATIONS);
    try {
      const rigs = new RigRepository(new SqliteRigRepositoryRecords(db));
      const records = new SqliteSessionRecords(db);
      const sessions = new SessionRegistry(records);
      const a = rigs.addNode(rigs.createRig("qa-a").id, logicalId("worker"), { runtime: "claude-code" });
      const seat = sessionName("shared@qa");
      const aSession = sessions.registerSession(a.id, seat);
      forceSessionStatus(sessions, aSession.id, "running");
      seedSeatBinding(sessions, a.id, { tmuxSession: seat, tmuxPane: "%1" });
      const ports = testOutboxPorts(db);
      expect(ports.seatDirectory.fate(seat, { generation: null, acceptedAt: null, admitted: targetNode.node(a.id) }).kind).toBe("live");

      const writes: string[] = [];
      const tmux = new TmuxAdapter(command => { writes.push(command); return Promise.resolve(""); }, {
        writeFile: () => Promise.resolve(), unlink: () => Promise.resolve(), tmpName: () => "/inert/x", bufferName: () => "inert",
      });
      tmux.deliveryGuard = composeSeatDeliveryGuard(db, name => resolveGuardTarget(db, name));
      const sentText = vi.spyOn(tmux, "sendMessage");
      const submitted = vi.spyOn(tmux, "submitInput");
      if (scenario === "unique") { sentText.mockResolvedValue({ ok: true }); submitted.mockResolvedValue({ ok: true }); }
      const inbox = new ClaudeNativeInbox({ monotonicClock: { nowMs: () => Date.now() }, clock: systemClock, endpoints: new SqliteNativeEndpoints(db), sessionNames: records.sessionNameLookup, seatDirectory: ports.seatDirectory,
        eventLog: new SqliteRigEventLog(db), outbox: ports.outbox, enabled: () => true, panePid: () => Promise.resolve(null),
        listProcesses: () => Promise.resolve([]), socketExists: () => false, write: () => Promise.resolve("none"), fileIncludes: () => false,
        probeBinary: () => Promise.resolve({ version: null, literal: false, replacedSinceStart: false }), liveGeneration: () => null });
      let duplicateSessionId = "";
      const addDuplicate = () => {
        const b = rigs.addNode(rigs.createRig("qa-b").id, logicalId("worker"), { runtime: "claude-code" });
        const bSession = sessions.registerSession(b.id, seat);
        duplicateSessionId = bSession.id;
        forceSessionStatus(sessions, bSession.id, "running");
        seedSeatBinding(sessions, b.id, { tmuxSession: seat, tmuxPane: "%2" });
      };
      vi.spyOn(inbox, "eligibility").mockImplementation(() => {
        if (scenario !== "native-uncertain" && scenario !== "native-prewrite") { if (scenario !== "unique") addDuplicate(); return Promise.resolve({ ok: false, reason: "fixture_no_socket" }); }
        return Promise.resolve({ ok: true, nodeId: a.id, endpoint: { nodeId: a.id, sessionName: seat, generation: null, socketPath: "/inert/socket",
          transcriptPath: null, claudePid: null, execPath: null, claudeVersion: null, probeResult: null, registeredAt: timeTextOf("2026-01-01T00:00:00.000Z") } });
      });
      vi.spyOn(inbox, "deliver").mockImplementation((input) => { addDuplicate(); if (scenario === "native-uncertain") input.beforeWrite?.(); return Promise.reject(new Error("native write outcome unavailable")); });
      const transport = new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db),
        seatWriter: new SqliteSeatWriter(db, sessions), outboxPorts: ports, host: fixedHostEnvironment(), tmuxAdapter: tmux,
        rigRepo: rigs, sessionRecords: records, nativeInbox: inbox, sleep: () => Promise.resolve() });
      const result = await transport.send(seat, "body", { deliveryId: "direct-race", actorSession: "sender@qa" });
      const row = ports.outbox.getById("direct-race");
      expect(row?.targetNode).toEqual(targetNode.node(a.id));
      if (scenario === "unique") {
        expect(result.ok).toBe(true);
        expect(row?.deliveryState).toBe("delivered");
        expect(sentText).toHaveBeenCalledOnce();
        expect(submitted).toHaveBeenCalledOnce();
        return;
      }
      expect(writes).toEqual([]);
      if (scenario === "native-uncertain") {
        expect(result).toMatchObject({ ok: false, reason: "delivery_outcome_unknown" });
        expect(row?.deliveryState).toBe("indeterminate");
        return;
      }
      expect.soft(row?.deliveryState).toBe("pending");
      expect.soft(result).toMatchObject({ sent: false, outcome: "retained", outboxIds: ["direct-race"] });
      expect.soft(result.reason).toMatch(/ambiguous/i);
      db.prepare("UPDATE outbox_entries SET ack_evidence = ? WHERE outbox_id = ?").run("native_written", "direct-race");
      expect(ports.outbox.messageLedger().retainAmbiguous("direct-race", { ok: false, sent: false, reason: "guard_target_unknown" }, true)).toBe(false);
      db.prepare("UPDATE outbox_entries SET ack_evidence = NULL WHERE outbox_id = ?").run("direct-race");
      const conflict = await transport.send(seat, "different body", { deliveryId: "direct-race", actorSession: "sender@qa", forceTmux: true });
      expect(conflict).toMatchObject({ ok: false, reason: "delivery_identity_conflict" });
      const retry = await transport.send(seat, "body", { deliveryId: "direct-race", actorSession: "sender@qa", forceTmux: true });
      expect.soft(retry).toMatchObject({ sent: false, outcome: "retained", outboxIds: ["direct-race"] });
      expect.soft(ports.outbox.getById("direct-race")?.targetNode).toEqual(targetNode.node(a.id));
      expect.soft(ports.outbox.getById("direct-race")?.deliveryState).toBe("pending");
      expect(writes).toEqual([]);
      if (scenario === "replacement") {
        forceSessionStatus(sessions, aSession.id, "exited");
        const replaced = await transport.send(seat, "body", { deliveryId: "direct-race", actorSession: "sender@qa", forceTmux: true });
        expect(replaced).toMatchObject({ ok: false, sent: false });
        expect(ports.outbox.getById("direct-race")?.targetNode).toEqual(targetNode.node(a.id));
        expect(sentText).not.toHaveBeenCalled();
        expect(submitted).not.toHaveBeenCalled();
        return;
      }
      forceSessionStatus(sessions, duplicateSessionId, "exited");
      sentText.mockResolvedValue({ ok: true }); submitted.mockResolvedValue({ ok: true });
      const resumed = await transport.send(seat, "body", { deliveryId: "direct-race", actorSession: "sender@qa", forceTmux: true });
      expect(resumed.ok).toBe(true);
      expect(ports.outbox.getById("direct-race")?.targetNode).toEqual(targetNode.node(a.id));
      expect(ports.outbox.getById("direct-race")?.deliveryState).toBe("delivered");
      expect(sentText).toHaveBeenCalledOnce();
      expect(submitted).toHaveBeenCalledOnce();
    } finally { db.close(); }
  });
});
