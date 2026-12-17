import Database from "better-sqlite3";
import { expect, it } from "vitest";
import { nodeId } from "../src/domain/node-id.js";
import { storedTimeOf } from "../src/domain/time-values.js";
import { SqliteSeatReader } from "../src/adapters/sqlite-seat-reader.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { must } from "./helpers/must.js";

it("returns the original raw identity verdict, including absent and unreadable stores", () => {
  const db = new Database(":memory:");
  try {
    db.exec(`CREATE TABLE seat_identity_verdicts (
      node_id TEXT PRIMARY KEY, verdict TEXT, evidence_source TEXT, reason TEXT, registered_pane TEXT,
      observed_pid INTEGER, observed_command TEXT, matched_layer INTEGER, session_name TEXT, observed_at TEXT
    )`);
    db.prepare("INSERT INTO seat_identity_verdicts VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run("seat", "verified", "pane_process", null, "%42", 10, "codex", 1, "seat@rig", "2026-01-01T00:00:00Z");
    const legacy = new SqliteSeatReader(db);
    const inventory = inventoryOver(db);
    const expected = () => {
      const prior = must(legacy.identityForNode(nodeId("seat")));
      return { verdict: prior.verdict, sessionName: prior.sessionName, registeredPane: prior.evidence.registeredPane,
        observedPid: prior.evidence.observedPid, observedAt: storedTimeOf(prior.observedAt) };
    };
    expect(inventory.identityOfNode(nodeId("seat"))).toEqual(expected());
    db.prepare("UPDATE seat_identity_verdicts SET verdict = ?, evidence_source = ?, reason = ?, registered_pane = ?, observed_pid = ?, observed_command = ?, matched_layer = ?, session_name = ?, observed_at = ? WHERE node_id = ?")
      .run("mismatch", "tmux_session", "session_missing", null, null, null, null, null, "damaged-time", "seat");
    expect(inventory.identityOfNode(nodeId("seat"))).toEqual(expected());
    expect(inventory.identityOfNode(nodeId("missing"))).toBeNull();
    db.exec("DROP TABLE seat_identity_verdicts");
    expect(inventory.identityOfNode(nodeId("seat"))).toBeNull();
  } finally { db.close(); }
});
