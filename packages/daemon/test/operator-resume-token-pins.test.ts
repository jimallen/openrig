// workspaces-43k2.32 (F207, F216): pins the current HTTP outcomes of
// POST /api/sessions/:sessionName/resume-token (accepted, refused, override)
// AND pins the atomic contract: the resume-token write and its mandatory FR-5
// `session.resume_token_set` event commit in one transaction (both or neither).

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { Hono } from "hono";
import type Database from "better-sqlite3";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { sessionAdminRoutes } from "../src/routes/sessions.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { composeOperatorResumeTokenService } from "../src/adapters/sqlite-operator-resume-token.js";
import { EventBus } from "../src/domain/event-bus.js";
import type { RigEventLog } from "../src/domain/rig-event-log.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { updateResumeToken } from "./helpers/update-resume-token.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import type { PersistedEvent } from "../src/domain/rig-event-types.js";

function seedRigNodes(db: Database.Database): void {
  db.prepare("INSERT INTO rigs (id, name) VALUES (?, ?)").run("rig-1", "test-rig");
  db.prepare("INSERT INTO nodes (id, rig_id, logical_id, role, runtime) VALUES (?, ?, ?, ?, ?)").run("node-1", "rig-1", "dev1.impl", "worker", "claude-code");
  db.prepare("INSERT INTO nodes (id, rig_id, logical_id, role, runtime) VALUES (?, ?, ?, ?, ?)").run("node-2", "rig-1", "dev1.qa", "qa", "claude-code");
  db.prepare("INSERT INTO nodes (id, rig_id, logical_id, role, runtime) VALUES (?, ?, ?, ?, ?)").run("node-3", "rig-1", "infra.term", "infra", "terminal");
}

function post(app: { request: (p: string, init?: RequestInit) => Response | Promise<Response> }, name: string, body: unknown) {
  return app.request(`/api/sessions/${encodeURIComponent(name)}/resume-token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

function resumeTokenEvents(db: Database.Database): Array<Record<string, unknown>> {
  return (db.prepare("SELECT payload FROM events WHERE type = 'session.resume_token_set'").all() as { payload: string }[])
    .map((r) => JSON.parse(r.payload) as Record<string, unknown>);
}

function sessionTokenRow(db: Database.Database, sessionId: string): { resume_token: string | null; resume_type: string | null; resume_provenance: string | null } {
  return db.prepare("SELECT resume_token, resume_type, resume_provenance FROM sessions WHERE id = ?")
    .get(sessionId) as { resume_token: string | null; resume_type: string | null; resume_provenance: string | null };
}

describe("workspaces-43k2.32 pins: POST /api/sessions/:sessionName/resume-token", () => {
  let db: Database.Database;

  beforeEach(() => {
    db = createFullTestDb();
    seedRigNodes(db);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    db.close();
  });

  describe("accepted outcomes", () => {
    it("fresh set writes operator provenance, trims reason, redacts token, persists FR-5 event, and notifies subscribers", async () => {
      const { app, sessionRegistry, eventBus } = createTestApp(db);
      const s = sessionRegistry.registerSession(mintNodeId("node-1"), mintSessionName("dev1-impl@test-rig"));
      const notified: PersistedEvent[] = [];
      eventBus.subscribe((ev) => {
        if (ev.type === "session.resume_token_set") notified.push(ev);
      });

      const rawToken = "claude-pin-fresh-001";
      const res = await post(app, "dev1-impl@test-rig", { token: rawToken, reason: "  operator verified  " });
      expect(res.status).toBe(200);
      const body = (await res.json()) as Record<string, unknown>;
      expect(body).toEqual({
        ok: true,
        sessionName: "dev1-impl@test-rig",
        resumeType: "claude_id",
        provenance: "operator",
        previousProvenance: null,
        reason: "operator verified",
        redacted: true,
      });
      expect(JSON.stringify(body)).not.toContain(rawToken);

      expect(sessionTokenRow(db, s.id)).toEqual({
        resume_token: rawToken,
        resume_type: "claude_id",
        resume_provenance: "operator",
      });

      const events = resumeTokenEvents(db);
      expect(events).toEqual([{
        type: "session.resume_token_set",
        rigId: "rig-1",
        nodeId: "node-1",
        sessionName: "dev1-impl@test-rig",
        sessionId: s.id,
        resumeType: "claude_id",
        previousProvenance: null,
        newProvenance: "operator",
        source: "operator_set",
        reason: "operator verified",
        redacted: true,
      }]);
      expect(JSON.stringify(events)).not.toContain(rawToken);
      expect(notified).toHaveLength(1);
      expect(notified[0]).toMatchObject({ type: "session.resume_token_set", sessionId: s.id, reason: "operator verified" });
    });

    it.each(["hook", "adoption"] as const)("replacing an existing %s token records previousProvenance in response and FR-5 event", async (prior) => {
      const { app, sessionRegistry } = createTestApp(db);
      const s = sessionRegistry.registerSession(mintNodeId("node-1"), mintSessionName("dev1-impl@test-rig"));
      updateResumeToken(sessionRegistry, s.id, "claude_id", "prior-tok-1", prior);

      const res = await post(app, "dev1-impl@test-rig", { token: "operator-tok-2", reason: "replace prior" });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        ok: true,
        previousProvenance: prior,
        provenance: "operator",
        redacted: true,
      });
      expect(sessionTokenRow(db, s.id)).toEqual({
        resume_token: "operator-tok-2",
        resume_type: "claude_id",
        resume_provenance: "operator",
      });
      expect(resumeTokenEvents(db)).toEqual([expect.objectContaining({
        sessionId: s.id,
        previousProvenance: prior,
        newProvenance: "operator",
        redacted: true,
      })]);
    });
  });

  describe("refused outcomes", () => {
    it("missing or blank reason returns 400 missing_reason with no write or event", async () => {
      const { app, sessionRegistry, eventBus } = createTestApp(db);
      const s = sessionRegistry.registerSession(mintNodeId("node-1"), mintSessionName("dev1-impl@test-rig"));
      const notified: PersistedEvent[] = [];
      eventBus.subscribe((ev) => { notified.push(ev); });

      for (const body of [{ token: "claude-tok" }, { token: "claude-tok", reason: "   " }, { token: "claude-tok", reason: 42 }]) {
        const res = await post(app, "dev1-impl@test-rig", body);
        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({
          error: "missing_reason",
          message: "set-resume-token requires --reason (operator attestation).",
        });
      }
      expect(sessionTokenRow(db, s.id).resume_token).toBeNull();
      expect(resumeTokenEvents(db)).toEqual([]);
      expect(notified).toEqual([]);
    });

    it("unknown session returns 404 session_not_found with no event", async () => {
      const { app } = createTestApp(db);
      const res = await post(app, "missing@test-rig", { token: "claude-tok", reason: "check" });
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({
        error: "session_not_found",
        message: "Session 'missing@test-rig' not found.",
      });
      expect(resumeTokenEvents(db)).toEqual([]);
    });

    it("malformed token or non-resumable runtime returns 422 invalid_token redacted with no write or event", async () => {
      const { app, sessionRegistry } = createTestApp(db);
      const claude = sessionRegistry.registerSession(mintNodeId("node-1"), mintSessionName("dev1-impl@test-rig"));
      const term = sessionRegistry.registerSession(mintNodeId("node-3"), mintSessionName("infra-term@test-rig"));

      const bad = "bad token; drop table sessions";
      const res1 = await post(app, "dev1-impl@test-rig", { token: bad, reason: "audit" });
      expect(res1.status).toBe(422);
      const json1 = (await res1.json()) as Record<string, unknown>;
      expect(json1["error"]).toBe("invalid_token");
      expect(JSON.stringify(json1)).not.toContain(bad);
      expect(sessionTokenRow(db, claude.id).resume_token).toBeNull();

      const res2 = await post(app, "infra-term@test-rig", { token: "anything", reason: "audit" });
      expect(res2.status).toBe(422);
      expect(await res2.json()).toMatchObject({ error: "invalid_token" });
      expect(sessionTokenRow(db, term.id).resume_token).toBeNull();
      expect(resumeTokenEvents(db)).toEqual([]);
    });

    it("held by another seat without exact boolean override returns 409 naming holders with no write or event", async () => {
      const { app, sessionRegistry, eventBus } = createTestApp(db);
      const a = sessionRegistry.registerSession(mintNodeId("node-1"), mintSessionName("dev1-impl@test-rig"));
      const b = sessionRegistry.registerSession(mintNodeId("node-2"), mintSessionName("dev1-qa@test-rig"));
      updateResumeToken(sessionRegistry, a.id, "claude_id", "shared-claude-tok", "hook");
      const notified: PersistedEvent[] = [];
      eventBus.subscribe((ev) => { notified.push(ev); });

      const res = await post(app, "dev1-qa@test-rig", { token: "shared-claude-tok", reason: "move" });
      expect(res.status).toBe(409);
      const body = (await res.json()) as Record<string, unknown>;
      expect(body).toEqual({
        error: "resume_token_held_elsewhere",
        holders: ["dev1-impl@test-rig"],
        message: "Resume token not set: another seat already holds it (dev1-impl@test-rig), in a rig that is not archived. Two seats"
          + " resuming one conversation would both write to it. To give it to this seat anyway, run again with"
          + " --allow-held-by-other-seat; your --reason is recorded with the override.",
      });
      expect(JSON.stringify(body)).not.toContain("shared-claude-tok");
      expect(sessionTokenRow(db, b.id).resume_token).toBeNull();
      expect(resumeTokenEvents(db)).toEqual([]);
      expect(notified).toEqual([]);
    });

    it("unreadable holder lookup returns 503 resume_token_holders_unreadable with no write or event", async () => {
      const { app, sessionRegistry } = createTestApp(db);
      const s = sessionRegistry.registerSession(mintNodeId("node-1"), mintSessionName("dev1-impl@test-rig"));
      vi.spyOn(SqliteSessionRecords.prototype, "resumeTokenHoldersElsewhere").mockImplementation(() => {
        throw new Error("holders query failed");
      });

      const res = await post(app, "dev1-impl@test-rig", { token: "claude-tok-unreadable", reason: "audit" });
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({
        error: "resume_token_holders_unreadable",
        message: "Resume token not set: could not check whether another seat holds it.",
      });
      expect(sessionTokenRow(db, s.id).resume_token).toBeNull();
      expect(resumeTokenEvents(db)).toEqual([]);
    });

    it("other writeResumeToken refusal (no_row) returns 409 resume_token_not_set with no event", async () => {
      const { app, sessionRegistry } = createTestApp(db);
      sessionRegistry.registerSession(mintNodeId("node-1"), mintSessionName("dev1-impl@test-rig"));
      vi.spyOn(SqliteSessionRecords.prototype, "writeResumeToken").mockReturnValueOnce({ written: false, reason: "no_row" });

      const res = await post(app, "dev1-impl@test-rig", { token: "claude-tok-norow", reason: "audit" });
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({
        error: "resume_token_not_set",
        reason: "no_row",
        message: "Resume token not set: the session row no longer exists.",
      });
      expect(resumeTokenEvents(db)).toEqual([]);
    });
  });

  describe("override outcomes", () => {
    it("allowHeldByOtherSeat: true when held elsewhere writes token and records heldByOtherSeatOverride + heldBy in FR-5 event", async () => {
      const { app, sessionRegistry } = createTestApp(db);
      const a = sessionRegistry.registerSession(mintNodeId("node-1"), mintSessionName("dev1-impl@test-rig"));
      const b = sessionRegistry.registerSession(mintNodeId("node-2"), mintSessionName("dev1-qa@test-rig"));
      updateResumeToken(sessionRegistry, a.id, "claude_id", "shared-claude-tok", "hook");

      const res = await post(app, "dev1-qa@test-rig", {
        token: "shared-claude-tok",
        reason: "intentional handoff",
        allowHeldByOtherSeat: true,
      });
      expect(res.status).toBe(200);
      expect(sessionTokenRow(db, b.id)).toEqual({
        resume_token: "shared-claude-tok",
        resume_type: "claude_id",
        resume_provenance: "operator",
      });
      const events = resumeTokenEvents(db);
      expect(events).toEqual([expect.objectContaining({
        sessionId: b.id,
        reason: "intentional handoff",
        heldByOtherSeatOverride: true,
        heldBy: ["dev1-impl@test-rig"],
        redacted: true,
      })]);
      expect(JSON.stringify(events)).not.toContain("shared-claude-tok");
    });

    it("allowHeldByOtherSeat: true when nobody holds the token omits override fields from FR-5 event", async () => {
      const { app, sessionRegistry } = createTestApp(db);
      sessionRegistry.registerSession(mintNodeId("node-1"), mintSessionName("dev1-impl@test-rig"));

      const res = await post(app, "dev1-impl@test-rig", {
        token: "unheld-claude-tok",
        reason: "fresh set with flag",
        allowHeldByOtherSeat: true,
      });
      expect(res.status).toBe(200);
      const [ev] = resumeTokenEvents(db);
      expect(ev).toBeDefined();
      expect(ev).not.toHaveProperty("heldByOtherSeatOverride");
      expect(ev).not.toHaveProperty("heldBy");
    });
  });

  describe("atomicity (F216): token write and FR-5 event commit together or neither does", () => {
    it("when appending the FR-5 session.resume_token_set event fails, a fresh token write rolls back and no subscriber is notified", async () => {
      const { app, sessionRegistry, eventBus } = createTestApp(db);
      const s = sessionRegistry.registerSession(mintNodeId("node-1"), mintSessionName("dev1-impl@test-rig"));
      const notified: PersistedEvent[] = [];
      eventBus.subscribe((ev) => {
        if (ev.type === "session.resume_token_set") notified.push(ev);
      });

      db.exec(`
        CREATE TRIGGER fail_resume_token_event
        BEFORE INSERT ON events
        WHEN NEW.type = 'session.resume_token_set'
        BEGIN
          SELECT RAISE(ABORT, 'simulated audit log failure');
        END;
      `);

      const res = await post(app, "dev1-impl@test-rig", { token: "claude-atomic-fresh", reason: "must be atomic" });
      expect(res.status).toBeGreaterThanOrEqual(500);

      // Neither the token write nor the audit event may persist.
      expect(sessionTokenRow(db, s.id)).toEqual({
        resume_token: null,
        resume_type: null,
        resume_provenance: null,
      });
      expect(resumeTokenEvents(db)).toEqual([]);
      expect(notified).toEqual([]);
    });

    it("when appending the FR-5 event fails on an overwrite, the prior hook token and provenance remain intact", async () => {
      const { app, sessionRegistry, eventBus } = createTestApp(db);
      const s = sessionRegistry.registerSession(mintNodeId("node-1"), mintSessionName("dev1-impl@test-rig"));
      updateResumeToken(sessionRegistry, s.id, "claude_id", "prior-hook-token", "hook");
      const notified: PersistedEvent[] = [];
      eventBus.subscribe((ev) => {
        if (ev.type === "session.resume_token_set") notified.push(ev);
      });

      db.exec(`
        CREATE TRIGGER fail_resume_token_event_overwrite
        BEFORE INSERT ON events
        WHEN NEW.type = 'session.resume_token_set'
        BEGIN
          SELECT RAISE(ABORT, 'simulated audit log failure');
        END;
      `);

      const res = await post(app, "dev1-impl@test-rig", { token: "claude-atomic-overwrite", reason: "must roll back" });
      expect(res.status).toBeGreaterThanOrEqual(500);

      expect(sessionTokenRow(db, s.id)).toEqual({
        resume_token: "prior-hook-token",
        resume_type: "claude_id",
        resume_provenance: "hook",
      });
      expect(resumeTokenEvents(db)).toEqual([]);
      expect(notified).toEqual([]);
    });

    it("fails closed with 503 when resolveOperatorResumeTokenService is not wired on the Hono context", async () => {
      const bare = new Hono();
      bare.route("/api/sessions", sessionAdminRoutes);
      const res = await post(bare, "dev1-impl@test-rig", { token: "claude-tok", reason: "audit" });
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({
        error: "service_unavailable",
        message: "Operator resume-token service is not configured on this daemon.",
      });
    });

    it("defers split-sessionRecords refusal until the resume-token route runs, leaving read routes available", async () => {
      const other = createFullTestDb();
      try {
        const split = createTestApp(db, { appDeps: { sessionRecords: new SqliteSessionRecords(other) } });
        const rig = split.rigRepo.createRig("split-read-rig");
        split.rigRepo.addNode(rig.id, mintLogicalId("worker"), { runtime: "claude-code" });

        const readRes = await split.app.request(`/api/rigs/${rig.id}/nodes`);
        expect(readRes.status).toBe(200);

        const writeRes = await post(split.app, "worker@split-read-rig", { token: "claude-tok", reason: "audit" });
        expect(writeRes.status).toBe(500);
        expect(resumeTokenEvents(db)).toEqual([]);
        expect(resumeTokenEvents(other)).toEqual([]);
      } finally {
        other.close();
      }
    });

    it("composeOperatorResumeTokenService refuses an EventBus not backed by SqliteRigEventLog", () => {
      const stubLog: RigEventLog = {
        append: () => { throw new Error("unused"); },
        eventsAfter: () => [],
        eventsForRigAfter: () => [],
        latestSeq: () => 0,
        hasAgentBoundarySince: () => false,
        hasAgentActivityOfKindsSince: () => false,
        recentAgentActivityPayloads: () => [],
        latestSeatSkillsDriftObservation: () => undefined,
        freshLaunchEvents: () => [],
        restoreStartedEvent: () => undefined,
        nextRestoreStartedSeq: () => undefined,
        firstRestoreCompletedBetween: () => undefined,
        restoreReconciliationsOfAttempt: () => [],
        damagedRestoreReconciliationSeqs: () => [],
        nodeEventsNewestFirst: () => [],
        rigEventsNewestFirst: () => [],
        eventsNewestFirst: () => [],
        eventsOfTypesByNode: () => [],
        latestRestoreCompletedAfter: () => undefined,
        latestNodeReconciliationOfAttempt: () => undefined,
        latestDamagedNodeReconciliationSeqAfter: () => undefined,
      };
      expect(() => composeOperatorResumeTokenService(composeRigRepository(db), {
        sessionRecords: new SqliteSessionRecords(db),
        eventBus: new EventBus(stubLog),
      })).toThrow("OperatorResumeTokenService: eventBus must be backed by a SqliteRigEventLog");
    });
  });
});
