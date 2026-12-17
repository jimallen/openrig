import { targetNode } from "../src/domain/seat-messaging/target-node.js";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { outboxEntriesSchema } from "../src/db/migrations/027_outbox_entries.js";
import { OUTBOX_ORIGIN_MANUAL_RECORD_TAG } from "../src/domain/outbox-handler.js";
import { OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { outboxTargetNodeSchema } from "../src/db/migrations/135_outbox_target_node.js";
import { nodeId } from "../src/domain/node-id.js";
import { must } from "./helpers/must.js";

describe("OutboxHandler", () => {
  let db: Database.Database;
  let outbox: OutboxHandler;

  beforeEach(() => {
    db = createDb();
    migrate(db, [outboxEntriesSchema]);
    outbox = new OutboxHandler(db);
  });

  afterEach(() => db.close());

  it("preserves pre-migration rows and lets old writers leave new rows explicitly legacy", () => {
    db.prepare("INSERT INTO outbox_entries (outbox_id, sender_session, destination_session, body, ts_dispatched) VALUES ('before', 'a', 'b', 'x', '2000-01-01T00:00:00Z')").run();
    migrate(db, [outboxTargetNodeSchema]);
    expect(db.prepare("SELECT target_node_id, target_node_recorded FROM outbox_entries WHERE outbox_id = 'before'").get()).toEqual({ target_node_id: null, target_node_recorded: 0 });
    new OutboxHandler(db).record({ messageClass: "content", outboxId: "new", senderSession: "a", destinationSession: "b", body: "x" }, targetNode.node(nodeId("deleted-node")));
    expect(db.prepare("SELECT target_node_id, target_node_recorded FROM outbox_entries WHERE outbox_id = 'new'").get()).toEqual({ target_node_id: "deleted-node", target_node_recorded: 1 });
    db.prepare("INSERT INTO outbox_entries (outbox_id, sender_session, destination_session, body, ts_dispatched) VALUES ('old-writer', 'a', 'b', 'x', '2000-01-01T00:00:00Z')").run();
    expect(db.prepare("SELECT target_node_id, target_node_recorded FROM outbox_entries WHERE outbox_id = 'old-writer'").get()).toEqual({ target_node_id: null, target_node_recorded: 0 });
  });

  it("record creates entry in pending state", () => {
    const e = outbox.record({ messageClass: "content",
      senderSession: "alice@rig",
      destinationSession: "bob@rig",
      body: "fyi",
      tags: ["info"],
    }, targetNode.unrecorded("fixture predates target-node migration"));
    expect(e.outboxId).toMatch(/^outbox-\d{14}-[a-f0-9]{8}$/);
    expect(e.deliveryState).toBe("pending");
    expect(e.tags).toEqual(["info"]);
  });

  it("record stamps the origin marker only for origin manual-record, once, and never trusts a caller-supplied copy (OF-77)", () => {
    const base = { senderSession: "alice@rig", destinationSession: "bob@rig", body: "x" };
    // The send path passes no origin: a caller who tags a send row with the marker does not get it stored.
    expect(outbox.record({ messageClass: "content", ...base, tags: ["info", OUTBOX_ORIGIN_MANUAL_RECORD_TAG] }, targetNode.unrecorded("fixture predates target-node migration")).tags).toEqual(["info"]);
    expect(outbox.record({ messageClass: "content", ...base }, targetNode.unrecorded("fixture predates target-node migration")).tags).toBeNull();
    expect(outbox.record({ messageClass: "content", ...base, tags: ["info"], origin: "manual-record" }, targetNode.unrecorded("fixture predates target-node migration")).tags).toEqual(["info", OUTBOX_ORIGIN_MANUAL_RECORD_TAG]);
    expect(outbox.record({ messageClass: "content", ...base, origin: "manual-record" }, targetNode.unrecorded("fixture predates target-node migration")).tags).toEqual([OUTBOX_ORIGIN_MANUAL_RECORD_TAG]);
    expect(outbox.record({ messageClass: "content", ...base, tags: [OUTBOX_ORIGIN_MANUAL_RECORD_TAG], origin: "manual-record" }, targetNode.unrecorded("fixture predates target-node migration")).tags).toEqual([OUTBOX_ORIGIN_MANUAL_RECORD_TAG]);
  });

  it("record is idempotent on outbox_id", () => {
    const id = "outbox-fixed-id-0001";
    const a = outbox.record({ messageClass: "content",
      outboxId: id,
      senderSession: "alice@rig",
      destinationSession: "bob@rig",
      body: "first",
    }, targetNode.unrecorded("fixture predates target-node migration"));
    const b = outbox.record({ messageClass: "content",
      outboxId: id,
      senderSession: "alice@rig",
      destinationSession: "bob@rig",
      body: "second-ignored",
    }, targetNode.unrecorded("fixture predates target-node migration"));
    expect(a.outboxId).toBe(b.outboxId);
    expect(b.body).toBe("first");
  });

  it("markDelivered updates state and timestamp", () => {
    const e = outbox.record({ messageClass: "content",
      senderSession: "alice@rig",
      destinationSession: "bob@rig",
      body: "x",
    }, targetNode.unrecorded("fixture predates target-node migration"));
    const delivered = outbox.markDelivered(e.outboxId);
    expect(delivered.deliveryState).toBe("delivered");
    expect(delivered.deliveredAt).toBeTruthy();
  });

  it("markDelivered on already-delivered is a no-op (returns existing)", () => {
    const e = outbox.record({ messageClass: "content",
      senderSession: "alice@rig",
      destinationSession: "bob@rig",
      body: "x",
    }, targetNode.unrecorded("fixture predates target-node migration"));
    outbox.markDelivered(e.outboxId);
    const second = outbox.markDelivered(e.outboxId);
    expect(second.deliveryState).toBe("delivered");
  });

  it("markFailed transitions pending → failed", () => {
    const e = outbox.record({ messageClass: "content",
      senderSession: "alice@rig",
      destinationSession: "bob@rig",
      body: "x",
    }, targetNode.unrecorded("fixture predates target-node migration"));
    const failed = outbox.markFailed(e.outboxId);
    expect(failed.deliveryState).toBe("failed");
  });

  // W1-b (transactional closure) — INDETERMINATE is the ambiguous-outcome state:
  // a delivery whose landing could not be confirmed (transport res.ok but not
  // verified) records `indeterminate`, never silently `delivered` and never
  // `failed`. It is a holding state resolved out-of-band, not a retry state.
  it("markIndeterminate transitions pending → indeterminate (CAS from pending)", () => {
    const e = outbox.record({ messageClass: "content",
      senderSession: "alice@rig",
      destinationSession: "bob@rig",
      body: "x",
    }, targetNode.unrecorded("fixture predates target-node migration"));
    const indet = outbox.markIndeterminate(e.outboxId);
    expect(indet.deliveryState).toBe("indeterminate");
  });

  it("markIndeterminate NEVER clobbers a confirmed delivery (delivered stays delivered)", () => {
    const e = outbox.record({ messageClass: "content",
      senderSession: "alice@rig",
      destinationSession: "bob@rig",
      body: "x",
    }, targetNode.unrecorded("fixture predates target-node migration"));
    outbox.markDelivered(e.outboxId);
    // A late/racing indeterminate resolution must not overwrite a delivered row —
    // the CAS guards on delivery_state='pending', so this is a no-op.
    const after = outbox.markIndeterminate(e.outboxId);
    expect(after.deliveryState).toBe("delivered");
  });

  // RULED (W1-b, planner-confirmed): indeterminate is TERMINAL-BY-CAS. markDelivered
  // and markFailed both gate on delivery_state='pending', so neither can afterwards
  // touch an indeterminate row. This is intended — an ambiguous outcome is never
  // silently flipped to delivered (we cannot confirm) nor to failed (it may have
  // landed); re-delivering would risk a double-send. Reconciliation of an
  // indeterminate row is an out-of-scope follow-on, not a W1 transition.
  it("indeterminate is terminal-by-CAS: markDelivered is a no-op on it", () => {
    const e = outbox.record({ messageClass: "content",
      senderSession: "alice@rig",
      destinationSession: "bob@rig",
      body: "x",
    }, targetNode.unrecorded("fixture predates target-node migration"));
    outbox.markIndeterminate(e.outboxId);
    const after = outbox.markDelivered(e.outboxId);
    expect(after.deliveryState).toBe("indeterminate");
  });

  it("indeterminate is terminal-by-CAS: markFailed is a no-op on it", () => {
    const e = outbox.record({ messageClass: "content",
      senderSession: "alice@rig",
      destinationSession: "bob@rig",
      body: "x",
    }, targetNode.unrecorded("fixture predates target-node migration"));
    outbox.markIndeterminate(e.outboxId);
    const after = outbox.markFailed(e.outboxId);
    expect(after.deliveryState).toBe("indeterminate");
  });

  it("listForSender returns reverse-chronological", () => {
    outbox.record({ messageClass: "content", senderSession: "a@r", destinationSession: "b@r", body: "1" }, targetNode.unrecorded("fixture predates target-node migration"));
    outbox.record({ messageClass: "content", senderSession: "a@r", destinationSession: "b@r", body: "2" }, targetNode.unrecorded("fixture predates target-node migration"));
    outbox.record({ messageClass: "content", senderSession: "x@r", destinationSession: "b@r", body: "3" }, targetNode.unrecorded("fixture predates target-node migration"));
    const list = outbox.listForSender("a@r");
    expect(list).toHaveLength(2);
    expect(must(list[0]).body).toBe("2");
  });
});
