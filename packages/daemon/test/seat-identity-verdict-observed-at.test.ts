import { describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { SqliteSeatIdentityVerdicts } from "../src/adapters/sqlite-seat-identity-verdicts.js";
import { SqliteSeatReader } from "../src/adapters/sqlite-seat-reader.js";
import { rigId } from "../src/domain/rig-id.js";
import { nodeId } from "../src/domain/node-id.js";
import { logicalId } from "../src/domain/logical-id.js";

// workspaces-pocg.15 (slice: SeatIdentityVerdict.observedAt). The producers mint a verdict's observation time off their clock (an Instant);
// the two sqlite adapters that read verdicts back carry the stored text verbatim (TimeText). Whatever the row holds, a read keeps the verdict
// and its spelling: the served JSON is byte-identical to the base, and every decision reads the time as it did before (verify-qa F1, F2).

function seedRunningSeat(db: Database.Database): void {
  db.prepare("INSERT INTO rigs (id, name) VALUES ('rig-1','test-rig')").run();
  db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime, cwd) VALUES ('n1','rig-1','dev.impl','claude-code','/tmp')").run();
  db.prepare("INSERT INTO sessions (id, node_id, session_name, status, startup_status, created_at) VALUES ('sess1','n1','dev-impl@rig','running','ready','2026-07-01 00:00:00')").run();
  db.prepare("INSERT INTO bindings (id, node_id, attachment_type, tmux_session, tmux_pane) VALUES ('bind1','n1','tmux','dev-impl@rig','%1')").run();
}

// Stored as raw SQL, not through a typed fixture, so a row can hold any text a hand or an old writer could have left.
function storeVerdict(db: Database.Database, observedAt: string, verdict = "mismatch"): void {
  db.prepare(`INSERT INTO seat_identity_verdicts
    (node_id, verdict, evidence_source, reason, registered_pane, observed_pid, observed_command, matched_layer, session_name, observed_at)
    VALUES ('n1', ?, 'pane_process', 'process_identity_mismatch', '%1', 1, 'zsh', NULL, 'dev-impl@rig', ?)
    ON CONFLICT(node_id) DO UPDATE SET verdict = excluded.verdict, observed_at = excluded.observed_at`).run(verdict, observedAt);
}

const servedVerdict = (observedAt: string): string =>
  '{"nodeId":"n1","verdict":"mismatch","evidenceSource":"pane_process","reason":"process_identity_mismatch",'
  + '"evidence":{"registeredPane":"%1","observedPid":1,"observedCommand":"zsh","matchedLayer":null},'
  + `"sessionName":"dev-impl@rig","observedAt":${JSON.stringify(observedAt)}}`;

describe("SeatIdentityVerdict.observedAt keeps the stored text (workspaces-pocg.15)", () => {
  it.each([
    ["canonical ISO", "2026-07-02T12:00:00.000Z"],
    ["ISO without milliseconds", "2026-07-02T12:00:00Z"],
    ["SQLite's UTC datetime text", "2026-07-02 12:00:00"],
    ["an offset spelling", "2026-07-02T13:00:00+01:00"],
  ])("a verdict stored as %s is served byte-identical and down-ranks the seat", (_label, stored) => {
    const db = createFullTestDb();
    try {
      seedRunningSeat(db);
      storeVerdict(db, stored);
      const [entry] = inventoryOver(db).ofRig(rigId("rig-1"));
      expect(JSON.stringify(entry!.identityVerdict)).toBe(servedVerdict(stored));
      expect(entry!.lifecycleState).toBe("attention_required");
    } finally { db.close(); }
  });

  it.each([
    ["canonical ISO", "2026-07-02T12:00:00.123Z"],
    ["ISO without milliseconds", "2026-07-02T12:00:00Z"],
    ["SQLite's UTC datetime text", "2026-07-02 12:00:00"],
    ["an offset spelling", "2026-07-02T13:00:00+01:00"],
    ["text with no reading as a moment", "not a time"],
  ])("every verdict read path keeps a row stored as %s, with its text verbatim", (_label, stored) => {
    const db = createFullTestDb();
    try {
      seedRunningSeat(db);
      storeVerdict(db, stored);
      const verdicts = new SqliteSeatIdentityVerdicts(db);
      expect(verdicts.getForNode(nodeId("n1"))?.observedAt).toBe(stored);
      expect(verdicts.getForRig(rigId("rig-1")).get("n1")?.observedAt).toBe(stored);
      expect(verdicts.getForAllRigs().get("rig-1")?.get("n1")?.observedAt).toBe(stored);
      const reader = new SqliteSeatReader(db);
      expect(reader.identityOfRig(rigId("rig-1")).get(logicalId("dev.impl"))?.observedAt).toBe(stored);
      expect(reader.identityOfAllRigs().get(rigId("rig-1"))?.get(logicalId("dev.impl"))?.observedAt).toBe(stored);
      expect(reader.identityOfNode(nodeId("n1"))?.observedAt.text).toBe(stored);
    } finally { db.close(); }
  });

  it("a verdict whose stored time has no reading is kept by the store and ignored by the inventory, as at the base", () => {
    const db = createFullTestDb();
    try {
      seedRunningSeat(db);
      storeVerdict(db, "not a time");
      expect(new SqliteSeatIdentityVerdicts(db).getForNode(nodeId("n1"))?.verdict).toBe("mismatch");
      const [entry] = inventoryOver(db).ofRig(rigId("rig-1"));
      expect(entry!.identityVerdict).toBeNull();
      expect(entry!.lifecycleState).toBe("running");
    } finally { db.close(); }
  });
});
