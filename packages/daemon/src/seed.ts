/**
 * Seed script — creates a sample rig with nodes and edges for visual QA.
 * Usage: npx tsx packages/daemon/src/seed.ts [dbPath]
 */
import { createDb } from "./db/connection.js";
import { migrate } from "./db/migrate.js";
import { coreSchema } from "./db/migrations/001_core_schema.js";
import { bindingsSessionsSchema } from "./db/migrations/002_bindings_sessions.js";
import { eventsSchema } from "./db/migrations/003_events.js";
import { RigRepository } from "./domain/rig-repository.js";
import { SqliteRigRepositoryRecords } from "./adapters/sqlite-rig-repository-records.js";
import { SessionRegistry } from "./domain/session-registry.js";
import { SqliteSessionRecords } from "./adapters/sqlite-session-records.js";
import { logicalId as mintLogicalId } from "./domain/logical-id.js";

const dbPath = process.argv[2] ?? "openrig.sqlite";

console.log(`Seeding database: ${dbPath}`);

const db = createDb(dbPath);
migrate(db, [coreSchema, bindingsSessionsSchema, eventsSchema]);

const repo = new RigRepository(new SqliteRigRepositoryRecords(db));

// Create a sample rig
const rig = repo.createRig("r99");
console.log(`Created rig: ${rig.id} (${rig.name})`);

// Add nodes — use r99-demo-* names to avoid colliding with real tmux sessions
const orch = repo.addNode(rig.id, mintLogicalId("demo1-lead"), { role: "orchestrator", runtime: "claude-code", model: "opus" });
const impl = repo.addNode(rig.id, mintLogicalId("demo1-impl"), { role: "worker", runtime: "claude-code", model: "opus" });
const qa = repo.addNode(rig.id, mintLogicalId("demo1-qa"), { role: "qa", runtime: "codex", model: "gpt-5.4" });
const reviewer = repo.addNode(rig.id, mintLogicalId("demo1-rev"), { role: "reviewer", runtime: "claude-code", model: "opus" });

console.log(`Created nodes: ${orch.logicalId}, ${impl.logicalId}, ${qa.logicalId}, ${reviewer.logicalId}`);

// Add edges
repo.addEdge(rig.id, orch.id, impl.id, "delegates_to");
repo.addEdge(rig.id, orch.id, qa.id, "delegates_to");
repo.addEdge(rig.id, impl.id, qa.id, "can_observe");
repo.addEdge(rig.id, orch.id, reviewer.id, "delegates_to");

console.log("Created edges: orch->impl, orch->qa, impl->qa, orch->reviewer");

// Add a tmux binding to the orchestrator
// Built for this one write and not kept: a module-level registry would hold a SessionRecords where session-records-wiring.test.ts finds none.
new SessionRegistry(db, new SqliteSessionRecords(db)).updateBinding(orch.id, {
  tmuxSession: "r99-demo1-lead",
});
console.log("Added tmux binding to orch1-lead (r99-demo1-lead)");

db.close();
console.log("Done. Start daemon with: OPENRIG_DB=" + dbPath + " npx tsx packages/daemon/src/index.ts");
