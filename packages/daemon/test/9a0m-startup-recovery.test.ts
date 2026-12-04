import { DeliveryAttributionLedger } from "../src/domain/seat-messaging/delivery-attribution.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { targetNode } from "../src/domain/seat-messaging/target-node.js";
import { createDaemon } from "../src/startup.js";
import { ClaudeNativeInbox } from "../src/domain/claude-native-inbox.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { MessagePump } from "../src/domain/seat-messaging/message-pump.js";

it("finishes wake recovery before starting the pump or native sender", async () => {
  const dir = mkdtempSync(join(tmpdir(), "9a0m-startup-"));
  const saved = new Map(["OPENRIG_HOME", "OPENRIG_DB", "OPENRIG_URL", "OPENRIG_PORT", "OPENRIG_NO_KERNEL"].map(key => [key, process.env[key]]));
  process.env.OPENRIG_HOME = join(dir, "home");
  process.env.OPENRIG_DB = join(dir, "test.sqlite");
  delete process.env.OPENRIG_URL;
  delete process.env.OPENRIG_PORT;
  process.env.OPENRIG_NO_KERNEL = "1";
  const events: string[] = [];
  const recover = Reflect.get(QueueRepository.prototype, "reconcileAbandonedWakeIntents");
  const start = Reflect.get(MessagePump.prototype, "start");
  const sweep = Reflect.get(ClaudeNativeInbox.prototype, "sweep");
  const recoverySpy = vi.spyOn(QueueRepository.prototype, "reconcileAbandonedWakeIntents").mockImplementation(function (this: QueueRepository, ...args) {
    const result = recover.apply(this, args);
    events.push("recovered");
    return result;
  });
  const pumpSpy = vi.spyOn(MessagePump.prototype, "start").mockImplementation(function (this: MessagePump) { events.push("pump"); return start.call(this); });
  const nativeSpy = vi.spyOn(ClaudeNativeInbox.prototype, "sweep").mockImplementation(function (this: ClaudeNativeInbox) { events.push("native"); return sweep.call(this); });
  try {
    const daemon = await createDaemon({ dbPath: process.env.OPENRIG_DB, tmuxExec: () => Promise.resolve("") });
    try {
      expect(events).toContain("recovered");
      expect(events).toContain("pump");
      expect(events).toContain("native");
      expect(events.indexOf("recovered")).toBeLessThan(events.indexOf("pump"));
      expect(events.indexOf("recovered")).toBeLessThan(events.indexOf("native"));
    } finally {
      daemon.contextMonitor.stop();
      daemon.eventLoopMonitor.stop();
      daemon.db.close();
    }
  } finally {
    recoverySpy.mockRestore(); pumpSpy.mockRestore(); nativeSpy.mockRestore();
    for (const [key, value] of saved) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);

it("does not start senders if wake recovery cannot complete", async () => {
  const dir = mkdtempSync(join(tmpdir(), "9a0m-recovery-error-"));
  const saved = new Map(["OPENRIG_HOME", "OPENRIG_DB", "OPENRIG_URL", "OPENRIG_PORT", "OPENRIG_NO_KERNEL"].map(key => [key, process.env[key]]));
  process.env.OPENRIG_HOME = join(dir, "home");
  process.env.OPENRIG_DB = join(dir, "test.sqlite");
  delete process.env.OPENRIG_URL;
  delete process.env.OPENRIG_PORT;
  process.env.OPENRIG_NO_KERNEL = "1";
  const recoverySpy = vi.spyOn(QueueRepository.prototype, "reconcileAbandonedWakeIntents").mockImplementation(function (this: QueueRepository) {
    this.db.close();
    throw new Error("wake recovery unavailable");
  });
  const pumpSpy = vi.spyOn(MessagePump.prototype, "start");
  const nativeSpy = vi.spyOn(ClaudeNativeInbox.prototype, "sweep");
  try {
    await expect(createDaemon({ dbPath: process.env.OPENRIG_DB, tmuxExec: () => Promise.resolve("") })).rejects.toThrow("wake recovery unavailable");
    expect(pumpSpy).not.toHaveBeenCalled();
    expect(nativeSpy).not.toHaveBeenCalled();
  } finally {
    recoverySpy.mockRestore(); pumpSpy.mockRestore(); nativeSpy.mockRestore();
    for (const [key, value] of saved) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);

it("reconciles an abandoned direct delivery when the daemon boots", async () => {
  const dir = mkdtempSync(join(tmpdir(), "9a0m-direct-recovery-"));
  const saved = new Map(["OPENRIG_HOME", "OPENRIG_DB", "OPENRIG_URL", "OPENRIG_PORT", "OPENRIG_NO_KERNEL"].map(key => [key, process.env[key]]));
  process.env.OPENRIG_HOME = join(dir, "home");
  process.env.OPENRIG_DB = join(dir, "test.sqlite");
  delete process.env.OPENRIG_URL;
  delete process.env.OPENRIG_PORT;
  process.env.OPENRIG_NO_KERNEL = "1";
  try {
    const db = createDb(process.env.OPENRIG_DB);
    try {
      migrate(db, ALL_MIGRATIONS);
      const outbox = new OutboxHandler(db, new DeliveryAttributionLedger());
      outbox.record({ outboxId: "direct-crash", senderSession: "sender@qa", destinationSession: "seat@qa", body: "body" }, targetNode.noLocalNode());
      expect(outbox.claimDelivery(["direct-crash"])).not.toBeNull();
      expect(outbox.getById("direct-crash")?.deliveryState).toBe("sending");
    } finally { db.close(); }
    const daemon = await createDaemon({ dbPath: process.env.OPENRIG_DB, tmuxExec: () => Promise.resolve("") });
    try {
      expect(new OutboxHandler(daemon.db, new DeliveryAttributionLedger()).getById("direct-crash")).toMatchObject({ deliveryState: "indeterminate", ackEvidence: "crash_reconciled" });
    } finally {
      daemon.contextMonitor.stop();
      daemon.eventLoopMonitor.stop();
      daemon.db.close();
    }
  } finally {
    for (const [key, value] of saved) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);
