import assert from 'node:assert/strict';

export const RESULT_PREFIX = 'OPENRIG_SCENARIO_RESULT=';
export const SCENARIO = 'queue-baton-survives-restart';
/**
 * One observed scenario run, as the runner reports it.
 * @typedef {object} RunResult
 * @property {string} scenario
 * @property {string} verdict
 * @property {number | undefined} [failedStep]
 * @property {string | undefined} [diff]
 * @property {{ surface?: string, value?: unknown } | undefined} [observation]
 */

/**
 * @typedef {object} ScenarioReport
 * @property {string | undefined} [mode]
 * @property {string | undefined} [caseName]
 * @property {string | undefined} [scenarioSha256]
 * @property {RunResult | undefined} [result]
 * @property {unknown[]} records
 * @property {{ changedRows: number, before?: string, after?: string } | null} fault
 * @property {{ class: string, enabled: boolean } | undefined} [seed]
 * @property {string | undefined} [error]
 */

/** @type {Record<string, { file: string, destination: string, failedStep: number, seed?: string }>} */
export const CASES = {
  fixture: { file: 'scenarios/scenario-02-baton.yaml', destination: 'dev-worker@scn-baton', failedStep: 3 },
  library: { file: 'library/queue-baton-survives-restart.yaml', destination: 'dev-qa@dev-pair-stub', failedStep: 4, seed: 'baton-drop' },
};
// Stub-script scenarios run in their passing form only. Their planted failures are
// product-code mutations, so they stay per-PR evidence outside CI.
/** @type {Record<string, { file: string, scenario: string }>} */
export const PASSING_CASES = {
  transcript: { file: 'library/transcript-reads-addressed-seat.yaml', scenario: 'transcript-reads-addressed-seat' },
  capture: { file: 'library/capture-returns-addressed-seat.yaml', scenario: 'capture-returns-addressed-seat' },
  'shipped-ref': { file: 'library/shipped-agent-ref-resolves.yaml', scenario: 'shipped-agent-ref-resolves' },
  // workspaces-o9o.29: the two launch-failure paths, a seat held short of ready and a runner that exits before ready.
  'launch-held': { file: 'library/launch-held-short-of-ready.yaml', scenario: 'launch-held-short-of-ready' },
  'launch-exit': { file: 'library/launch-runner-exits-before-ready.yaml', scenario: 'launch-runner-exits-before-ready' },
};

/**
 * Only a clean PASS of the named scenario counts: no error, no seed, no fault.
 * @param {number} exitCode
 * @param {ScenarioReport} report
 * @param {string} caseName
 */
export function verifyPassingRun(exitCode, report, caseName) {
  const selected = PASSING_CASES[caseName];
  assert.ok(selected, 'unknown passing-only case');
  assert.equal(report.caseName, caseName);
  assert.equal(report.mode, 'healthy');
  assert.match(report.scenarioSha256 ?? '', /^[0-9a-f]{64}$/);
  assert.equal(report.result?.scenario, selected.scenario);
  assert.equal(report.error, undefined);
  assert.equal(report.seed, undefined);
  assert.equal(report.fault, null);
  assert.equal(report.records.length, 1);
  assert.deepEqual(report.records[0], report.result);
  assert.equal(exitCode, 0);
  assert.equal(report.result?.verdict, 'PASS');
}

/**
 * A failed start, bad command, timeout, or unrelated assertion is NOT a caught regression.
 * @param {string} mode
 * @param {number} exitCode
 * @param {ScenarioReport} report
 * @param {string} [caseName]
 */
export function verifyRun(mode, exitCode, report, caseName = 'fixture') {
  const selected = CASES[caseName];
  assert.ok(selected, 'unknown scenario case');
  assert.equal(report.caseName ?? 'fixture', caseName);
  assert.equal(report.mode, mode);
  assert.equal(report.result?.scenario, SCENARIO);
  assert.equal(report.error, undefined);
  assert.equal(report.records.length, 1);
  assert.deepEqual(report.records[0], report.result);
  if (selected.seed) {
    assert.deepEqual(report.seed, { class: selected.seed, enabled: mode !== 'healthy' });
  }
  if (mode === 'healthy') {
    assert.equal(exitCode, 0);
    assert.equal(report.result?.verdict, 'PASS');
    assert.equal(report.fault, null);
  } else {
    assert.equal(mode, 'lost-baton');
    assert.equal(exitCode, 1);
    assert.equal(report.fault?.changedRows, 1);
    assert.equal(report.fault?.before, 'in-progress');
    assert.equal(report.fault?.after, 'pending');
    assert.equal(report.result?.verdict, 'FAIL');
    assert.equal(report.result?.failedStep, selected.failedStep); // queue read AFTER restart
    const observation = report.result?.observation;
    assert.equal(observation?.surface, 'queue');
    const rows = observation?.value;
    assert.ok(Array.isArray(rows));
    const baton = rows.filter(row => row?.qitemId === 'baton-1');
    assert.equal(baton.length, 1);
    assert.equal(baton[0].destinationSession, selected.destination);
    assert.equal(baton[0].state, 'pending');
  }
}

/**
 * @param {string} log
 * @returns {ScenarioReport}
 */
export function readReport(log) {
  const lines = log.split('\n').filter(line => line.startsWith(RESULT_PREFIX));
  const [line] = lines;
  assert.equal(lines.length, 1, 'expected exactly one scenario result');
  assert.ok(line);
  return JSON.parse(line.slice(RESULT_PREFIX.length));
}
