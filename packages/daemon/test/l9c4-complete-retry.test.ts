import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { clockFromDate } from "./helpers/clock-from-date.js";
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
import type { MessageHandOff } from "../src/domain/seat-messaging/hand-off.js";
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
describe("native write uncertainty across the sweep", () => {
  it("does not resend a completed native write after close fails", async () => {
    const db = createDb();
    migrate(db, ALL_MIGRATIONS);
    try {
      const rigs = new RigRepository(new SqliteRigRepositoryRecords(db));
      const records = new SqliteSessionRecords(db);
      const sessions = new SessionRegistry(records);
      const node = rigs.addNode(rigs.createRig("qa-a").id, logicalId("worker"), { runtime: "claude-code" });
      const seat = sessionName("shared@qa");
      const session = sessions.registerSession(node.id, seat);
      forceSessionStatus(sessions, session.id, "running");
      seedSeatBinding(sessions, node.id, { tmuxSession: seat, tmuxPane: "%1" });
      const ports = testOutboxPorts(db);
      expect(ports.seatDirectory.fate(seat, { generation: null, acceptedAt: null, admitted: targetNode.node(node.id) }).kind).toBe("live");
      const writes: string[] = [];
      const tmux = new TmuxAdapter(command => { writes.push(command); return Promise.resolve(""); }, {
        writeFile: () => Promise.resolve(), unlink: () => Promise.resolve(), tmpName: () => "/inert/x", bufferName: () => "inert",
      });
      tmux.deliveryGuard = composeSeatDeliveryGuard(db, name => resolveGuardTarget(db, name));
      let nativeWrites = 0;
      const now = Date.now();
      const log = new SqliteRigEventLog(db);
      vi.spyOn(log, "hasAgentBoundarySince").mockReturnValue(true);
      const inbox = new ClaudeNativeInbox({ monotonicClock: { nowMs: () => Date.now() }, endpoints: new SqliteNativeEndpoints(db), sessionNames: records.sessionNameLookup, seatDirectory: ports.seatDirectory,
        eventLog: log, clock: clockFromDate(() => new Date(now)), deadlineMs: 1, outbox: ports.outbox, enabled: () => true,
        panePid: () => Promise.resolve(null), listProcesses: () => Promise.resolve([]), socketExists: () => false,
        write: () => { nativeWrites++; return Promise.resolve("all" as const); }, fileIncludes: () => false,
        sleep: () => Promise.resolve(),
        probeBinary: () => Promise.resolve({ version: null, literal: false, replacedSinceStart: false }), liveGeneration: () => null });
      vi.spyOn(inbox, "eligibility").mockResolvedValue({ ok: true, nodeId: node.id, endpoint: { nodeId: node.id, sessionName: seat, generation: null, socketPath: "/inert/socket",
        transcriptPath: null, claudePid: null, execPath: null, claudeVersion: null, probeResult: null, registeredAt: timeTextOf("2026-01-01T00:00:00.000Z") } });
      vi.spyOn(ports.outbox, "closeMessageState").mockImplementationOnce(() => { throw new Error("transient close failure"); });
      const transport = new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db),
        seatWriter: new SqliteSeatWriter(db, sessions), outboxPorts: ports, host: fixedHostEnvironment(), tmuxAdapter: tmux,
        rigRepo: rigs, sessionRecords: records, nativeInbox: inbox, sleep: () => Promise.resolve() });
      const result = await transport.send(seat, "body", { deliveryId: "direct-race", actorSession: "sender@qa" });
      expect(result).toMatchObject({ ok: false, reason: "delivery_outcome_unknown" });
      const row = ports.outbox.getById("direct-race");
      expect(row).toMatchObject({ deliveryState: "sending", deliveryPath: "native", ackEvidence: "native_written", ackDetail: "write_complete" });
      expect(nativeWrites).toBe(1);
      expect(writes).toEqual([]);
      const sendText = vi.spyOn(tmux, "sendMessage").mockResolvedValue({ ok: true });
      const sendEnter = vi.spyOn(tmux, "submitInput").mockResolvedValue({ ok: true });
      for (const opts of [
        { deliveryId: "direct-race" },
        { deliveryId: "direct-race", forceTmux: true },
        { committedOutboxIds: ["direct-race"], forceTmux: true },
        { deliveryId: "direct-race", pumpAttempt: true, forceTmux: true },
        { deliveryId: "direct-race", committedOutboxIds: [], pumpAttempt: true, forceTmux: true },
      ]) {
        const retry = await transport.send(seat, "body", { ...opts, actorSession: "sender@qa" });
        expect(retry).toMatchObject({ ok: false, reason: "delivery_outcome_unknown" });
        expect(ports.outbox.getById("direct-race")?.attempts).toBe(row?.attempts);
      }
      expect(sendText).not.toHaveBeenCalled();
      expect(sendEnter).not.toHaveBeenCalled();
      expect(nativeWrites).toBe(1);
      expect(ports.outbox.getById("direct-race")).toMatchObject({ deliveryState: "sending", deliveryPath: "native", ackEvidence: "native_written", ackDetail: "write_complete" });
      // Older daemons wrote the same state without a completion detail; it is no safer to replay before its sweep.
      db.prepare("UPDATE outbox_entries SET ack_detail=NULL WHERE outbox_id=?").run("direct-race");
      expect(await transport.send(seat, "body", { deliveryId: "direct-race", actorSession: "sender@qa", forceTmux: true })).toMatchObject({ ok: false, reason: "delivery_outcome_unknown" });
      db.prepare("UPDATE outbox_entries SET ack_detail='write_complete' WHERE outbox_id=?").run("direct-race");
      const accept = vi.fn(() => ({ kind: "accepted" as const, id: "direct-race" }));
      const adoptClaimed = vi.fn();
      const handOff: MessageHandOff = {
        takes: () => true, targetAtAdmission: () => targetNode.node(node.id), accept, adoptClaimed, awaitReceived: vi.fn(),
        cancel: vi.fn(), drive: vi.fn(), stagedPaste: vi.fn(), holdContentLane: vi.fn(), handOverFromRetiringOccupant: vi.fn(), countHandOverSince: vi.fn(),
      };
      tmux.messageHandOff = handOff;
      for (const opts of [{ deliveryId: "direct-race" }, { committedOutboxIds: ["direct-race"] }]) {
        const retry = await transport.send(seat, "body", { ...opts, actorSession: "sender@qa" });
        expect(retry).toMatchObject({ ok: false, reason: "delivery_outcome_unknown" });
      }
      expect(accept).not.toHaveBeenCalled();
      expect(adoptClaimed).not.toHaveBeenCalled();
      vi.spyOn(ports.outbox, "getById").mockImplementationOnce(() => { throw new Error("transient read failure"); });
      const unreadable = await transport.send(seat, "body", { deliveryId: "direct-race", actorSession: "sender@qa" });
      expect(unreadable).toMatchObject({ ok: false, reason: "delivery_outcome_unknown" });
      expect(accept).not.toHaveBeenCalled();
    } finally { db.close(); }
  });
});
