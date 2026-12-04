import { DeliveryAttributionLedger } from "../../src/domain/seat-messaging/delivery-attribution.js";
import { MessageStore } from "../../src/adapters/sqlite-outbox-entries.js";
import { createDb } from "../../src/db/connection.js";
import { migrate } from "../../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../../src/db/all-migrations.js";
import type { MessageId, PumpCustody } from "../../src/domain/seat-messaging/ports.js";
import { targetNode } from "../../src/domain/seat-messaging/target-node.js";

/** A real claim in a private in-memory database for isolated last-hop tests. */
export function testPumpCustody(ids: readonly MessageId[]): PumpCustody {
  const db = createDb();
  try {
    migrate(db, ALL_MIGRATIONS);
    const store = new MessageStore(db, new DeliveryAttributionLedger());
    const rows = ids.map(id => store.accept({ id, seat: "fixture@rig", sender: "fixture@rig", body: "fixture" }, targetNode.noLocalNode()));
    const custody = store.claimAttempts(rows, Date.now());
    if (!custody) throw new Error("fixture pump claim failed");
    return custody;
  } finally { db.close(); }
}
