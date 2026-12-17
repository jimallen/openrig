import { describe, expect, it } from "vitest";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { SqliteRehydrateSnapshotFacts } from "../src/adapters/sqlite-rehydrate-snapshot-facts.js";
import { assessCurrentStateRehydrateEligibility as legacyEligibility, snapshotMatchesCurrentOccupants as legacyMatch } from "./helpers/legacy-rehydrate-eligibility.js";
import { decideRehydrateEligibility, decideSnapshotOccupants } from "../src/domain/rehydrate-eligibility.js";
import { readFreshOccupantRelations } from "../src/domain/fresh-occupant-relation.js";
import { logicalId } from "../src/domain/logical-id.js";
import { sessionName } from "../src/domain/session-name.js";
import { must } from "./helpers/must.js";

describe("ij3o: full persisted rows and old/new rehydrate decisions", () => {
  it("retains malformed completion text as evidence that a failed launch reached startup", () => {
    const db = createFullTestDb();
    try {
      const setup = createTestApp(db); const rig = setup.rigRepo.createRig("ij3o-damaged-time");
      const node = setup.rigRepo.addNode(rig.id, logicalId("seat"), { runtime: "claude-code" });
      const first = setup.sessionRegistry.registerSession(node.id, sessionName("seat@ij3o-damaged-time"));
      const second = setup.sessionRegistry.registerSession(node.id, sessionName("seat@ij3o-damaged-time"));
      const [old, current] = [first, second].sort((a, b) => a.id.localeCompare(b.id));
      if (!old || !current) throw new Error("two sessions required");
      db.prepare("UPDATE sessions SET status='exited', resume_type='claude_id', resume_token='old-token', startup_status='ready' WHERE id=?").run(old.id);
      db.prepare("UPDATE sessions SET status='detached', resume_type=NULL, resume_token=NULL, startup_status='failed', startup_completed_at='damaged', fresh_start=0 WHERE id=?").run(current.id);
      const snapshot = setup.snapshotCapture.captureSnapshot(rig.id, "auto-rehydrate");
      const live = must(setup.rigRepo.getRig(rig.id)); const events = setup.eventBus.eventLog; const occupants = setup.sessionRegistry.sessionRecords;
      const reader = new SqliteRehydrateSnapshotFacts(db); const rows = reader.sessionsOfRig(rig.id);
      const recorded = readFreshOccupantRelations(occupants, events, rig.id);
      expect(rows.find((row) => row.id === current.id)?.startupCompletedAt).toEqual({ at: null, text: "damaged" });
      expect(legacyMatch(db, events, live, snapshot, occupants)).toBe(true);
      expect(decideSnapshotOccupants(live, snapshot, rows, recorded)).toBe(true);
    } finally { db.close(); }
  });
  it("keeps the empty-rig match and the no-nodes blocker", () => {
    const db = createFullTestDb();
    try {
      const setup = createTestApp(db); const rig = setup.rigRepo.createRig("ij3o-empty");
      const snapshot = setup.snapshotCapture.captureSnapshot(rig.id, "auto-rehydrate");
      const live = must(setup.rigRepo.getRig(rig.id)); const events = setup.eventBus.eventLog; const occupants = setup.sessionRegistry.sessionRecords;
      const reader = new SqliteRehydrateSnapshotFacts(db); const recorded = readFreshOccupantRelations(occupants, events, rig.id);
      const facts = { sessions: reader.sessionsOfRig(rig.id), activeSessions: reader.activeSessionsOfNodes([]), startupContexts: new Set<never>() };
      expect(decideSnapshotOccupants(live, snapshot, facts.sessions, recorded)).toBe(true);
      expect(decideSnapshotOccupants(live, snapshot, facts.sessions, recorded)).toBe(legacyMatch(db, events, live, snapshot, occupants));
      expect(decideRehydrateEligibility(live, facts, recorded)).toEqual(legacyEligibility(db, events, live, occupants));
      expect(decideRehydrateEligibility(live, facts, recorded)).toEqual({ ok: false, blockers: ["rig has no nodes to rehydrate"] });
    } finally { db.close(); }
  });
  it.each(["running", "detached", "exited", "superseded", "stopped", "failed-launch", "ambiguous", "with-context", "no-token", "damaged-completion", "empty-completion"])("agrees for %s history", (state) => {
    const db = createFullTestDb();
    try {
      const setup = createTestApp(db); const rig = setup.rigRepo.createRig(`ij3o-${state}`);
      const node = setup.rigRepo.addNode(rig.id, logicalId("seat"), { runtime: "claude-code" });
      const old = setup.sessionRegistry.registerSession(node.id, sessionName(`seat@ij3o-${state}`));
      db.prepare("UPDATE sessions SET resume_type='claude_id', resume_token='old-token', startup_status='ready' WHERE id=?").run(old.id);
      const prior = setup.snapshotCapture.captureSnapshot(rig.id, "auto-rehydrate");
      const current = setup.sessionRegistry.registerSession(node.id, sessionName(`seat@ij3o-${state}`));
      const status = state === "stopped" ? "exited" : ["failed-launch", "ambiguous", "with-context", "no-token", "damaged-completion", "empty-completion"].includes(state) ? "detached" : state;
      db.prepare("UPDATE sessions SET status=?, resume_type=?, resume_token=?, startup_status=?, intentionally_stopped=? WHERE id=?")
        .run(status, state === "failed-launch" || state === "no-token" ? null : "claude_id", state === "failed-launch" || state === "no-token" ? null : "current-token", state === "failed-launch" ? "failed" : "ready", state === "stopped" ? 1 : 0, current.id);
      if (state === "ambiguous") db.prepare("UPDATE sessions SET status='detached' WHERE id=?").run(old.id);
      if (state === "damaged-completion" || state === "empty-completion") {
        db.prepare("UPDATE sessions SET startup_status='failed', startup_completed_at=?, resume_type=NULL, resume_token=NULL WHERE id=?").run(state === "empty-completion" ? "" : "damaged", current.id);
      }
      if (state === "with-context") {
        db.prepare("UPDATE sessions SET resume_type=NULL, resume_token=NULL WHERE node_id=?").run(node.id);
        db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, '[]', '[]', '[]', 'claude-code')").run(node.id);
      }
      const live = must(setup.rigRepo.getRig(rig.id)); const events = setup.eventBus.eventLog; const occupants = setup.sessionRegistry.sessionRecords;
      const recorded = readFreshOccupantRelations(occupants, events, rig.id);
      const reader = new SqliteRehydrateSnapshotFacts(db);
      const sessions = reader.sessionsOfRig(rig.id);
      const facts = { sessions, activeSessions: reader.activeSessionsOfNodes(live.nodes.map((n) => n.id)), startupContexts: new Set(live.nodes.filter((n) => reader.hasStartupContext(n.id)).map((n) => n.id)) };
      expect(sessions.length).toBeGreaterThanOrEqual(2);
      expect(sessions.map((row) => row.id)).toEqual(expect.arrayContaining([old.id, current.id]));
      expect(sessions.map((row) => ({ ...row, startupCompletedAt: row.startupCompletedAt?.text ?? null }))).toEqual(db.prepare(`SELECT s.id, s.node_id AS nodeId, s.status, s.resume_type AS resumeType, s.resume_token AS resumeToken,
        s.startup_status AS startupStatus, s.startup_completed_at AS startupCompletedAt, s.fresh_start AS freshStart,
        s.restore_policy AS restorePolicy, s.intentionally_stopped AS stopMark
        FROM sessions s JOIN nodes n ON n.id = s.node_id WHERE n.rig_id = ?`).all(rig.id));
      expect(decideSnapshotOccupants(live, prior, sessions, recorded)).toBe(legacyMatch(db, events, live, prior, occupants));
      const currentSnapshot = setup.snapshotCapture.captureSnapshot(rig.id, "auto-rehydrate");
      expect(decideSnapshotOccupants(live, currentSnapshot, sessions, recorded)).toBe(legacyMatch(db, events, live, currentSnapshot, occupants));
      expect(decideRehydrateEligibility(live, facts, recorded)).toEqual(legacyEligibility(db, events, live, occupants));
    } finally { db.close(); }
  });
});
