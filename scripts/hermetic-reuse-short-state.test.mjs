import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const vitest = join(root, "node_modules/vitest/vitest.mjs");

test("projects receive their own resolved isolation setting", { timeout: 120000 }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "openrig-isolation-projects-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = join(dir, "vitest.config.mjs");
  writeFileSync(config, `import ${JSON.stringify(join(root, "test/hermetic-relaunch.ts"))};\nexport default { test: { projects: ["isolated/vitest.config.mjs", "reused/vitest.config.mjs"] } };\n`);
  for (const [name, isolated] of [["isolated", true], ["reused", false]]) {
    const project = join(dir, name);
    mkdirSync(project);
    writeFileSync(join(project, "vitest.config.mjs"), `export default { test: { name: ${JSON.stringify(name)}, isolate: ${isolated}, globals: true, globalSetup: [${JSON.stringify(join(root, "test/hermetic-env.global.ts"))}], setupFiles: [${JSON.stringify(join(root, "test/hermetic-env.setup.ts"))}], include: ["*.test.mjs"] } };\n`);
    writeFileSync(join(project, "probe.test.mjs"), `test('project isolation', () => expect(process.env.OPENRIG_TEST_WORKER_ISOLATED).toBe(${JSON.stringify(String(isolated))}));\n`);
  }
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("OPENRIG_") && !key.startsWith("RIGGED_") && !key.startsWith("HC_") && key !== "FORCE_COLOR" && key !== "NODE_OPTIONS"));
  env.NO_COLOR = "1";
  const result = spawnSync(process.execPath, [vitest, "run", "--maxWorkers=1", "--root", dir, "--config", config], { cwd: root, env, encoding: "utf8", timeout: 60000 });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /Test Files\s+2 passed/);
  assert.match(result.stdout, /Tests\s+2 passed/);
});

test("isolated files clean registered fixture homes and short state before the next file", { timeout: 120000 }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "openrig-isolated-cleanup-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const tmp = join(dir, "x".repeat(80));
  mkdirSync(tmp);
  const config = join(dir, "vitest.config.mjs"), marker = join(dir, "previous-paths");
  writeFileSync(config, `import ${JSON.stringify(join(root, "test/hermetic-relaunch.ts"))};\nexport default { test: { globals: true, globalSetup: [${JSON.stringify(join(root, "test/hermetic-env.global.ts"))}], setupFiles: [${JSON.stringify(join(root, "test/hermetic-env.setup.ts"))}], include: ["*.test.mjs"] } };\n`);
  const body = `import { existsSync, readFileSync, writeFileSync } from 'node:fs';\ntest('previous isolated paths are removed', () => { const marker=${JSON.stringify(marker)}; if(existsSync(marker)) for (const p of JSON.parse(readFileSync(marker,'utf8'))) expect(existsSync(p)).toBe(false); writeFileSync(marker, JSON.stringify([process.env.OPENRIG_HOME, process.env.XDG_STATE_HOME])); });\n`;
  writeFileSync(join(dir, "first.test.mjs"), body);
  writeFileSync(join(dir, "second.test.mjs"), body);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("OPENRIG_") && !key.startsWith("RIGGED_") && !key.startsWith("HC_") && key !== "FORCE_COLOR" && key !== "NODE_OPTIONS"));
  env.TMPDIR = tmp;
  env.NO_COLOR = "1";
  const result = spawnSync(process.execPath, [vitest, "run", "--maxWorkers=1", "--root", dir, "--config", config], { cwd: root, env, encoding: "utf8", timeout: 60000 });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /Test Files\s+2 passed/);
  assert.match(result.stdout, /Tests\s+2 passed/);
});

for (const [label, isolateConfig, extraArgs] of [["CLI", "", ["--isolate=false"]], ["config", "isolate: false,", []]]) test(`a reused worker retains registered short state through later files (${label})`, { timeout: 120000 }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "openrig-short-state-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const tmp = join(dir, "x".repeat(80));
  mkdirSync(tmp);
  const config = join(dir, "vitest.config.mjs"), marker = join(dir, "previous-state");
  writeFileSync(config, `import ${JSON.stringify(join(root, "test/hermetic-relaunch.ts"))};\nexport default { test: { globals: true, globalSetup: [${JSON.stringify(join(root, "test/hermetic-env.global.ts"))}], setupFiles: [${JSON.stringify(join(root, "test/hermetic-env.setup.ts"))}], ${isolateConfig} include: ["*.test.mjs"] } };\n`);
  const body = `import { existsSync, readFileSync, writeFileSync } from 'node:fs'; import { basename } from 'node:path';\ntest('short state remains live', () => { const marker=${JSON.stringify(marker)}; const current=process.env.XDG_STATE_HOME; expect(basename(current)).toMatch(/^\\.oh-/); if(existsSync(marker)) expect(existsSync(readFileSync(marker,'utf8'))).toBe(true); writeFileSync(marker,current); });\n`;
  writeFileSync(join(dir, "first.test.mjs"), body);
  writeFileSync(join(dir, "second.test.mjs"), body);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("OPENRIG_") && !key.startsWith("RIGGED_") && !key.startsWith("HC_") && key !== "FORCE_COLOR" && key !== "NODE_OPTIONS"));
  env.TMPDIR = tmp;
  env.NO_COLOR = "1";
  const result = spawnSync(process.execPath, [vitest, "run", ...extraArgs, "--maxWorkers=1", "--root", dir, "--config", config], {
    cwd: root, env, encoding: "utf8", timeout: 60000,
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /Test Files\s+2 passed/);
  assert.match(result.stdout, /Tests\s+2 passed/);
  assert.deepEqual(readdirSync(tmp).filter((entry) => entry.startsWith(".openrig-test-fixture-") || entry.startsWith(".oh-")), []);
});

for (const [label, prefix, errorMessage] of [
  ["short state", ".oh-", "Cannot register the test fixture state directory for global cleanup"],
  ["fixture home", ".openrig-test-fixture-home-", "Cannot register the test fixture home for global cleanup"],
]) test(`${label} registration failure removes the directory and fails closed`, { timeout: 120000 }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "openrig-short-state-error-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const tmp = join(dir, "x".repeat(80));
  mkdirSync(tmp);
  const config = join(dir, "vitest.config.mjs"), preload = join(dir, "reject-state.cjs"), executed = join(dir, "executed"), log = join(dir, "preload-log");
  writeFileSync(config, `import ${JSON.stringify(join(root, "test/hermetic-relaunch.ts"))};\nexport default { test: { globals: true, globalSetup: [${JSON.stringify(join(root, "test/hermetic-env.global.ts"))}], setupFiles: [${JSON.stringify(join(root, "test/hermetic-env.setup.ts"))}], include: ["*.test.mjs"] } };\n`);
  writeFileSync(join(dir, "probe.test.mjs"), `import { writeFileSync } from 'node:fs'; test('must not run', () => writeFileSync(${JSON.stringify(executed)}, 'ran'));\n`);
  writeFileSync(preload, `const fs=require('node:fs'); const path=require('node:path'); fs.appendFileSync(process.env.HERMETIC_PRELOAD_LOG,'loaded\\n'); const write=fs.writeFileSync; fs.writeFileSync=function(file,...args) { if(typeof file==='string' && path.basename(file).startsWith(${JSON.stringify(prefix)})) { fs.appendFileSync(process.env.HERMETIC_PRELOAD_LOG,'rejected\\n'); throw new Error('synthetic registration refusal'); } return write.call(this,file,...args); };\n`);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("OPENRIG_") && !key.startsWith("RIGGED_") && !key.startsWith("HC_") && key !== "FORCE_COLOR" && key !== "NODE_OPTIONS"));
  env.TMPDIR = tmp;
  env.NO_COLOR = "1";
  env.HERMETIC_PRELOAD_LOG = log;
  env.NODE_OPTIONS = `--require=${JSON.stringify(preload)}`;
  const result = spawnSync(process.execPath, [vitest, "run", "--root", dir, "--config", config], {
    cwd: root, env, encoding: "utf8", timeout: 60000,
  });
  const trace = existsSync(log) ? readFileSync(log, "utf8") : "preload did not run";
  assert.equal(result.status, 1, `${result.stderr || result.stdout}\npreload trace: ${trace}`);
  assert.match(trace, /rejected/);
  assert.ok((result.stderr + result.stdout).includes(errorMessage), result.stderr + result.stdout);
  assert.equal(existsSync(executed), false);
  assert.deepEqual(readdirSync(tmp).filter((entry) => entry.startsWith(".openrig-test-fixture-") || entry.startsWith(".oh-")), []);
});
