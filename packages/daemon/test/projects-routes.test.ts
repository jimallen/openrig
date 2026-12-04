import { SqliteStreamItems } from "../src/adapters/sqlite-stream-items.js";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { holdBearerTokens } from "../src/routes/require-sender-identity.js";
import { Hono } from "hono";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { streamItemsSchema } from "../src/db/migrations/023_stream_items.js";
import { classifierLeasesSchema } from "../src/db/migrations/029_classifier_leases.js";
import { projectClassificationsSchema } from "../src/db/migrations/028_project_classifications.js";
import { classificationFieldsAndAttemptsSchema } from "../src/db/migrations/086_classification_fields_and_attempts.js";
import { classificationIdentityProvenanceSchema } from "../src/db/migrations/089_classification_identity_provenance.js";
import { EventBus } from "../src/domain/event-bus.js";
import { ClassifierLeaseManager } from "../src/domain/classifier-lease-manager.js";
import { ClassificationAttemptLedger } from "../src/domain/classification-attempts.js";
import { ProjectClassifier } from "../src/domain/project-classifier.js";
import { StreamStore } from "../src/domain/stream-store.js";
import { projectsRoutes } from "../src/routes/projects.js";
import { expectLimitParsing } from "./helpers/limit-query-cases.js";
import { leasesOn, attemptsOn, classificationsOn } from "./helpers/classification-stores.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { objectOf, stringOf } from "./helpers/json-values.js";

function buildApp(opts: {
  eventBus: EventBus;
  classifier: ProjectClassifier;
  leaseMgr: ClassifierLeaseManager;
  attempts?: ClassificationAttemptLedger;
}): Hono<{ Variables: Record<string, unknown> }> {
  const app = new Hono<{ Variables: Record<string, unknown> }>();
  app.use("*", async (c, next) => {
    c.set("eventBus", opts.eventBus);
    c.set("projectClassifier", opts.classifier);
    c.set("classifierLeaseManager", opts.leaseMgr);
    if (opts.attempts) c.set("classificationAttemptLedger", opts.attempts);
    // workspaces-kzjz D1: these calls name the classifier in the body with no seat identity, so they act only with a bearer this daemon
    // holds; the app holds one and every call presents it (the plain-shell path). The no-bearer refusal is pinned in kzjz-absent-identity.test.ts.
    holdBearerTokens(c, { anyPeer: [SHELL_TOKEN] });
    await next();
  });
  app.route("/api/projects", projectsRoutes());
  return app;
}

const SHELL_TOKEN = "kzjz-shell-token-0123456789";

describe("projects routes (PL-004 Phase B)", () => {
  let db: Database.Database;
  let bus: EventBus;
  let leaseMgr: ClassifierLeaseManager;
  let classifier: ProjectClassifier;
  let streamStore: StreamStore;
  let app: Hono<{ Variables: Record<string, unknown> }>;

  // R1 fix (BLOCKER 1): tests now migrate streamItemsSchema (Phase A
  // migration 023) and seed real stream_items rows so the L1→L2 FK +
  // existence check is exercised end-to-end through the route.
  function seedStreamItem(streamItemId: string): void {
    streamStore.emit({
      streamItemId,
      sourceSession: "discovery@rig",
      body: `body for ${streamItemId}`,
    });
  }

  beforeEach(() => {
    db = createDb();
    migrate(db, [coreSchema, eventsSchema, streamItemsSchema, classifierLeasesSchema, projectClassificationsSchema, classificationFieldsAndAttemptsSchema, classificationIdentityProvenanceSchema]);
    bus = new EventBus(db, new SqliteRigEventLog(db));
    leaseMgr = new ClassifierLeaseManager(leasesOn(db, bus), bus);
    classifier = new ProjectClassifier(classificationsOn(db, bus), bus, leaseMgr);
    streamStore = new StreamStore(new SqliteStreamItems(db, bus), bus);
    app = buildApp({ eventBus: bus, classifier, leaseMgr });
  });

  afterEach(() => db.close());

  it("POST /api/projects/lease/acquire returns 201 + active lease", async () => {
    const res = await app.request("/api/projects/lease/acquire", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${SHELL_TOKEN}` },
      body: JSON.stringify({ classifierSession: "alice@rig" }),
    });
    expect(res.status).toBe(201);
    const lease = (await res.json()) as { state: string; classifierSession: string };
    expect(lease.state).toBe("active");
    expect(lease.classifierSession).toBe("alice@rig");
  });

  it("POST /api/projects/project requires lease + idempotent on stream_item_id", async () => {
    seedStreamItem("stream-x");
    await app.request("/api/projects/lease/acquire", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${SHELL_TOKEN}` },
      body: JSON.stringify({ classifierSession: "alice@rig" }),
    });
    const first = await app.request("/api/projects/project", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${SHELL_TOKEN}` },
      body: JSON.stringify({
        streamItemId: "stream-x",
        classifierSession: "alice@rig",
        leaseId: leaseMgr.getActiveLease()?.leaseId ?? "none",
        classificationType: "idea",
      }),
    });
    expect(first.status).toBe(201);
    const project = (await first.json()) as { projectId: string };
    expect(project.projectId).toMatch(/^[0-9A-Z]{26}$/);

    const second = await app.request("/api/projects/project", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${SHELL_TOKEN}` },
      body: JSON.stringify({
        streamItemId: "stream-x",
        classifierSession: "alice@rig",
        leaseId: leaseMgr.getActiveLease()?.leaseId ?? "none",
        classificationType: "bug",
      }),
    });
    expect(second.status).toBe(409);
    const err = (await second.json()) as { error: string };
    expect(err.error).toBe("idempotency_violation");
  });

  it("POST /api/projects/project without active lease returns 409 no_active_lease", async () => {
    seedStreamItem("stream-x");
    const res = await app.request("/api/projects/project", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${SHELL_TOKEN}` },
      body: JSON.stringify({
        streamItemId: "stream-x",
        classifierSession: "alice@rig",
        leaseId: leaseMgr.getActiveLease()?.leaseId ?? "none",
      }),
    });
    expect(res.status).toBe(409);
    const err = (await res.json()) as { error: string };
    expect(err.error).toBe("no_active_lease");
  });

  it("R1 BLOCKER 1: POST /api/projects/project with nonexistent stream_item_id returns 400 unknown_stream_item", async () => {
    await app.request("/api/projects/lease/acquire", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${SHELL_TOKEN}` },
      body: JSON.stringify({ classifierSession: "alice@rig" }),
    });
    // Note: NO seedStreamItem call — stream-nonexistent has no row in stream_items.
    const res = await app.request("/api/projects/project", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${SHELL_TOKEN}` },
      body: JSON.stringify({
        streamItemId: "stream-nonexistent",
        classifierSession: "alice@rig",
        leaseId: leaseMgr.getActiveLease()?.leaseId ?? "none",
        classificationType: "idea",
      }),
    });
    expect(res.status).toBe(400);
    const err = (await res.json()) as { error: string; message: string; streamItemId: string };
    expect(err.error).toBe("unknown_stream_item");
    expect(err.message).toMatch(/does not exist/);
    expect(err.streamItemId).toBe("stream-nonexistent");
  });

  it("POST /api/projects/reclaim-classifier with --if-dead refuses on alive holder", async () => {
    await app.request("/api/projects/lease/acquire", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${SHELL_TOKEN}` },
      body: JSON.stringify({ classifierSession: "alice@rig" }),
    });
    const res = await app.request("/api/projects/reclaim-classifier", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${SHELL_TOKEN}` },
      body: JSON.stringify({ byClassifierSession: "operator@rig", ifDead: true }),
    });
    expect(res.status).toBe(409);
    const err = (await res.json()) as { error: string };
    expect(err.error).toBe("lease_still_active");
  });

  it("POST /api/projects/reclaim-classifier without --if-dead succeeds", async () => {
    await app.request("/api/projects/lease/acquire", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${SHELL_TOKEN}` },
      body: JSON.stringify({ classifierSession: "alice@rig" }),
    });
    const res = await app.request("/api/projects/reclaim-classifier", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${SHELL_TOKEN}` },
      body: JSON.stringify({ byClassifierSession: "operator@rig" }),
    });
    expect(res.status).toBe(200);
    const lease = (await res.json()) as { state: string; reclaimedBySession: string };
    expect(lease.state).toBe("reclaimed");
    expect(lease.reclaimedBySession).toBe("operator@rig");
  });

  it("GET /api/projects/list refuses only a non-numeric or unbindable limit (#586)", async () => {
    await expectLimitParsing(app, "/api/projects/list");
  });

  it("GET /api/projects/lease returns active lease (or 404 if none)", async () => {
    let res = await app.request("/api/projects/lease");
    expect(res.status).toBe(404);

    await app.request("/api/projects/lease/acquire", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${SHELL_TOKEN}` },
      body: JSON.stringify({ classifierSession: "alice@rig" }),
    });

    res = await app.request("/api/projects/lease");
    expect(res.status).toBe(200);
    const lease = (await res.json()) as { classifierSession: string };
    expect(lease.classifierSession).toBe("alice@rig");
  });

  it("GET /api/projects/list filters by classifierSession + classificationDestination", async () => {
    await app.request("/api/projects/lease/acquire", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${SHELL_TOKEN}` },
      body: JSON.stringify({ classifierSession: "alice@rig" }),
    });
    for (const [id, dest] of [["s1", "planning@rig"], ["s2", "delivery@rig"], ["s3", "planning@rig"]] as Array<[string, string]>) {
      seedStreamItem(id);
      await app.request("/api/projects/project", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${SHELL_TOKEN}` },
        body: JSON.stringify({
          streamItemId: id,
          classifierSession: "alice@rig",
          leaseId: leaseMgr.getActiveLease()?.leaseId ?? "none",
          classificationDestination: dest,
        }),
      });
    }
    const res = await app.request("/api/projects/list?classificationDestination=planning%40rig");
    const data = (await res.json()) as unknown[];
    expect(data).toHaveLength(2);
  });

  it("R1 SSE pattern: GET /api/projects/sse returns 200 + content-type text/event-stream (handler reached, not /:id)", async () => {
    const res = await app.request("/api/projects/sse");
    try {
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type") ?? "").toContain("text/event-stream");
    } finally {
      await res.body?.cancel();
    }
  });

  it("R1 SSE pattern: GET /api/projects/watch returns 200 + content-type text/event-stream", async () => {
    const res = await app.request("/api/projects/watch");
    try {
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type") ?? "").toContain("text/event-stream");
    } finally {
      await res.body?.cancel();
    }
  });

  it("R1 SSE pattern: GET /api/projects/sse does NOT return project_not_found (route-order regression guard)", async () => {
    const res = await app.request("/api/projects/sse");
    try {
      expect(res.status).not.toBe(404);
      expect(res.headers.get("content-type") ?? "").not.toContain("application/json");
    } finally {
      await res.body?.cancel();
    }
  });

  // workspaces-pocg.15: a lease's stored times reach the port as StoredTime; every route serves the text the store holds, byte for byte and in
  // the field's own position, as the base served the raw row. The store holds a non-canonical acquired time, so a route that served the
  // StoredTime object, or re-wrote the text from its reading, gives a different body.
  it("serves a lease's stored times as the text the store holds, from every lease route (workspaces-pocg.15)", async () => {
    const post = (path: string, body: unknown) => app.request(path, {
      method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${SHELL_TOKEN}` }, body: JSON.stringify(body),
    });
    const acquired = { leaseId: stringOf(objectOf(await (await post("/api/projects/lease/acquire", { classifierSession: "alice@rig" })).json(), "acquire").leaseId, "leaseId") };
    db.prepare("UPDATE classifier_leases SET acquired_at = ?, expires_at = ?, last_heartbeat = ? WHERE lease_id = ?")
      .run("2026-11-23 10:00:00", "2999-01-01T00:00:00Z", "2026-11-23 10:00:00", acquired.leaseId);
    const served = (lastHeartbeat: string, expiresAt: string, state = "active", reclaimedBySession: string | null = null, reclaimReason: string | null = null) =>
      JSON.stringify({ leaseId: acquired.leaseId, classifierSession: "alice@rig", acquiredAt: "2026-11-23 10:00:00", expiresAt, lastHeartbeat, state,
        reclaimedBySession, reclaimReason });

    expect(await (await app.request("/api/projects/lease")).text()).toBe(served("2026-11-23 10:00:00", "2999-01-01T00:00:00Z"));
    expect(await (await post("/api/projects/lease/acquire", { classifierSession: "alice@rig" })).text())
      .toBe(served("2026-11-23 10:00:00", "2999-01-01T00:00:00Z"));
    const beat = objectOf(await (await post("/api/projects/lease/heartbeat", { leaseId: acquired.leaseId, classifierSession: "alice@rig" })).json(), "heartbeat");
    expect(beat.expiresAt).not.toBe("2999-01-01T00:00:00Z");
    db.prepare("UPDATE classifier_leases SET expires_at = ? WHERE lease_id = ?").run("2999-01-01T00:00:00Z", acquired.leaseId);
    const reclaimed = await (await post("/api/projects/reclaim-classifier", { byClassifierSession: "operator@rig", reason: "r" })).text();
    expect(reclaimed).toBe(served(stringOf(beat.lastHeartbeat, "lastHeartbeat"), "2999-01-01T00:00:00Z", "reclaimed", "operator@rig", "r"));
  });

  // workspaces-pocg.15: an attempt's stored times reach the port as StoredTime; begin, abstain and fail serve the text the store holds.
  it("serves an attempt's stored times as the text the store holds, from begin, abstain and fail (workspaces-pocg.15)", async () => {
    const attempts = new ClassificationAttemptLedger(attemptsOn(db, bus), leaseMgr);
    const withLedger = buildApp({ eventBus: bus, classifier, leaseMgr, attempts });
    const post = (path: string, body: unknown) => withLedger.request(path, {
      method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${SHELL_TOKEN}` }, body: JSON.stringify(body),
    });
    seedStreamItem("item-1");
    seedStreamItem("item-2");
    const lease = { leaseId: stringOf(objectOf(await (await post("/api/projects/lease/acquire", { classifierSession: "alice@rig" })).json(), "acquire").leaseId, "leaseId") };
    const identity = (streamItemId: string) => ({ streamItemId, classifierVersion: "c1", taxonomyVersion: "t1", evidenceEpoch: "0" });
    const stored = "2026-11-23 10:00:00";
    const restamp = (attemptId: string) => db.prepare("UPDATE classification_attempts SET created_at = ?, updated_at = ? WHERE attempt_id = ?")
      .run(stored, stored, attemptId);

    const begun = objectOf(await (await post("/api/projects/attempts/begin", { ...identity("item-1"), leaseId: lease.leaseId, classifierSession: "alice@rig" })).json(),
      "begin");
    const begunId = stringOf(begun.attemptId, "begun.attemptId");
    expect(Object.keys(begun)).toEqual(["attemptId", "streamItemId", "classifierVersion", "taxonomyVersion", "evidenceEpoch", "status", "attemptCount",
      "executionId", "leaseId", "classifierSession", "retryAfter", "reason", "createdAt", "updatedAt"]);
    expect(typeof begun.createdAt).toBe("string");
    restamp(begunId);
    const finish = { executionId: begun.executionId, leaseId: lease.leaseId, classifierSession: "alice@rig", reason: "unsure" };
    const abstained = objectOf(await (await post(`/api/projects/attempts/${begunId}/abstain`, finish)).json(), "abstain");
    expect(abstained.createdAt).toBe(stored);
    expect(abstained.updatedAt).not.toBe(stored);
    const updatedText = (id: string) => stringOf(objectOf(db.prepare("SELECT updated_at FROM classification_attempts WHERE attempt_id = ?").get(id), "attempt row").updated_at, "updated_at");
    expect(abstained.updatedAt).toBe(updatedText(begunId));

    const second = objectOf(await (await post("/api/projects/attempts/begin", { ...identity("item-2"), leaseId: lease.leaseId, classifierSession: "alice@rig" })).json(),
      "begin");
    const secondId = stringOf(second.attemptId, "second.attemptId");
    restamp(secondId);
    const failed = objectOf(await (await post(`/api/projects/attempts/${secondId}/fail`, { ...finish, executionId: second.executionId })).json(), "fail");
    expect(failed.createdAt).toBe(stored);
    expect(failed.updatedAt).toBe(updatedText(secondId));
    db.prepare("UPDATE classification_attempts SET updated_at = ?, retry_after = ? WHERE attempt_id = ?").run(stored, "2000-01-01T00:00:00.000Z", second.attemptId);
    const reissued = objectOf(await (await post("/api/projects/attempts/begin", { ...identity("item-2"), leaseId: lease.leaseId, classifierSession: "alice@rig" })).json(),
      "begin");
    expect(reissued).toMatchObject({ attemptId: secondId, createdAt: stored, updatedAt: updatedText(secondId) });
  });
});
