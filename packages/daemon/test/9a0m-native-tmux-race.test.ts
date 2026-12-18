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
describe("same-id delivery custody", () => {
  it.each(["tmux", "native", "fallback", "handover", "ack-error"] as const)("only the first %s attempt writes", async (first) => {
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
      // The handover pin exercises row custody without relying on the guard's
      // separate serial lease to hide a second attempt.
      if (first !== "handover") tmux.deliveryGuard = composeSeatDeliveryGuard(db, name => resolveGuardTarget(db, name));
      let nativeWrites = 0;
      let markEntered!: () => void;
      let release!: () => void;
      const entered: Promise<void> = new Promise((resolve) => { markEntered = resolve; });
      const paused: Promise<void> = new Promise((resolve) => { release = resolve; });
      const now = Date.now();
      const log = new SqliteRigEventLog(db);
      vi.spyOn(log, "hasAgentBoundarySince").mockReturnValue(true);
      const inbox = new ClaudeNativeInbox({ monotonicClock: { nowMs: () => Date.now() }, endpoints: new SqliteNativeEndpoints(db), sessionNames: records.sessionNameLookup, seatDirectory: ports.seatDirectory,
        eventLog: log, clock: clockFromDate(() => new Date(now)), deadlineMs: 1, outbox: ports.outbox, enabled: () => true,
        panePid: () => Promise.resolve(null), listProcesses: () => Promise.resolve([]), socketExists: () => false,
        write: async () => { nativeWrites++; if (first === "native" || first === "ack-error") { markEntered(); await paused; } return first === "handover" ? "none" as const : "all" as const; }, fileIncludes: () => false,
        sleep: () => first === "ack-error" ? Promise.reject(new Error("ack wait failed")) : Promise.resolve(),
        probeBinary: () => Promise.resolve({ version: null, literal: false, replacedSinceStart: false }), liveGeneration: () => null });
      vi.spyOn(inbox, "eligibility").mockResolvedValue({ ok: true, nodeId: node.id, endpoint: { nodeId: node.id, sessionName: seat, generation: null, socketPath: "/inert/socket",
        transcriptPath: null, claudePid: null, execPath: null, claudeVersion: null, probeResult: null, registeredAt: timeTextOf("2026-01-01T00:00:00.000Z") } });
      const transport = new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db),
        seatWriter: new SqliteSeatWriter(db, sessions), outboxPorts: ports, host: fixedHostEnvironment(), tmuxAdapter: tmux,
        rigRepo: rigs, sessionRecords: records, nativeInbox: inbox, sleep: () => Promise.resolve() });
      ports.outbox.record({ messageClass: "content", outboxId: "direct-race", senderSession: "sender@qa", destinationSession: seat, body: "body" }, targetNode.node(node.id));
      if (first === "fallback") db.prepare("UPDATE outbox_entries SET delivery_state='failed', delivery_path='native', ack_evidence='native_unconfirmed' WHERE outbox_id='direct-race'").run();
      const attemptsBefore = ports.outbox.getById("direct-race")?.attempts;
      const typed: string[] = [];
      let tmuxVisits = 0;
      vi.spyOn(tmux, "sendMessage").mockImplementation(async (_target, _body, beforeInput) => {
        if (first !== "native" && ++tmuxVisits === 1) { markEntered(); await paused; }
        beforeInput?.(); typed.push("text"); return { ok: true };
      });
      const sendEnter = vi.spyOn(tmux, "submitInput").mockResolvedValue({ ok: true });
      const options = { deliveryId: "direct-race", actorSession: "sender@qa" };
      const winner = transport.send(seat, "body", { ...options, forceTmux: first === "tmux" || first === "fallback", ...(first === "fallback" ? { ownsOutboxRow: true } : {}) });
      await entered;
      const loser = await transport.send(seat, "body", { ...options, forceTmux: first === "native" || first === "ack-error" });
      if (first === "fallback") {
        expect.soft(ports.outbox.getById("direct-race")).toMatchObject({ deliveryState: "failed", ackEvidence: "native_unconfirmed", attempts: attemptsBefore });
      }
      release();
      const result = await winner;
      expect.soft(loser).toMatchObject({ ok: false, sent: false });
      expect.soft(result.ok).toBe(first !== "ack-error");
      expect.soft(nativeWrites).toBe(first === "native" || first === "handover" || first === "ack-error" ? 1 : 0);
      expect.soft(typed).toEqual(first === "native" || first === "ack-error" ? [] : ["text"]);
      expect.soft(sendEnter).toHaveBeenCalledTimes(first === "native" || first === "ack-error" ? 0 : 1);
      if (first === "ack-error") expect.soft(ports.outbox.getById("direct-race")).toMatchObject({ deliveryState: "indeterminate", ackEvidence: "native_unconfirmed", ackDetail: "write_in_flight" });
    } finally { db.close(); }
  });
});
