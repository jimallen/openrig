import { DeliveryAttributionLedger } from "../src/domain/seat-messaging/delivery-attribution.js";
import { describe, expect, it } from "vitest";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { MessageStore } from "../src/adapters/sqlite-outbox-entries.js";
import { targetNode } from "../src/domain/seat-messaging/target-node.js";
import { nodeId } from "../src/domain/node-id.js";
import { messageId } from "../src/domain/seat-messaging/ports.js";
import { SeatMessagingHealthSource } from "../src/domain/seat-messaging/message-health.js";
import { NO_SEAT_MESSAGING_PORTS } from "../src/domain/seat-messaging/pump-ports.js";

describe("far-unbound health coverage", () => {
  for (const order of [["bound", "unbound"], ["unbound", "bound"]] as const) {
    it(`reports only the unbound row with ${order[0]} first, and clears when it closes`, () => {
      const db = createDb();
      try {
        migrate(db, ALL_MIGRATIONS);
        const store = new MessageStore(db, new DeliveryAttributionLedger());
        const seat = "far:remote:dev@rig";
        for (const [index, mode] of order.entries()) {
          store.accept({ id: messageId(`message-${index}`), seat, sender: "qa@rig", body: mode, messageClass: "content", lane: 2,
            farRequestedSeat: "dev@rig", ...(mode === "unbound" ? { farBindingMode: "far_unbound" as const } : { requireTargetNode: true }) },
          mode === "bound" ? targetNode.node(nodeId("node-one")) : targetNode.noLocalNode());
        }
        const health = () => new SeatMessagingHealthSource(store, NO_SEAT_MESSAGING_PORTS).coverage().map((c) => JSON.stringify(c)).filter((s) => s.includes("far_unbound"));
        expect(health()).toHaveLength(1);
        expect(health()[0]).toContain("1 message(s)");
        const unboundId = `message-${order.indexOf("unbound")}`;
        db.prepare("DELETE FROM outbox_entries WHERE outbox_id = ?").run(unboundId);
        expect(health()).toHaveLength(0);
      } finally { db.close(); }
    });
  }
  it("reports the unbound row even when the bound head has a draft", () => {
    const db = createDb();
    try {
      migrate(db, ALL_MIGRATIONS);
      const store = new MessageStore(db, new DeliveryAttributionLedger());
      const seat = "far:remote:dev@rig";
      store.accept({ id: messageId("first"), seat, sender: "qa@rig", body: "bound", messageClass: "content", lane: 2, requireTargetNode: true }, targetNode.node(nodeId("node-one")));
      store.accept({ id: messageId("second"), seat, sender: "qa@rig", body: "unbound", messageClass: "content", lane: 2, farBindingMode: "far_unbound" }, targetNode.noLocalNode());
      db.prepare("UPDATE outbox_entries SET message_pause_reason = 'draft' WHERE outbox_id = 'first'").run();
      const notices = JSON.stringify(new SeatMessagingHealthSource(store, NO_SEAT_MESSAGING_PORTS).coverage());
      expect(notices).toContain("far_unbound");
      expect(notices).toContain("draft");
    } finally { db.close(); }
  });
  it("reports a lone unbound row", () => {
    const db = createDb();
    try {
      migrate(db, ALL_MIGRATIONS);
      const store = new MessageStore(db, new DeliveryAttributionLedger());
      store.accept({ id: messageId("only"), seat: "far:remote:dev@rig", sender: "qa@rig", body: "only", messageClass: "content", lane: 2,
        farRequestedSeat: "dev@rig", farBindingMode: "far_unbound" }, targetNode.noLocalNode());
      const notices = new SeatMessagingHealthSource(store, NO_SEAT_MESSAGING_PORTS).coverage();
      expect(JSON.stringify(notices)).toContain("1 message(s)");
      expect(JSON.stringify(notices)).toContain("far_unbound");
    } finally { db.close(); }
  });
});
