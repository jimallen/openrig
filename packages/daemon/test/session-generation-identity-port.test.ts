import Database from "better-sqlite3";
import { expect, it } from "vitest";
import { nodeId } from "../src/domain/node-id.js";
import { storedTimeOf } from "../src/domain/time-values.js";
import { inventoryOver } from "./helpers/seat-inventory.js";

it("returns the original raw identity verdict, including absent and unreadable stores", () => {
  const db = new Database(":memory:");
  try {
    db.exec(`CREATE TABLE seat_identity_verdicts (
      node_id TEXT PRIMARY KEY, verdict TEXT, evidence_source TEXT, reason TEXT, registered_pane TEXT,
      observed_pid INTEGER, observed_command TEXT, matched_layer INTEGER, session_name TEXT, observed_at TEXT
    )`);
    db.prepare("INSERT INTO seat_identity_verdicts VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run("seat", "verified", "pane_process", null, "%42", 10, "codex", 1, "seat@rig", "2026-01-01T00:00:00Z");
    const inventory = inventoryOver(db);
    // The row's own values, its time as the stored text (StoredTime). Not the verdict store's reading: since workspaces-pocg.15 that store
    // translates the time to an Instant (no-ms text normalized, unreadable text no verdict), while the generation gate keeps the raw text.
    expect(inventory.identityOfNode(nodeId("seat"))).toEqual({ verdict: "verified", sessionName: "seat@rig", registeredPane: "%42",
      observedPid: 10, observedAt: storedTimeOf("2026-01-01T00:00:00Z") });
    db.prepare("UPDATE seat_identity_verdicts SET verdict = ?, evidence_source = ?, reason = ?, registered_pane = ?, observed_pid = ?, observed_command = ?, matched_layer = ?, session_name = ?, observed_at = ? WHERE node_id = ?")
      .run("mismatch", "tmux_session", "session_missing", null, null, null, null, null, "damaged-time", "seat");
    expect(inventory.identityOfNode(nodeId("seat"))).toEqual({ verdict: "mismatch", sessionName: null, registeredPane: null,
      observedPid: null, observedAt: { at: null, text: "damaged-time" } });
    expect(inventory.identityOfNode(nodeId("missing"))).toBeNull();
    db.exec("DROP TABLE seat_identity_verdicts");
    expect(inventory.identityOfNode(nodeId("seat"))).toBeNull();
  } finally { db.close(); }
});
