import { describe, expect, it } from "vitest";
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
      const inventory = new SeatInventoryService({ facts: new SqliteSeatInventoryFacts(db, new SqliteSeatReader(db)),
        personaRelease: () => ({ state: "unknown", reason: "no launch record" }) });
      expect(inventory.ofRig(rigId("rig-1"))[0]?.personaRelease).toEqual({ state: "unknown", reason: "no launch record" });
      expect(inventory.ofAllRigs().get("rig-1")?.[0]?.personaRelease).toEqual({ state: "unknown", reason: "no launch record" });
    } finally { db.close(); }
  });
});
