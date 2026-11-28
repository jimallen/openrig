import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteSeatStartupFacts } from "../src/adapters/sqlite-seat-startup-facts.js";
import { logicalId } from "../src/domain/logical-id.js";
import { sessionName } from "../src/domain/session-name.js";

describe("seat startup facts", () => {
  let db: Database.Database;
  beforeEach(() => { db = createFullTestDb(); });
  afterEach(() => db.close());

  it("retains the latest session, hc pane, and damaged startup error as stored", () => {
    const rigs = new RigRepository(db);
    const registry = new SessionRegistry(db, new SqliteSessionRecords(db));
    const rig = rigs.createRig("facts");
    const node = rigs.addNode(rig.id, logicalId("dev.impl"), { runtime: "codex" });
    registry.registerSession(node.id, sessionName("dev-impl@facts"));
    const latest = registry.registerSession(node.id, sessionName("dev-impl@facts"));
    db.prepare("UPDATE sessions SET status = 'running', startup_status = 'failed' WHERE id = ?").run(latest.id);
    registry.updateBinding(node.id, { tmuxSession: "dev-impl@facts", tmuxPane: "%1" });
    db.prepare("UPDATE bindings SET attachment_type = 'hc', terminal_address = 'terminal-7' WHERE node_id = ?").run(node.id);
    db.prepare("INSERT INTO events (rig_id, node_id, type, payload) VALUES (?, ?, 'node.startup_pending', '{}')").run(rig.id, node.id);
    db.prepare("INSERT INTO events (rig_id, node_id, type, payload) VALUES (?, ?, 'node.startup_failed', ?)").run(rig.id, node.id, '{"error":"older"}');
    db.prepare("INSERT INTO events (rig_id, node_id, type, payload) VALUES (?, ?, 'node.startup_failed', ?)").run(rig.id, node.id, "{damaged");
    const facts = new SqliteSeatStartupFacts(db);
    const candidates = facts.contextPollingCandidates(node.id);
    expect(candidates).toHaveLength(1);
    expect(candidates[0]).toMatchObject({ node_id: node.id, session_id: latest.id, binding_attachment_type: "hc", binding_pane: "terminal-7" });
    const latestEvent = db.prepare<[string], { seq: number }>("SELECT MAX(seq) AS seq FROM events WHERE node_id = ?").get(node.id);
    expect(candidates[0]?.startup_event_seq).toBe(latestEvent?.seq);
    expect(facts.latestSessionNamed("dev-impl@facts")).toMatchObject({ id: latest.id, tmux_pane: "terminal-7", latest_error_payload: "{damaged" });
    expect(facts.latestSessionNamed("absent")).toBeUndefined();
  });
});
