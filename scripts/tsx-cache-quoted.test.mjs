import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { literalTsxInventory, unreviewedLaunches } from './tsx-cache-census.mjs';
import { scrubInheritedGitEnv } from "./hermetic-fixture-git-env.mjs";

scrubInheritedGitEnv();


/** @param {string} source */
function unreviewed(source) {
  const root = mkdtempSync(join(tmpdir(), 'tsx-quoted-census-'));
  try {
    for (const dir of ['packages/example/test', 'test', 'scripts']) mkdirSync(join(root, dir), { recursive: true });
    const before = literalTsxInventory(root);
    assert.deepEqual(before, []);
    writeFileSync(join(root, 'packages/example/test/new.test.ts'), source);
    return unreviewedLaunches(literalTsxInventory(root), before);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

for (const launcher of ['direct', 'shell']) {
  for (const quote of ["'", '"']) {
    for (const option of ['split', 'equals']) {
      for (const specifier of ['tsx', 'tsx/esm']) {
        test(`ratchet catches ${launcher} ${option} ${quote} quoted ${specifier}`, () => {
          const argument = option === 'split' ? `--import ${quote}${specifier}${quote}` : `--import=${quote}${specifier}${quote}`;
          const command = `node ${argument} child.ts`;
          const source = launcher === 'direct'
            ? `exec(${JSON.stringify(command)}, {env:{PATH:'/bin'}});`
            : `spawn('/bin/sh', ['-c', ${JSON.stringify(command)}], {env:{PATH:'/bin'}});`;
          assert.equal(unreviewed(source).length, 1);
        });
      }
    }
  }
}

test('ratchet controls: unquoted launch is reported and unrelated command is not', () => {
  assert.equal(unreviewed(`exec('node --import tsx/esm child.ts', {env:{PATH:'/bin'}});`).length, 1);
  assert.equal(unreviewed(`exec('git status', {env:{PATH:'/bin'}});`).length, 0);
  assert.equal(unreviewed(`exec("echo '--import=tsx'", {env:{PATH:'/bin'}});`).length, 0);
  assert.equal(unreviewed(`exec("node --import 'tsx-other' child.ts", {env:{PATH:'/bin'}});`).length, 0);
  assert.equal(unreviewed(`exec('node --import tsx/foo=bar child.ts', {env:{PATH:"/bin"}});`).length, 1);
  assert.equal(unreviewed('// no launch').length, 0);
});

test('shell comments are data', () => {
  const comment = "echo ok # node --import 'tsx/esm'";
  assert.equal(unreviewed(`exec(${JSON.stringify(comment)}, {env:{PATH:'/bin'}});`).length, 0);
});

test('a launch after a shell comment newline remains visible', () => {
  const after = "echo ok # ignored\nnode --import 'tsx/esm' child.ts";
  assert.equal(unreviewed(`exec(${JSON.stringify(after)}, {env:{PATH:'/bin'}});`).length, 1);
});

// The bounded lexer does not parse here-document bodies; keep this cost explicit.
test('a quoted launch in here-document data is conservatively inventoried', () => {
  const command = "cat <<'END'\nnode --import 'tsx/esm' child.ts\nEND";
  assert.equal(unreviewed(`exec(${JSON.stringify(command)}, {env:{PATH:'/bin'}});`).length, 1);
});
