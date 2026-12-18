import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { NO_PROTECTED_PATHS } from "../src/domain/files/path-safety.js";
import { nodeHealthCheckpointFiles, nodeHealthEvidenceFiles, nodeHealthPolicyFiles } from "../src/adapters/node-health-files.js";
import { SqliteCeremonyEvidence } from "../src/adapters/sqlite-ceremony-evidence.js";
import { delegatedPostureFixture } from "./helpers/delegated-posture.js";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { EventBus } from "../src/domain/event-bus.js";
import { composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { HealthPolicyStore } from "../src/domain/health/health-policy.js";
import { HealthCheckpointSource } from "../src/domain/health/health-checkpoints.js";
import { PassiveCeremonySource } from "../src/domain/health/health-passive-ceremony.js";
import { HealthProjectionService } from "../src/domain/health/health-detectors.js";
import { HealthDiagnosisService } from "../src/domain/health/health-diagnosis.js";
import { healthAuthority, readHealthArtifact } from "../src/domain/health/health-context.js";
import type { CeremonyProgressAssessment } from "../src/domain/health/health-projection.js";
import { qitemId as mintQitemId } from "../src/domain/qitem-id.js";
import { instantOf } from "../src/domain/time-values.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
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
async function setup(count = 30) {
  const home = mkdtempSync(join(tmpdir(), "passive-ceremony-"));
  cleanup.push(() => { rmSync(home, { recursive: true, force: true }); });
  const workspace = join(home, "workspace"); const slice = join(workspace, "missions", "mission", "slices", "work");
  mkdirSync(join(slice, "proof"), { recursive: true });
  writeFileSync(join(workspace, "project.yaml"), "kind: project\nmetadata: {id: project}\n");
  writeFileSync(join(workspace, "SPEC.md"), "# Product intent\nHuman judgment, durable work.");
  writeFileSync(join(workspace, "missions/mission/mission.yaml"), "kind: mission\ncomposition:\n  slices:\n    - {ref: slices/work/slice.yaml, order: 10, active: true}\nsdlc:\n  defaults:\n    components: [journey.probe, build.minimal-gap, qa.public-journey, integrate.one-outcome]\n");
  writeFileSync(join(workspace, "missions/mission/SPEC.md"), "# Mission\nOne meaningful product journey.");
  writeFileSync(join(slice, "SPEC.md"), "---\nid: slice-1\nmission: mission\n---\n# Build the product\nOne author-excluded whole-outcome evaluation.");
  writeFileSync(join(slice, "slice.yaml"), "kind: slice\ncomposition:\n  mission: ../../mission.yaml\n");
  const proof = join(slice, "proof", "outcome.md");
  writeFileSync(proof, "# Outcome proof\nThe public product journey works. Corrections belong to this same outcome.");
  const db = createDb(); migrate(db, ALL_MIGRATIONS); cleanup.push(() => db.close());
  const queue = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock, loadHumanRegistry: () => ({ ok: true, entities: [
    { entityId: "operator", class: "human", displayName: "Fixture operator", address: "operator@external", connectorBindings: [{ kind: "slack", connectorRef: "fixture", secretsRef: "fixture", role: "primary" }], prefs: { deliveryClass: "A" } },
  ] }) });
  let now = "2026-09-05T12:00:00.000Z";
  const clock = { now: () => instantOf(new Date(now)) };
  const policy = new HealthPolicyStore(() => ({ warningPercent: 95, criticalPercent: 99 }), nodeHealthPolicyFiles(home), clock);
  const tags = ["mission:mission", "slice:slice-1"];
  const row = await queue.create({ qitemId: mintQitemId("root"), sourceSession: "builder@rig", destinationSession: "owner@rig", body: "Build product", tags, nudge: false });
  db.prepare("UPDATE queue_items SET ts_created = ? WHERE qitem_id = ?").run(now, row.qitemId);
  db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id = ?").run(now, row.qitemId);
  for (let i = 1; i < count; i++) db.prepare("INSERT INTO queue_transitions(qitem_id,ts,state,actor_session) VALUES(?,?,?,?)").run(row.qitemId, new Date(Date.parse(now) + i * 1000).toISOString(), "in-progress", "builder@rig");
  now = new Date(Date.parse(now) + count * 1000).toISOString();
  const source = new PassiveCeremonySource(nodeHealthEvidenceFiles(NO_PROTECTED_PATHS), workspace, queue, policy, new SqliteCeremonyEvidence(db), clock);
  const projection = new HealthProjectionService(source, () => policy.read(), delegatedPostureFixture, clock);
  const checkpoints = new HealthCheckpointSource(nodeHealthCheckpointFiles(home), nodeHealthEvidenceFiles(NO_PROTECTED_PATHS), home, queue, policy, clock, workspace);
  let ready = false;
  const readiness = vi.fn(() => Promise.resolve({ ready, reason: "isolated fixture readiness" }));
  const service = new HealthDiagnosisService({ queue, projection, policy, clock, humanReadiness: readiness,
    authority: (r) => healthAuthority(nodeHealthEvidenceFiles(NO_PROTECTED_PATHS), workspace, checkpoints, r), resolveEvidence: (path) => readHealthArtifact(nodeHealthEvidenceFiles(NO_PROTECTED_PATHS), workspace, path) });
  const send = vi.fn(() => Promise.resolve({ ok: true, verified: true })); queue.attachTransport({ send });
  const p = policy.read().policy;
  policy.apply({ ...p, diagnosis: { ...p.diagnosis, enabled: true, owner: "owner@rig", cooldownSeconds: 60 } }, "operator@rig");
  const assessment = (conclusion: CeremonyProgressAssessment["conclusion"] = "established"): CeremonyProgressAssessment => ({ basis: must(must(projection.list().records[0]).ceremony).basis,
    conclusion, outcomes: conclusion === "established" ? [{ id: "one-public-outcome", observedAt: "2026-09-05T12:00:20.000Z", evidenceRefs: [proof] }] : [],
    boundedAuthority: conclusion === "indeterminate" ? null : false, boundary: "One whole-outcome evaluation; all correction candidates belong to it", evidenceRefs: [proof, join(slice, "SPEC.md")], missingFacts: conclusion === "indeterminate" ? ["No complete product-outcome census for the exact interval"] : [] });
  const dispose = (id: string, progress: CeremonyProgressAssessment, actor = "owner@rig") => service.dispose(mintQitemId(id), actor, { verdict: progress.conclusion === "indeterminate" ? "insufficient evidence" : progress.conclusion === "false-positive" ? "false positive" : "established pathology",
    causalStart: null, steering: "Follow the authored outcome boundary", uncertainty: "Check beyond this packet", evidenceRefs: [proof], progress }, "transport:v1");
  return { home, workspace, slice, proof, db, queue, source, projection, service, send, policy, assessment, dispose, readiness, setReady: (value: boolean) => { ready = value; }, time: (at: string) => { now = at; } };
}

it("only lists regular Markdown proof entries as ceremony evidence", async () => {
  const t = await setup(); const directory = join(t.slice, "proof");
  writeFileSync(join(directory, "notes.txt"), "not proof");
  mkdirSync(join(directory, "folder.md"));
  symlinkSync(t.proof, join(directory, "alias.md"));
  const paths = must(must(t.source.read()[0]).ceremony).context.filter((entry) => entry.role === "proof artifact to inspect, not accepted-outcome count").map((entry) => entry.path);
  expect(paths).toHaveLength(1);
  expect(paths[0]).toMatch(/outcome\.md$/);
});

it("automatically admits suspicion without a checkpoint or denominator; owner judgment confirms the same canonical episode", async () => {
  const t = await setup();
  const before = t.db.prepare("SELECT total_changes() AS n").get(); const bytes = readFileSync(t.proof);
  const first = must(t.projection.list().records[0]);
  expect(first).toMatchObject({ status: "indeterminate", severity: "info", ceremony: { stage: "needs-diagnosis" } });
  expect(Array.isArray(first.ceremony?.transitionIds)).toBe(true);
  expect(first.explanation).toContain("no ratio is computed"); expect(first.explanation).not.toContain("30.0:1");
  expect(must(first.ceremony).context.some((r) => r.path.endsWith("mission.yaml") && r.state === "available")).toBe(true);
  expect(t.db.prepare("SELECT total_changes() AS n").get()).toEqual(before);
  await Promise.all([t.service.evaluate("system:health", true), t.service.evaluate("system:health", true)]);
  const occurrence = must(t.service.list()[0]);
  expect(t.service.list()).toHaveLength(1); expect(t.send).toHaveBeenCalledTimes(1);
  expect(occurrence.packet.instructions).toContain("not the whole story");
  expect(occurrence.packet.instructions).toContain("No separate checkpoint");
  expect(occurrence.authority).toContainEqual(expect.objectContaining({ level: "slice", state: "available" }));
  t.dispose(occurrence.row.qitemId, t.assessment());
  const confirmed = must(t.projection.get(first.id));
  expect(confirmed).toMatchObject({ status: "active", severity: "warning", ceremony: { stage: "confirmed", assessment: { actor: "owner@rig", identityProvenance: "transport:v1" } } });
  expect(confirmed.explanation).toContain("30.0:1");
  expect(t.service.show(occurrence.row.qitemId).finding).toEqual(confirmed);
  expect(must(t.service.list()[0]).finding).toEqual(confirmed);
  for (let i = 0; i < 5; i++) await t.service.evaluate("system:health", true);
  expect(t.service.list()).toHaveLength(1); expect(t.send).toHaveBeenCalledTimes(1);
  expect(readFileSync(t.proof)).toEqual(bytes); expect(must(t.queue.getById(mintQitemId("root"))).state).toBe("pending");
});

it("keeps proportionate/high-consequence assessment quiet and unknown progress honestly indeterminate", async () => {
  const t = await setup(); const id = must((await t.service.evaluate("system:health", true)).actions[0]).qitemId;
  t.dispose(id, t.assessment("indeterminate"));
  expect(t.projection.list().records[0]).toMatchObject({ status: "indeterminate", ceremony: { stage: "indeterminate" } });
  expect(must(t.projection.list().records[0]).explanation).not.toContain("30.0:1");
  t.dispose(id, { ...t.assessment(), boundedAuthority: true, boundary: "One consequence-bound operation with a bounded effect and explicit stop conditions" });
  expect(t.projection.list().records).toEqual([]);
  expect(t.projection.list({ status: "cleared" }).records[0]?.ceremony?.stage).toBe("cleared");
  await t.service.evaluate("system:health", true); expect(t.send).toHaveBeenCalledTimes(1);
});

it("small activity never mints a diagnosis; false positive does not invent a denominator", async () => {
  const small = await setup(12); expect(small.projection.list().records).toEqual([]);
  expect((await small.service.evaluate("system:health", true)).actions).toEqual([]);
  const t = await setup(); const id = must((await t.service.evaluate("system:health", true)).actions[0]).qitemId;
  t.dispose(id, t.assessment("false-positive"));
  const clear = must(t.projection.list({ status: "cleared" }).records[0]);
  expect(clear.ceremony?.stage).toBe("cleared"); expect(clear.explanation).toContain("no ratio is computed");
});

it("rejects stale basis, wrong custody, missing refs, duplicate outcomes and invented timestamps", async () => {
  const t = await setup(); const id = must((await t.service.evaluate("system:health", true)).actions[0]).qitemId;
  const a = t.assessment();
  expect(() => t.dispose(id, a, "peer@rig")).toThrow("owner_required");
  expect(() => t.dispose(id, { ...a, evidenceRefs: ["missing.md"] })).toThrow("evidence_unavailable");
  expect(() => t.dispose(id, { ...a, outcomes: [...a.outcomes, ...a.outcomes] })).toThrow("unique");
  expect(() => t.dispose(id, { ...a, outcomes: [{ ...must(a.outcomes[0]), observedAt: "2026-01-01T00:00:00Z" }] })).toThrow("inside");
  writeFileSync(t.proof, "Changed accepted outcome evidence");
  expect(() => t.dispose(id, a)).toThrow("basis_changed");
  t.dispose(id, t.assessment());
  writeFileSync(t.proof, "Evidence changed again");
  expect(t.projection.list().records[0]?.ceremony?.stage).toBe("indeterminate");
  expect(must(t.projection.list().records[0]).explanation).not.toContain("30.0:1");
});

it("retains uncertainty and the episode boundary when a false-positive assessment names missing facts", async () => {
  const t = await setup(); const p = t.policy.read().policy;
  t.policy.apply({ ...p, human: { address: "operator@external", conditions: ["confirmed ceremony"] } }, "operator@rig");
  t.setReady(true);
  const first = must(t.projection.list().records[0]);
  const id = must((await t.service.evaluate("system:health", true)).actions[0]).qitemId;
  const missingFacts = ["A complete product-outcome census for the observed interval"];
  t.dispose(id, { ...t.assessment("false-positive"), missingFacts });
  expect(t.projection.get(first.id)).toMatchObject({ status: "indeterminate", ceremony: { stage: "indeterminate", assessment: { result: { missingFacts } } } });
  expect(t.service.show(id).receipts.filter((r) => r.action === "disposition").at(-1)?.episodeCleared).toBe(false);
  await expect(t.service.notify(id, "owner@rig")).rejects.toThrow("confirmed_active");
  expect(t.readiness).not.toHaveBeenCalled();

  for (let i = 0; i < 20; i++) t.db.prepare("INSERT INTO queue_transitions(qitem_id,ts,state,actor_session) VALUES(?,?,?,?)").run("root", `2026-09-05T12:02:${String(i).padStart(2, "0")}.000Z`, "pending", "builder@rig");
  t.time("2026-09-05T12:02:30.000Z");
  expect(t.projection.list().records).toHaveLength(1);
  expect(t.projection.list().records[0]).toMatchObject({ id: first.id, status: "indeterminate" });
  expect(t.projection.get(first.id)?.ceremony?.transitionIds).toHaveLength(50);
  await t.service.evaluate("system:health", true);
  expect(t.service.list()).toHaveLength(1); expect(t.send).toHaveBeenCalledTimes(1);
  expect(t.queue.list({ tag: "health-human" })).toHaveLength(0);

  t.dispose(id, t.assessment("false-positive"));
  expect(t.projection.get(first.id)).toMatchObject({ status: "cleared", ceremony: { stage: "cleared" } });
});

it("neither recursive diagnosis traffic nor prose closures become product progress; old source cannot wake", async () => {
  const t = await setup(); await t.service.evaluate("system:health", true);
  const id = must(t.service.list()[0]).row.qitemId;
  for (let i = 0; i < 25; i++) t.queue.update({ qitemId: id, actorSession: "owner@rig", transitionNote: "progress claimed, product shipped" });
  expect(t.projection.list().records).toHaveLength(1);
  expect(must(must(t.projection.list().records[0]).ceremony).transitionIds).toHaveLength(30);
  t.time("2026-09-05T13:00:00Z");
  expect(must(t.projection.list().records[0]).freshness.state).toBe("stale");
  expect((await t.service.evaluate("system:health", true)).actions.every((a) => a.action !== "create" && a.action !== "represent")).toBe(true);
});


it("a later qualifying interval after a cleared assessment gets a new episode; repeated reads keep both identities", async () => {
  const t = await setup(); const id = must((await t.service.evaluate("system:health", true)).actions[0]).qitemId;
  const first = must(t.projection.list().records[0]);
  t.dispose(id, t.assessment("false-positive"));
  for (let i = 0; i < 20; i++) t.db.prepare("INSERT INTO queue_transitions(qitem_id,ts,state,actor_session) VALUES(?,?,?,?)").run("root", `2026-09-05T12:02:${String(i).padStart(2, "0")}.000Z`, "pending", "builder@rig");
  t.time("2026-09-05T12:02:30.000Z");
  const next = must(t.projection.list().records[0]);
  expect(next.id).not.toBe(first.id); expect(next.ceremony?.transitionIds).toHaveLength(20);
  expect(t.projection.get(first.id)?.status).toBe("cleared");
  expect(t.projection.get(next.id)).toEqual(next);
  await t.service.evaluate("system:health", true); await t.service.evaluate("system:health", true);
  expect(t.service.list()).toHaveLength(2); expect(t.send).toHaveBeenCalledTimes(2);
});

const ZONES = ["UTC", "Europe/Berlin"] as const;
function underZones<T>(read: () => T): Record<(typeof ZONES)[number], T> {
  const saved = process.env["TZ"];
  try {
    const out = {} as Record<(typeof ZONES)[number], T>;
    for (const zone of ZONES) { process.env["TZ"] = zone; out[zone] = read(); }
    return out;
  } finally { if (saved === undefined) delete process.env["TZ"]; else process.env["TZ"] = saved; }
}

it("workspaces-pocg.9.10 F1: a first transition stored in SQLite's UTC spelling starts the episode at one canonical moment in every zone", async () => {
  const t = await setup();
  t.db.prepare("UPDATE queue_transitions SET ts = ? WHERE transition_id = (SELECT MIN(transition_id) FROM queue_transitions WHERE qitem_id = 'root')").run("2026-09-05 12:00:00");
  // A window that opens between 10:00Z and 12:00Z: the unzoned text reads as 12:00Z under UTC and 10:00Z under Berlin.
  t.time(new Date(Date.parse("2026-09-05T11:00:40.000Z") + t.policy.read().policy.observationWindowSeconds * 1000).toISOString());
  const seen = underZones(() => { const r = must(t.source.read()[0]); return { at: r.episodeStartedAt, facts: r.kind === "coordination-lineage" ? (r.ceremony?.missingFacts ?? []) : [] }; });
  expect(seen.UTC.at).toBe("2026-09-05T12:00:00.000Z");
  expect(seen["Europe/Berlin"]).toEqual(seen.UTC);
  expect(seen.UTC.facts).not.toContain("lineage begins before retained observation window; full interval unavailable");
});

it("workspaces-pocg.9.10 F1: a resumed episode whose first transition is stored in SQLite's UTC spelling starts at one canonical moment in every zone", async () => {
  const t = await setup(); const id = must((await t.service.evaluate("system:health", true)).actions[0]).qitemId;
  t.dispose(id, t.assessment("false-positive"));
  for (let i = 0; i < 20; i++) t.db.prepare("INSERT INTO queue_transitions(qitem_id,ts,state,actor_session) VALUES(?,?,?,?)").run("root", i === 0 ? "2026-09-05 12:02:00" : `2026-09-05T12:02:${String(i).padStart(2, "0")}.000Z`, "pending", "builder@rig");
  t.time("2026-09-05T12:02:30.000Z");
  const resumed = () => must(t.source.read().find((r) => r.episodeKey?.includes(":"))).episodeStartedAt;
  const seen = underZones(resumed);
  expect(seen.UTC).toBe("2026-09-05T12:02:00.000Z");
  expect(seen["Europe/Berlin"]).toBe(seen.UTC);
});

it("workspaces-pocg.9.10 F1: a first transition whose stored text is no time makes the episode start unavailable, never raw text", async () => {
  const t = await setup();
  t.db.prepare("UPDATE queue_transitions SET ts = ? WHERE transition_id = (SELECT MIN(transition_id) FROM queue_transitions WHERE qitem_id = 'root')").run("not-a-time");
  expect(() => t.source.read()).toThrow("health_passive_episode_start_unavailable");
});

it("workspaces-pocg.9.10 F1: a resumed segment whose first transition is in the window with a stored text that is no Instant makes the episode start unavailable in every zone", async () => {
  const t = await setup(); const id = must((await t.service.evaluate("system:health", true)).actions[0]).qitemId;
  t.dispose(id, t.assessment("false-positive"));
  const windowStartMs = Date.parse("2026-09-05T12:00:30.000Z");
  const windowEnd = instantOf(new Date(windowStartMs + t.policy.read().policy.observationWindowSeconds * 1000));
  t.time(windowEnd);
  // No zone designator: the lexical window query lists it, and the port's Instant is null for it (it reads in the host's zone, so the text must never be used).
  const noZone = "2026-09-05T12:00:31.000";
  for (let i = 0; i < 20; i++) t.db.prepare("INSERT INTO queue_transitions(qitem_id,ts,state,actor_session) VALUES(?,?,?,?)").run("root", i === 0 ? noZone : new Date(windowStartMs + 2_000 + (i - 1) * 1_000).toISOString(), "pending", "builder@rig");
  const listed = t.queue.transitionLog.listForQitemWindow(mintQitemId("root"), instantOf(new Date(windowStartMs)), windowEnd, 100);
  expect(listed.some((row) => row.tsText === noZone && row.ts === null), "positive control: the window lists the row with a null Instant").toBe(true);
  const seen = underZones(() => { try { return t.source.read().length; } catch (error) { return error instanceof Error ? error.message : String(error); } });
  expect(seen.UTC).toBe("health_passive_episode_start_unavailable");
  expect(seen["Europe/Berlin"]).toBe(seen.UTC);
});

const LAST_TRANSITION = "(SELECT MAX(transition_id) FROM queue_transitions WHERE qitem_id = 'root')";
const latestOf = (t: Awaited<ReturnType<typeof setup>>) => must(t.source.read()[0]).lastObservedAt;

it("workspaces-b7px R3: a latest transition stored in SQLite's UTC spelling is the observation's last moment, as canonical ISO, in every zone", async () => {
  const t = await setup();
  // The other 29 transitions are 12:00:00..12:00:28 ISO; this one is 12:00:29 and the only unzoned text. Sorted as strings its space sorts before every 'T', so it would lose.
  t.db.prepare(`UPDATE queue_transitions SET ts = ? WHERE transition_id = ${LAST_TRANSITION}`).run("2026-09-05 12:00:29");
  const seen = underZones(() => latestOf(t));
  expect(seen.UTC).toBe("2026-09-05T12:00:29.000Z");
  expect(seen["Europe/Berlin"]).toBe(seen.UTC);
});

it("workspaces-b7px R4: the last moment is the true maximum across transitions and workflow receipts, whichever spelling each is stored in", async () => {
  const t = await setup();
  t.db.prepare("INSERT INTO workflow_instances(instance_id,workflow_name,workflow_version,created_by_session,created_at) VALUES('run','journey','1','owner@rig','2026-09-05T12:00:00Z')").run();
  t.db.prepare("INSERT INTO workflow_step_trails(trail_id,instance_id,step_id,step_role,closed_at,closure_reason,actor_session,prior_qitem_id) VALUES('trail','run','accept','evaluator','2026-09-05T12:00:25.000Z','done','owner@rig','root')").run();
  t.db.prepare(`UPDATE queue_transitions SET ts = ? WHERE transition_id = ${LAST_TRANSITION}`).run("2026-09-05 12:00:29");
  const seen = underZones(() => latestOf(t));
  expect(seen.UTC, "the transition at 12:00:29 is later than the receipt at 12:00:25").toBe("2026-09-05T12:00:29.000Z");
  expect(seen["Europe/Berlin"]).toBe(seen.UTC);
  t.db.prepare("UPDATE workflow_step_trails SET closed_at = ? WHERE trail_id = 'trail'").run("2026-09-05T12:00:29.500Z");
  const later = underZones(() => latestOf(t));
  expect(later.UTC, "control: a receipt later than every transition still wins").toBe("2026-09-05T12:00:29.500Z");
  expect(later["Europe/Berlin"]).toBe(later.UTC);
});

it("workspaces-b7px R2: a transition whose stored text is no moment is not the last moment, and its raw text is never emitted", async () => {
  const t = await setup();
  t.db.prepare(`UPDATE queue_transitions SET ts = ? WHERE transition_id = ${LAST_TRANSITION}`).run("2026-09-05T12:00:29.000");  // no zone designator: the port's Instant is null
  const seen = underZones(() => {
    const r = must(t.source.read()[0]);
    return { last: r.lastObservedAt, observed: r.source.evidence.map((e) => e.observedAt) };
  });
  expect(seen.UTC.last, "the latest valid moment, 12:00:28").toBe("2026-09-05T12:00:28.000Z");
  expect(seen.UTC.observed.filter((o) => o === null), "the unreadable transition's evidence time is unavailable").toHaveLength(1);
  expect(seen.UTC.observed).not.toContain("2026-09-05T12:00:29.000");
  expect(seen["Europe/Berlin"]).toEqual(seen.UTC);
});

it("workspaces-b7px R7: when no time of the episode's window is a moment, the last observation is unavailable in every zone, never raw text", async () => {
  const t = await setup();
  // The window opens just after the first transition, so the episode start is still known; every transition inside it carries unzoned text (listed lexically, null Instant).
  t.time(new Date(Date.parse("2026-09-05T12:00:00.500Z") + t.policy.read().policy.observationWindowSeconds * 1000).toISOString());
  t.db.prepare("UPDATE queue_transitions SET ts = '2026-09-05T12:00:' || substr('0' || (transition_id - (SELECT MIN(transition_id) FROM queue_transitions WHERE qitem_id = 'root')), -2) WHERE qitem_id = 'root' AND transition_id > (SELECT MIN(transition_id) FROM queue_transitions WHERE qitem_id = 'root')").run();
  const seen = underZones(() => { try { return t.source.read().length; } catch (error) { return error instanceof Error ? error.message : String(error); } });
  expect(seen.UTC).toBe("health_passive_last_observation_unavailable");
  expect(seen["Europe/Berlin"]).toBe(seen.UTC);
});

it("3gvk/laqq: an equal-endpoint receipt in ISO-Z without milliseconds is kept, and the latest moment is its time", async () => {
  const t = await setup();
  t.db.prepare("INSERT INTO workflow_instances(instance_id,workflow_name,workflow_version,created_by_session,created_at) VALUES('run','journey','1','owner@rig','2026-09-05T12:00:00.000Z')").run();
  t.db.prepare("INSERT INTO workflow_step_trails(trail_id,instance_id,step_id,step_role,closed_at,closure_reason,actor_session,prior_qitem_id) VALUES('trail','run','accept','evaluator','2026-09-05T12:00:30Z','done','owner@rig','root')").run();
  expect(must(must(t.source.read()[0]).ceremony).workflowReceipts.map(r => r.trailId)).toContain("trail");
  expect(latestOf(t)).toBe("2026-09-05T12:00:30.000Z");
});

it("workspaces-b7px R8: a workflow receipt whose stored time is no moment is never the last moment, in every zone", async () => {
  const t = await setup();
  t.db.prepare("INSERT INTO workflow_instances(instance_id,workflow_name,workflow_version,created_by_session,created_at) VALUES('run','journey','1','owner@rig','2026-09-05T12:00:00Z')").run();
  // No zone designator: it passes the receipt query's lexical bounds, and as text it would sort after 12:00:29.000Z.
  t.db.prepare("INSERT INTO workflow_step_trails(trail_id,instance_id,step_id,step_role,closed_at,closure_reason,actor_session,prior_qitem_id) VALUES('trail','run','accept','evaluator','2026-09-05T12:00:29.900','done','owner@rig','root')").run();
  const listed = must(must(t.source.read()[0]).ceremony).workflowReceipts;
  expect(listed.map((r) => r.at), "positive control: the receipt is in the observation").toEqual(["2026-09-05T12:00:29.900"]);
  const seen = underZones(() => latestOf(t));
  expect(seen.UTC).toBe("2026-09-05T12:00:29.000Z");
  expect(seen["Europe/Berlin"]).toBe(seen.UTC);
});

it("workspaces-b7px R1: every queue-transition evidence item observedAt is canonical ISO for rows stored in either spelling, in every zone", async () => {
  const t = await setup();
  t.db.prepare(`UPDATE queue_transitions SET ts = ? WHERE transition_id = ${LAST_TRANSITION}`).run("2026-09-05 12:00:29");
  const seen = underZones(() => must(t.source.read()[0]).source.evidence.map((e) => e.observedAt));
  expect(seen.UTC).toContain("2026-09-05T12:00:29.000Z");
  expect(seen.UTC.every((o) => typeof o === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(o))).toBe(true);
  expect(seen["Europe/Berlin"]).toEqual(seen.UTC);
});

it("workspaces-b7px R6: the projected interval never ends before it starts, and both ends read the same in every zone, when the episode's last transition is in SQLite's UTC spelling", async () => {
  const t = await setup();
  t.db.prepare(`UPDATE queue_transitions SET ts = ? WHERE transition_id = ${LAST_TRANSITION}`).run("2026-09-05 12:00:29");
  const seen = underZones(() => { const r = must(t.projection.list().records[0]); return { startedAt: r.startedAt, lastObservedAt: r.lastObservedAt }; });
  expect(seen.UTC).toEqual({ startedAt: "2026-09-05T12:00:00.000Z", lastObservedAt: "2026-09-05T12:00:29.000Z" });
  expect(seen["Europe/Berlin"]).toEqual(seen.UTC);
});

it("workspaces-b7px R5: the source freshness is measured from the same moment the observation reports as its last", async () => {
  const t = await setup();
  t.db.prepare(`UPDATE queue_transitions SET ts = ? WHERE transition_id = ${LAST_TRANSITION}`).run("2026-09-05 12:00:29");
  const seen = underZones(() => { const r = must(t.source.read()[0]); return { last: r.lastObservedAt, newest: r.source.freshness.newestSourceAt }; });
  expect(seen.UTC).toEqual({ last: "2026-09-05T12:00:29.000Z", newest: "2026-09-05T12:00:29.000Z" });
  expect(seen["Europe/Berlin"]).toEqual(seen.UTC);
});

it("confirmed policy sends one human request; suspicion, uncertainty, unavailable readiness and repeated evaluations cannot post", async () => {
  const t = await setup(); const p = t.policy.read().policy;
  t.policy.apply({ ...p, human: { address: "operator@external", conditions: ["confirmed ceremony"] } }, "operator@rig");
  await t.service.evaluate("system:health", true);
  const id = must(t.service.list()[0]).row.qitemId;
  await expect(t.service.notify(id, "owner@rig")).rejects.toThrow("confirmed_active");
  expect(t.readiness).not.toHaveBeenCalled(); expect(t.queue.list({ tag: "health-human" })).toHaveLength(0);
  t.dispose(id, t.assessment("indeterminate"));
  await t.service.evaluate("system:health", true); expect(t.readiness).not.toHaveBeenCalled();
  t.dispose(id, t.assessment());
  const preview = await t.service.evaluate("system:health", false);
  expect(preview.actions.some((a) => a.action === "notify")).toBe(true); expect(t.readiness).not.toHaveBeenCalled();
  await t.service.evaluate("system:health", true);
  expect(t.service.show(id).notificationReadiness?.ready).toBe(false);
  expect(t.queue.list({ tag: "health-human" })).toHaveLength(0);
  const failedCount = t.queue.listTransitions(id).length;
  await t.service.evaluate("system:health", true); expect(t.queue.listTransitions(id)).toHaveLength(failedCount);
  t.setReady(true);
  await Promise.all([t.service.evaluate("system:health", true), t.service.evaluate("system:health", true)]);
  const humans = t.queue.list({ tag: "health-human" }); expect(humans).toHaveLength(1);
  expect(t.service.show(id).humanDelivery?.outcome).not.toBe("posted");
  const checks = t.readiness.mock.calls.length;
  await t.service.evaluate("system:health", true); expect(t.readiness).toHaveBeenCalledTimes(checks);
  const [human] = humans;
  if (human === undefined) throw new Error("missing human queue item");
  const notification = requireNotification(t.queue.transitionLog.latestOwnerNotificationForQitem(human.qitemId));
  const key = `${human.qitemId}:${String(notification.transitionId)}`;
  t.queue.update({ qitemId: human.qitemId, actorSession: "connector@fixture", transitionNote: `slack-owner-notification-transport-failed notification_key=${key} error=fixture-offline` });
  expect(t.service.show(id).humanDelivery?.outcome).toBe("transport-failed");
  expect(must(must(t.projection.list().records[0]).ceremony).transitionIds).toHaveLength(30);
});


it("keeps distinct same-time family identities and refuses a changed transition basis", async () => {
  const t = await setup();
  const first = must(t.projection.list().records[0]);
  const id = must((await t.service.evaluate("system:health", true)).actions[0]).qitemId;
  const assessment = t.assessment();
  t.db.prepare("UPDATE queue_transitions SET actor_session = 'corrected@rig' WHERE transition_id = ?").run(must(first.ceremony).transitionIds[0]);
  expect(() => t.dispose(id, assessment)).toThrow("basis_changed");
  t.db.prepare("INSERT INTO queue_items(qitem_id,ts_created,ts_updated,source_session,destination_session,state,tags,body) VALUES('independent','2026-09-05T12:00:00.000Z','2026-09-05T12:00:00.000Z','a@rig','b@rig','pending',?, 'same scope, distinct outcome')").run(JSON.stringify(["mission:mission", "slice:slice-1"]));
  for (let i = 0; i < 20; i++) t.db.prepare("INSERT INTO queue_transitions(qitem_id,ts,state,actor_session) VALUES('independent',?,'pending','a@rig')").run(`2026-09-05T12:00:${String(i).padStart(2, "0")}.000Z`);
  const records = t.projection.list().records;
  expect(records).toHaveLength(2); expect(new Set(records.map((r) => r.id)).size).toBe(2);
  expect(records.every((r) => r.startedAt === first.startedAt)).toBe(true);
});

it("cannot turn a clipped interval into a complete census or confirmation", async () => {
  const t = await setup();
  t.db.prepare("UPDATE queue_transitions SET ts = '2026-09-01T00:00:00.000Z' WHERE transition_id = 1").run();
  const record = must(t.projection.list().records[0]);
  expect(record.status).toBe("indeterminate"); expect(record.ceremony?.stage).toBe("indeterminate");
  expect(record.explanation).toContain("before retained observation window");
  expect((await t.service.evaluate("system:health", true)).actions).toEqual([]);
});


it("includes the typed workflow acceptance join after the queue closure without treating it as an outcome count", async () => {
  const t = await setup();
  t.db.prepare("INSERT INTO workflow_instances(instance_id,workflow_name,workflow_version,created_by_session,created_at) VALUES('run','journey','1','owner@rig','2026-09-05T12:00:00Z')").run();
  const acceptance = { acceptance: { candidate: "exact-candidate", verdict: "CLEAR", evidence_ref: t.proof } };
  t.db.prepare("INSERT INTO workflow_step_trails(trail_id,instance_id,step_id,step_role,closed_at,closure_reason,closure_evidence_json,actor_session,prior_qitem_id) VALUES('trail','run','accept','evaluator','2026-09-05T12:00:29.500Z','done',?,'owner@rig','root')").run(JSON.stringify(acceptance));
  const finding = must(t.projection.list().records[0]);
  expect(finding.ceremony?.workflowReceipts).toEqual([{ trailId: "trail", instanceId: "run", stepId: "accept", qitemId: "root", closureReason: "done", actor: "owner@rig", at: "2026-09-05T12:00:29.500Z", evidence: acceptance }]);
  expect(finding.ceremony?.stage).toBe("needs-diagnosis"); expect(finding.explanation).toContain("no ratio is computed");
  expect(finding.lastObservedAt).toBe("2026-09-05T12:00:29.500Z");
});

// Each family is one undelegated row with `n` in-window transitions, in the fixture's slice.
function addFamilies(t: Awaited<ReturnType<typeof setup>>, counts: number[], prefix = "family") {
  const item = t.db.prepare("INSERT INTO queue_items(qitem_id,ts_created,ts_updated,source_session,destination_session,state,tags,body) VALUES(?,?,?,'a@rig','b@rig','pending',?,'family')");
  const transition = t.db.prepare("INSERT INTO queue_transitions(qitem_id,ts,state,actor_session) VALUES(?,?,'pending','a@rig')");
  counts.forEach((n, i) => {
    const id = `${prefix}-${String(i).padStart(3, "0")}`;
    item.run(id, "2026-09-05T11:59:00.000Z", "2026-09-05T11:59:00.000Z", JSON.stringify(["mission:mission", "slice:slice-1"]));
    for (let k = 0; k < n; k++) transition.run(id, new Date(Date.parse("2026-09-05T11:59:00.000Z") + k * 1000).toISOString());
  });
}

it("past the family limit evaluates exactly the busiest families and reports the rest as omitted, not healthy", async () => {
  const t = await setup();
  // root has 30 transitions; 198 families have 22; three tie at 21. The limit keeps root,
  // the 198 and the lowest-ID tie, and omits the other two ties.
  addFamilies(t, [...Array<number>(198).fill(22), 21, 21, 21]);
  const read = vi.spyOn(t.queue.transitionLog, "listForQitemWindow");
  const lineages = t.projection.records().map((r) => must(r.ceremony).lineageId).sort();
  expect(lineages).toHaveLength(200);
  expect(lineages).toContain("root"); expect(lineages).toContain("family-198");
  expect(lineages).not.toContain("family-199"); expect(lineages).not.toContain("family-200");
  // Omitted families are never read, so nothing about them can be concluded.
  expect(new Set(read.mock.calls.map((c) => c[0]))).toEqual(new Set(lineages));
  expect(t.projection.list({ limit: 200 })).toMatchObject({ total: 200, coverage: [{ source: "passive-ceremony", unit: "handoff families",
    limit: 200, total: 202, evaluated: 200, omitted: 2, partial: true, order: "most queue transitions in the observation window, then lineage ID" }] });
  expect(t.projection.records().map((r) => must(r.ceremony).lineageId).sort()).toEqual(lineages);
});

it("at the family limit evaluates every family as before and reports complete coverage", async () => {
  const t = await setup();
  addFamilies(t, [...Array<number>(197).fill(22), 3, 2]);
  expect(t.projection.records().map((r) => must(r.ceremony).lineageId)).toHaveLength(198);
  expect(t.projection.list({ limit: 200 }).coverage).toEqual([expect.objectContaining({ total: 200, evaluated: 200, omitted: 0, partial: false })]);
});

it("the scheduled evaluation records partial coverage instead of failing past the family limit", async () => {
  const t = await setup();
  addFamilies(t, Array<number>(201).fill(1));
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  t.service.start();
  await vi.advanceTimersByTimeAsync(60000);
  await t.service.stop();
  expect(t.service.status().lastEvaluation).toMatchObject({ error: null,
    coverage: [{ source: "passive-ceremony", total: 202, evaluated: 200, omitted: 2, partial: true }] });
  expect(t.service.list()).toHaveLength(1);
});

it("the scheduled evaluation keeps its own coverage when another health read runs during delivery", async () => {
  const t = await setup();
  addFamilies(t, Array<number>(201).fill(1));
  // A health-list request served while the evaluation awaits delivery replaces the source's latest coverage.
  t.send.mockImplementation(() => { addFamilies(t, [1, 1, 1], "late"); t.projection.list(); return Promise.resolve({ ok: true, verified: true }); });
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  t.service.start();
  await vi.advanceTimersByTimeAsync(60000);
  await t.service.stop();
  expect(t.send).toHaveBeenCalledTimes(1);
  expect(t.projection.coverage()).toMatchObject([{ total: 205, omitted: 5 }]);
  expect(t.service.status().lastEvaluation).toMatchObject({ error: null, coverage: [{ total: 202, evaluated: 200, omitted: 2, partial: true }] });
});

it("a skipped evaluation reports no coverage, never coverage left by an earlier read", async () => {
  const t = await setup();
  const p = t.policy.read().policy;
  t.policy.apply({ ...p, diagnosis: { ...p.diagnosis, enabled: false } }, "operator@rig");
  t.projection.list();
  expect(t.projection.coverage()).toHaveLength(1);
  expect((await t.service.evaluate("system:health", true)).coverage).toBeNull();
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  t.service.start();
  await vi.advanceTimersByTimeAsync(60000);
  await t.service.stop();
  expect(t.service.status().lastEvaluation).toMatchObject({ error: null, coverage: null });
});


// #613: exercise the real bounded readers; a failed source is not an empty healthy read.
it.each([
  "queue_window_truncated", "lineage_cycle_or_limit", "family_member_limit",
  "transition_window_truncated", "workflow_receipts_truncated", "episode_history_truncated",
  "diagnosis_history_truncated", "scope_membership_limit", "proof_directory_limit",
  "lineage_parent_unavailable",
])("reports health_passive_%s as unavailable without stale census counts", async (reason) => {
  const t = await setup();
  expect(t.projection.list().records).toHaveLength(1);
  if (reason === "queue_window_truncated") addFamilies(t, Array<number>(2000).fill(1));
  if (reason === "lineage_cycle_or_limit") t.db.prepare("UPDATE queue_items SET handed_off_from = 'root' WHERE qitem_id = 'root'").run();
  if (reason === "lineage_parent_unavailable") t.db.prepare("UPDATE queue_items SET handed_off_from = 'missing' WHERE qitem_id = 'root'").run();
  if (reason === "family_member_limit") {
    addFamilies(t, Array<number>(1000).fill(1));
    t.db.prepare("UPDATE queue_items SET handed_off_from = 'root' WHERE qitem_id <> 'root'").run();
  }
  if (reason === "transition_window_truncated") {
    const insert = t.db.prepare("INSERT INTO queue_transitions(qitem_id,ts,state,actor_session) VALUES('root','2026-09-05T12:00:01.000Z','pending','a@rig')");
    t.db.transaction(() => { for (let i = 0; i < 10000; i++) insert.run(); })();
  }
  if (reason === "workflow_receipts_truncated") {
    t.db.prepare("INSERT INTO workflow_instances(instance_id,workflow_name,workflow_version,created_by_session,created_at) VALUES('run','journey','1','a@rig','2026-09-05T12:00:00Z')").run();
    const insert = t.db.prepare("INSERT INTO workflow_step_trails(trail_id,instance_id,step_id,step_role,closed_at,closure_reason,actor_session,prior_qitem_id) VALUES(?,'run','accept','evaluator','2026-09-05T12:00:29.500Z','done','a@rig','root')");
    for (let i = 0; i < 201; i++) insert.run(`trail-${String(i)}`);
  }
  if (reason === "episode_history_truncated" || reason === "diagnosis_history_truncated") {
    addFamilies(t, Array<number>(reason === "episode_history_truncated" ? 201 : 1).fill(0), "diagnosis");
    t.db.prepare("UPDATE queue_items SET tags = ? WHERE qitem_id LIKE 'diagnosis-%'").run(JSON.stringify(["health-lineage:root", "health-diagnosis"]));
    if (reason === "diagnosis_history_truncated") {
      const insert = t.db.prepare("INSERT INTO queue_transitions(qitem_id,ts,state,actor_session) VALUES('diagnosis-000','2026-09-05T12:00:01.000Z','pending','a@rig')");
      for (let i = 0; i < 1001; i++) insert.run();
    }
  }
  if (reason === "scope_membership_limit") {
    const slices = Array.from({ length: 201 }, (_, i) => {
      const ref = `slices/work/member-${String(i)}.yaml`;
      writeFileSync(join(t.workspace, "missions/mission", ref), "kind: slice\n");
      return { ref, order: i };
    });
    writeFileSync(join(t.workspace, "missions/mission/mission.yaml"), JSON.stringify({ kind: "mission", composition: { slices } }));
  }
  if (reason === "proof_directory_limit") for (let i = 0; i < 100; i++) writeFileSync(join(t.slice, "proof", `extra-${String(i)}.md`), "proof");
  // Direct source access still retains the genuine error. Projection alone isolates it.
  expect(() => t.source.read()).toThrow(`health_passive_${reason}`);
  const result = t.projection.list();
  expect(result.records).toEqual([]);
  expect(typeof result.coverage?.[0]?.evaluatedAt).toBe("string");
  expect(result.coverage).toEqual([{ source: "passive-ceremony", status: "unavailable", partial: true,
    evaluatedAt: result.coverage?.[0]?.evaluatedAt, reason: `health_passive_${reason}` }]);
});

it("does not read disabled ceremony sources or retain their earlier coverage", async () => {
  const t = await setup();
  t.projection.list();
  expect(t.projection.coverage()).toHaveLength(1);
  const read = vi.spyOn(t.source, "read");
  const p = t.policy.read().policy;
  t.policy.apply({ ...p, disabledDetectors: ["process.ceremony-amplification"] }, "operator@rig");
  expect(t.projection.list()).toMatchObject({ records: [] });
  expect(read).not.toHaveBeenCalled();
  expect(t.projection.coverage()).toEqual([]);
  t.policy.apply(p, "operator@rig");
  expect(t.projection.list().records).toHaveLength(1);
  expect(read).toHaveBeenCalledTimes(1);
});


it.each(["health_checkpoint_source_limit", "health_checkpoint_too_large"])("#613 additional: isolates %s", async (reason) => {
  const t = await setup();
  const dir = join(t.home, "health/checkpoints");
  mkdirSync(dir, { recursive: true });
  if (reason === "health_checkpoint_source_limit") {
    for (let i = 0; i < 201; i++) writeFileSync(join(dir, `${i.toString(16).padStart(64, "0")}.json`), "{}");
  } else writeFileSync(join(dir, `${"0".repeat(64)}.json`), "x".repeat(1048577));
  const source = new HealthCheckpointSource(nodeHealthCheckpointFiles(t.home), nodeHealthEvidenceFiles(NO_PROTECTED_PATHS), t.home, t.queue, t.policy, systemClock);
  expect(() => source.read()).toThrow(reason);
  const checkpointCoverage = new HealthProjectionService(source, undefined, undefined, systemClock).list().coverage;
  expect(typeof checkpointCoverage?.[0]?.evaluatedAt).toBe("string");
  expect(checkpointCoverage).toEqual([{ source: "health-checkpoints",
    evaluatedAt: checkpointCoverage?.[0]?.evaluatedAt, status: "unavailable", partial: true, reason }]);
});
it("#613 additional: retains the distinct over-depth lineage refusal as unavailable", async () => {
  const t = await setup();
  addFamilies(t, Array<number>(1000).fill(0), "ancestor");
  const link = t.db.prepare("UPDATE queue_items SET handed_off_from = ? WHERE qitem_id = ?");
  link.run("ancestor-000", "root");
  for (let i = 0; i < 999; i++) link.run(`ancestor-${String(i+1).padStart(3, "0")}`, `ancestor-${String(i).padStart(3, "0")}`);
  expect(() => t.source.read()).toThrow("health_passive_lineage_cycle_or_limit");
  expect(t.projection.list().coverage?.[0]).toMatchObject({ status: "unavailable", reason: "health_passive_lineage_cycle_or_limit" });
});
it("#613 additional: disabled real checkpoint source never opens malformed files", async () => {
  const t = await setup();
  const dir = join(t.home, "health/checkpoints");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${"0".repeat(64)}.json`), "malformed");
  const p = t.policy.read().policy;
  t.policy.apply({ ...p, disabledDetectors: ["process.ceremony-amplification"] }, "operator@rig");
  const source = new HealthCheckpointSource(nodeHealthCheckpointFiles(t.home), nodeHealthEvidenceFiles(NO_PROTECTED_PATHS), t.home, t.queue, t.policy, systemClock);
  const read = vi.spyOn(source, "read");
  expect(new HealthProjectionService(source, () => t.policy.read(), undefined, systemClock).list().records).toEqual([]);
  expect(read).not.toHaveBeenCalled();
});

// OF-117: the passive source reads the lineage members' tags and the workflow receipts' closure evidence straight from the
// saved rows. A damaged column is a NAMED refusal (UnreadableRowError: table, row, column) that the projection reports as the
// source being unavailable with that reason; it does not guess: a member whose tags cannot be read cannot be told from health
// traffic, and a receipt whose evidence cannot be read is not "no evidence". Before: the same coverage entry, but its reason
// was the engine's bare "Unexpected token ... is not valid JSON", which names neither the row nor the column.
it("OF-117: a lineage member with damaged tags and a workflow receipt with damaged closure evidence make the source unavailable, naming the row and column", async () => {
  const t = await setup();
  const unavailable = () => { t.projection.list(); return t.projection.coverage().filter((entry) => entry.status === "unavailable").map((entry) => entry.reason); };
  expect(unavailable(), "control: readable rows project").toEqual([]);
  t.db.prepare("UPDATE queue_items SET tags = ? WHERE qitem_id = 'root'").run("{not json");
  expect(unavailable()).toEqual(["Saved queue_items row root is damaged: tags is not readable JSON. Repair or remove the row."]);
  t.db.prepare("UPDATE queue_items SET tags = ? WHERE qitem_id = 'root'").run(JSON.stringify(["mission:mission", "slice:slice-1"]));
  expect(unavailable(), "repaired").toEqual([]);
  t.db.pragma("foreign_keys = OFF");
  t.db.prepare("INSERT INTO workflow_step_trails(trail_id,instance_id,step_id,step_role,closed_at,closure_reason,closure_evidence_json,actor_session,prior_qitem_id) VALUES('trail-1','wf','s','r','2026-09-05T12:00:10.000Z','done',?,'owner@rig','root')").run("{not json");
  expect(unavailable()).toEqual(["Saved workflow_step_trails row trail-1 is damaged: closure_evidence_json is not readable JSON. Repair or remove the row."]);
  t.db.prepare("UPDATE workflow_step_trails SET closure_evidence_json = ? WHERE trail_id = 'trail-1'").run(JSON.stringify({ ok: true }));
  expect(unavailable(), "readable evidence").toEqual([]);
});

it("QA boundary probe: seconds-only episode and endpoint receipt retain complete evidence", async () => {
  const t = await setup();
  t.db.prepare("UPDATE queue_transitions SET ts = ? WHERE transition_id = (SELECT min(transition_id) FROM queue_transitions WHERE qitem_id='root')").run("2026-09-05T12:00:00Z");
  t.db.prepare("INSERT INTO workflow_instances(instance_id,workflow_name,workflow_version,created_by_session,created_at) VALUES('run','journey','1','owner@rig','2026-09-05T12:00:00Z')").run();
  t.db.prepare("INSERT INTO workflow_step_trails(trail_id,instance_id,step_id,step_role,closed_at,closure_reason,actor_session,prior_qitem_id) VALUES('trail','run','accept','evaluator','2026-09-05T12:00:30.000Z','done','owner@rig','root')").run();
  expect(must(must(t.source.read()[0]).ceremony).workflowReceipts.map(r => r.trailId), "positive control: canonical endpoint receipt").toEqual(["trail"]);
  t.db.prepare("UPDATE workflow_step_trails SET closed_at = ? WHERE trail_id = 'trail'").run("2026-09-05T12:00:30Z");
  expect(must(must(t.source.read()[0]).ceremony).workflowReceipts.map(r => r.trailId), "same instant without milliseconds remains visible").toEqual(["trail"]);
});

it("receipt window uses inclusive instants for both endpoints and excludes moments outside it", async () => {
  const t = await setup();
  t.db.prepare("INSERT INTO workflow_instances(instance_id,workflow_name,workflow_version,created_by_session,created_at) VALUES('run','journey','1','owner@rig','2026-09-05T12:00:00.000Z')").run();
  const add = t.db.prepare("INSERT INTO workflow_step_trails(trail_id,instance_id,step_id,step_role,prior_qitem_id,closure_reason,actor_session,closed_at) VALUES(?,'run','accept','evaluator','root','done','owner@rig',?)");
  add.run("start", "2026-09-05T12:00:00Z");
  add.run("end", "2026-09-05T12:00:30Z");
  add.run("before", "2026-09-05T11:59:59Z");
  add.run("after", "2026-09-05T12:00:31Z");
  expect(must(must(t.source.read()[0]).ceremony).workflowReceipts.map((r) => r.trailId)).toEqual(["end", "start"]);
});

it("the receipt limit counts only rows inside the exact window", async () => {
  const t = await setup();
  t.db.prepare("INSERT INTO workflow_instances(instance_id,workflow_name,workflow_version,created_by_session,created_at) VALUES('run','journey','1','owner@rig','2026-09-05T12:00:00.000Z')").run();
  const add = t.db.prepare("INSERT INTO workflow_step_trails(trail_id,instance_id,step_id,step_role,prior_qitem_id,closure_reason,actor_session,closed_at) VALUES(?,'run','accept','evaluator','root','done','owner@rig',?)");
  for (let i = 0; i < 201; i++) add.run(`a-before-${String(i)}`, "2026-09-05T11:59:59Z");
  add.run("z-inside", "2026-09-05T12:00:30Z");
  expect(must(must(t.source.read()[0]).ceremony).workflowReceipts.map((r) => r.trailId)).toEqual(["z-inside"]);
});

it("receipt bounds retain an endpoint on the last four-digit UTC year", async () => {
  const t = await setup();
  t.time("9999-12-31T23:59:30.000Z");
  t.db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id = 'root'").run("9999-12-31T23:59:00.000Z");
  // No adapter is mocked: the transition-window queries and the receipt query share storedDayCeiling's clamp past 9999-12-31 (workspaces-laqq).
  t.db.prepare("INSERT INTO workflow_instances(instance_id,workflow_name,workflow_version,created_by_session,created_at) VALUES('run','journey','1','owner@rig','9999-12-31T23:59:00.000Z')").run();
  t.db.prepare("INSERT INTO workflow_step_trails(trail_id,instance_id,step_id,step_role,prior_qitem_id,closure_reason,actor_session,closed_at) VALUES('last','run','accept','evaluator','root','done','owner@rig','9999-12-31T23:59:30Z')").run();
  expect(must(must(t.source.read()[0]).ceremony).workflowReceipts.map((r) => r.trailId)).toEqual(["last"]);
});

it("a SQLite-form receipt inside the window is retained, and SQLite-form receipts outside it are not (workspaces-epyn)", async () => {
  // SQLite's CURRENT_TIMESTAMP spelling ('YYYY-MM-DD HH:MM:SS') sorts ' ' before 'T', so the SQL floor must be the window's
  // day, not its exact ISO start text: an exact-text floor drops the same-day receipt at 12:00:15.
  const t = await setup();
  t.db.prepare("INSERT INTO workflow_instances(instance_id,workflow_name,workflow_version,created_by_session,created_at) VALUES('run','journey','1','owner@rig','2026-09-05T12:00:00.000Z')").run();
  const add = t.db.prepare("INSERT INTO workflow_step_trails(trail_id,instance_id,step_id,step_role,prior_qitem_id,closure_reason,actor_session,closed_at) VALUES(?,'run','accept','evaluator','root','done','owner@rig',?)");
  add.run("sqlite-inside", "2026-09-05 12:00:15");
  add.run("sqlite-before", "2026-09-05 11:59:59");
  add.run("sqlite-after", "2026-09-05 12:00:31");
  expect(must(must(t.source.read()[0]).ceremony).workflowReceipts.map((r) => r.trailId)).toEqual(["sqlite-inside"]);
});
