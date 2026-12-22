import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { literalTsxInventory, literalTsxLaunches, unreviewedLaunches } from './tsx-cache-census.mjs';
import { scrubInheritedGitEnv } from "./hermetic-fixture-git-env.mjs";

scrubInheritedGitEnv();


/** @type {[name: string, source: string][]} */
const launchForms = [
  ['node import', `spawn('node', ['--import', 'tsx', 'child.ts'], {env: {PATH: '/bin'}});`],
  ['node import equals', `spawnSync('node', ['--import=tsx', 'child.ts'], {env: {PATH: '/bin'}});`],
  ['node import subpath', `spawn('node', ['--import', 'tsx/esm', 'child.ts'], {env: {PATH: '/bin'}});`],
  ['node import equals subpath', `spawn('node', ['--import=tsx/esm', 'child.ts'], {env: {PATH: '/bin'}});`],
  ['node import nested subpath', `spawn('node', ['--import', 'tsx/custom/nested', 'child.ts'], {env: {PATH: '/bin'}});`],
  ['node import cjs subpath', `spawn('node', ['--import=tsx/cjs', 'child.ts'], {env: {PATH: '/bin'}});`],
  ['shell import subpath', `exec('node --import tsx/esm child.ts', {env: {PATH: '/bin'}});`],
  ['shell import equals subpath', `exec('node --import=tsx/esm child.ts', {env: {PATH: '/bin'}});`],
  ['tsx executable', `execFile('tsx', ['child.ts'], {env: {PATH: '/bin'}});`],
  ['absolute tsx executable', `execFile('/opt/bin/tsx', ['child.ts'], {env: {PATH: '/bin'}});`],
  ['shell command', `exec('node --import tsx child.ts', {env: {PATH: '/bin'}});`],
  ['shell import equals', `exec('node --import=tsx', {env: {PATH: '/bin'}});`],
  ['direct tsx shell command', `exec('tsx child.ts', {env: {PATH: '/bin'}});`],
  ['npx tsx argv', `spawn('npx', ['tsx', 'child.ts'], {env: {PATH: '/bin'}});`],
  ['env-prefixed tsx shell command', `exec('env PATH=/bin tsx child.ts', {env: {PATH: '/bin'}});`],
  ['npx flags before tsx', `spawn('npx', ['--yes', 'tsx', 'child.ts'], {env: {PATH: '/bin'}});`],
  ['aliased launcher', `const mySpawn = spawn; mySpawn('node', ['--import', 'tsx', 'child.ts'], {env: {PATH: '/bin'}});`],
  ['destructured launcher', `const {spawn: launch} = require('node:child_process'); launch('node', ['--import', 'tsx', 'child.ts'], {env: {PATH: '/bin'}});`],
  ['literal property launcher', `cp['spawn']('node', ['--import', 'tsx', 'child.ts'], {env: {PATH: '/bin'}});`],
];
for (const [name, source] of launchForms) {
  test(`census catches a new ${name} launch with a hand-built environment`, () => {
    const launches = literalTsxLaunches('fixture.ts', source);
    assert.equal(launches.length, 1);
    assert.deepEqual(unreviewedLaunches(launches, []), launches);
  });
}

for (const launcher of ["spawn", "execFile"]) {
  for (const shell of ["sh", "bash", "/bin/sh", "/bin/bash"]) {
    test(`census catches ${launcher} of ${shell} with an unquoted tsx import in -c`, () => {
      const option = shell.endsWith("bash") ? "--import=tsx/esm" : "--import tsx/esm";
      const source = `${launcher}(${JSON.stringify(shell)}, ['-c', 'node ${option} child.ts'], {env: {PATH: '/bin'}});`;
      const launches = literalTsxLaunches('fixture.ts', source);
      assert.equal(launches.length, 1);
      assert.deepEqual(unreviewedLaunches(launches, []), launches);
    });
  }
}

test('quoted shell tsx operands are inventoried (8rgx)', () => {
  const source = `spawn('sh', ['-c', "node --import 'tsx/esm' child.ts"], {env: {PATH: '/bin'}});`;
  assert.equal(literalTsxLaunches('fixture.ts', source).length, 1);
});

test('a non-shell executable or a shell without -c is not a shell command launch', () => {
  assert.deepEqual(literalTsxLaunches('fixture.ts', `spawn('other', ['-c', 'node --import tsx/esm child.ts']);`), []);
  assert.deepEqual(literalTsxLaunches('fixture.ts', `spawn('sh', ['script.sh', 'node --import tsx/esm child.ts']);`), []);
});

test('census does not confuse similarly named packages with tsx', () => {
  assert.deepEqual(literalTsxLaunches('fixture.ts', `spawn('node', ['--import', 'tsx-other', 'child.ts'], {env: {PATH: '/bin'}});`), []);
});

test('census ignores unrelated subprocesses and prose', () => {
  assert.deepEqual(literalTsxLaunches('fixture.ts', `spawn('git', ['status'], {env: {PATH: '/bin'}}); const note = 'node --import tsx';`), []);
});

test('ratchet reports a new literal launch with a hand-built environment', () => {
  const added = literalTsxLaunches('new.test.ts', `spawn('node', ['--import', 'tsx', 'child.ts'], {env: {PATH: '/bin'}});`);
  assert.deepEqual(unreviewedLaunches(added, []), added);
});

test('ratchet reports a new duplicate while accepting the audited occurrence', () => {
  const [added] = literalTsxLaunches('new.test.ts', `spawn('tsx', ['child.ts'], {env: {PATH: '/bin'}});`);
  assert.ok(added);
  assert.deepEqual(unreviewedLaunches([added], [added]), []);
  assert.deepEqual(unreviewedLaunches([added, added], [added]), [added]);
});

test('a new test file with a literal tsx launch and a hand-built environment is unreviewed', () => {
  const root = mkdtempSync(join(tmpdir(), 'tsx-census-'));
  try {
    for (const dir of ['packages/example/test', 'test', 'scripts']) mkdirSync(join(root, dir), { recursive: true });
    const before = literalTsxInventory(root);
    assert.deepEqual(before, []);
    writeFileSync(join(root, 'packages/example/test/new.test.mts'), `spawn('node', ['--import', 'tsx', 'child.ts'], {env: {PATH: '/bin'}});`);
    assert.equal(unreviewedLaunches(literalTsxInventory(root), before).length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/** @type {[name: string, file: string, source: string][]} */
const launchFiles = [
  ['nested build test', 'packages/example/test/build/new.test.ts', `spawn('node', ['--import', 'tsx', 'child.ts'], {env: {PATH: '/bin'}});`],
  ['nested dist test', 'packages/example/test/dist/new.test.ts', `spawn('node', ['--import', 'tsx', 'child.ts'], {env: {PATH: '/bin'}});`],
  ['nested coverage test', 'packages/example/test/coverage/new.test.ts', `spawn('node', ['--import', 'tsx', 'child.ts'], {env: {PATH: '/bin'}});`],
  ['Python test helper', 'packages/example/test/helper.py', `subprocess.run(['node', '--import', 'tsx', 'child.ts'], env={'PATH': '/bin'})`],
  ['shell test helper', 'packages/example/test/helper.sh', `env -i PATH=/bin tsx child.ts`],
  ['script test helper', 'scripts/test-helpers/helper.sh', `env -i PATH=/bin tsx child.ts`],
];
for (const [name, file, source] of launchFiles) {
  test(`census discovers a literal tsx launch in a ${name}`, () => {
    const root = mkdtempSync(join(tmpdir(), 'tsx-census-'));
    try {
      for (const dir of ['packages', 'test', 'scripts']) mkdirSync(join(root, dir), { recursive: true });
      mkdirSync(dirname(join(root, file)), { recursive: true });
      assert.deepEqual(literalTsxInventory(root), []);
      writeFileSync(join(root, file), source);
      assert.equal(literalTsxInventory(root).length, 1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test('private-core argument probes disable the shared tsx cache in their inherited environment', () => {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const source = readFileSync(join(root, 'packages/daemon/test/private-core-owner-death.real.test.ts'), 'utf8');
  const start = source.indexOf('it("reports a missing worker helper argument explicitly"');
  assert.notEqual(start, -1, 'the argument probe must remain present');
  const end = source.indexOf('\n});', start);
  assert.notEqual(end, -1, 'the argument probe must have an end');
  const probe = source.slice(start, end);
  assert.equal(literalTsxLaunches('private-core-owner-death.real.test.ts', probe).length, 2);
  assert.match(probe, /const\s+env\s*=\s*\{\s*\.\.\.inheritedTestEnv\(process\.env\),\s*TSX_DISABLE_CACHE:\s*["']1["']\s*\}/);
});

test('new literal tsx launches in test sources require a cache review', () => {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  // Review a new launch's environment and cache location before updating this inventory.
  const reviewed = JSON.parse(readFileSync(join(root, 'scripts/tsx-cache-census-baseline.json'), 'utf8'));
  const actual = literalTsxInventory(root);
  assert.ok(actual.length > 50, 'positive control: the scanner sees the existing test launches');
  assert.deepEqual(unreviewedLaunches(actual, reviewed), []);
});
