import { describe, expect, it } from "vitest";
import { createDb } from "../src/db/connection.js";
import { outboxEntriesSchema } from "../src/db/migrations/027_outbox_entries.js";
import { outboxTargetNodeSchema } from "../src/db/migrations/135_outbox_target_node.js";
import { seatDeliveryGuardSchema } from "../src/db/migrations/087_seat_delivery_guard.js";
import { guarded } from "../src/adapters/seat-hops.js";
import { type GuardTarget } from "../src/domain/seat-delivery-guard.js";
import { composeSeatDeliveryGuard, resolveGuardTarget } from "../src/adapters/sqlite-seat-delivery-guard.js";
import { SqliteGuardNodeTargets } from "../src/adapters/sqlite-guard-node-targets.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { nodeId } from "../src/domain/node-id.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";

describe("node-addressed delivery with an ambiguous seat name", () => {
  it("leases the recorded node even when the shared name cannot resolve", async () => {
    const db = createDb();
    db.exec("CREATE TABLE nodes(id TEXT PRIMARY KEY); INSERT INTO nodes VALUES ('a'), ('b');");
    db.exec(outboxEntriesSchema.sql); db.exec(outboxTargetNodeSchema.sql); db.exec(seatDeliveryGuardSchema.sql);
    const seat = "shared@rig";
    const a: GuardTarget = { nodeId: nodeId("a"), session: seat, occupant: "generation-a", pane: "t1" };
    const b: GuardTarget = { nodeId: nodeId("b"), session: seat, occupant: "generation-b", pane: "t2" };
    const guard = composeSeatDeliveryGuard(db, (target) => target === "a" ? a : target === "b" ? b : null);
    const writes: string[] = [];
    try {
      const result = await guarded(guard, seat, () => { writes.push("a"); return Promise.resolve({ kind: "sent" as const }); }, a.nodeId, true);
      expect(result).toEqual({ kind: "sent" });
      expect(writes).toEqual(["a"]);
    } finally { db.close(); }
  });

  it("refuses a recorded node whose binding belongs to a different seat", async () => {
    const db = createDb();
    db.exec("CREATE TABLE nodes(id TEXT PRIMARY KEY); INSERT INTO nodes VALUES ('a');");
    db.exec(outboxEntriesSchema.sql); db.exec(outboxTargetNodeSchema.sql); db.exec(seatDeliveryGuardSchema.sql);
    const a: GuardTarget = { nodeId: nodeId("a"), session: "other@rig", occupant: "generation-a", pane: "t1" };
    const guard = composeSeatDeliveryGuard(db, () => a);
    const writes: string[] = [];
    try {
      const result = await guarded(guard, "shared@rig", () => { writes.push("a"); return Promise.resolve({ kind: "sent" as const }); }, a.nodeId, true);
      expect(result).toEqual({ kind: "paused", reason: "target_ambiguous" });
      expect(writes).toEqual([]);
    } finally { db.close(); }
  });

  it("resolves only the node primary key and requires a unique HC address", () => {
    const db = createDb(); migrate(db, ALL_MIGRATIONS);
    try {
      db.exec(`INSERT INTO rigs(id,name) VALUES ('r','rig');
        INSERT INTO nodes(id,rig_id,logical_id) VALUES ('a','r','worker'),('b','r','a');
        INSERT INTO occupant_tenures(id,node_id,generation_ordinal,generation_uuid,kind) VALUES ('g','a',1,'generation-a','fresh');
        INSERT INTO bindings(id,node_id,tmux_session,tmux_pane,terminal_address,attachment_type) VALUES
          ('ba','a','shared@rig','%1','t1','hc'),('bb','b','shared@rig','%2','t2','hc');`);
      const targets = new SqliteGuardNodeTargets(db, new SqliteSessionRecords(db));
      const guard = composeSeatDeliveryGuard(db, (name) => resolveGuardTarget(db, name), (id) => targets.targetOfNode(id), (id, address) => targets.terminalAddressIsUnique(id, address));
      expect(targets.targetOfNode(nodeId("a"))).toMatchObject({ nodeId: "a", session: "shared@rig", pane: "t1", occupant: "generation-a" });
      expect(guard.targetOfNode(nodeId("a"))).toMatchObject({ nodeId: "a", session: "shared@rig", pane: "t1", occupant: "generation-a" });
      expect(guard.terminalAddressIsUnique(nodeId("a"), "t1")).toBe(true);
      expect(guard.terminalAddressIsUnique(nodeId("a"), "%1")).toBe(false);
      db.prepare("UPDATE bindings SET terminal_address = 't1' WHERE node_id = 'b'").run();
      expect(guard.terminalAddressIsUnique(nodeId("a"), "t1")).toBe(false);
      db.prepare("UPDATE bindings SET terminal_address = NULL WHERE node_id = 'a'").run();
      expect(guard.terminalAddressIsUnique(nodeId("a"), "t1")).toBe(false);
    } finally { db.close(); }
  });

  it("rejects a socket effect if the recorded node changes occupant after preflight", async () => {
    const db = createDb();
    let current: GuardTarget = { nodeId: nodeId("a"), session: "shared@rig", occupant: "generation-a", pane: "t1" };
    const guard = composeSeatDeliveryGuard(db, () => current, () => current);
    const writes: string[] = [];
    try {
      await guard.outsideLifecycle("shared@rig", async (clear) => {
        await Promise.resolve();
        current = { ...current, occupant: "generation-b" };
        if (clear()) writes.push("socket");
      }, () => Promise.resolve(), current.nodeId);
      expect(writes).toEqual([]);
    } finally { db.close(); }
  });

  it("rejects a nested socket effect when its existing lease names the previous occupant", async () => {
    const db = createDb();
    db.exec("CREATE TABLE nodes(id TEXT PRIMARY KEY); INSERT INTO nodes VALUES ('a');");
    db.exec(outboxEntriesSchema.sql); db.exec(outboxTargetNodeSchema.sql); db.exec(seatDeliveryGuardSchema.sql);
    let current: GuardTarget = { nodeId: nodeId("a"), session: "shared@rig", occupant: "generation-a", pane: "t1" };
    const guard = composeSeatDeliveryGuard(db, () => current, () => current);
    const writes: string[] = [];
    try {
      await guard.operation("shared@rig", async () => {
        current = { ...current, occupant: "generation-b" };
        await guard.outsideLifecycle("shared@rig", (clear) => {
          if (clear()) writes.push("socket");
          return Promise.resolve();
        }, () => Promise.resolve(), current.nodeId);
      }, undefined, current.nodeId);
      expect(writes).toEqual([]);
    } finally { db.close(); }
  });

  it("rejects the final effect if another node claims the address after observation", async () => {
    const db = createDb();
    db.exec("CREATE TABLE nodes(id TEXT PRIMARY KEY); INSERT INTO nodes VALUES ('a');");
    db.exec(outboxEntriesSchema.sql); db.exec(outboxTargetNodeSchema.sql); db.exec(seatDeliveryGuardSchema.sql);
    const current: GuardTarget = { nodeId: nodeId("a"), session: "shared@rig", occupant: "generation-a", pane: "t1" };
    let unique = true;
    const guard = composeSeatDeliveryGuard(db, () => current, () => current, () => unique);
    try {
      await guard.operation("shared@rig", () => {
        unique = false;
        expect(() => { guard.checkInputNode(current.nodeId, "t1"); }).toThrow(/node address.*unavailable/i);
        return Promise.resolve();
      }, undefined, current.nodeId);
    } finally { db.close(); }
  });

  it("rejects an old address after a lifecycle lease intentionally rebinds", async () => {
    const db = createDb();
    db.exec("CREATE TABLE nodes(id TEXT PRIMARY KEY); INSERT INTO nodes VALUES ('a');");
    db.exec(outboxEntriesSchema.sql); db.exec(outboxTargetNodeSchema.sql); db.exec(seatDeliveryGuardSchema.sql);
    let current: GuardTarget = { nodeId: nodeId("a"), session: "shared@rig", occupant: "generation-a", pane: "t1" };
    const guard = composeSeatDeliveryGuard(db, () => current, () => current, () => true);
    try {
      await guard.lifecycle([current.nodeId], () => {
        current = { ...current, occupant: "generation-b", pane: "t2" };
        guard.rebindLifecycle(current.nodeId);
        expect(() => { guard.checkInputNode(current.nodeId, "t1"); }).toThrow(/node address.*changed/i);
        return Promise.resolve();
      });
    } finally { db.close(); }
  });
});
