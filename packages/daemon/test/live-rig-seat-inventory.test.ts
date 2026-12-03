import { SqliteArchivedRigFacts } from "../src/adapters/sqlite-archived-rig-facts.js";
import { expect, it } from "vitest";
import { createFullTestDb } from "./helpers/test-app.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { inventoryOfLiveRigs } from "../src/domain/seat-lost-health.js";
import { logicalId } from "../src/domain/logical-id.js";
it("keeps live inventory order and propagates an archive lookup failure", () => {
 const db = createFullTestDb();
 try {
  const rigs = new RigRepository(new SqliteRigRepositoryRecords(db));
  const live = rigs.createRig("live"), archived = rigs.createRig("archived"), empty = rigs.createRig("empty");
  rigs.addNode(live.id, logicalId("dev.one"), { runtime: "codex" });
  rigs.addNode(live.id, logicalId("dev.two"), { runtime: "codex" });
  rigs.addNode(archived.id, logicalId("dev.old"), { runtime: "codex" });
  rigs.archiveRig(archived.id);
  const inventory = inventoryOver(db);
  const rows = inventoryOfLiveRigs(new SqliteArchivedRigFacts(db), inventory).map((e) => [e.rigName, e.logicalId]);
  db.exec("ALTER TABLE rigs RENAME TO rigs_unavailable");
  let failure = "no error";
  try { inventoryOfLiveRigs(new SqliteArchivedRigFacts(db), inventory); } catch (e) { failure = e instanceof Error ? e.message : String(e); }
  expect(rows).toEqual([["live", "dev.one"], ["live", "dev.two"]]);
  expect(failure).toContain("no such table: rigs");
  expect(empty).toBeDefined();
 } finally { db.close(); }
});
