import { DeliveryAttributionLedger } from "../src/domain/seat-messaging/delivery-attribution.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { OutboxHandler, MessageStore } from "../src/adapters/sqlite-outbox-entries.js";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { outboxEntriesSchema } from "../src/db/migrations/027_outbox_entries.js";
import { targetNode } from "../src/domain/seat-messaging/target-node.js";
import { messageId } from "../src/domain/seat-messaging/ports.js";

function record(outbox: OutboxHandler, id: string) {
  outbox.record({ outboxId: id, senderSession: "sender@qa", destinationSession: "seat@qa", body: "body" }, targetNode.noLocalNode());
}

describe("delivery custody", () => {
  it("claims and releases a row on the original outbox schema", () => {
    const db = createDb(); migrate(db, [outboxEntriesSchema]);
    try {
      const outbox = new OutboxHandler(db, new DeliveryAttributionLedger()); record(outbox, "old");
      const custody = outbox.claimDelivery(["old"]);
      expect(custody?.ids).toEqual(["old"]);
      expect(outbox.claimDelivery(["old"])).toBeNull();
      outbox.releaseDelivery(custody!);
      expect(outbox.getById("old")?.deliveryState).toBe("pending");
    } finally { db.close(); }
  });
  it("atomically claims once across two connections, without counting the loser", () => {
    const dir = mkdtempSync(join(tmpdir(), "9a0m-custody-"));
    const db1 = createDb(join(dir, "test.sqlite"));
    migrate(db1, ALL_MIGRATIONS);
    const db2 = createDb(join(dir, "test.sqlite"));
    try {
      const first = new OutboxHandler(db1, new DeliveryAttributionLedger()); const second = new OutboxHandler(db2, new DeliveryAttributionLedger());
      record(first, "a"); record(first, "b");
      const held = first.claimDelivery(["a"]);
      expect(held?.ids).toEqual(["a"]);
      const before = first.getById("a")!.attempts;
      expect(second.claimDelivery(["a"])).toBeNull();
      expect(second.getById("a")!.attempts).toBe(before);
      expect(second.claimDelivery(["b", "a"])).toBeNull();
      expect(second.getById("b")!.deliveryState).toBe("pending");
      expect(() => first.finalizeClaimed(held!, "b", "failed")).toThrow(/does not include/);
      expect(second.getById("b")!.deliveryState).toBe("pending");
      expect(second.claimDelivery(["b"])?.ids).toEqual(["b"]);
    } finally { db2.close(); db1.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it("excludes pump-owned rows and does not let the pump claim a direct holder", () => {
    const db = createDb(); migrate(db, ALL_MIGRATIONS);
    try {
      const outbox = new OutboxHandler(db, new DeliveryAttributionLedger()); const messages = new MessageStore(db, outbox.deliveryAttribution);
      record(outbox, "direct"); record(outbox, "pump");
      db.prepare("UPDATE outbox_entries SET message_state='accepted' WHERE outbox_id='direct'").run();
      db.prepare("UPDATE outbox_entries SET message_state='accepted', message_pump_owned=1 WHERE outbox_id='pump'").run();
      const direct = messages.headOf("seat@qa");
      expect(direct?.id).toBe("direct");
      expect(outbox.claimDelivery(["direct"])).not.toBeNull();
      expect(messages.claimAttempt(direct!, Date.now())).toBe(false);
      expect(outbox.claimDelivery(["pump"])).toBeNull();
    } finally { db.close(); }
  });

  it("leaves failed native-unconfirmed custody with the native fallback", () => {
    const db = createDb(); migrate(db, ALL_MIGRATIONS);
    try {
      const outbox = new OutboxHandler(db, new DeliveryAttributionLedger());
      record(outbox, "native"); record(outbox, "refused");
      db.prepare("UPDATE outbox_entries SET delivery_state='failed', delivery_path='native', ack_evidence='native_unconfirmed' WHERE outbox_id='native'").run();
      db.prepare("UPDATE outbox_entries SET delivery_state='failed', delivery_path='tmux', ack_evidence='send_failed' WHERE outbox_id='refused'").run();
      const before = outbox.getById("native")!;
      expect(outbox.claimDelivery(["native"])).toBeNull();
      expect(outbox.getById("native")).toMatchObject({ deliveryState: "failed", ackEvidence: "native_unconfirmed", attempts: before.attempts });
      expect(outbox.claimDelivery(["refused"])?.ids).toEqual(["refused"]);
    } finally { db.close(); }
  });

  it("does not adopt an in-flight direct attempt into the pump", () => {
    const db = createDb(); migrate(db, ALL_MIGRATIONS);
    try {
      const outbox = new OutboxHandler(db, new DeliveryAttributionLedger()); const messages = new MessageStore(db, outbox.deliveryAttribution);
      record(outbox, "direct");
      db.prepare("UPDATE outbox_entries SET message_state='accepted' WHERE outbox_id='direct'").run();
      expect(outbox.claimDelivery(["direct"])).not.toBeNull();
      expect(() => messages.accept({ id: messageId("direct"), seat: "seat@qa", sender: "sender@qa", body: "body" }, targetNode.noLocalNode())).toThrow(/already sending/);
      expect(db.prepare("SELECT message_pump_owned FROM outbox_entries WHERE outbox_id='direct'").get()).toEqual({ message_pump_owned: null });
    } finally { db.close(); }
  });

  it("releases a proven no-write and reconciles abandoned direct claims only", () => {
    const db = createDb(); migrate(db, ALL_MIGRATIONS);
    try {
      const outbox = new OutboxHandler(db, new DeliveryAttributionLedger());
      for (const id of ["retry", "abandoned", "native", "pump"]) record(outbox, id);
      const retry = outbox.claimDelivery(["retry"])!;
      outbox.releaseDelivery(retry);
      expect(outbox.getById("retry")?.deliveryState).toBe("pending");
      expect(outbox.claimDelivery(["abandoned"])).not.toBeNull();
      db.prepare("UPDATE outbox_entries SET delivery_state='sending', delivery_path='native', ack_evidence='native_written' WHERE outbox_id='native'").run();
      db.prepare("UPDATE outbox_entries SET delivery_state='sending', message_pump_owned=1 WHERE outbox_id='pump'").run();
      expect(outbox.reconcileAbandonedDirect("tmux")).toBe(1);
      expect(outbox.getById("abandoned")).toMatchObject({ deliveryState: "indeterminate", ackEvidence: "crash_reconciled" });
      expect(outbox.getById("native")?.deliveryState).toBe("sending");
      expect(outbox.getById("pump")?.deliveryState).toBe("sending");
    } finally { db.close(); }
  });
});
