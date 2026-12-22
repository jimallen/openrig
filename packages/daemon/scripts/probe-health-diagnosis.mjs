// Run after building daemon and CLI. Uses compiled product code, a disposable
// database/home and an ephemeral listener; no managed seats or real connector.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Hono } from "hono";
import { serve } from "@hono/node-server";

/** @typedef {{ path: string, state: string }} AuthorityRow */

const root = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const home = mkdtempSync(join(tmpdir(), "openrig-health-journey-"));
const dbPath = join(home, "openrig.sqlite");
process.env["OPENRIG_HOME"] = home;
process.env["OPENRIG_DB"] = dbPath;
const { createDb } = await import("../dist/db/connection.js");
const { migrate } = await import("../dist/db/migrate.js");
const { ALL_MIGRATIONS } = await import("../dist/db/all-migrations.js");
const { EventBus } = await import("../dist/domain/event-bus.js");
const { SqliteRigEventLog } = await import("../dist/adapters/sqlite-rig-event-log.js");
const { composeQueueRepository } = await import("../dist/adapters/sqlite-queue-ports.js");
const { SqliteSelfHostIdentityRecords } = await import("../dist/adapters/sqlite-self-host-identity-records.js");
const { parseInstant } = await import("../dist/domain/time-values.js");
const { systemClock } = await import("../dist/adapters/system-clock.js");
const { nodeMonotonicClock } = await import("../dist/adapters/node-monotonic-clock.js");
const { nodeHealthCheckpointFiles, nodeHealthEvidenceFiles, nodeHealthPolicyFiles } = await import("../dist/adapters/node-health-files.js");
const { HealthPolicyStore } = await import("../dist/domain/health/health-policy.js");
const { HealthCheckpointSource } = await import("../dist/domain/health/health-checkpoints.js");
const { HealthProjectionService } = await import("../dist/domain/health/health-detectors.js");
const { HealthDiagnosisService } = await import("../dist/domain/health/health-diagnosis.js");
const { healthAuthority } = await import("../dist/domain/health/health-context.js");
const { healthRoutes } = await import("../dist/routes/health.js");
const { healthDiagnosisRoutes } = await import("../dist/routes/health-diagnosis.js");
const db = createDb(dbPath);
migrate(db, ALL_MIGRATIONS);
new SqliteSelfHostIdentityRecords(db).mint("fixture-host", parseInstant("2026-09-05T00:00:00.000Z"));
const queue = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock });
const totalChanges = () => db.prepare("SELECT total_changes() AS n").pluck().get();
const policy = new HealthPolicyStore(() => ({ warningPercent: 95, criticalPercent: 99 }), nodeHealthPolicyFiles(home), systemClock);
const evidenceFiles = nodeHealthEvidenceFiles({ files: [], folders: [] });
const checkpoints = new HealthCheckpointSource(nodeHealthCheckpointFiles(home), evidenceFiles, home, queue, policy, systemClock);
/** @returns {import("../dist/domain/rig-mode/operating-posture.js").OperatingPosture} */
const delegatedPosture = () => ({ posture: "delegated", source: "binding", context: { rigId: "fixture", phase: { value: "planning", source: "fixture" }, sources: ["fixture"] },
  binding: { id: "rig:fixture", scope: "rig", setAt: "2026-09-05T00:00:00Z", evidence: "explicit isolated journey fixture" },
  reason: "Explicit delegated journey fixture", grantsAuthority: false });
const projection = new HealthProjectionService(checkpoints, () => policy.read(), delegatedPosture, systemClock);
let wakes = 0;
queue.attachTransport({ send: async () => { wakes++; return { ok: true, verified: true }; } });
const workspace = join(home, "workspace"); mkdirSync(workspace);
writeFileSync(join(home, "outside.yaml"), "outside-authority-marker");
symlinkSync(join(home, "outside.yaml"), join(workspace, "project.yaml"));
writeFileSync(join(workspace, "SPEC.md"), "# Intent\nBuild a useful outcome; reserve judgment for the agent.\n");
const diagnosis = new HealthDiagnosisService({ queue, projection, policy, clock: systemClock, authority: (finding) => healthAuthority(evidenceFiles, workspace, checkpoints, finding) });
/**
 * @type {Hono<{ Variables: {
 *   healthProjection: import("../dist/domain/health/health-detectors.js").HealthProjectionService,
 *   healthPolicy: import("../dist/domain/health/health-policy.js").HealthPolicyStore,
 *   healthCheckpoints: import("../dist/domain/health/health-checkpoints.js").HealthCheckpointSource,
 *   healthDiagnosis: import("../dist/domain/health/health-diagnosis.js").HealthDiagnosisService,
 * } }>}
 */
const app = new Hono();
app.get("/healthz", (c) => c.json({ status: "ok", selfHostId: "fixture-host" }));
app.use("*", async (c, next) => {
  c.set("healthProjection", projection); c.set("healthPolicy", policy);
  c.set("healthCheckpoints", checkpoints); c.set("healthDiagnosis", diagnosis); await next();
});
app.route("/api/health", healthRoutes()); app.route("/api/health-diagnosis", healthDiagnosisRoutes());
const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
await new Promise((done) => server.once("listening", done));
const address = server.address(); assert.ok(address && typeof address === "object", "the listener has no port"); const { port } = address;
writeFileSync(join(home, "daemon.json"), JSON.stringify({ pid: process.pid, port, db: dbPath, startedAt: new Date().toISOString() }));
/** @type {NodeJS.ProcessEnv} */
const env = { ...process.env, OPENRIG_SESSION_NAME: "author@fixture", OPENRIG_URL: `http://127.0.0.1:${port}` };
delete env["OPENRIG_NODE_ID"]; delete env["OPENRIG_RIG_NAME"];
// SQLite readers update WAL-index read marks in -shm; compare the database, WAL and other persistent files.
const disk = () => readdirSync(home, { recursive: true, withFileTypes: true }).filter((e) => e.isFile() && e.name !== "openrig.sqlite-shm").map(/** @returns {[string, string]} */ (e) => {
  const p = join(e.parentPath, e.name); return [p, createHash("sha256").update(readFileSync(p)).digest("hex")];
}).sort(([a], [b]) => a.localeCompare(b));
/** @param {string[]} args */
const run = async (...args) => {
  const { stdout } = await promisify(execFile)(process.execPath, [join(root, "packages/cli/dist/index.js"), "health", ...args], { env, maxBuffer: 4 * 1024 * 1024 });
  return stdout;
};
try {
  const row = await queue.create({ sourceSession: "author@fixture", destinationSession: "owner@fixture", body: "Product work used by the isolated journey", nudge: false });
  for (let i = 0; i < 24; i++) queue.update({ qitemId: row.qitemId, actorSession: "author@fixture", transitionNote: `bounded journey coordination ${i}` });
  const transitions = queue.listTransitions(row.qitemId); const [opening] = transitions; assert.ok(opening, "the journey row has a transition"); const at = new Date().toISOString();
  writeFileSync(join(workspace, "outcome.md"), "No delivered product change in this isolated example. Synthetic scenario, not historical evidence.\n");
  const checkpoint = { schema: "openrig.health-checkpoint/v0alpha1", lineageQitemId: row.qitemId,
    scope: { type: "rig", rigId: "fixture" }, startedAt: opening.ts, observedAt: at,
    transitionIds: transitions.map((t) => t.transitionId), productOutcomes: [], productCensusRef: join(workspace, "outcome.md"),
    sdlc: { expectation: "One outcome check at completion", evidenceRef: join(workspace, "outcome.md") },
    boundedAuthority: { applies: false, evidenceRef: join(workspace, "outcome.md") }, authorityPaths: { project: [join(workspace, "SPEC.md"), join(home, "outside.yaml")], mission: [], slice: [] } };
  writeFileSync(join(home, "checkpoint.json"), JSON.stringify({ ...checkpoint, productCensusRef: join(workspace, "missing.md") }));
  await run("checkpoint", "--file", join(home, "checkpoint.json"), "--json");
  const effective = JSON.parse(await run("policy", "--json"));
  effective.policy.diagnosis.enabled = true; effective.policy.diagnosis.owner = "owner@fixture";
  writeFileSync(join(home, "policy-input.json"), JSON.stringify(effective.policy));
  await run("policy", "--file", join(home, "policy-input.json"), "--json");
  const unavailable = JSON.parse(await run("--instance", "--json"));
  assert.equal(unavailable.records[0].status, "indeterminate");
  assert.deepEqual(JSON.parse(await run("diagnose", "--apply", "--json")).actions, []);
  assert.equal(diagnosis.list().length, 0);
  checkpoint.observedAt = new Date().toISOString();
  writeFileSync(join(home, "checkpoint.json"), JSON.stringify(checkpoint));
  await run("checkpoint", "--file", join(home, "checkpoint.json"), "--json");
  const before = totalChanges();
  const diskBefore = disk();
  const findings = JSON.parse(await run("--instance", "--json"));
  const preview = JSON.parse(await run("diagnose", "--json"));
  assert.equal(preview.actions[0].action, "create");
  assert.equal(totalChanges(), before);
  assert.deepEqual(disk(), diskBefore);
  const created = JSON.parse(await run("diagnose", "--apply", "--json"));
  const id = created.actions[0].qitemId;
  await run("diagnose", "--apply", "--json");
  assert.equal(wakes, 1);
  assert.equal(diagnosis.list().length, 1);
  assert.equal(findings.records[0].policyVersion, policy.read().version);
  const detail = JSON.parse(await run("diagnosis", "show", id, "--full", "--json"));
  assert.match(detail.packet.instructions, /not the whole story/);
  assert.equal(detail.authority.find((/** @type {AuthorityRow} */ r) => r.path.endsWith("SPEC.md")).state, "available");
  const anonymous = JSON.parse(await (await fetch(`http://127.0.0.1:${port}/api/health-diagnosis/${id}`)).text());
  for (const path of [join(home, "outside.yaml"), join(workspace, "project.yaml")]) {
    assert.equal(anonymous.authority.find((/** @type {AuthorityRow} */ r) => r.path === path).state, "unavailable");
  }
  assert.ok(!JSON.stringify(anonymous).includes("outside-authority-marker"));
  writeFileSync(join(home, "disposition.json"), JSON.stringify({ verdict: "insufficient evidence", causalStart: null, steering: "Inspect outcome evidence before correcting work", uncertainty: "This is an isolated synthetic journey", evidenceRefs: [join(workspace, "outcome.md")] }));
  const custodyBefore = totalChanges();
  await assert.rejects(run("diagnosis", "record", id, "--file", join(home, "disposition.json"), "--json"), /health_diagnosis_owner_required/);
  await assert.rejects(run("diagnosis", "notify", id, "--json"), /health_diagnosis_owner_required/);
  assert.equal(totalChanges(), custodyBefore);
  assert.equal(diagnosis.show(id)?.disposition, null);
  env["OPENRIG_SESSION_NAME"] = "owner@fixture";
  await run("diagnosis", "record", id, "--file", join(home, "disposition.json"), "--json");
  assert.equal(queue.listTransitions(id).at(-1)?.identityProvenance, "transport:v1");
  const humanView = await run("diagnosis", "show", id);
  assert.match(humanView, /Disposition: insufficient evidence/);
  assert.equal(queue.getById(row.qitemId)?.state, "pending");
  console.log(JSON.stringify({ verdict: "PASS", missingEvidenceIndeterminate: true, authorityContained: true, ownerCustodyEnforced: true, identityProvenanceRetained: true, compiledCli: true, realHttp: true, readonlyPreview: true, persistentBytesUnchangedByReads: true, diagnosticRows: 1, wakes,
    policyVersion: policy.read().version, dispositionVisible: true, sourceWorkUnchanged: true, humanNotifications: 0 }));
} finally {
  await diagnosis.stop(); await new Promise((done) => server.close(done)); db.close();
  rmSync(home, { recursive: true, force: true });
}
