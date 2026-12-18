import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { NO_PROTECTED_PATHS } from "../src/domain/files/path-safety.js";
import { nodeHealthCheckpointFiles, nodeHealthEvidenceFiles, nodeHealthPolicyFiles } from "../src/adapters/node-health-files.js";
import { delegatedPostureFixture } from "./helpers/delegated-posture.js";
import { mkdtempSync, rmSync, readFileSync, readdirSync, mkdirSync, writeFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { HealthPolicyStore } from "../src/domain/health/health-policy.js";
import { HealthDiagnosisService } from "../src/domain/health/health-diagnosis.js";
import { HealthProjectionService, type HealthDetectorObservation } from "../src/domain/health/health-detectors.js";
import { EventBus } from "../src/domain/event-bus.js";
import { composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { adaptQueueTransitionEvidence, boundHealthEvidence, deriveHealthSourceFreshness } from "../src/domain/health/health-projection.js";
import { HealthCheckpointSource, type HealthCheckpoint } from "../src/domain/health/health-checkpoints.js";
import { Hono } from "hono";
import { healthDiagnosisRoutes } from "../src/routes/health-diagnosis.js";
import { healthAuthority } from "../src/domain/health/health-context.js";
import { healthRoutes } from "../src/routes/health.js";
import { qitemId as mintQitemId } from "../src/domain/qitem-id.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { instantOf, parseInstant, type Instant } from "../src/domain/time-values.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { setContextValue } from "./helpers/context.js";
import { must } from "./helpers/must.js";

const cleanup: (() => void)[] = [];
afterEach(() => { vi.useRealTimers(); cleanup.splice(0).reverse().forEach((f) => { f(); }); });
function requireNotification<T>(notification: T | null): T {
  if (notification === null) throw new Error("missing owner notification");
  return notification;
}
it("refuses a missing owner notification in the fixture", () => {
  expect(() => requireNotification(null)).toThrow("missing owner notification");
  expect(requireNotification({ transitionId: 1 })).toEqual({ transitionId: 1 });
});

function setup() {
  const home = mkdtempSync(join(tmpdir(), "health-diagnosis-"));
  cleanup.push(() => { rmSync(home, { recursive: true, force: true }); });
  const db = createDb();
  // Receipt tests need migration 076; the shared "full" fixture intentionally omits it.
  migrate(db, ALL_MIGRATIONS);
  cleanup.push(() => db.close());
  const queue = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock, loadHumanRegistry: () => ({ ok: true, entities: [
    { entityId: "operator", class: "human", displayName: "Fixture operator", address: "operator@external", connectorBindings: [{ kind: "slack", connectorRef: "fixture", secretsRef: "fixture", role: "primary" }], prefs: { deliveryClass: "A" } },
  ] }) });
  let now = "2026-09-05T21:00:00.000Z";
  const clock = { now: () => parseInstant(now) };
  const policy = new HealthPolicyStore(() => ({ warningPercent: 95, criticalPercent: 99 }), nodeHealthPolicyFiles(home), clock);
  const evidence = [adaptQueueTransitionEvidence({ transitionId: 1, qitemId: mintQitemId("lineage"), ts: now as Instant, state: "in-progress", actorSession: "owner@rig", identityProvenance: "transport:v1" }, 0)];
  const observation = {
    kind: "coordination-lineage" as const, scope: { type: "rig" as const, rigId: mintRigId("rig") },
    episodeStartedAt: now, lastObservedAt: now, lineageId: mintQitemId("lineage"),
    coordinationTransitions: 257, productStateChanges: 0, boundedAuthority: false,
    reviewReturns: 0, candidateChanges: 0, newRiskClasses: 0,
    source: boundHealthEvidence(evidence, { source: "mixed", startedAt: now, endedAt: now, limit: 200, retentionSeconds: 86400 }, deriveHealthSourceFreshness({ evaluatedAt: now, newestSourceAt: now, maxAgeSeconds: 600, available: true })),
  };
  const projection = new HealthProjectionService({ read: () => [observation] }, () => policy.read(), delegatedPostureFixture, clock);
  const service = new HealthDiagnosisService({ queue, projection, policy, clock, authority: () => [{ path: "project/SPEC.md", state: "unavailable" as const }] });
  return { home, db, queue, policy, projection, service, observation, tick: (value: string) => { now = value.endsWith("Z") && !value.includes(".") ? `${value.slice(0, -1)}.000Z` : value; } };
}

it("previews without writes, then persists one non-exhaustive occurrence across repeat/concurrent evaluation", async () => {
  const t = setup();
  const policy = t.policy.read().policy;
  t.policy.apply({ ...policy, diagnosis: { ...policy.diagnosis, enabled: true, owner: "owner@rig" } }, "actor@rig");
  const before = t.db.prepare("SELECT total_changes() AS n").get();
  const preview = await t.service.evaluate("actor@rig", false);
  expect(preview.actions[0]?.action).toBe("create");
  expect(t.db.prepare("SELECT total_changes() AS n").get()).toEqual(before);
  await Promise.all([t.service.evaluate("actor@rig", true), t.service.evaluate("actor@rig", true)]);
  const rows = t.queue.list({ destinationSession: "owner@rig", limit: 1000 });
  expect(rows).toHaveLength(1);
  expect(must(rows[0]).body).toContain("not the whole story");
  expect(must(rows[0]).body).toContain("your own contribution");
  expect(must(rows[0]).body).toContain(must(t.projection.list().records[0]).id);
  expect(t.service.show(must(rows[0]).qitemId).disposition).toBeNull();
});

it("ignores a canceled topical Markdown receipt in the census and scheduled evaluation without changing it", async () => {
  vi.useFakeTimers(); vi.setSystemTime(new Date("2026-09-05T21:00:00Z"));
  const t = setup(); const p = t.policy.read().policy;
  const foreignId = "qitem-xh-1d22fe73dfa8f0e1";
  await t.queue.create({ qitemId: mintQitemId(foreignId), sourceSession: "peer@rig", destinationSession: "owner@rig", nudge: false,
    body: "# OpenRig 0.5.10 Slice 09 Founder-Visible Dogfood Receipt\n\nOrdinary cross-host receipt, not a typed occurrence.",
    tags: ["slice-09", "dogfood", "health-diagnosis", "cross-host"] });
  t.queue.update({ qitemId: mintQitemId(foreignId), state: "canceled", actorSession: "peer@rig" });
  const foreign = t.queue.getById(mintQitemId(foreignId)); const transitions = t.queue.listTransitions(mintQitemId(foreignId));
  const before = t.db.prepare("SELECT total_changes() AS n").get();
  expect(t.service.list()).toEqual([]);
  expect(() => t.service.show(mintQitemId(foreignId))).toThrow("health_diagnosis_not_found");
  const app = new Hono(); app.use("*", async (c, next) => { setContextValue(c, "healthDiagnosis", t.service); await next(); });
  app.route("/api/health-diagnosis", healthDiagnosisRoutes());
  expect(await (await app.request("/api/health-diagnosis")).json()).toEqual([]);
  const refusal = await app.request(`/api/health-diagnosis/${foreignId}`);
  expect(refusal.status).toBe(400);
  expect(await refusal.json()).toMatchObject({ message: "health_diagnosis_not_found" });
  expect(t.db.prepare("SELECT total_changes() AS n").get()).toEqual(before);

  t.policy.apply({ ...p, diagnosis: { ...p.diagnosis, enabled: true, owner: "owner@rig" } }, "actor@rig");
  t.service.start();
  try { await vi.advanceTimersByTimeAsync(60000); } finally { await t.service.stop(); }
  expect(t.service.status().lastEvaluation?.error).toBeNull();
  const id = `qitem-health-diagnosis-${must(t.projection.list().records[0]).id}`;
  expect(t.service.list().map((o) => o.row.qitemId)).toEqual([id]);
  await t.service.evaluate("actor@rig", true);
  expect(t.service.list().map((o) => o.row.qitemId)).toEqual([id]);
  expect(t.queue.getById(mintQitemId(foreignId))).toEqual(foreign);
  expect(t.queue.listTransitions(mintQitemId(foreignId))).toEqual(transitions);
});

it.each(["markdown", "null", "schema", "finding-id", "authority", "presentedAt"])("refuses corrupt owned occurrence state (%s) instead of hiding or certifying it", async (defect) => {
  const t = setup(); const p = t.policy.read().policy;
  t.policy.apply({ ...p, diagnosis: { ...p.diagnosis, enabled: true, owner: "owner@rig" } }, "actor@rig");
  const id = must((await t.service.evaluate("actor@rig", true)).actions[0]).qitemId;
  const packet = JSON.parse(must(t.queue.getById(id)).body) as { schema?: string; finding: { id?: string }; authority?: unknown; presentedAt?: string };
  if (defect === "schema") packet.schema = "unrelated/v1";
  if (defect === "finding-id") packet.finding.id = "health-other";
  if (defect === "authority") delete packet.authority;
  if (defect === "presentedAt") packet.presentedAt = "unknown";
  const body = defect === "markdown" ? "# Broken owned packet" : defect === "null" ? "null" : JSON.stringify(packet);
  t.db.prepare("UPDATE queue_items SET body = ? WHERE qitem_id = ?").run(body, id);
  const before = t.db.prepare("SELECT total_changes() AS n").get();
  expect(() => t.service.show(id)).toThrow(`health_diagnosis_invalid_packet: ${id}`);
  expect(() => t.service.list()).toThrow(`health_diagnosis_invalid_packet: ${id}`);
  await expect(t.service.evaluate("actor@rig", true)).rejects.toThrow(`health_diagnosis_invalid_packet: ${id}`);
  expect(t.db.prepare("SELECT total_changes() AS n").get()).toEqual(before);
});

it("preserves honest dispositions and never edits the source work or manufactures a resolution", async () => {
  const t = setup();
  const p = t.policy.read().policy;
  t.policy.apply({ ...p, diagnosis: { ...p.diagnosis, enabled: true, owner: "owner@rig" } }, "actor@rig");
  const result = await t.service.evaluate("actor@rig", true);
  const id = must(result.actions[0]).qitemId;
  const before = must(t.queue.getById(id));
  t.service.dispose(id, "owner@rig", { verdict: "insufficient evidence", causalStart: null, steering: "Inspect product checkpoints", uncertainty: "Admission authority unavailable", evidenceRefs: ["project/SPEC.md"] });
  expect(t.service.show(id).disposition?.verdict).toBe("insufficient evidence");
  expect(must(t.queue.getById(id)).state).toBe(before.state);
  t.observation.boundedAuthority = true;
  expect((await t.service.evaluate("actor@rig", true)).actions).toHaveLength(0);
  expect(t.service.show(id).disposition?.verdict).toBe("insufficient evidence");
});

it("re-presents the same occurrence once after cooldown, survives service restart, and stops after disposition", async () => {
  const t = setup(); const p = t.policy.read().policy;
  const send = vi.fn(() => Promise.resolve({ ok: true, verified: false }));
  t.queue.attachTransport({ send });
  t.policy.apply({ ...p, freshnessSeconds: 86400, diagnosis: { ...p.diagnosis, enabled: true, owner: "owner@rig", cooldownSeconds: 60 } }, "actor@rig");
  const first = await t.service.evaluate("actor@rig", true);
  t.tick("2026-09-05T21:01:01Z");
  const service = new HealthDiagnosisService({ queue: t.queue, projection: t.projection, policy: t.policy, clock: { now: () => parseInstant("2026-09-05T21:01:01.000Z") }, authority: () => [] });
  const again = await service.evaluate("actor@rig", true);
  expect(again.actions[0]).toMatchObject({ action: "represent", qitemId: must(first.actions[0]).qitemId });
  t.tick("2026-09-05T22:00:00Z");
  expect(must((await t.service.evaluate("actor@rig", true)).actions[0]).action).toBe("retained");
  expect(t.queue.list({ limit: 100 })).toHaveLength(1);
  expect(send).toHaveBeenCalledTimes(2);
  expect(must(t.queue.getById(must(first.actions[0]).qitemId)).lastNudgeResult).toBe("delivered-ack-pending");
});

it("policy changes are versioned and audited, invalid or replayed changes write nothing", () => {
  const t = setup(); const original = t.policy.read();
  const next = { ...original.policy, thresholds: { ...original.policy.thresholds, ceremonyRatio: 1000 } };
  const changed = t.policy.apply(next, "editor@rig");
  expect(changed.version).not.toBe(original.version);
  expect(t.projection.list().records).toHaveLength(0);
  const files = readdirSync(join(t.home, "health", "policy-history"));
  expect(files).toHaveLength(1);
  expect(readFileSync(join(t.home, "health", "policy-history", must(files[0])), "utf8")).toContain("editor@rig");
  t.policy.apply(next, "editor@rig");
  expect(() => t.policy.apply({ ...next, diagnosis: { ...next.diagnosis, cooldownSeconds: 0 } }, "editor@rig")).toThrow();
  expect(readdirSync(join(t.home, "health", "policy-history"))).toEqual(files);
});

it("does not publish a policy when its history cannot be written", () => {
  const t = setup(); const policy = t.policy.read().policy;
  const directory = join(t.home, "health"); mkdirSync(directory);
  writeFileSync(join(directory, "policy-history"), "not a directory");
  expect(() => t.policy.apply({ ...policy, freshnessSeconds: policy.freshnessSeconds + 1 }, "editor@rig")).toThrow();
  expect(readdirSync(directory)).toEqual(["policy-history"]);
});

it("health evidence adapter reports file kinds without following proof links", () => {
  const t = setup(); const directory = join(t.home, "proof"); mkdirSync(directory);
  writeFileSync(join(directory, "receipt.md"), "proof");
  writeFileSync(join(directory, "notes.txt"), "not proof");
  mkdirSync(join(directory, "folder.md"));
  symlinkSync(join(directory, "receipt.md"), join(directory, "link.md"));
  expect(nodeHealthEvidenceFiles(NO_PROTECTED_PATHS).proofEntries(directory)?.sort((a, b) => a.name.localeCompare(b.name))).toEqual([
    { name: "folder.md", isFile: false }, { name: "link.md", isFile: false },
    { name: "notes.txt", isFile: true }, { name: "receipt.md", isFile: true },
  ]);
});

async function checkpointSetup() {
  const t = setup(); let now = "2026-09-04T04:51:31.138Z";
  // Synthetic lifecycle mechanics, not a historical product-outcome calibration.
  const subject = { lineage: "synthetic-reminder-lineage", scope: { type: "rig" as const, rigId: mintRigId("fixture") },
    window: { startedAt: "2026-09-04T04:00:00.000Z" },
    autoUnparks: Array.from({ length: 52 }, (_, i) => ({ transitionId: 100000 + i, observedAt: new Date(Date.parse("2026-09-04T04:00:00.000Z") + i * 60000).toISOString() })) };
  const row = await t.queue.create({ qitemId: mintQitemId(subject.lineage), sourceSession: "actor@rig", destinationSession: "owner@rig", body: "synthetic replay lineage", nudge: false });
  // Each transition is explicit; the source must verify the complete census.
  const insert = t.db.prepare("INSERT INTO queue_transitions(transition_id,qitem_id,ts,state,actor_session) VALUES(?,?,?,?,?)");
  for (const event of subject.autoUnparks) insert.run(event.transitionId, row.qitemId, event.observedAt, "pending", "watchdog");
  const workspace = join(t.home, "workspace"); mkdirSync(workspace);
  const evidencePath = join(workspace, "synthetic-census.json");
  writeFileSync(evidencePath, JSON.stringify({ synthetic: true, outcomes: ["closure"], expectation: "One bounded outcome check", boundedAuthority: false }));
  const cp: HealthCheckpoint = { schema: "openrig.health-checkpoint/v0alpha1", lineageQitemId: row.qitemId, scope: subject.scope,
    startedAt: subject.window.startedAt, observedAt: now, transitionIds: subject.autoUnparks.map((x: { transitionId: number }) => x.transitionId),
    productOutcomes: [{ id: "closure", observedAt: now, evidenceRef: evidencePath }],
    productCensusRef: evidencePath, sdlc: { expectation: "Keep the graph moving; wait on named live boundaries", evidenceRef: evidencePath }, boundedAuthority: { applies: false, evidenceRef: evidencePath },
    authorityPaths: { project: [], mission: [], slice: [] } };
  const checkpointClock = { now: () => instantOf(new Date(now)) };
  const source = new HealthCheckpointSource(nodeHealthCheckpointFiles(t.home), nodeHealthEvidenceFiles(NO_PROTECTED_PATHS), t.home, t.queue, t.policy, checkpointClock);
  const projection = new HealthProjectionService(source, () => t.policy.read(), delegatedPostureFixture, checkpointClock);
  const service = new HealthDiagnosisService({ queue: t.queue, projection, policy: t.policy, clock: checkpointClock, authority: () => [] });
  return { ...t, source, projection, service, cp, time: (value: string) => { now = value; } };
}

it("a checkpoint stores its audit record and a replay writes no new record", async () => {
  const t = await checkpointSetup();
  const stored = t.source.submit(t.cp, "actor@rig");
  const history = join(t.home, "health", "checkpoints", "history");
  const files = readdirSync(history);
  expect(files).toHaveLength(1);
  expect(JSON.parse(readFileSync(join(history, must(files[0])), "utf8"))).toMatchObject({ previous: null, current: stored });
  expect(t.source.submit(t.cp, "actor@rig")).toEqual(stored);
  expect(readdirSync(history)).toEqual(files);
});

it("does not publish a checkpoint when its history cannot be written", async () => {
  const t = await checkpointSetup();
  const directory = join(t.home, "health", "checkpoints");
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "history"), "not a directory");
  expect(() => t.source.submit(t.cp, "actor@rig")).toThrow();
  expect(readdirSync(directory)).toEqual(["history"]);
});

it("drives synthetic checkpoint ingestion, clear and recurrence without a wake storm", async () => {
  const t = await checkpointSetup(); const p = t.policy.read().policy;
  t.policy.apply({ ...p, diagnosis: { ...p.diagnosis, enabled: true, owner: "owner@rig", cooldownSeconds: 60 } }, "actor@rig");
  t.source.submit(t.cp, "author@rig");
  const first = must(t.projection.list().records[0]);
  expect(first.status).toBe("active");
  expect(first.explanation).toContain("52 coordination transitions for 1 product-state change");
  const changes = t.db.prepare("SELECT total_changes() AS n").get();
  t.projection.list(); t.projection.get(first.id);
  expect(t.db.prepare("SELECT total_changes() AS n").get()).toEqual(changes);
  await t.service.evaluate("actor@rig", true); await t.service.evaluate("actor@rig", true);
  expect(t.service.list()).toHaveLength(1);
  t.time("2026-09-04T04:52:00Z");
  t.source.submit({ ...t.cp, observedAt: "2026-09-04T04:52:00Z" }, "author@rig");
  expect(must(t.projection.list().records[0]).id).toBe(first.id);
  t.time("2026-09-04T04:53:00Z");
  t.source.submit({ ...t.cp, observedAt: "2026-09-04T04:53:00Z", boundedAuthority: { applies: true, evidenceRef: t.cp.boundedAuthority.evidenceRef } }, "author@rig");
  expect(t.projection.get(first.id)?.status).toBe("cleared");
  await t.service.evaluate("actor@rig", true);
  const transitions = t.queue.listTransitions(mintQitemId(`qitem-health-diagnosis-${first.id}`)).length;
  await t.service.evaluate("actor@rig", true);
  expect(t.queue.listTransitions(mintQitemId(`qitem-health-diagnosis-${first.id}`))).toHaveLength(transitions);
  t.time("2026-09-04T04:54:00Z");
  t.source.submit({ ...t.cp, observedAt: "2026-09-04T04:54:00Z" }, "author@rig");
  expect(must(t.projection.list().records[0]).id).not.toBe(first.id);
  await t.service.evaluate("actor@rig", true);
  expect(t.service.list()).toHaveLength(2);
});

it("rejects partial/mixed-lineage censuses; unknown authority and stale evidence cannot admit diagnosis", async () => {
  const t = await checkpointSetup();
  expect(() => t.source.submit({ ...t.cp, transitionIds: t.cp.transitionIds.slice(1) }, "author@rig")).toThrow("census");
  expect(t.source.entries()).toHaveLength(0);
  t.source.submit({ ...t.cp, boundedAuthority: { applies: null, evidenceRef: "unavailable" } }, "author@rig");
  expect(must(t.projection.list().records[0]).status).toBe("indeterminate");
  t.time("2026-09-04T06:00:00Z");
  expect(must(t.projection.list().records[0]).status).toBe("indeterminate");
  expect((await t.service.evaluate("actor@rig", true)).actions).toHaveLength(0);
});

it("serves the real routes with no GET writes and rejects incomplete dispositions", async () => {
  const t = await checkpointSetup();
  const app = new Hono();
  app.use("*", async (c, next) => {
    setContextValue(c, "healthProjection", t.projection); setContextValue(c, "healthDiagnosis", t.service);
    setContextValue(c, "healthPolicy", t.policy); setContextValue(c, "healthCheckpoints", t.source); await next();
  });
  app.route("/api/health", healthRoutes()); app.route("/api/health-diagnosis", healthDiagnosisRoutes());
  const post = (path: string, body: unknown) => app.request(`/api/health-diagnosis/${path}`, { method: "POST", headers: { "x-openrig-session": "actor@rig", "content-type": "application/json" }, body: JSON.stringify(body) });
  expect((await post("checkpoints", { value: t.cp })).status).toBe(200);
  const p = t.policy.read().policy;
  expect((await post("policy", { value: { ...p, diagnosis: { ...p.diagnosis, enabled: true, owner: "owner@rig" } } })).status).toBe(200);
  const before = t.db.prepare("SELECT total_changes() AS n").get();
  for (const path of ["/api/health", "/api/health-diagnosis/policy", "/api/health-diagnosis/checkpoints", "/api/health-diagnosis"]) expect((await app.request(path)).status).toBe(200);
  expect(t.db.prepare("SELECT total_changes() AS n").get()).toEqual(before);
  const result = (await (await post("evaluate", { apply: true })).json()) as { actions: { qitemId: string }[] };
  const id = must(result.actions[0]).qitemId;
  expect((await post(`${id}/disposition`, { value: { verdict: "resolved" } })).status).toBe(400);
  expect((await post(`${id}/notify`, {})).status).toBe(400);
  expect(t.service.list()).toHaveLength(1);
});

it("a hundred context episodes remain low-priority and opt-in admission is still bounded per owner", async () => {
  const t = setup(); let cleared = false; const at = "2026-09-05T21:00:00.000Z";
  const source = { read: (): HealthDetectorObservation[] => Array.from({ length: 100 }, (_, i) => {
    const sample = { type: "context-usage" as const, nodeId: mintNodeId(`seat-${String(i)}`), sessionId: `occupant-${String(i)}`, observedAt: at, sourceOrder: 0, usedPercentage: 96, available: true, fresh: true };
    return { kind: "context-pressure", sourceName: "native", continuity: "same-occupant", scope: { type: "seat", rigId: mintRigId("rig"), seatId: `seat-${String(i)}` }, episodeStartedAt: at, lastObservedAt: at,
      source: boundHealthEvidence(cleared ? [sample, { ...sample, sourceOrder: 1, usedPercentage: 30 }] : [sample], { source: "context-usage", startedAt: at, endedAt: at, limit: 3, retentionSeconds: 86400 }, deriveHealthSourceFreshness({ evaluatedAt: at, newestSourceAt: at, maxAgeSeconds: 600, available: true })) };
  }) };
  const projection = new HealthProjectionService(source, () => t.policy.read(), delegatedPostureFixture, { now: () => parseInstant(at) });
  const service = new HealthDiagnosisService({ queue: t.queue, projection, policy: t.policy, clock: { now: () => parseInstant(at) }, authority: () => [] });
  const p = t.policy.read().policy;
  t.policy.apply({ ...p, diagnosis: { ...p.diagnosis, enabled: true, owner: "owner@rig" } }, "actor@rig");
  expect(projection.list().total).toBe(100);
  expect((await service.evaluate("actor@rig", true)).actions).toHaveLength(0);
  t.policy.apply({ ...p, diagnosis: { ...p.diagnosis, enabled: true, owner: "owner@rig", detectors: ["context.pressure"] } }, "actor@rig");
  await Promise.all([service.evaluate("actor@rig", true), service.evaluate("actor@rig", true)]);
  expect(service.list()).toHaveLength(1);
  cleared = true;
  expect(projection.list().total).toBe(0);
  expect(projection.list({ status: "cleared" }).total).toBe(100);
  await service.evaluate("actor@rig", true);
  expect(service.list()).toHaveLength(1);
  expect(must(service.list()[0]).finding.status).toBe("cleared");
});

it("human escalation requires both an admitted agent disposition and ready delivery, with one durable request", async () => {
  const t = setup(); const p = t.policy.read().policy;
  t.policy.apply({ ...p, diagnosis: { ...p.diagnosis, enabled: true, owner: "owner@rig" }, human: { address: "operator@external", conditions: ["established pathology"] } }, "actor@rig");
  const id = must((await t.service.evaluate("actor@rig", true)).actions[0]).qitemId;
  let ready = false;
  const readiness = vi.fn(() => Promise.resolve({ ready, reason: "fixture readiness" }));
  const service = new HealthDiagnosisService({ queue: t.queue, projection: t.projection, policy: t.policy, clock: systemClock, authority: () => [], humanReadiness: readiness });
  await expect(service.notify(id, "owner@rig")).rejects.toThrow("policy");
  expect(readiness).not.toHaveBeenCalled();
  service.dispose(id, "owner@rig", { verdict: "established pathology", causalStart: "fixture:initial-reminder", steering: "Retire stale directive at next boundary", uncertainty: "Fixture evidence only", evidenceRefs: ["fixture:stale-conductor"] });
  await expect(service.notify(id, "owner@rig")).rejects.toThrow("readiness");
  expect(t.queue.list({ limit: 100 })).toHaveLength(1);
  ready = true;
  const first = await service.notify(id, "owner@rig");
  const second = await service.notify(id, "owner@rig");
  expect(second.qitemId).toBe(first.qitemId);
  expect(first.deliveryOutcome).not.toBe("posted");
  expect(t.queue.list({ limit: 100 })).toHaveLength(2);
  const notification = requireNotification(t.queue.transitionLog.latestOwnerNotificationForQitem(first.qitemId));
  const key = `${first.qitemId}:${String(notification.transitionId)}`;
  t.queue.update({ qitemId: first.qitemId, actorSession: "connector@fixture", transitionNote: `slack-owner-notification-transport-failed notification_key=${key} error=fixture-offline` });
  expect(service.show(id).humanDelivery?.outcome).toBe("transport-failed");
  t.queue.update({ qitemId: first.qitemId, actorSession: "connector@fixture", transitionNote: `slack-owner-notification-posted notification_key=${key} message_ts=fixture-1` });
  expect(service.show(id).humanDelivery?.outcome).toBe("posted");
});

it("automatically evaluates enabled policy, never sends a human notification, and stops cleanly", async () => {
  vi.useFakeTimers(); vi.setSystemTime(new Date("2026-09-05T21:00:00Z"));
  const t = setup(); const p = t.policy.read().policy;
  t.service.start();
  await vi.advanceTimersByTimeAsync(60000);
  expect(t.queue.list()).toHaveLength(0);
  t.policy.apply({ ...p, diagnosis: { ...p.diagnosis, enabled: true, owner: "owner@rig" } }, "actor@rig");
  await vi.advanceTimersByTimeAsync(60000);
  expect(t.queue.list()).toHaveLength(1);
  expect(t.service.status().lastEvaluation?.error).toBeNull();
  await t.service.stop();
  expect(t.service.status().scheduled).toBe(false);
  await vi.advanceTimersByTimeAsync(60000);
  expect(t.queue.list()).toHaveLength(1);
});

it("policy threshold changes immediately reevaluate the structured source with the displayed version", async () => {
  const t = await checkpointSetup(); const p = t.policy.read().policy;
  t.source.submit(t.cp, "author@rig");
  const id = must(t.projection.list().records[0]).id;
  t.policy.apply({ ...p, thresholds: { ...p.thresholds, ceremonyRatio: 100 } }, "actor@rig");
  expect(t.projection.list().records).toHaveLength(0);
  expect(t.projection.get(id)?.status).toBe("cleared");
  t.policy.apply(p, "actor@rig");
  expect(must(t.projection.list().records[0]).policyVersion).toBe(t.policy.read().version);
});


it("requires occurrence custody before disposition or human effects and retains route identity provenance", async () => {
  const t = setup(); const p = t.policy.read().policy;
  t.policy.apply({ ...p, freshnessSeconds: 86400, diagnosis: { ...p.diagnosis, enabled: true, owner: "owner@rig", cooldownSeconds: 60 }, human: { address: "operator@external", conditions: ["established pathology"] } }, "actor@rig");
  const readiness = vi.fn(() => Promise.resolve({ ready: true, reason: "fixture" }));
  const service = new HealthDiagnosisService({ queue: t.queue, projection: t.projection, policy: t.policy, clock: { now: () => parseInstant("2026-09-05T21:01:01.000Z") }, authority: () => [], humanReadiness: readiness });
  const id = must((await t.service.evaluate("actor@rig", true)).actions[0]).qitemId;
  const app = new Hono(); app.use("*", async (c, next) => { setContextValue(c, "healthDiagnosis", service); await next(); });
  app.route("/api/health-diagnosis", healthDiagnosisRoutes());
  const disposition = { verdict: "established pathology", causalStart: null, steering: "Inspect", uncertainty: "Fixture", evidenceRefs: ["fixture"] };
  const post = (action: string, actor: string) => app.request(`/api/health-diagnosis/${id}/${action}`, { method: "POST", headers: { "x-openrig-session": actor, "content-type": "application/json" }, body: JSON.stringify({ actor: "owner@rig", value: disposition }) });
  const before = t.db.prepare("SELECT total_changes() AS n").get();
  expect((await post("disposition", "peer@rig")).status).toBe(400);
  expect((await post("notify", "peer@rig")).status).toBe(400);
  expect(readiness).not.toHaveBeenCalled();
  expect(t.db.prepare("SELECT total_changes() AS n").get()).toEqual(before);
  expect(service.show(id).disposition).toBeNull();
  expect(must((await service.evaluate("system:health", true)).actions[0]).action).toBe("represent");
  expect((await post("disposition", "owner@rig")).status).toBe(200);
  expect(t.queue.listTransitions(id).at(-1)).toMatchObject({ actorSession: "owner@rig", identityProvenance: "transport:v1" });
  const unchanged = t.db.prepare("SELECT total_changes() AS n").get();
  expect((await post("disposition", "peer@rig")).status).toBe(400); // identical replay is still an owner action
  expect((await post("notify", "peer@rig")).status).toBe(400);
  expect(t.db.prepare("SELECT total_changes() AS n").get()).toEqual(unchanged);
  expect((await post("notify", "owner@rig")).status).toBe(200);
  expect(readiness).toHaveBeenCalledTimes(1);
  const human = must(t.queue.list({ tag: "health-human" })[0]);
  expect(t.queue.listTransitions(human.qitemId)[0]).toMatchObject({ actorSession: "owner@rig", identityProvenance: "transport:v1" });
});

it("keeps unresolved checkpoint evidence indeterminate and never admits a diagnostic row", async () => {
  for (const field of ["census", "authority", "outcome"]) {
    const t = await checkpointSetup(); const cp = structuredClone(t.cp);
    const p = t.policy.read().policy;
    t.policy.apply({ ...p, diagnosis: { ...p.diagnosis, enabled: true, owner: "owner@rig" } }, "actor@rig");
    if (field === "census") cp.productCensusRef = "missing-census.md";
    if (field === "authority") cp.boundedAuthority.evidenceRef = "missing-authority.md";
    if (field === "outcome") must(cp.productOutcomes[0]).evidenceRef = "missing-outcome.md";
    t.source.submit(cp, "author@rig");
    expect(must(t.source.entries()[0]).checkpoint).toEqual(cp);
    expect(must(t.projection.list().records[0]).status).toBe("indeterminate");
    expect((await t.service.evaluate("actor@rig", true)).actions).toHaveLength(0);
    expect(t.service.list()).toHaveLength(0);
  }
});

it("embeds only canonical authority files with contained real paths", async () => {
  const t = await checkpointSetup(); const workspace = join(t.home, "workspace");
  mkdirSync(workspace, { recursive: true });
  const outside = join(t.home, "outside.yaml"); writeFileSync(outside, "outside-marker");
  const arbitrary = join(workspace, "other.yaml"); writeFileSync(arbitrary, "arbitrary-marker");
  const spec = join(workspace, "SPEC.md"); writeFileSync(spec, "# Project authority");
  symlinkSync(outside, join(workspace, "project.yaml"));
  const mission = join(workspace, "missions", "release-0.5.9"); mkdirSync(mission, { recursive: true });
  symlinkSync(outside, join(mission, "SPEC.md"));
  t.source.submit({ ...t.cp, authorityPaths: { project: [outside, arbitrary, spec], mission: [join(mission, "SPEC.md")], slice: [] } }, "author@rig");
  const record = must(t.projection.list().records[0]);
  const authority = healthAuthority(nodeHealthEvidenceFiles(NO_PROTECTED_PATHS), workspace, t.source, record);
  expect(authority.find((a) => a.path === spec)).toMatchObject({ state: "available", content: "# Project authority" });
  for (const path of [outside, arbitrary, join(workspace, "project.yaml"), join(mission, "SPEC.md")]) {
    expect(authority.find((a) => a.path === path)).toMatchObject({ state: "unavailable" });
  }
  expect(JSON.stringify(authority)).not.toContain("outside-marker");
  expect(JSON.stringify(authority)).not.toContain("arbitrary-marker");
});


it("rechecks evidence availability after submission and refuses empty, non-file and escaped evidence", async () => {
  const t = await checkpointSetup(); const p = t.policy.read().policy;
  t.policy.apply({ ...p, diagnosis: { ...p.diagnosis, enabled: true, owner: "owner@rig" } }, "actor@rig");
  t.source.submit(t.cp, "author@rig");
  expect(must(t.projection.list().records[0]).status).toBe("active");
  const evidence = t.cp.productCensusRef;
  for (const state of ["empty", "directory", "symlink", "missing"]) {
    rmSync(evidence, { force: true, recursive: true });
    if (state === "empty") writeFileSync(evidence, "");
    if (state === "directory") mkdirSync(evidence);
    if (state === "symlink") { const outside = join(t.home, "outside-evidence.md"); writeFileSync(outside, "Unapproved evidence"); symlinkSync(outside, evidence); }
    expect(must(t.projection.list().records[0]).status).toBe("indeterminate");
    expect((await t.service.evaluate("actor@rig", true)).actions).toHaveLength(0);
    expect(t.service.list()).toHaveLength(0);
  }
});


it("binds authority categories and slice IDs to the finding scope", async () => {
  const t = await checkpointSetup(); const workspace = join(t.home, "workspace");
  const write = (path: string, content: string) => { mkdirSync(join(path, ".."), { recursive: true }); writeFileSync(path, content); return path; };
  const project = write(join(workspace, "SPEC.md"), "# Current project");
  const mission = write(join(workspace, "missions/current/SPEC.md"), "# Current mission");
  const missionYaml = write(join(workspace, "missions/current/mission.yaml"), "metadata: {name: current}");
  const spec = write(join(workspace, "missions/current/slices/09-current/SPEC.md"), "---\nid: OPR.9\nmission: current\n---\n# Current slice");
  const yaml = write(join(workspace, "missions/current/slices/09-current/slice.yaml"), "schema: openrig.slice/v0alpha1");
  const otherMission = write(join(workspace, "missions/other/SPEC.md"), "# Unrelated mission marker");
  const sibling = write(join(workspace, "missions/current/slices/08-sibling/SPEC.md"), "---\nid: OPR.8\n---\n# Sibling marker");
  const missingId = write(join(workspace, "missions/current/slices/OPR.9/SPEC.md"), "# Directory name is not a declared ID marker");
  const malformed = write(join(workspace, "missions/current/slices/malformed/SPEC.md"), "---\nid: [broken\n---\n# Malformed marker");
  const cp = { ...t.cp, scope: { type: "slice" as const, projectId: "project", missionId: "current", sliceId: "OPR.9" },
    authorityPaths: { project: [project, mission], mission: [mission, otherMission, spec], slice: [spec, yaml, mission, otherMission, sibling, missingId, malformed] } };
  t.source.submit(cp, "author@rig");
  const finding = must(t.projection.list().records[0]);
  const results = healthAuthority(nodeHealthEvidenceFiles(NO_PROTECTED_PATHS), workspace, t.source, finding);
  expect(results.find((a) => a.path === otherMission)).toMatchObject({ state: "unavailable" });
  // Scope category stays observable when a path is submitted at two different levels.
  const entry = (level: string, path: string) => results.find((a) => (a as { level?: string }).level === level && a.path === path);
  for (const [level, path] of [["project", project], ["mission", mission], ["mission", missionYaml], ["slice", spec], ["slice", yaml]]) expect(entry(must(level), must(path))).toMatchObject({ state: "available" });
  for (const [level, path] of [["project", mission], ["mission", spec], ["mission", otherMission], ["slice", mission], ["slice", otherMission], ["slice", sibling], ["slice", missingId], ["slice", malformed]]) expect(entry(must(level), must(path))).toMatchObject({ state: "unavailable" });
  for (const marker of ["Unrelated mission marker", "Sibling marker", "declared ID marker", "Malformed marker"]) expect(JSON.stringify(results)).not.toContain(marker);
  write(spec, "---\nid: OPR.8\nmission: current\n---\n# Changed identity marker");
  const changed = healthAuthority(nodeHealthEvidenceFiles(NO_PROTECTED_PATHS), workspace, t.source, finding);
  expect(changed.find((a) => a.path === yaml)).toMatchObject({ state: "unavailable" });
  expect(JSON.stringify(changed)).not.toContain("Changed identity marker");
  const unscoped = healthAuthority(nodeHealthEvidenceFiles(NO_PROTECTED_PATHS), workspace, t.source, { ...finding, scope: { type: "rig", rigId: mintRigId("rig") } });
  expect(unscoped.filter((a) => (a as { level?: string }).level !== "project").every((a) => a.state === "unavailable")).toBe(true);
});
