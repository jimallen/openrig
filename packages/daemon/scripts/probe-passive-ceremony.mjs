// Build daemon/CLI/TUI first. Inputs are a sealed normal-evidence export and
// separately attributed agent responses. No checkpoint/census ingestion occurs.
// Every write and transport double is confined to a disposable home/listener.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Hono } from 'hono';
import { serve } from '@hono/node-server';
import { createDb } from '../dist/db/connection.js';
import { migrate } from '../dist/db/migrate.js';
import { ALL_MIGRATIONS } from '../dist/db/all-migrations.js';
import { EventBus } from '../dist/domain/event-bus.js';
import { SqliteRigEventLog } from "../dist/adapters/sqlite-rig-event-log.js";
import { composeQueueRepository } from '../dist/adapters/sqlite-queue-ports.js';
import { nodeHealthCheckpointFiles, nodeHealthEvidenceFiles, nodeHealthPolicyFiles } from '../dist/adapters/node-health-files.js';
import { nodeMonotonicClock } from '../dist/adapters/node-monotonic-clock.js';
import { systemClock } from '../dist/adapters/system-clock.js';
import { HealthPolicyStore } from '../dist/domain/health/health-policy.js';
import { HealthCheckpointSource } from '../dist/domain/health/health-checkpoints.js';
import { PassiveCeremonySource } from '../dist/domain/health/health-passive-ceremony.js';
import { SqliteCeremonyEvidence } from '../dist/adapters/sqlite-ceremony-evidence.js';
import { HealthProjectionService } from '../dist/domain/health/health-detectors.js';
import { HealthDiagnosisService } from '../dist/domain/health/health-diagnosis.js';
import { healthAuthority, readHealthArtifact } from '../dist/domain/health/health-context.js';
import { healthRoutes } from '../dist/routes/health.js';
import { healthDiagnosisRoutes } from '../dist/routes/health-diagnosis.js';
import { demoSnapshot } from '../../tui/dist/demo-data.js';
import { healthDetailLines, healthListLines } from '../../tui/dist/health/health-model.js';
import { renderScreen } from '../../tui/dist/render.js';
import { createViewState } from '../../tui/dist/state.js';
import { parseCommand } from '../../tui/dist/grammar.js';

/** @typedef {import('../dist/domain/health/health-projection.js').HealthRecord} HealthRecord */

/**
 * @typedef {object} CaseResult
 * @property {string} name
 * @property {number} transitions
 * @property {number} observed
 * @property {string} initial
 * @property {string} final
 * @property {string | undefined} findingId
 * @property {number} p95Ms
 * @property {number} responseBytes
 * @property {number} diagnoses
 * @property {number} wakes
 * @property {number} humanRequests
 * @property {number} actualExternalSends
 */

const root = resolve(fileURLToPath(new URL('../../..', import.meta.url)));
const [replayPath, responsesPath] = process.argv.slice(2); assert.ok(replayPath && responsesPath, 'a replay export and agent responses are required');
const bytes = readFileSync(replayPath); const replay = JSON.parse(bytes.toString('utf8'));
const responsesBytes = readFileSync(responsesPath); const responses = JSON.parse(responsesBytes.toString('utf8'));
assert.equal(replay.schema, 'openrig.passive-ceremony-replay/v1'); assert.ok(replay.cases.length);
const output = process.argv[4] ?? mkdtempSync(join(tmpdir(), 'passive-ceremony-results-')); mkdirSync(output, { recursive: true });
/** @returns {import('../dist/domain/rig-mode/operating-posture.js').OperatingPosture} */
const delegatedPosture = () => ({ posture: 'delegated', source: 'binding', context: { rigId: 'fixture', phase: { value: 'planning', source: 'fixture' }, sources: ['fixture'] },
  binding: { id: 'rig:fixture', scope: 'rig', setAt: '2026-09-05T00:00:00Z', evidence: 'explicit isolated replay fixture' },
  reason: 'Explicit delegated replay fixture', grantsAuthority: false });
/** @param {string | Buffer} x */
const hash = (x) => createHash('sha256').update(x).digest('hex');
// SQLite WAL reader marks are transient shared memory; compare DB/WAL and all owned files.
/** @param {string} home */
const disk = (home) => readdirSync(home, { recursive: true, withFileTypes: true }).filter((e) => e.isFile() && e.name !== "openrig.sqlite-shm").map(/** @returns {[string, string]} */ (e) => [join(e.parentPath, e.name), hash(readFileSync(join(e.parentPath, e.name)))]).sort(([a], [b]) => a.localeCompare(b));
/** @type {{ replaySha256: string, responsesSha256: string, responseAuthor: string, cases: CaseResult[] }} */
const report = { replaySha256: hash(bytes), responsesSha256: hash(responsesBytes), responseAuthor: responses.author, cases: [] };
for (const test of replay.cases) {
  const home = mkdtempSync(join(tmpdir(), 'passive-ceremony-')); const workspace = join(home, 'workspace'); mkdirSync(workspace);
  const db = createDb(join(home, 'openrig.sqlite')); migrate(db, ALL_MIGRATIONS);
  const queue = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock, loadHumanRegistry: () => ({ ok: true, entities: [
    { entityId: 'fixture', class: 'human', displayName: 'Fixture only', address: 'fixture@external', connectorBindings: [{ kind: 'slack', connectorRef: 'fixture', secretsRef: 'fixture', role: 'primary' }], prefs: { deliveryClass: 'A' } },
  ] }) });
  const totalChanges = () => db.prepare('SELECT total_changes() AS n').pluck().get();
  const qi = db.prepare('INSERT INTO queue_items(qitem_id,ts_created,ts_updated,source_session,destination_session,state,tags,handed_off_from,body) VALUES(?,?,?,?,?,?,?,?,?)');
  const ti = db.prepare('INSERT INTO queue_transitions(transition_id,qitem_id,ts,state,actor_session,identity_provenance) VALUES(?,?,?,?,?,?)');
  for (const r of test.rows) qi.run(r.qitem_id, r.ts_created, r.ts_created, r.source_session, r.destination_session, 'done', r.tags, r.handed_off_from, 'Sealed normal queue metadata; no synthetic health claim.');
  for (const t of test.transitions) ti.run(t.transition_id, t.qitem_id, t.ts, t.state, t.actor_session, t.identity_provenance);
  for (const [path, a] of Object.entries(replay.files)) {
    const destination = resolve(workspace, path); assert.ok(destination.startsWith(workspace + '/')); assert.equal(hash(a.content), a.sha256);
    mkdirSync(resolve(destination, '..'), { recursive: true }); writeFileSync(destination, a.content);
  }
  const now = () => test.now;
  const clock = { now };
  const policy = new HealthPolicyStore(() => ({ warningPercent: 95, criticalPercent: 99 }), nodeHealthPolicyFiles(home), clock); const p = policy.read().policy;
  policy.apply({ ...p, diagnosis: { ...p.diagnosis, enabled: true, owner: 'diagnoser@fixture', cooldownSeconds: 60 }, human: { address: 'fixture@external', conditions: ['confirmed ceremony'] } }, 'operator@fixture');
  const evidenceFiles = nodeHealthEvidenceFiles({ files: [], folders: [] });
  const checkpoints = new HealthCheckpointSource(nodeHealthCheckpointFiles(home), evidenceFiles, home, queue, policy, clock, workspace);
  const source = new PassiveCeremonySource(evidenceFiles, workspace, queue, policy, new SqliteCeremonyEvidence(db), clock, checkpoints);
  const projection = new HealthProjectionService(source, () => policy.read(), delegatedPosture, clock);
  let wakes = 0; let readiness = 0; queue.attachTransport({ send: async () => { wakes++; return { ok: true, verified: true }; } });
  const diagnosis = new HealthDiagnosisService({ queue, projection, policy, clock, authority: (f) => healthAuthority(evidenceFiles, workspace, checkpoints, f), resolveEvidence: (path) => readHealthArtifact(evidenceFiles, workspace, path), humanReadiness: async () => { readiness++; return { ready: true, reason: 'isolated fixture; no external transport' }; } });
  /** @type {Hono<{ Variables: { healthProjection: HealthProjectionService, healthPolicy: HealthPolicyStore, healthCheckpoints: HealthCheckpointSource, healthDiagnosis: HealthDiagnosisService } }>} */
  const app = new Hono(); app.get('/healthz', (c) => c.json({ status: 'ok' }));
  app.use('*', async (c, next) => { c.set('healthProjection', projection); c.set('healthPolicy', policy); c.set('healthCheckpoints', checkpoints); c.set('healthDiagnosis', diagnosis); await next(); });
  app.route('/api/health', healthRoutes()); app.route('/api/health-diagnosis', healthDiagnosisRoutes());
  const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 }); await new Promise((done) => server.once('listening', done));
  const address = server.address(); assert.ok(address && typeof address === 'object', 'the listener has no port'); const { port } = address; writeFileSync(join(home, 'daemon.json'), JSON.stringify({ pid: process.pid, port, db: join(home, 'openrig.sqlite'), startedAt: test.now }));
  /** @type {NodeJS.ProcessEnv} */
  const env = { ...process.env, OPENRIG_HOME: home, OPENRIG_DB: join(home, 'openrig.sqlite'), OPENRIG_URL: `http://127.0.0.1:${port}`, OPENRIG_SESSION_NAME: 'diagnoser@fixture' };
  delete env['OPENRIG_NODE_ID']; delete env['OPENRIG_RIG_NAME'];
  /** @param {string[]} args */
  const cli = async (...args) => (await promisify(execFile)(process.execPath, [join(root, 'packages/cli/dist/index.js'), 'health', ...args], { env, maxBuffer: 8 * 1024 * 1024 })).stdout;
  /**
   * @param {string} label
   * @param {HealthRecord | undefined} finding
   */
  const retain = async (label, finding) => {
    const current = projection.list(); const listed = await cli('--instance', '--json'); assert.deepEqual(JSON.parse(listed), current);
    if (!finding) return;
    const explained = await cli('explain', finding.id, '--json'); assert.deepEqual(JSON.parse(explained), finding);
    const stage = finding.ceremony?.stage; assert.ok(stage, 'a ceremony finding names its stage');
    const human = await cli('explain', finding.id); assert.ok(human.includes(stage));
    const snap = demoSnapshot(); snap.health = { availability: 'loaded', ...JSON.parse(listed), records: [JSON.parse(explained)] };
    const detail = healthDetailLines(snap, finding.id, 140).map((l) => l.text).join('\n'); assert.ok(detail.includes(stage));
    assert.ok(healthListLines(snap, { kind: 'instance', local: true }, 140).some((l) => l.action?.type === 'health-open' && l.action.findingId === finding.id));
    writeFileSync(join(output, `${test.name}-${label}.json`), JSON.stringify(finding, null, 2)); writeFileSync(join(output, `${test.name}-${label}.txt`), human + '\n' + detail);
    const view = createViewState({ instanceId: 'passive-ceremony', getSnapshot: () => snap }); view.dispatch(parseCommand('host vm-host')); view.dispatch(parseCommand('tab health')); view.dispatch({ type: 'health-open', findingId: finding.id });
    writeFileSync(join(output, `${test.name}-${label}-screen.txt`), renderScreen(view.get(), snap, { cols: 140, rows: 45, colorMode: 'none' }).lines.join('\n'));
  };
  try {
    await cli('--help'); // The CLI's first run in a home records its Node check there; the baseline comes after it.
    const baseline = disk(home); const changes = totalChanges();
    const initial = projection.list().records[0]; const ceremony = initial?.ceremony; const times = [];
    for (let i = 0; i < 10; i++) { const at = performance.now(); projection.list(); times.push(performance.now() - at); }
    const p95 = Math.max(...times); assert.ok(p95 < 250, `projection exceeds 250 ms: ${p95}`);
    if (initial) { assert.equal(ceremony?.stage, 'needs-diagnosis'); assert.equal(initial.status, 'indeterminate'); assert.equal(initial.severity, 'info'); assert.doesNotMatch(initial.explanation, /\d+\.\d+:1/); }
    await retain('suspected', initial); await cli('diagnose', '--json');
    assert.equal(totalChanges(), changes); assert.deepEqual(disk(home), baseline); assert.equal(wakes, 0); assert.equal(checkpoints.entries().length, 0);
    await cli('diagnose', '--apply', '--json'); await cli('diagnose', '--apply', '--json');
    assert.equal(diagnosis.list().length, initial ? 1 : 0); assert.equal(wakes, initial ? 1 : 0); assert.equal(readiness, 0);
    /** @type {HealthRecord | null | undefined} */
    let final = initial;
    if (initial) {
      const occurrence = diagnosis.list()[0]; assert.ok(occurrence, 'the finding has a diagnosis'); writeFileSync(join(output, `${test.name}-packet.json`), JSON.stringify(occurrence, null, 2));
      const response = responses.cases[test.name]; assert.ok(response, 'agent response required');
      const disposition = { ...response, progress: { ...response.progress, basis: ceremony?.basis } };
      const path = join(home, 'agent-response.json'); writeFileSync(path, JSON.stringify(disposition));
      await cli('diagnosis', 'record', occurrence.row.qitemId, '--file', path, '--json');
      final = projection.get(initial.id); assert.ok(final); assert.equal(final.id, initial.id);
      await retain('assessed', final);
      const expected = disposition.progress.conclusion === 'established' ? 'active' : disposition.progress.conclusion === 'false-positive' ? 'cleared' : 'indeterminate'; assert.equal(final.status, expected);
      for (let i = 0; i < 3; i++) await cli('diagnose', '--apply', '--json');
      assert.equal(diagnosis.list().length, 1); assert.equal(wakes, 1);
      assert.equal(queue.list({ tag: 'health-human' }).length, final.status === 'active' ? 1 : 0); assert.equal(readiness, final.status === 'active' ? 1 : 0);
      writeFileSync(join(output, `${test.name}-disposition.json`), JSON.stringify(diagnosis.show(occurrence.row.qitemId), null, 2));
    }
    report.cases.push({ name: test.name, transitions: test.transitions.length, observed: ceremony?.transitionIds.length ?? 0, initial: ceremony?.stage ?? 'below threshold', final: final?.status ?? 'absent', findingId: final?.id, p95Ms: p95, responseBytes: Buffer.byteLength(JSON.stringify(final ?? null)), diagnoses: diagnosis.list().length, wakes, humanRequests: queue.list({ tag: 'health-human' }).length, actualExternalSends: 0 });
  } finally { await new Promise((done) => server.close(done)); db.close(); rmSync(home, { recursive: true, force: true }); }
}
writeFileSync(join(output, 'report.json'), JSON.stringify(report, null, 2)); console.log(JSON.stringify({ verdict: 'PASS', ...report, output }));
