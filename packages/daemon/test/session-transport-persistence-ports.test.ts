import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { afterEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { SqliteSessionNameLookup } from "../src/adapters/sqlite-session-name-lookup.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteSeatInventoryFacts } from "../src/adapters/sqlite-seat-inventory-facts.js";
import { SqliteSeatReader } from "../src/adapters/sqlite-seat-reader.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { nodeId } from "../src/domain/node-id.js";
import { logicalId } from "../src/domain/logical-id.js";
import { sessionName } from "../src/domain/session-name.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
const opened: Database.Database[] = [];
afterEach(() => { for (const db of opened.splice(0)) if (db.open) db.close(); });

function fixture() {
  const db = createFullTestDb(); opened.push(db);
  const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db)), records = new SqliteSessionRecords(db);
  const registry = new SessionRegistry(records), rig = rigRepo.createRig("private-port-test");
  const seat = rigRepo.addNode(rig.id, logicalId("dev.worker"), { runtime: "codex" });
  const name = sessionName("dev-worker@private-port-test"), session = registry.registerSession(seat.id, name);
  forceSessionStatus(registry, session.id, "running");
  seedSeatBinding(registry, seat.id, { tmuxSession: name, tmuxPane: "%19" });
  return { db, records, rig, seat, name, session, lookup: new SqliteSessionNameLookup(db), facts: new SqliteSeatInventoryFacts(db, new SqliteSeatReader(db)) };
}

describe("SessionTransport persistence questions", () => {
  it("returns the selected running session and registered pane, and refuses a changed binding or missing node", () => {
    const f = fixture();
    expect(f.lookup.absenceTarget(f.name, f.seat.id)).toEqual({ sessionId: f.session.id, nodeId: f.seat.id, rigId: f.rig.id,
      logicalId: logicalId("dev.worker"), sessionName: f.name, pane: "%19" });
    expect(f.lookup.absenceTarget(f.name, nodeId("missing"))).toBeUndefined();
    f.db.prepare("UPDATE bindings SET tmux_session = ? WHERE node_id = ?").run("different@rig", f.seat.id);
    expect(f.lookup.absenceTarget(f.name, f.seat.id)).toBeUndefined();
  });

  it("returns delivery facts and session status without substituting a missing row", () => {
    const f = fixture();
    expect(f.lookup.deliveryMeta(f.session.id)).toMatchObject({ runtime: "codex", attachmentType: "tmux", nodeId: f.seat.id,
      bindingSession: f.name, pane: "%19", resumeToken: null, rotation: null });
    expect(f.lookup.deliveryMeta("missing")).toBeUndefined();
    expect(f.records.statusOfSession(f.session.id)).toBe("running");
    expect(f.records.statusOfSession("missing")).toBeUndefined();
    expect(f.facts.seatOfNode(f.seat.id)).toEqual({ rig: f.rig.id, logicalId: logicalId("dev.worker") });
    expect(f.facts.seatOfNode(nodeId("missing"))).toBeNull();
  });
});
