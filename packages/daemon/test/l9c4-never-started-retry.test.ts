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
import { SessionTransport, sameIdRetryIsUnsafe } from "../src/domain/session-transport.js";
import { OUTBOX_DELIVERY_STATES } from "../src/domain/outbox-handler.js";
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
import { must } from "./helpers/must.js";
// The production state list drives the matrix: a newly added state is tested without updating this fixture.
const STATES: [string, string, string | null, string | null][] = [
  ...OUTBOX_DELIVERY_STATES.map((state): [string, string, string, string] => [state, state, "native_unconfirmed", "write_partial"]),
  ["tmux delivered", "delivered", "render_verified", null],
  ["tmux verified before settlement", "sending", "render_verified", null],
  ["real native ack", "ack", null, null],
  ["target replaced", "indeterminate", "target_replaced", "replaced"],
  ["future state", "future_state", null, null],
  ["third read fails", "sending", "native_written", "write_complete"],
  ["transient read fails", "transient", null, null],
];
const ROUTES = ["deliveryId+forceTmux", "committedOutboxIds", "pumpAttempt"] as const;
describe("same-id retries after a native write", () => {
  it("only permits explicitly never-started states, including when the state union grows", () => {
    const db = createDb();
    migrate(db, ALL_MIGRATIONS);
    try {
      const outbox = testOutboxPorts(db).outbox;
      const row = outbox.record({ messageClass: "content", outboxId: "unstarted", senderSession: "sender@qa", destinationSession: "shared@qa", body: "body" }, targetNode.noLocalNode());
      const neverStarted = new Set(["pending", "sending", "failed", "retained"]);
      for (const deliveryState of OUTBOX_DELIVERY_STATES) {
        expect(sameIdRetryIsUnsafe({ ...row, deliveryState, deliveryPath: null, nativeNonce: null, nativeWrittenAtText: null }), deliveryState)
          .toBe(!neverStarted.has(deliveryState));
      }
      for (const deliveryState of ["pending", "sending", "failed", "retained"] as const) {
        expect(sameIdRetryIsUnsafe({ ...row, deliveryState, deliveryPath: "native", nativeNonce: null, nativeWrittenAtText: null })).toBe(true);
        expect(sameIdRetryIsUnsafe({ ...row, deliveryState, deliveryPath: null, nativeNonce: "gate-nonce", nativeWrittenAtText: null })).toBe(false);
        expect(sameIdRetryIsUnsafe({ ...row, deliveryState, deliveryPath: null, nativeNonce: null, nativeWrittenAtText: "not-a-time" })).toBe(true);
        expect(sameIdRetryIsUnsafe({ ...row, deliveryState, deliveryPath: undefined, nativeNonce: null, nativeWrittenAtText: null })).toBe(true);
        expect(sameIdRetryIsUnsafe({ ...row, deliveryState, deliveryPath: null, nativeNonce: undefined, nativeWrittenAtText: null })).toBe(true);
        expect(sameIdRetryIsUnsafe({ ...row, deliveryState, deliveryPath: null, nativeNonce: null, nativeWrittenAtText: undefined })).toBe(true);
        expect(sameIdRetryIsUnsafe({ ...row, deliveryState, deliveryPath: null, nativeNonce: null, nativeWrittenAt: undefined, nativeWrittenAtText: null })).toBe(true);
        expect(sameIdRetryIsUnsafe({ ...row, deliveryState, deliveryPath: null, ackEvidence: "native_unconfirmed", nativeNonce: null, nativeWrittenAtText: null })).toBe(true);
        expect(sameIdRetryIsUnsafe({ ...row, deliveryState, deliveryPath: null, ackEvidence: null, ackDetail: "write_in_flight", nativeNonce: null, nativeWrittenAtText: null })).toBe(true);
        expect(sameIdRetryIsUnsafe({ ...row, deliveryState, deliveryPath: "tmux", ackEvidence: "send_failed", nativeNonce: null, nativeWrittenAtText: null })).toBe(false);
        expect(sameIdRetryIsUnsafe({ ...row, deliveryState, deliveryPath: "tmux", ackEvidence: "retained", nativeNonce: null, nativeWrittenAtText: null })).toBe(false);
      }
    } finally { db.close(); }
  });

  for (const [label, state, evidence, detail] of STATES) for (const route of label === "third read fails" ? ["third-read-error" as const] : state === "transient" ? ["transient-read-error" as const] : state === "future_state" ? [...ROUTES, "deliveryId-missing-then-future" as const] : ROUTES) it(`${label} / ${route}`, async () => {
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
      if (state !== "transient") vi.spyOn(ports.outbox, "closeMessageState").mockImplementationOnce(() => { throw new Error("transient close failure"); });
      const transport = new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db),
        seatWriter: new SqliteSeatWriter(db, sessions), outboxPorts: ports, host: fixedHostEnvironment(), tmuxAdapter: tmux,
        rigRepo: rigs, sessionRecords: records, nativeInbox: inbox, sleep: () => Promise.resolve() });
      if (state === "transient") {
        ports.outbox.record({ messageClass: "content", outboxId: "direct-race", senderSession: "sender@qa", destinationSession: seat, body: "body" }, targetNode.node(node.id));
      } else {
        const first = await transport.send(seat, "body", { deliveryId: "direct-race", actorSession: "sender@qa" });
        expect(first).toMatchObject({ ok: false, reason: "delivery_outcome_unknown" });
      }
      if (state === "ack") {
        const row = ports.outbox.getById("direct-race");
        expect(row?.nativeNonce).toBeTruthy();
        inbox.ack({ nodeId: node.id, sessionName: seat, markers: [{ id: "direct-race", nonce: must(must(row).nativeNonce) }] });
        expect(ports.outbox.getById("direct-race")).toMatchObject({ deliveryState: "delivered" });
      } else if (label.startsWith("tmux ")) {
        db.prepare("UPDATE outbox_entries SET delivery_state = ?, delivery_path = 'tmux', ack_evidence = ?, ack_detail = ?, native_nonce = NULL, native_written_at = NULL WHERE outbox_id = 'direct-race'").run(state, evidence, detail);
      } else if (state !== "transient") {
        db.prepare("UPDATE outbox_entries SET delivery_state = ?, delivery_path = 'native', ack_evidence = ?, ack_detail = ? WHERE outbox_id = 'direct-race'").run(state, evidence, detail);
      }
      const sendText = vi.spyOn(tmux, "sendMessage").mockResolvedValue({ ok: true });
      const sendEnter = vi.spyOn(tmux, "submitInput").mockResolvedValue({ ok: true });
      const before = nativeWrites;
      const attemptsBefore: unknown = db.prepare("SELECT attempts FROM outbox_entries WHERE outbox_id = 'direct-race'").get();
      if (route === "deliveryId-missing-then-future") vi.spyOn(ports.outbox, "getById").mockReturnValueOnce(null);
      if (route === "transient-read-error") vi.spyOn(ports.outbox, "getById").mockImplementationOnce(() => { throw new Error("transient read failure"); });
      if (route === "third-read-error") {
        const read = ports.outbox.getById.bind(ports.outbox);
        let reads = 0;
        vi.spyOn(ports.outbox, "getById").mockImplementation((id) => {
          if (++reads === 3) throw new Error("row became unreadable");
          return read(id);
        });
      }
      const opts = route === "deliveryId+forceTmux" || route === "deliveryId-missing-then-future" || route === "third-read-error" || route === "transient-read-error" ? { deliveryId: "direct-race", actorSession: "sender@qa", forceTmux: true }
        : route === "committedOutboxIds" ? { committedOutboxIds: ["direct-race"], actorSession: "sender@qa" }
        : { deliveryId: "direct-race", pumpAttempt: true, actorSession: "sender@qa" };
      const retry = await transport.send(seat, "body", opts).catch((error: unknown) => ({ ok: false, reason: "unexpected_throw", error: String(error) }));
      expect(retry).toMatchObject({ ok: false, reason: "delivery_outcome_unknown" });
      expect(sendText).not.toHaveBeenCalled();
      expect(sendEnter).not.toHaveBeenCalled();
      expect(writes.filter((c) => /send-keys|paste-buffer|load-buffer|set-buffer/.test(c))).toEqual([]);
      expect(nativeWrites).toBe(before);
      expect(db.prepare("SELECT attempts FROM outbox_entries WHERE outbox_id = 'direct-race'").get()).toEqual(attemptsBefore);
    } finally { db.close(); }
  });
});
