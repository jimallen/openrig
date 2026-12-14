import { describe, expect, it, vi } from "vitest";
import { seatAttachCommand } from "../src/adapters/tmux-server.js";
import { SqliteSeatInventoryFacts } from "../src/adapters/sqlite-seat-inventory-facts.js";
import { SqliteSeatReader } from "../src/adapters/sqlite-seat-reader.js";
import { SeatInventoryService } from "../src/domain/node-inventory.js";
import { rigId } from "../src/domain/rig-id.js";
import { createFullTestDb } from "./helpers/test-app.js";

describe("persona release in seat inventory", () => {
  it("includes the per-seat verdict and its unknown reason in single and batched inventory", () => {
    const db = createFullTestDb();
    try {
      db.prepare("INSERT INTO rigs (id, name) VALUES ('rig-1', 'rig')").run();
      db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime) VALUES ('node-1', 'rig-1', 'dev.impl', 'codex')").run();
      const inventory = new SeatInventoryService({ attachCommand: seatAttachCommand, facts: new SqliteSeatInventoryFacts(db, new SqliteSeatReader(db)),
        personaRelease: () => ({ state: "unknown", reason: "no launch record" }) });
      expect(inventory.ofRig(rigId("rig-1"))[0]?.personaRelease).toEqual({ state: "unknown", reason: "no launch record" });
      expect(inventory.ofAllRigs().get("rig-1")?.[0]?.personaRelease).toEqual({ state: "unknown", reason: "no launch record" });
    } finally { db.close(); }
  });
});

it("uses the conversation port in both single and batched inventory", () => {
  const db = createFullTestDb();
  try {
    db.prepare("INSERT INTO rigs (id, name) VALUES ('rig-1', 'rig')").run();
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime) VALUES ('node-1', 'rig-1', 'dev.impl', 'codex')").run();
    db.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES ('session-1', 'node-1', 'dev-impl@rig', 'running')").run();
    const sizeOf = vi.fn(() => ({ state: "known" as const, bytes: 42 }));
    const inventory = new SeatInventoryService({ attachCommand: seatAttachCommand, facts: new SqliteSeatInventoryFacts(db, new SqliteSeatReader(db)), conversationRecord: { sizeOf } });
    expect(inventory.ofRig(rigId("rig-1"))[0]?.conversationSize).toEqual({ state: "known", bytes: 42 });
    expect(inventory.ofAllRigs().get("rig-1")?.[0]?.conversationSize).toEqual({ state: "known", bytes: 42 });
    expect(sizeOf).toHaveBeenCalledWith({ nodeId: "node-1", runtime: "codex", sessionName: "dev-impl@rig" });
  } finally { db.close(); }
});
