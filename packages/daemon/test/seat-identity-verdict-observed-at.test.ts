import { describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { SqliteSeatIdentityVerdicts } from "../src/adapters/sqlite-seat-identity-verdicts.js";
import { SqliteSeatReader } from "../src/adapters/sqlite-seat-reader.js";
import { parseInstant } from "../src/domain/time-values.js";
import { rigId } from "../src/domain/rig-id.js";
import { nodeId } from "../src/domain/node-id.js";
import { logicalId } from "../src/domain/logical-id.js";

// workspaces-pocg.15 (slice: SeatIdentityVerdict.observedAt). A verdict's observation time is an Instant in the domain: the producers mint it
// off their clock (instantOf), and the two sqlite adapters that read verdicts back mint it from the stored text (storedInstantOf). A stored
// text with no reading as a moment gives no verdict, the store's fail-open ("no verdict never down-ranks"); the served JSON of a verdict whose
// text the producers wrote is byte-identical to before.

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

describe("SeatIdentityVerdict.observedAt is an Instant (workspaces-pocg.15)", () => {
  it("the served verdict of a producer-written row is byte-identical: its observedAt is the stored text", () => {
    const db = createFullTestDb();
    try {
      seedRunningSeat(db);
      storeVerdict(db, "2026-07-02T12:00:00.000Z");
      const [entry] = inventoryOver(db).ofRig(rigId("rig-1"));
      expect(JSON.stringify(entry!.identityVerdict)).toBe(
        '{"nodeId":"n1","verdict":"mismatch","evidenceSource":"pane_process","reason":"process_identity_mismatch",'
        + '"evidence":{"registeredPane":"%1","observedPid":1,"observedCommand":"zsh","matchedLayer":null},'
        + '"sessionName":"dev-impl@rig","observedAt":"2026-07-02T12:00:00.000Z"}');
    } finally { db.close(); }
  });

  it.each([
    ["canonical ISO", "2026-07-02T12:00:00.123Z", "2026-07-02T12:00:00.123Z"],
    ["ISO without milliseconds", "2026-07-02T12:00:00Z", "2026-07-02T12:00:00.000Z"],
    ["SQLite's UTC datetime text", "2026-07-02 12:00:00", "2026-07-02T12:00:00.000Z"],
  ])("both verdict adapters read %s as the Instant it names", (_label, stored, instant) => {
    const db = createFullTestDb();
    try {
      seedRunningSeat(db);
      storeVerdict(db, stored);
      const want = parseInstant(instant);
      const verdicts = new SqliteSeatIdentityVerdicts(db);
      expect(verdicts.getForNode(nodeId("n1"))?.observedAt).toBe(want);
      expect(verdicts.getForRig(rigId("rig-1")).get("n1")?.observedAt).toBe(want);
      expect(verdicts.getForAllRigs().get("rig-1")?.get("n1")?.observedAt).toBe(want);
      const reader = new SqliteSeatReader(db);
      expect(reader.identityOfRig(rigId("rig-1")).get(logicalId("dev.impl"))?.observedAt).toBe(want);
      expect(reader.identityOfAllRigs().get(rigId("rig-1"))?.get(logicalId("dev.impl"))?.observedAt).toBe(want);
    } finally { db.close(); }
  });

  it("a stored text with no reading as a moment is no verdict (fail-open); the generation gate still reads the stored text", () => {
    const db = createFullTestDb();
    try {
      seedRunningSeat(db);
      storeVerdict(db, "not a time");
      const verdicts = new SqliteSeatIdentityVerdicts(db);
      expect(verdicts.getForNode(nodeId("n1"))).toBeNull();
      expect(verdicts.getForRig(rigId("rig-1")).size).toBe(0);
      expect(verdicts.getForAllRigs().get("rig-1")?.size ?? 0).toBe(0);
      const reader = new SqliteSeatReader(db);
      expect(reader.identityOfRig(rigId("rig-1")).size).toBe(0);
      expect(reader.identityOfAllRigs().get(rigId("rig-1"))?.size ?? 0).toBe(0);
      expect(reader.identityOfNode(nodeId("n1"))?.observedAt).toEqual({ at: null, text: "not a time" });
      const [entry] = inventoryOver(db).ofRig(rigId("rig-1"));
      expect(entry!.identityVerdict).toBeNull();
      expect(entry!.lifecycleState).toBe("running");
    } finally { db.close(); }
  });

  it("control: the same row with a readable time is a verdict that down-ranks the seat", () => {
    const db = createFullTestDb();
    try {
      seedRunningSeat(db);
      storeVerdict(db, "2026-07-02T12:00:00.000Z");
      expect(new SqliteSeatIdentityVerdicts(db).getForNode(nodeId("n1"))?.verdict).toBe("mismatch");
      const [entry] = inventoryOver(db).ofRig(rigId("rig-1"));
      expect(entry!.identityVerdict?.verdict).toBe("mismatch");
      expect(entry!.lifecycleState).toBe("attention_required");
    } finally { db.close(); }
  });
});
