import { it, expect } from "vitest";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { sqliteStartupReadPorts } from "../src/adapters/sqlite-startup-read-ports.js";
import { assessRehydrateState } from "../src/domain/rehydrate-eligibility.js";
import { SqliteRehydrateSnapshotFacts } from "../src/adapters/sqlite-rehydrate-snapshot-facts.js";
import { logicalId } from "../src/domain/logical-id.js";
import { sessionName } from "../src/domain/session-name.js";
import { must } from "./helpers/must.js";

it("measures a deliberately split startup reader", () => {
  const dbA = createFullTestDb(); const dbB = createFullTestDb();
  try {
    const app = createTestApp(dbA); const rig = app.rigRepo.createRig("split-reader");
    const node = app.rigRepo.addNode(rig.id, logicalId("seat"), { runtime: "claude-code" });
    const session = app.sessionRegistry.registerSession(node.id, sessionName("seat@split-reader"));
    dbA.prepare("UPDATE sessions SET resume_token = 'native-token' WHERE id = ?").run(session.id);
    const current = must(app.rigRepo.getRig(rig.id)); const events = app.eventBus.eventLog; const occupants = app.sessionRegistry.sessionRecords;
    const old = assessRehydrateState(new SqliteRehydrateSnapshotFacts(dbA), events, current, occupants);
    const split = assessRehydrateState(sqliteStartupReadPorts(dbB).rehydrateSnapshotFacts, events, current, occupants);
    expect(old.ok).toBe(true); expect(split.ok).toBe(false);
  } finally { dbA.close(); dbB.close(); }
});
