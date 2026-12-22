import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { scrubInheritedGitEnv } from "./hermetic-fixture-git-env.mjs";

scrubInheritedGitEnv();


const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const vitest = join(root, "node_modules/vitest/vitest.mjs");
/** The parent's environment less every `VITEST` setting: the reused-worker cases mean one worker (--maxWorkers=1), and vitest lets
 *  VITEST_MAX_WORKERS, which the merge gate exports for the whole run, override that flag (workspaces-ck67).
 *  @param {NodeJS.ProcessEnv} source */
const withoutVitestSettings = (source) => Object.fromEntries(Object.entries(source).filter(([key]) => key !== "VITEST" && !key.startsWith("VITEST_")));
/** @type {[name: string, cwd: string, args: string[], executable?: string][]} */
const cases = [
  ["root", root, ["run", "packages/daemon/test/fixtures/hermetic-relaunch/probe.test.ts"]],
  ["daemon", join(root, "packages/daemon"), ["run", "test/fixtures/hermetic-relaunch/probe.test.ts"]],
  ["daemon reused worker", join(root, "packages/daemon"), ["run", "--no-isolate", "--maxWorkers=1", "test/fixtures/hermetic-relaunch/probe.test.ts", "test/parent-session-env.test.ts"]],
  ["daemon reused worker isolate=false", join(root, "packages/daemon"), ["run", "--isolate=false", "--maxWorkers=1", "test/fixtures/hermetic-relaunch/probe.test.ts", "test/parent-session-env.test.ts"]],
  ["daemon opt-in", join(root, "packages/daemon"), ["run", "-c", "vitest.opt-in.config.ts", "test/fixtures/hermetic-relaunch/probe.test.ts"]],
  ["cli", join(root, "packages/cli"), ["run", "test/fixtures/hermetic-relaunch/probe.test.ts"]],
  ["cli opt-in", join(root, "packages/cli"), ["run", "-c", "vitest.opt-in.config.ts", "test/fixtures/hermetic-relaunch/probe.test.ts"]],
  ["tui", join(root, "packages/tui"), ["run", "test/fixtures/hermetic-relaunch/probe.test.ts"]],
  ["npm test", join(root, "packages/cli"), ["run", "test", "--", "test/fixtures/hermetic-relaunch/probe.test.ts"], "npm"],
  ["npm exec", join(root, "packages/daemon"), ["exec", "--", "vitest", "run", "test/fixtures/hermetic-relaunch/probe.test.ts"], "npm"],
];

for (const [name, cwd, args, executable] of cases) {
  test(`${name}: relaunches with filtered selectors and preserves status`, { timeout: 120000 }, (t) => {
    const dir = mkdtempSync(join(tmpdir(), "openrig-relaunch-test-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const log = join(dir, "launches.jsonl"), workers = join(dir, "workers"), preload = join(dir, "preload.cjs");
    writeFileSync(preload, `const fs=require('node:fs'); if(process.argv[1] && fs.realpathSync(process.argv[1]).endsWith('/vitest/vitest.mjs')) fs.appendFileSync(process.env.HERMETIC_PROBE_LOG, JSON.stringify({openrig:process.env.OPENRIG_ZZ_FUTURE ?? null,hc:process.env.HC_ZZ_FUTURE ?? null,rigged:process.env.RIGGED_ZZ_FUTURE ?? null})+'\\n'); else if(process.argv[1] && fs.realpathSync(process.argv[1]).endsWith('/vitest/dist/workers/forks.js')) fs.appendFileSync(process.env.HERMETIC_PROBE_WORKERS, process.pid+'\\n');`);
    const env = { ...withoutVitestSettings(process.env), TMPDIR: dir, OPENRIG_ZZ_FUTURE: "sentinel", HC_ZZ_FUTURE: "sentinel", RIGGED_ZZ_FUTURE: "sentinel", OPENRIG_TEST_RELAUNCH_CONTROL: "kept", HERMETIC_PROBE_CONTROL: "kept", HERMETIC_PROBE_LOG: log, HERMETIC_PROBE_WORKERS: workers, NODE_OPTIONS: `--require=${preload}` };
    /** @param {NodeJS.ProcessEnv} [extra] */
    const run = (extra = {}) => {
      /** @type {import("node:child_process").SpawnSyncOptionsWithStringEncoding} */
      const options = { cwd, env: { ...env, ...extra }, encoding: "utf8", timeout: 60000 };
      return executable === "npm"
        ? spawnSync("npm", args, options)
        : spawnSync(process.execPath, [vitest, ...args], options);
    };
    const ok = run();
    assert.equal(ok.status, 0, ok.stderr || ok.stdout);
    const launches = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(launches, [{ openrig: "sentinel", hc: "sentinel", rigged: "sentinel" }, { openrig: null, hc: null, rigged: null }]);
    // workspaces-ck67: a reused-worker case means both files in ONE worker (the setup's reused-worker path); a worker cap inherited
    // from the parent (the merge gate exports VITEST_MAX_WORKERS) would split them across workers and leave that path untested.
    if (args.includes("--no-isolate") || args.includes("--isolate=false")) assert.equal(readFileSync(workers, "utf8").trim().split("\n").length, 1, `workers: ${readFileSync(workers, "utf8")}`);
    const failing = run({ HERMETIC_PROBE_FAIL: "yes" });
    assert.equal(failing.status, 1, failing.stderr || failing.stdout);
    assert.deepEqual(readdirSync(dir).filter((entry) => entry.startsWith(".openrig-test-fixture-")), []);
  });
}

test("env-file selector fails closed after one bounded relaunch", { timeout: 120000 }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "openrig-relaunch-env-file-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = join(dir, "launches"), preload = join(dir, "preload.cjs"), envFile = join(dir, "selectors.env");
  writeFileSync(envFile, "OPENRIG_ZZ_LOOP=1\n");
  // The cap makes a regression bounded even when every descendant rereads the env file.
  writeFileSync(preload, `const fs=require('node:fs'); if(process.argv[1] && fs.realpathSync(process.argv[1]).endsWith('/vitest/vitest.mjs')) { fs.appendFileSync(process.env.HERMETIC_PROBE_LOG, 'launch\\n'); if(fs.readFileSync(process.env.HERMETIC_PROBE_LOG,'utf8').trim().split('\\n').length > 2) process.exit(97); }`);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("OPENRIG_") && !key.startsWith("RIGGED_") && !key.startsWith("HC_")));
  Object.assign(env, { HERMETIC_PROBE_LOG: log, NODE_OPTIONS: `--require=${preload}` });
  const result = spawnSync(process.execPath, [`--env-file=${envFile}`, vitest, "run", "test/fixtures/hermetic-relaunch/probe.test.ts"], {
    cwd: join(root, "packages/daemon"), env, encoding: "utf8", timeout: 60000,
  });
  assert.equal(result.status, 1, result.stderr || result.stdout);
  assert.match(result.stderr + result.stdout, /OPENRIG_ZZ_LOOP/);
  assert.match(result.stderr + result.stdout, /re-added after filtering/i);
  assert.equal(readFileSync(log, "utf8"), "launch\nlaunch\n");
});

test("a signal sent to the relaunched child reaches the caller as 128 plus the signal", { timeout: 120000 }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "openrig-relaunch-signal-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const marker = join(dir, "started"), preload = join(dir, "preload.cjs");
  writeFileSync(preload, `const fs=require('node:fs'); if(process.argv[1] && fs.realpathSync(process.argv[1]).endsWith('/vitest/vitest.mjs')) { if(fs.existsSync(process.env.HERMETIC_PROBE_LOG)) process.kill(process.pid,'SIGTERM'); else fs.writeFileSync(process.env.HERMETIC_PROBE_LOG,'started'); }`);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("OPENRIG_") && !key.startsWith("RIGGED_") && !key.startsWith("HC_")));
  Object.assign(env, { OPENRIG_ZZ_FUTURE: "sentinel", HERMETIC_PROBE_LOG: marker, NODE_OPTIONS: `--require=${preload}` });
  const result = spawnSync(process.execPath, [vitest, "run", "test/fixtures/hermetic-relaunch/probe.test.ts"], {
    cwd: join(root, "packages/daemon"), env, encoding: "utf8", timeout: 60000,
  });
  assert.equal(result.status, 143, result.stderr || result.stdout);
});

test("a nested Vitest run gets its own relaunch allowance", { timeout: 180000 }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "openrig-relaunch-nested-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("OPENRIG_") && !key.startsWith("RIGGED_") && !key.startsWith("HC_")));
  Object.assign(env, { TMPDIR: dir, OPENRIG_ZZ_FUTURE: "sentinel" });
  const result = spawnSync(process.execPath, [vitest, "run", "test/fixture-home-cleanup.test.ts"], {
    cwd: join(root, "packages/daemon"), env, encoding: "utf8", timeout: 150000,
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.deepEqual(readdirSync(dir).filter((entry) => entry.startsWith(".openrig-test-fixture-")), []);
});

test("setup refuses an unfiltered environment before a test runs", { timeout: 120000 }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "openrig-relaunch-assert-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const marker = join(dir, "executed"), config = join(dir, "vitest.config.mjs");
  writeFileSync(config, `export default { test: { globals: true, setupFiles: [${JSON.stringify(join(root, "test/hermetic-env.setup.ts"))}], include: ["probe.test.mjs"] } };`);
  writeFileSync(join(dir, "probe.test.mjs"), `import { writeFileSync } from 'node:fs'; test('should not run', () => writeFileSync(${JSON.stringify(marker)}, 'ran'));`);
  const result = spawnSync(process.execPath, [vitest, "run", "--root", dir, "--config", config], {
    cwd: root, env: { ...process.env, OPENRIG_ZZ_FUTURE: "sentinel", HC_ZZ_FUTURE: "sentinel" }, encoding: "utf8", timeout: 60000,
  });
  assert.equal(result.status, 1, result.stderr || result.stdout);
  assert.match(result.stderr + result.stdout, /Inherited test environment selectors:/);
  assert.match(result.stderr + result.stdout, /OPENRIG_ZZ_FUTURE/);
  assert.match(result.stderr + result.stdout, /HC_ZZ_FUTURE/);
  assert.throws(() => readFileSync(marker), { code: "ENOENT" });
});

test("a clean environment runs without an extra Vitest process", { timeout: 120000 }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "openrig-relaunch-clean-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = join(dir, "launches"), preload = join(dir, "preload.cjs");
  writeFileSync(preload, `const fs=require('node:fs'); if(process.argv[1] && fs.realpathSync(process.argv[1]).endsWith('/vitest/vitest.mjs')) fs.appendFileSync(process.env.HERMETIC_PROBE_LOG, 'launch\\n');`);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("OPENRIG_") && !key.startsWith("RIGGED_") && !key.startsWith("HC_")));
  Object.assign(env, { HERMETIC_PROBE_LOG: log, NODE_OPTIONS: `--require=${preload}` });
  const result = spawnSync(process.execPath, [vitest, "run", "test/fixtures/hermetic-relaunch/probe.test.ts"], {
    cwd: join(root, "packages/daemon"), env, encoding: "utf8", timeout: 60000,
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(readFileSync(log, "utf8"), "launch\n");
});
