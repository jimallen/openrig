import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteSeatStartupFacts } from "../src/adapters/sqlite-seat-startup-facts.js";
import { selectEligibleContextSessions } from "../src/domain/context-monitor.js";
import { logicalId } from "../src/domain/logical-id.js";
import { registeredPaneSql } from "../src/adapters/sqlite-binding-pane.js";
import { findLatestSessionNameMatch } from "./helpers/legacy-latest-session-name-match.js";
import type { NodeId } from "../src/domain/node-id.js";
import { sessionName } from "../src/domain/session-name.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { must } from "./helpers/must.js";
// The oracle is the original 44437f970 SQL, with only its connection receiver translated.
function baseCandidates(db: Database.Database, nodeId?: NodeId): unknown[] {
    return db.prepare(`
      SELECT
        n.id as node_id,
        n.rig_id,
        n.logical_id,
        s.id as session_id,
        s.session_name,
        n.runtime,
        s.resume_token,
        n.cwd,
        s.startup_status,
        s.status,
        s.startup_completed_at,
        b.id AS binding_id,
        COALESCE(b.attachment_type, 'tmux') AS binding_attachment_type,
        b.tmux_session AS binding_session,
        ${registeredPaneSql(db)} AS binding_pane,
        b.tmux_window AS binding_window,
        b.updated_at AS binding_updated_at,
        (SELECT generation_uuid FROM occupant_tenures t WHERE t.node_id = n.id
          ORDER BY generation_ordinal DESC LIMIT 1) AS generation_uuid,
        (SELECT MAX(seq) FROM events e WHERE e.node_id = n.id
          AND e.type IN ('node.startup_pending', 'node.startup_ready', 'node.startup_failed')) AS startup_event_seq
      FROM nodes n
      JOIN rigs r ON r.id = n.rig_id
      JOIN sessions s ON s.node_id = n.id
        AND s.id = (SELECT s2.id FROM sessions s2 WHERE s2.node_id = n.id ORDER BY s2.id DESC LIMIT 1)
      LEFT JOIN bindings b ON b.node_id = n.id
      WHERE (
          (n.runtime = 'claude-code' AND s.status = 'running')
          OR (n.runtime = 'stub' AND s.status = 'running')
          OR (
            n.runtime = 'codex'
            AND (
              s.resume_token IS NOT NULL
              OR s.startup_status IN ('failed', 'attention_required')
            )
          )
        )
        AND (r.archived_at IS NULL OR s.status = 'running')
        AND COALESCE(b.attachment_type, 'tmux') IN ('tmux', 'hc')
        AND COALESCE(b.tmux_session, s.session_name) IS NOT NULL
        ${nodeId === undefined ? "" : "AND n.id = ?"}
    `).all(...(nodeId === undefined ? [] : [nodeId]));
}
function baseLatestNamed(db: Database.Database, sessionName: string): Record<string, unknown> | undefined {
    const latest = findLatestSessionNameMatch(db, sessionName);
    return latest ? db.prepare(
      `SELECT s.id, s.node_id, n.rig_id, n.logical_id, n.runtime, s.resume_token, ${registeredPaneSql(db)} AS tmux_pane, s.startup_status, s.status,
              (SELECT e.payload FROM events e WHERE e.node_id = s.node_id AND e.type IN ('node.startup_attention_required','node.startup_failed') ORDER BY e.seq DESC LIMIT 1) as latest_error_payload
       FROM sessions s
       JOIN nodes n ON n.id = s.node_id
       LEFT JOIN bindings b ON b.node_id = s.node_id
       WHERE s.id = ?`
    ).get(latest.id) as Record<string, unknown> | undefined : undefined;
}

describe("seat startup facts", () => {
  let db: Database.Database;
  beforeEach(() => { db = createFullTestDb(); });
  afterEach(() => db.close());

  it("refuses an unsafe stored startup event sequence", () => {
    const rigs = new RigRepository(new SqliteRigRepositoryRecords(db));
    const registry = new SessionRegistry(new SqliteSessionRecords(db));
    const rig = rigs.createRig("numeric");
    const node = rigs.addNode(rig.id, logicalId("dev.impl"), { runtime: "codex" });
    const session = registry.registerSession(node.id, sessionName("dev-impl@numeric"));
    db.prepare("UPDATE sessions SET status = 'running', startup_status = 'failed' WHERE id = ?").run(session.id);
    seedSeatBinding(registry, node.id, { tmuxSession: "dev-impl@numeric", tmuxPane: "%1" });
    db.prepare("INSERT INTO events(seq,rig_id,node_id,type,payload) VALUES (?, ?, ?, 'node.startup_failed', '{}')")
      .run(9007199254740993n, rig.id, node.id);
    expect(() => new SqliteSeatStartupFacts(db).latestSeatSessions(node.id)).toThrow("stored_numeric_unavailable");
  });

  it("retains the latest session, hc pane, and damaged startup error as stored", () => {
    const rigs = new RigRepository(new SqliteRigRepositoryRecords(db));
    const registry = new SessionRegistry(new SqliteSessionRecords(db));
    const rig = rigs.createRig("facts");
    const node = rigs.addNode(rig.id, logicalId("dev.impl"), { runtime: "codex" });
    registry.registerSession(node.id, sessionName("dev-impl@facts"));
    const latest = registry.registerSession(node.id, sessionName("dev-impl@facts"));
    db.prepare("UPDATE sessions SET status = 'running', startup_status = 'failed' WHERE id = ?").run(latest.id);
    seedSeatBinding(registry, node.id, { tmuxSession: "dev-impl@facts", tmuxPane: "%1" });
    db.prepare("UPDATE bindings SET attachment_type = 'hc', terminal_address = 'terminal-7' WHERE node_id = ?").run(node.id);
    db.prepare("INSERT INTO events (rig_id, node_id, type, payload) VALUES (?, ?, 'node.startup_pending', '{}')").run(rig.id, node.id);
    db.prepare("INSERT INTO events (rig_id, node_id, type, payload) VALUES (?, ?, 'node.startup_failed', ?)").run(rig.id, node.id, '{"error":"older"}');
    db.prepare("INSERT INTO events (rig_id, node_id, type, payload) VALUES (?, ?, 'node.startup_failed', ?)").run(rig.id, node.id, "{damaged");
    const facts = new SqliteSeatStartupFacts(db);
    const candidates = selectEligibleContextSessions(facts.latestSeatSessions(node.id));
    expect(candidates).toHaveLength(1);
    expect(candidates[0]).toMatchObject({ nodeId: node.id, sessionId: latest.id, bindingAttachmentType: "hc", bindingPane: "terminal-7" });
    const latestEvent = db.prepare<[string], { seq: number }>("SELECT MAX(seq) AS seq FROM events WHERE node_id = ?").get(node.id);
    expect(candidates[0]?.startupEventSeq).toBe(latestEvent?.seq);
    expect(facts.latestSessionNamed("dev-impl@facts")).toMatchObject({ id: latest.id, tmuxPane: "terminal-7", latestErrorPayload: "{damaged" });
    expect(facts.latestSessionNamed("absent")).toBeUndefined();
  });
  it("matches complete base rows and ordering for a fleet, including hc and damaged error", () => {
    const rigs = new RigRepository(new SqliteRigRepositoryRecords(db));
    const registry = new SessionRegistry(new SqliteSessionRecords(db));
    const rig = rigs.createRig("parity");
    const nodes = ["alpha", "bravo", "charlie"].map((label, i) => {
      const node = rigs.addNode(rig.id, logicalId(`dev.${label}`), { runtime: i === 1 ? "codex" : "claude-code", cwd: `/workspace/${label}` });
      const name = sessionName(`dev-${label}@parity`);
      const session = registry.registerSession(node.id, name);
      db.prepare("UPDATE sessions SET status = 'running', startup_status = 'failed', resume_token = ?, startup_completed_at = ? WHERE id = ?").run(`token-${label}`, `2025-01-0${String(i+1)}T00:00:00Z`, session.id);
      seedSeatBinding(registry, node.id, { tmuxSession: name, tmuxPane: `%${String(i+10)}`, tmuxWindow: `@${String(i+10)}` });
      if (i === 1) db.prepare("UPDATE bindings SET attachment_type = 'hc', terminal_address = ? WHERE node_id = ?").run(`terminal-${label}`, node.id);
      db.prepare("INSERT INTO events (rig_id, node_id, type, payload) VALUES (?, ?, 'node.startup_failed', ?)").run(rig.id, node.id, i === 1 ? "{damaged" : JSON.stringify({ error: `error-${label}` }));
      return { node, name };
    });
    const toCandidateDomain = (r: Record<string, unknown>) => ({
      nodeId: r["node_id"],
      rigId: r["rig_id"],
      logicalId: r["logical_id"],
      sessionId: r["session_id"],
      sessionName: r["session_name"],
      runtime: r["runtime"],
      resumeToken: r["resume_token"],
      cwd: r["cwd"],
      startupStatus: r["startup_status"],
      status: r["status"],
      startupCompletedAt: r["startup_completed_at"],
      bindingId: r["binding_id"],
      bindingAttachmentType: r["binding_attachment_type"],
      bindingSession: r["binding_session"],
      bindingPane: r["binding_pane"],
      bindingWindow: r["binding_window"],
      bindingUpdatedAt: r["binding_updated_at"],
      generationUuid: r["generation_uuid"],
      startupEventSeq: r["startup_event_seq"],
    });
    const toLatestDomain = (r: Record<string, unknown> | undefined) => r ? ({
      id: r["id"],
      nodeId: r["node_id"],
      rigId: r["rig_id"],
      logicalId: r["logical_id"],
      runtime: r["runtime"],
      resumeToken: r["resume_token"],
      tmuxPane: r["tmux_pane"],
      startupStatus: r["startup_status"],
      status: r["status"],
      latestErrorPayload: r["latest_error_payload"],
    }) : undefined;
    const facts = new SqliteSeatStartupFacts(db);
    const expected = baseCandidates(db).map((row) => toCandidateDomain(row as Record<string, unknown>));
    expect(expected).toHaveLength(3);
    expect(expected.every(row => Object.values(row).every(value => value !== null))).toBe(true);
    const actualAll = selectEligibleContextSessions(facts.latestSeatSessions());
    expect(actualAll).toEqual(expected);
    expect(JSON.stringify(actualAll)).toBe(JSON.stringify(expected));
    const expectedNamed = nodes.map(({ name }) => toLatestDomain(baseLatestNamed(db, name)));
    const actualNamed = nodes.map(({ name }) => facts.latestSessionNamed(name));
    expect(actualNamed).toEqual(expectedNamed);
    expect(JSON.stringify(actualNamed)).toBe(JSON.stringify(expectedNamed));
    expect(expectedNamed[1]?.latestErrorPayload).toBe("{damaged");
    for (const { node, name } of nodes) {
      expect(selectEligibleContextSessions(facts.latestSeatSessions(node.id))).toEqual(baseCandidates(db, node.id).map((row) => toCandidateDomain(row as Record<string, unknown>)));
      const expectedLatest = toLatestDomain(baseLatestNamed(db, name));
      expect(expectedLatest).toBeDefined();
      expect(Object.values(must(expectedLatest)).every(value => value !== null)).toBe(true);
      expect(facts.latestSessionNamed(name)).toEqual(expectedLatest);
    }
  });

  it("returns raw unfiltered latest-session rows from SQLite while ContextMonitor domain selects eligible sessions (F211)", () => {
    const rigs = new RigRepository(new SqliteRigRepositoryRecords(db));
    const registry = new SessionRegistry(new SqliteSessionRecords(db));
    const activeRig = rigs.createRig("active-raw");
    const archivedRig = rigs.createRig("archived-raw");
    db.prepare("UPDATE rigs SET archived_at = '2026-01-01T00:00:00Z' WHERE id = ?").run(archivedRig.id);

    const stoppedClaude = rigs.addNode(activeRig.id, logicalId("dev.stopped"), { runtime: "claude-code" });
    const stoppedSess = registry.registerSession(stoppedClaude.id, sessionName("dev-stopped@active-raw"));
    db.prepare("UPDATE sessions SET status = 'exited' WHERE id = ?").run(stoppedSess.id);

    const archivedStoppedCodex = rigs.addNode(archivedRig.id, logicalId("dev.arch"), { runtime: "codex" });
    const archSess = registry.registerSession(archivedStoppedCodex.id, sessionName("dev-arch@archived-raw"));
    db.prepare("UPDATE sessions SET status = 'exited', resume_token = 'tok-1' WHERE id = ?").run(archSess.id);

    const runningClaude = rigs.addNode(activeRig.id, logicalId("dev.run"), { runtime: "claude-code" });
    const runSess = registry.registerSession(runningClaude.id, sessionName("dev-run@active-raw"));
    db.prepare("UPDATE sessions SET status = 'running' WHERE id = ?").run(runSess.id);

    const facts = new SqliteSeatStartupFacts(db);
    const raw = facts.latestSeatSessions();
    expect(raw).toHaveLength(3);
    expect(raw.find((r) => r.nodeId === archivedStoppedCodex.id)?.rigArchived).toBe(true);
    expect(raw.find((r) => r.nodeId === stoppedClaude.id)?.bindingAttachmentType).toBeNull();

    const eligible = selectEligibleContextSessions(raw);
    expect(eligible.map((e) => e.nodeId)).toEqual([runningClaude.id]);
    expect(eligible[0]?.bindingAttachmentType).toBe("tmux");
  });

});
