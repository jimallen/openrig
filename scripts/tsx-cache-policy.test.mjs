import { strict as assert } from 'node:assert';
import { mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { scrubInheritedGitEnv } from "./hermetic-fixture-git-env.mjs";

scrubInheritedGitEnv();


test('repository test runner starts TypeScript children without the shared disk cache', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'openrig-tsx-cache-repo-test-'));
  try {
    for (const mode of ['control', 'inherited']) {
      const dir = path.join(root, mode); mkdirSync(dir);
      const fixture = path.join(dir, 'fixture.ts');
      writeFileSync(fixture, 'const n: number = 42; console.log(n);\n');
      /** @type {NodeJS.ProcessEnv} */
      const env = { ...process.env, TMPDIR: dir, TMP: dir, TEMP: dir };
      if (mode === 'control') delete env['TSX_DISABLE_CACHE'];
      const child = spawnSync(process.execPath, ['--import', 'tsx', fixture], { env, encoding: 'utf8' });
      assert.equal(child.status, 0, child.stderr);
      assert.equal(child.stdout.trim(), '42');
      const cache = readdirSync(dir).filter((entry) => entry.startsWith('tsx-'));
      assert.equal(cache.length, mode === 'control' ? 1 : 0);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
