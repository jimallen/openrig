import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { scrubInheritedGitEnv } from "./hermetic-fixture-git-env.mjs";

scrubInheritedGitEnv();


const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const vitest = join(root, "node_modules/vitest/vitest.mjs");

/** The environment of an inner vitest run: the parent's, less the seat's OpenRig, hc and colour settings, and less every `VITEST`
 *  setting. Each inner run below means one worker and says so with --maxWorkers=1; vitest lets VITEST_MAX_WORKERS (which the merge
 *  gate exports for the whole run) override that flag, and two "one at a time" files then run at once (workspaces-ck67). */
function innerEnv(source = process.env) {
  return Object.fromEntries(Object.entries(source).filter(([key]) => !key.startsWith("OPENRIG_") && !key.startsWith("RIGGED_") && !key.startsWith("HC_")
    && key !== "FORCE_COLOR" && key !== "NODE_OPTIONS" && key !== "VITEST" && !key.startsWith("VITEST_")));
}

test("projects receive their own resolved isolation setting", { timeout: 120000 }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "openrig-isolation-projects-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = join(dir, "vitest.config.mjs");
  writeFileSync(config, `import ${JSON.stringify(join(root, "test/hermetic-relaunch.ts"))};\nexport default { test: { projects: ["isolated/vitest.config.mjs", "reused/vitest.config.mjs"] } };\n`);
  /** @type {[name: string, isolated: boolean][]} */
  const projects = [["isolated", true], ["reused", false]];
  for (const [name, isolated] of projects) {
    const project = join(dir, name);
    mkdirSync(project);
    writeFileSync(join(project, "vitest.config.mjs"), `export default { test: { name: ${JSON.stringify(name)}, isolate: ${isolated}, globals: true, globalSetup: [${JSON.stringify(join(root, "test/hermetic-env.global.ts"))}], setupFiles: [${JSON.stringify(join(root, "test/hermetic-env.setup.ts"))}], include: ["*.test.mjs"] } };\n`);
    writeFileSync(join(project, "probe.test.mjs"), `test('project isolation', () => expect(process.env.OPENRIG_TEST_WORKER_ISOLATED).toBe(${JSON.stringify(String(isolated))}));\n`);
  }
  const env = innerEnv();
  env["NO_COLOR"] = "1";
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
  const body = `import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';\ntest('previous isolated paths are removed', () => { const marker=${JSON.stringify(marker)}; const who=marker+'.who'; const prevWho=existsSync(who)?readFileSync(who,'utf8'):null; const trace=(p)=>{ let left=null; try { const st=statSync(p); left={birthMs:st.birthtimeMs,mtimeMs:st.mtimeMs,entries:readdirSync(p)}; } catch {} return JSON.stringify({path:p,left,previous:prevWho&&JSON.parse(prevWho),current:{pid:process.pid,ppid:process.ppid,isolated:process.env.OPENRIG_TEST_WORKER_ISOLATED,nowMs:Date.now()}}); }; if(existsSync(marker)) for (const p of JSON.parse(readFileSync(marker,'utf8'))) expect(existsSync(p), trace(p)).toBe(false); writeFileSync(who, JSON.stringify({pid:process.pid,ppid:process.ppid,isolated:process.env.OPENRIG_TEST_WORKER_ISOLATED,home:process.env.OPENRIG_HOME,state:process.env.XDG_STATE_HOME,nowMs:Date.now()})); writeFileSync(marker, JSON.stringify([process.env.OPENRIG_HOME, process.env.XDG_STATE_HOME])); });\n`;
  writeFileSync(join(dir, "first.test.mjs"), body);
  writeFileSync(join(dir, "second.test.mjs"), body);
  const env = innerEnv();
  env["TMPDIR"] = tmp;
  env["NO_COLOR"] = "1";
  const result = spawnSync(process.execPath, [vitest, "run", "--maxWorkers=1", "--root", dir, "--config", config], { cwd: root, env, encoding: "utf8", timeout: 60000 });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /Test Files\s+2 passed/);
  assert.match(result.stdout, /Tests\s+2 passed/);
});

// workspaces-ck67: the merge gate exports VITEST_MAX_WORKERS for the whole run, and vitest lets that variable override --maxWorkers=1,
// so the isolated files above ran in two workers at once and one read the other's record before its cleanup. Here the worker cap is in
// the parent's environment, `a` holds its fixture home open after writing its record, and `b` waits for that record: run one at a time
// (a, then b, by name) `b` finds `a` cleaned; run together `b` finds `a`'s home still there, every time.
test("isolated files run one at a time even when the parent environment raises the worker cap", { timeout: 120000 }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "openrig-isolated-cap-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const tmp = join(dir, "x".repeat(80));
  mkdirSync(tmp);
  const config = join(dir, "vitest.config.mjs"), marker = join(dir, "a-paths");
  writeFileSync(config, `import ${JSON.stringify(join(root, "test/hermetic-relaunch.ts"))};\nimport { BaseSequencer } from ${JSON.stringify(join(root, "node_modules/vitest/dist/node.js"))};\nclass ByName extends BaseSequencer { async sort(files) { return [...files].sort((x, y) => x.moduleId.localeCompare(y.moduleId)); } }\nexport default { test: { globals: true, sequence: { sequencer: ByName }, globalSetup: [${JSON.stringify(join(root, "test/hermetic-env.global.ts"))}], setupFiles: [${JSON.stringify(join(root, "test/hermetic-env.setup.ts"))}], include: ["*.test.mjs"] } };\n`);
  writeFileSync(join(dir, "a.test.mjs"), `import { writeFileSync } from 'node:fs';\ntest('a holds its home open after writing its record', async () => { writeFileSync(${JSON.stringify(marker)}, JSON.stringify([process.env.OPENRIG_HOME, process.env.XDG_STATE_HOME])); await new Promise((r) => setTimeout(r, 1500)); });\n`);
  writeFileSync(join(dir, "b.test.mjs"), `import { existsSync, readFileSync } from 'node:fs';\ntest('b finds a cleaned', async () => { const marker=${JSON.stringify(marker)}; const until=Date.now()+20000; while (!existsSync(marker) && Date.now() < until) await new Promise((r) => setTimeout(r, 10)); expect(existsSync(marker)).toBe(true); for (const p of JSON.parse(readFileSync(marker,'utf8'))) expect(existsSync(p), p).toBe(false); });\n`);
  const env = innerEnv({ ...process.env, VITEST_MAX_WORKERS: "2" });
  env["TMPDIR"] = tmp;
  env["NO_COLOR"] = "1";
  const result = spawnSync(process.execPath, [vitest, "run", "--maxWorkers=1", "--root", dir, "--config", config], { cwd: root, env, encoding: "utf8", timeout: 60000 });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /Test Files\s+2 passed/);
  assert.match(result.stdout, /Tests\s+2 passed/);
});

/** @type {[label: string, prefix: string, field: "home" | "state"][]} */
const removalCases = [["fixture home", ".openrig-test-fixture-home-", "home"], ["short state", ".oh-", "state"]];
for (const [label, prefix, field] of removalCases) test(`${label} removal errors fail the owning file with the path and code`, { timeout: 120000 }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "openrig-cleanup-error-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const tmp = join(dir, "x".repeat(80));
  mkdirSync(tmp);
  const config = join(dir, "vitest.config.mjs"), preload = join(dir, "reject-cleanup.cjs");
  const attempts = join(dir, "attempts"), owners = join(dir, "owners");
  writeFileSync(config, `import ${JSON.stringify(join(root, "test/hermetic-relaunch.ts"))};\nexport default { test: { globals: true, globalSetup: [${JSON.stringify(join(root, "test/hermetic-env.global.ts"))}], setupFiles: [${JSON.stringify(join(root, "test/hermetic-env.setup.ts"))}], include: ["*.test.mjs"] } };\n`);
  const body = `import { appendFileSync, existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'; import { basename } from 'node:path';\ntest('previous isolated paths are removed', () => { const marker=${JSON.stringify(join(dir, "previous-paths"))}; const who=marker+'.who'; const prevWho=existsSync(who)?readFileSync(who,'utf8'):null; const trace=(p)=>{ let left=null; try { const st=statSync(p); left={birthMs:st.birthtimeMs,mtimeMs:st.mtimeMs,entries:readdirSync(p)}; } catch {} return JSON.stringify({path:p,left,previous:prevWho&&JSON.parse(prevWho),current:{pid:process.pid,ppid:process.ppid,isolated:process.env.OPENRIG_TEST_WORKER_ISOLATED,nowMs:Date.now()}}); }; if(existsSync(marker)) for (const p of JSON.parse(readFileSync(marker,'utf8'))) expect(existsSync(p), trace(p)).toBe(false); writeFileSync(who, JSON.stringify({pid:process.pid,ppid:process.ppid,isolated:process.env.OPENRIG_TEST_WORKER_ISOLATED,home:process.env.OPENRIG_HOME,state:process.env.XDG_STATE_HOME,nowMs:Date.now()})); const paths={home:process.env.OPENRIG_HOME,state:process.env.XDG_STATE_HOME}; appendFileSync(${JSON.stringify(owners)}, JSON.stringify({file:basename(import.meta.url),...paths})+'\\n'); writeFileSync(marker, JSON.stringify(Object.values(paths))); });\n`;
  writeFileSync(join(dir, "first.test.mjs"), body);
  writeFileSync(join(dir, "second.test.mjs"), body);
  writeFileSync(preload, `const fs=require('node:fs'), path=require('node:path'); const remove=fs.rmSync; fs.rmSync=function(target,...args) { if(typeof target==='string' && path.basename(target).startsWith(${JSON.stringify(prefix)})) { fs.appendFileSync(process.env.CLEANUP_ATTEMPTS,target+'\\n'); const error=new Error('synthetic removal refusal'); error.code='EBUSY'; throw error; } return remove.call(this,target,...args); };\n`);
  const env = innerEnv();
  env["TMPDIR"] = tmp;
  env["NO_COLOR"] = "1";
  env["CLEANUP_ATTEMPTS"] = attempts;
  env["NODE_OPTIONS"] = `--require=${JSON.stringify(preload)}`;
  const result = spawnSync(process.execPath, [vitest, "run", "--reporter=verbose", "--maxWorkers=1", "--root", dir, "--config", config], { cwd: root, env, encoding: "utf8", timeout: 60000 });
  const records = readFileSync(owners, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  const owner = records[0];
  const failedPath = owner[field];
  assert.ok(readFileSync(attempts, "utf8").split("\n").includes(failedPath));
  assert.equal(result.status, 1, result.stderr || result.stdout);
  const output = result.stdout + result.stderr;
  assert.ok(output.includes(`FAIL  ${owner.file}`), output);
  assert.ok(output.includes(failedPath), output);
  assert.ok(output.includes(`${failedPath} (EBUSY)`), output);
});

/** @type {[label: string, isolateConfig: string, extraArgs: string[]][]} */
const reuseCases = [["CLI", "", ["--isolate=false"]], ["config", "isolate: false,", []]];
for (const [label, isolateConfig, extraArgs] of reuseCases) test(`a reused worker retains registered short state through later files (${label})`, { timeout: 120000 }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "openrig-short-state-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const tmp = join(dir, "x".repeat(80));
  mkdirSync(tmp);
  const config = join(dir, "vitest.config.mjs"), marker = join(dir, "previous-state");
  writeFileSync(config, `import ${JSON.stringify(join(root, "test/hermetic-relaunch.ts"))};\nexport default { test: { globals: true, globalSetup: [${JSON.stringify(join(root, "test/hermetic-env.global.ts"))}], setupFiles: [${JSON.stringify(join(root, "test/hermetic-env.setup.ts"))}], ${isolateConfig} include: ["*.test.mjs"] } };\n`);
  const body = `import { existsSync, readFileSync, writeFileSync } from 'node:fs'; import { basename } from 'node:path';\ntest('short state remains live', () => { const marker=${JSON.stringify(marker)}; const current=process.env.XDG_STATE_HOME; expect(basename(current)).toMatch(/^\\.oh-/); if(existsSync(marker)) expect(existsSync(readFileSync(marker,'utf8'))).toBe(true); writeFileSync(marker,current); });\n`;
  writeFileSync(join(dir, "first.test.mjs"), body);
  writeFileSync(join(dir, "second.test.mjs"), body);
  const env = innerEnv();
  env["TMPDIR"] = tmp;
  env["NO_COLOR"] = "1";
  const result = spawnSync(process.execPath, [vitest, "run", ...extraArgs, "--maxWorkers=1", "--root", dir, "--config", config], {
    cwd: root, env, encoding: "utf8", timeout: 60000,
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /Test Files\s+2 passed/);
  assert.match(result.stdout, /Tests\s+2 passed/);
  assert.deepEqual(readdirSync(tmp).filter((entry) => entry.startsWith(".openrig-test-fixture-") || entry.startsWith(".oh-")), []);
});

/** @type {[label: string, prefix: string, errorMessage: string][]} */
const registrationCases = [
  ["short state", ".oh-", "Cannot register the test fixture state directory for global cleanup"],
  ["fixture home", ".openrig-test-fixture-home-", "Cannot register the test fixture home for global cleanup"],
];
for (const [label, prefix, errorMessage] of registrationCases) test(`${label} registration failure removes the directory and fails closed`, { timeout: 120000 }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "openrig-short-state-error-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const tmp = join(dir, "x".repeat(80));
  mkdirSync(tmp);
  const config = join(dir, "vitest.config.mjs"), preload = join(dir, "reject-state.cjs"), executed = join(dir, "executed"), log = join(dir, "preload-log");
  writeFileSync(config, `import ${JSON.stringify(join(root, "test/hermetic-relaunch.ts"))};\nexport default { test: { globals: true, globalSetup: [${JSON.stringify(join(root, "test/hermetic-env.global.ts"))}], setupFiles: [${JSON.stringify(join(root, "test/hermetic-env.setup.ts"))}], include: ["*.test.mjs"] } };\n`);
  writeFileSync(join(dir, "probe.test.mjs"), `import { writeFileSync } from 'node:fs'; test('must not run', () => writeFileSync(${JSON.stringify(executed)}, 'ran'));\n`);
  writeFileSync(preload, `const fs=require('node:fs'); const path=require('node:path'); fs.appendFileSync(process.env.HERMETIC_PRELOAD_LOG,'loaded\\n'); const write=fs.writeFileSync; fs.writeFileSync=function(file,...args) { if(typeof file==='string' && path.basename(file).startsWith(${JSON.stringify(prefix)})) { fs.appendFileSync(process.env.HERMETIC_PRELOAD_LOG,'rejected\\n'); throw new Error('synthetic registration refusal'); } return write.call(this,file,...args); };\n`);
  const env = innerEnv();
  env["TMPDIR"] = tmp;
  env["NO_COLOR"] = "1";
  env["HERMETIC_PRELOAD_LOG"] = log;
  env["NODE_OPTIONS"] = `--require=${JSON.stringify(preload)}`;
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
