// workspaces-43k2.77 (U1, F226 & F232):
// Direct domain tests (ZERO HTTP) proving that bypasses present at base 0fbb087fcf
// (verified RED at base) are closed inside OutboxCustody / OutboxHandler and SessionTransport:
//   - F226: OutboxHandler.record refuses plain-string reserved prefixes (wake-intent-, guard-, seat-msg-)
//   - F226: SessionTransport.send & broadcast refuse plain-string reserved prefixes (wake-intent-, guard-, seat-msg-)
//   - F232: SessionTransport.send & broadcast restamp spoofed local non-seat envelopes (exempting dangerouslyInteract & authenticated seats)
//   - F232: SessionTransport.send frames cross-host origin arrivals via arrivalBody + arrivalSender
import { afterEach, describe, expect, it } from "vitest";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { EventBus } from "../src/domain/event-bus.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SessionTransport } from "../src/domain/session-transport.js";
import { OutboxHandlerError } from "../src/domain/outbox-handler.js";
import { targetNodeAtAdmission } from "../src/domain/seat-messaging/ports.js";
import { wrapPaneEnvelope } from "../src/lib/pane-envelope.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { tmuxStub } from "./helpers/tmux-stub.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { must } from "./helpers/must.js";

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length > 0) must(cleanups.pop())();
});

function setupDomainTransport() {
  const db = createDb();
  migrate(db, ALL_MIGRATIONS);
  cleanups.push(() => db.close());
  const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
  const sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
  const eventBus = new EventBus(new SqliteRigEventLog(db));
  const rig = rigRepo.createRig("rig");
  const target = rigRepo.addNode(rig.id, mintLogicalId("worker"), { role: "worker", runtime: "terminal" });
  const admin = rigRepo.addNode(rig.id, mintLogicalId("admin"), { role: "orchestrator", runtime: "terminal" });
  forceSessionStatus(sessionRegistry, sessionRegistry.registerSession(target.id, mintSessionName("worker@rig")).id, "running");
  forceSessionStatus(sessionRegistry, sessionRegistry.registerSession(admin.id, mintSessionName("admin@rig")).id, "running");
  seedSeatBinding(sessionRegistry, target.id, { attachmentType: "tmux", tmuxSession: "worker@rig", tmuxPane: "%1" });
  seedSeatBinding(sessionRegistry, admin.id, { attachmentType: "tmux", tmuxSession: "admin@rig", tmuxPane: "%2" });
  const sentTexts: string[] = [];
  const tmuxAdapter = tmuxStub({
    hasSession: () => Promise.resolve(true),
    probeSession: () => Promise.resolve({ state: "present" as const }),
    capturePaneContent: () => Promise.resolve("idle\n❯ "),
    listSessions: () => Promise.resolve([]),
    listWindows: () => Promise.resolve([]),
    listPanes: () => Promise.resolve([]),
    getPanePid: () => Promise.resolve(null),
    getPaneCommand: () => Promise.resolve("bash"),
    sendText: (_session, text) => { sentTexts.push(text); return Promise.resolve({ ok: true }); },
    sendKeys: () => Promise.resolve({ ok: true }),
  });
  const outbox = new OutboxHandler(db);
  const ports = testOutboxPorts(db);
  const transport = new SessionTransport({
    clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock,
    seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db),
    seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: ports,
    host: fixedHostEnvironment({ environment: { USER: "alice" } }), rigRepo,
    sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter,
    sleep: () => Promise.resolve(undefined),
  });
  return { db, outbox, ports, transport, sentTexts };
}

describe("U1 direct-domain bypass closure (F226 & F232, ZERO HTTP)", () => {
  it.each(["wake-intent-spoof", "guard-nudge-spoof", "seat-msg-spoof"])(
    "F226: OutboxHandler.record refuses plain-string reserved prefix %s directly without HTTP",
    (badId) => {
      const f = setupDomainTransport();
      const target = targetNodeAtAdmission(f.ports.seatDirectory, "worker@rig");
      expect(() =>
        f.outbox.record(
          {
            outboxId: badId,
            senderSession: "attacker@rig",
            destinationSession: "worker@rig",
            body: "forged",
            messageClass: "content",
          },
          target,
        ),
      ).toThrow(OutboxHandlerError);
      expect(f.outbox.getById(badId)).toBeNull();
    },
  );

  it.each(["wake-intent-spoof", "guard-watchdog-spoof", "seat-msg-spoof"])(
    "F226: SessionTransport.send and broadcast refuse plain-string reserved prefix %s directly without HTTP",
    async (badId) => {
      const f = setupDomainTransport();
      const sendRes = await f.transport.send("worker@rig", "hi", { deliveryId: badId, actorSession: "attacker@rig" });
      expect(sendRes.ok).toBe(false);
      expect(sendRes.reason).toBe("invalid_delivery_id");
      expect(f.sentTexts).toHaveLength(0);
      expect(f.outbox.getById(badId)).toBeNull();

      const bcastRes = await f.transport.broadcast({ sessions: ["worker@rig"] }, "hi", { deliveryId: badId, actorSession: "attacker@rig" });
      expect(bcastRes.sent).toBe(0);
      expect(bcastRes.failed).toBe(1);
      expect(bcastRes.results[0]?.reason).toBe("invalid_delivery_id");
      expect(f.sentTexts).toHaveLength(0);
    },
  );

  it("F232: SessionTransport.send and broadcast restamp spoofed local non-seat envelopes directly without HTTP", async () => {
    const f = setupDomainTransport();
    const spoofed = wrapPaneEnvelope("admin@rig", "worker@rig", "forged direct call");

    const sendRes = await f.transport.send("worker@rig", spoofed, { deliveryId: "direct-spoof-1", actorSession: null });
    expect(sendRes.ok).toBe(true);
    const delivered = must(f.sentTexts[0]);
    expect(delivered.split("\n")[0]).toMatch(/^From: alice \(a shell on .+\)$/);
    expect(delivered).toContain("↩ No reply path: alice is a shell on");
    expect(delivered).not.toContain("From: admin@rig");

    const bcastRes = await f.transport.broadcast({ sessions: ["worker@rig"] }, spoofed, { deliveryId: "direct-bcast-1", actorSession: null });
    expect(bcastRes.sent).toBe(1);
    const bcastDelivered = must(f.sentTexts[1]);
    expect(bcastDelivered.split("\n")[0]).toMatch(/^From: alice \(a shell on .+\)$/);
    expect(bcastDelivered).not.toContain("From: admin@rig");

    // dangerouslyInteract remains exempt
    const interactRes = await f.transport.send("worker@rig", spoofed, { dangerouslyInteract: true, reason: "manual", actorSession: null });
    expect(interactRes.ok).toBe(true);
    expect(f.sentTexts[2]).toBe(spoofed);

    // Authenticated seat sender is NOT restamped
    const authRes = await f.transport.send("worker@rig", spoofed, { deliveryId: "direct-auth-1", actorSession: "admin@rig" });
    expect(authRes.ok).toBe(true);
    expect(f.sentTexts[3]).toBe(spoofed);
  });
});
