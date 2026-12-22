import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import { scrubInheritedGitEnv } from "./hermetic-fixture-git-env.mjs";

scrubInheritedGitEnv();


/** @import { TestContext } from "node:test" */

/** @typedef {ReturnType<typeof fixture>} Fixture */

const script = path.join(import.meta.dirname, "install.sh");
const source = fs.readFileSync(script, "utf8");
const nodeAdvice = [
  "Node.js 22, 24 or 26 with npm",
  "Distribution packages can be older; check node --version.",
  "official Node installer",
  "Linux route (NodeSource or nvm)",
  "https://github.com/mvschwarz/openrig/blob/main/docs/reference/getting-started.md",
];

/**
 * @param {TestContext} t
 * @param {Record<string, string>} [overrides]
 */
function fixture(t, overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openrig-install-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, "tools");
  const prefix = path.join(dir, "npm prefix with spaces");
  const modules = path.join(dir, "global modules with spaces");
  const checker = path.join(modules, "@openrig", "cli", "scripts", "check-abi.mjs");
  fs.mkdirSync(bin);
  fs.mkdirSync(path.join(prefix, "bin"), { recursive: true });
  fs.mkdirSync(path.dirname(checker), { recursive: true });
  fs.writeFileSync(checker, `import fs from "node:fs";
fs.appendFileSync(process.env.TEST_LOG, "abi:check\\n");
console.log("ABI native output");
console.error("ABI native detail");
process.exitCode = Number(process.env.ABI_EXIT || 0);
`);
  /**
   * @param {string} file
   * @param {string} body
   */
  const write = (file, body) => fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  // A node -e script is logged as one entry ("node:-e"), not its lines.
  write(path.join(bin, "node"), 'if [ "$1" = -e ]; then printf "node:-e\\n" >>"$TEST_LOG"; else printf "node:%s\\n" "$*" >>"$TEST_LOG"; fi; if [ "$1" = --version ]; then printf "v22.22.1\\n"; else exec "$TEST_NODE" "$@"; fi');
  write(path.join(bin, "npm"), `
printf 'npm:%s\n' "$*" >>"$TEST_LOG"
case "$*" in
  --version) printf '%s\n' "$TEST_NPM_VERSION" ;;
  'install -g @openrig/cli')
    printf 'npm-umask:%s\n' "$(umask)" >>"$TEST_LOG"
    if [ "$SKIP_POSTINSTALL" = 1 ]; then printf 'npm warn install-scripts postinstall skipped\n' >&2; fi
    printf 'npm native output\n'; printf 'npm native error\n' >&2; exit "\${INSTALL_EXIT:-0}" ;;
  'prefix -g') printf '%s\n' "$TEST_PREFIX"; exit "\${PREFIX_EXIT:-0}" ;;
  'root -g') printf '%s\n' "$TEST_MODULES"; exit "\${ROOT_EXIT:-0}" ;;
  *) exit 90 ;;
esac`);
  write(path.join(bin, "rig"), 'printf "STALE\\n" >>"$TEST_LOG"; exit 91');
  write(path.join(prefix, "bin", "rig"), `
printf 'installed:%s\n' "$*" >>"$TEST_LOG"
# Any available stdin would be an implicit answer or unconsumed script bytes.
if read -r answer; then printf 'unexpected stdin\n' >&2; exit 92; fi
case "$*" in
  'setup --dry-run') printf 'setup preview\n'; exit "\${PREVIEW_EXIT:-0}" ;;
  setup) printf 'setup-umask:%s\n' "$(umask)" >>"$TEST_LOG"; printf 'setup native output\n'; printf 'setup native error\n' >&2
    printf 'Next steps: choose providers, then rig up\n'; exit "\${SETUP_EXIT:-0}" ;;
  *) exit 93 ;;
esac`);
  /** @type {{ PATH: string, TEST_LOG: string, [name: string]: string }} */
  const env = { PATH: bin, HOME: dir, TEST_PREFIX: prefix, TEST_MODULES: modules, TEST_NODE: process.execPath, TEST_NPM_VERSION: "10.9.4", TEST_LOG: path.join(dir, "calls"), ...overrides };
  const pkg = path.join(modules, "@openrig", "cli");
  return { dir, bin, prefix, checker, pkg, env,
    calls: () => fs.existsSync(env.TEST_LOG) ? fs.readFileSync(env.TEST_LOG, "utf8").trim().split("\n") : [],
    // The call log without the umask lines (rows about the umask read those themselves).
    steps: () => (fs.existsSync(env.TEST_LOG) ? fs.readFileSync(env.TEST_LOG, "utf8").trim().split("\n") : []).filter(x => !/^(npm|setup)-umask:/.test(x)),
    /** @param {...string} args */
    run: (...args) => spawnSync("/bin/sh", [script, ...args], { env, encoding: "utf8", timeout: 10000 }),
    /**
     * @param {string} mask
     * @param {...string} args
     */
    runUnderUmask: (mask, ...args) => spawnSync("/bin/sh", ["-c", `umask ${mask}; exec /bin/sh "$0" "$@"`, script, ...args], { env, encoding: "utf8", timeout: 10000 }),
  };
}

test("dry run needs no tools and only prints the complete plan", t => {
  const syntax = spawnSync("/bin/sh", ["-n", script], { encoding: "utf8" });
  assert.equal(syntax.status, 0, syntax.stderr);
  const f = fixture(t);
  f.env.PATH = path.join(f.dir, "absent");
  const r = f.run("--dry-run");
  assert.equal(r.status, 0, r.stderr);
  for (const text of ["[1/4]", "npm install -g @openrig/cli", "under umask 022", "Remove group and other write from the installed package: each entry opened without following a link and changed on its descriptor;", "a hard-linked file or another user's entry stops the install. Never run as root.", "after rig daemon start, rig doctor must pass spec_source_folders", "npm root -g", "scripts/check-abi.mjs", "even if npm skipped postinstall", "rig setup --dry-run", "[4/4] rig setup", "both Claude Code and Codex", "rig setup installs herdr by default", "unavailable herdr install is a warning", "rig setup --ghostty attempts it after acceptance", "launch a team or open a kernel conversation", "Dry run:", ...nodeAdvice]) assert.ok(r.stdout.includes(text), text);
  assert.deepEqual(f.calls(), []);
});

for (const tool of ["node", "npm"]) test(`missing ${tool} reports the prerequisite step`, t => {
  const f = fixture(t);
  fs.unlinkSync(path.join(f.bin, tool));
  const r = f.run();
  assert.equal(r.status, 127);
  assert.match(r.stderr, new RegExp(`Missing prerequisite: ${tool}`));
  for (const text of nodeAdvice) assert.ok(r.stderr.includes(text), text);
  assert.match(r.stderr, /FAILED \[1\/4\].*exit 127/);
  assert.deepEqual(f.calls(), []);
});

/** @typedef {[variable: string, code: number, step: number, command: string]} FailureCase */

/** @type {FailureCase[]} */
const failureCases = [
  ["INSTALL_EXIT", 37, 2, "npm install -g @openrig/cli"],
  ["PREFIX_EXIT", 38, 2, "npm prefix -g"],
  ["ROOT_EXIT", 45, 2, "npm root -g"],
  ["ABI_EXIT", 44, 2, "check-abi.mjs"],
  ["PREVIEW_EXIT", 39, 3, "setup --dry-run"],
  ["SETUP_EXIT", 40, 4, "setup"],
];
for (const [variable, code, step, command] of failureCases) test(`${command} failure preserves status and native output`, t => {
  const f = fixture(t, { [variable]: String(code) });
  const r = f.run();
  assert.equal(r.status, code, r.stderr);
  assert.ok(r.stderr.includes(`FAILED [${step}/4]`), r.stderr);
  assert.ok(r.stderr.includes(command), r.stderr);
  assert.ok(r.stderr.includes(`exit ${code}`), r.stderr);
  assert.match(r.stdout, /npm native output/);
  assert.match(r.stderr, /npm native error/);
  assert.ok(!r.stdout.includes("Follow the next steps"));
  if (step < 4) assert.ok(!f.calls().includes("installed:setup"));
  if (variable === "ABI_EXIT") {
    assert.match(r.stdout, /ABI native output/);
    assert.match(r.stderr, /ABI native detail/);
    assert.ok(!r.stdout.includes("Node/SQLite compatibility check passed."));
    assert.ok(!f.calls().includes("installed:setup --dry-run"));
  }
});

test("installed rig wins over stale PATH and a prefix containing spaces works", t => {
  const f = fixture(t);
  const r = f.run();
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(f.steps(), ["node:--version", "node:-e", "npm:--version", "npm:install -g @openrig/cli", "npm:prefix -g", "npm:root -g", "node:-e", `node:${f.checker}`, "abi:check", "installed:setup --dry-run", "installed:setup"]);
  assert.match(r.stdout, /choose providers, then rig up/);
  assert.match(r.stderr, /setup native error/);
});

test("skipped npm postinstall still checks the installed package before setup", t => {
  const f = fixture(t, { SKIP_POSTINSTALL: "1", TEST_NPM_VERSION: "11.19.0" });
  const r = f.run();
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /npm warn install-scripts postinstall skipped/);
  assert.match(r.stdout, /Node\/SQLite compatibility check passed\./);
  const calls = f.calls();
  assert.equal(calls.filter(x => x === "abi:check").length, 1);
  assert.ok(calls.indexOf("abi:check") < calls.indexOf("installed:setup --dry-run"));
});

test("missing installed checker is explicitly skipped without claiming success", t => {
  const f = fixture(t);
  fs.unlinkSync(f.checker);
  const r = f.run();
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /Node\/SQLite compatibility check SKIPPED: installed checker not found/);
  assert.ok(!r.stdout.includes("Node/SQLite compatibility check passed."));
  assert.ok(!f.calls().includes("abi:check"));
  assert.ok(f.calls().includes("installed:setup"));
});

test("missing installed executable never falls back to a stale rig", t => {
  const f = fixture(t);
  fs.unlinkSync(path.join(f.prefix, "bin", "rig"));
  const r = f.run();
  assert.equal(r.status, 127);
  assert.match(r.stderr, /FAILED \[2\/4\] locate installed rig/);
  assert.ok(!f.calls().includes("STALE"));
});

test("the actual HTTP download piped to sh preserves setup failure", async t => {
  const f = fixture(t, { SETUP_EXIT: "43" });
  const curl = spawnSync("/bin/sh", ["-c", "command -v curl"], { encoding: "utf8" });
  assert.equal(curl.status, 0, "curl is required for the pipe control");
  fs.symlinkSync(curl.stdout.trim(), path.join(f.bin, "curl"));
  const server = http.createServer((_req, res) => res.end(source));
  await new Promise(resolve => server.listen(0, "127.0.0.1", () => resolve(undefined)));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const address = server.address();
  assert.ok(address !== null && typeof address === "object", "the server listens on a port");
  const url = `http://127.0.0.1:${address.port}/install.sh`;
  const child = spawn("/bin/sh", ["-c", 'curl -fsS --max-time 5 "$1" | /bin/sh', "pipe-test", url], { env: f.env, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "", stderr = "";
  child.stdout.on("data", b => { stdout += b; });
  child.stderr.on("data", b => { stderr += b; });
  const timer = setTimeout(() => child.kill("SIGKILL"), 10000);
  t.after(() => clearTimeout(timer));
  const status = await new Promise((resolve, reject) => { child.on("error", reject); child.on("close", resolve); });
  assert.equal(status, 43, stderr);
  assert.match(stdout, /setup native output/);
  assert.match(stderr, /setup native error/);
  assert.match(stderr, /FAILED \[4\/4\].*exit 43/);
  assert.ok(!f.calls().includes("STALE"));
});

// workspaces-ix8: after the release-7 deploy, the installed @openrig/cli was 0775 (an npm global install under umask 002), and a launch
// refused the specs it ships (rig doctor spec_source_folders FAIL, startup_source_untrusted).
/** @param {string} p */
const mode = (p) => fs.lstatSync(p).mode & 0o777;

test("a group-writable installed package is narrowed: files and folders lose group and other write, links and what they name do not change", t => {
  const f = fixture(t);
  const specs = path.join(f.pkg, "daemon", "specs");
  fs.mkdirSync(specs, { recursive: true });
  const spec = path.join(specs, "rig.yaml");
  fs.writeFileSync(spec, "name: x\n");
  const open = path.join(f.pkg, "open.txt");
  fs.writeFileSync(open, "x\n");
  // What links inside the package point to, outside it: they must keep their modes.
  const outsideFile = path.join(f.dir, "outside-file");
  const outsideDir = path.join(f.dir, "outside-dir");
  fs.writeFileSync(outsideFile, "keep\n");
  fs.mkdirSync(outsideDir);
  fs.symlinkSync(outsideFile, path.join(f.pkg, "link-to-file"));
  fs.symlinkSync(outsideDir, path.join(f.pkg, "link-to-dir"));
  /** @type {Array<[string, number]>} */
  const modes = [[specs, 0o775], [path.join(f.pkg, "daemon"), 0o775], [f.pkg, 0o777], [spec, 0o664], [open, 0o666], [outsideFile, 0o666], [outsideDir, 0o777]];
  for (const [p, m] of modes) fs.chmodSync(p, m);
  const r = f.run();
  assert.equal(r.status, 0, r.stderr);
  assert.equal(mode(specs).toString(8), "755");
  assert.equal(mode(path.join(f.pkg, "daemon")).toString(8), "755");
  assert.equal(mode(f.pkg).toString(8), "755");
  assert.equal(mode(spec).toString(8), "644");
  assert.equal(mode(open).toString(8), "644");
  assert.equal(mode(outsideFile).toString(8), "666");
  assert.equal(mode(outsideDir).toString(8), "777");
  assert.ok(fs.lstatSync(path.join(f.pkg, "link-to-file")).isSymbolicLink());
  assert.ok(fs.lstatSync(path.join(f.pkg, "link-to-dir")).isSymbolicLink());
  assert.match(r.stdout, /remove group and other write from .*each entry opened without following a link and changed on its descriptor/);
});

test("npm install runs under umask 022, and the caller's own umask is back for rig setup", t => {
  const f = fixture(t);
  const r = f.runUnderUmask("002");
  assert.equal(r.status, 0, r.stderr);
  const calls = f.calls();
  assert.ok(calls.includes("npm-umask:0022"), calls.join("\n"));
  assert.ok(calls.includes("setup-umask:0002"), calls.join("\n"));
});

test("the install never runs rig doctor: its spec_source_folders row reads the daemon, which is not running yet", t => {
  const f = fixture(t);
  const r = f.run();
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!f.steps().some(x => x.startsWith("installed:doctor")), f.steps().join("\n"));
  assert.match(r.stdout, /Once the daemon runs, rig doctor must report spec_source_folders as pass/);
});

// verify-sec2 (ix8 F1): chmod by path on a hard-linked file changes the other name's file too. Any hard-linked file stops the install.
test("a hard-linked file in the installed package stops the install, named, and the other name's file is not changed", t => {
  const f = fixture(t);
  const outside = path.join(f.dir, "outside-file");
  fs.writeFileSync(outside, "keep\n");
  fs.chmodSync(outside, 0o664);
  const inPackage = path.join(f.pkg, "linked.txt");
  fs.linkSync(outside, inPackage);
  const r = f.run();
  assert.equal(r.status, 1, r.stderr);
  assert.ok(r.stderr.includes(`not narrowed: ${inPackage} is hard-linked`), r.stderr);
  assert.match(r.stderr, /FAILED \[2\/4\] narrow the installed package/);
  assert.equal(mode(outside).toString(8), "664");
  assert.ok(!f.steps().includes("installed:setup"));
});

// verify-sec2 (ix8 F3): a package root that is a link (or not a folder) stops the install; nothing behind it changes.
/** @type {Array<[string, (f: Fixture, outsideDir: string) => void]>} */
const packageRootCases = [
  ["a symbolic link to a folder", (f, outsideDir) => { fs.renameSync(f.pkg, outsideDir); fs.symlinkSync(outsideDir, f.pkg); }],
  ["a regular file", (f) => { fs.rmSync(f.pkg, { recursive: true }); fs.writeFileSync(f.pkg, "not a folder\n"); }],
];
for (const [label, make] of packageRootCases) test(`a package root that is ${label} stops the install, named, and nothing behind it changes`, t => {
  const f = fixture(t);
  const outsideDir = path.join(f.dir, "outside-dir");
  const open = path.join(f.pkg, "open.txt");
  fs.writeFileSync(open, "x\n");
  fs.chmodSync(open, 0o666);
  make(f, outsideDir);
  const r = f.run();
  assert.equal(r.status, 1, r.stderr);
  assert.ok(r.stderr.includes(`not narrowed: the installed package ${f.pkg} is not a folder (a symbolic link, or something else)`), r.stderr);
  if (fs.existsSync(path.join(outsideDir, "open.txt"))) assert.equal(mode(path.join(outsideDir, "open.txt")).toString(8), "666");
  assert.ok(!f.steps().includes("installed:setup"));
});

// Jim's decision ("Close it properly"): the race between the walk and the change is closed on the descriptor. A --require hook (scratch
// only) swaps the entry at the moment it is opened: it must be refused, and whatever the swap pointed at must keep its mode.
/**
 * @param {Fixture} f
 * @param {string} body
 */
function hook(f, body) {
  const file = path.join(f.dir, "hook.cjs");
  fs.writeFileSync(file, `const fs = require("fs"), path = require("path");\n${body}\n`);
  f.env["NODE_OPTIONS"] = `--require ${file}`;
}
/** @param {string} replace */
const swapAtOpen = (replace) => `const realOpen = fs.openSync; let done = false;
fs.openSync = function (name, ...rest) {
  if (!done && path.basename(String(name)) === "victim.txt") { done = true; ${replace} }
  return realOpen.call(this, name, ...rest);
};`;

test("an entry swapped for a link between the walk and its open is refused, and the link's target keeps its mode", t => {
  const f = fixture(t);
  const victim = path.join(f.pkg, "victim.txt");
  fs.writeFileSync(victim, "x\n");
  fs.chmodSync(victim, 0o664);
  const outside = path.join(f.dir, "outside-target");
  fs.writeFileSync(outside, "keep\n");
  fs.chmodSync(outside, 0o666);
  hook(f, swapAtOpen(`fs.unlinkSync(name); fs.symlinkSync(${JSON.stringify(outside)}, name);`));
  const r = f.run();
  assert.equal(r.status, 1, r.stderr);
  assert.ok(r.stderr.includes(`not narrowed: ${victim} changed after it was checked, or is a symbolic link (ELOOP)`), r.stderr);
  assert.equal(mode(outside).toString(8), "666");
  assert.ok(!f.steps().includes("installed:setup"));
});

test("an entry swapped for another file between the walk and its open is refused (device and inode), and that file keeps its mode", t => {
  const f = fixture(t);
  const victim = path.join(f.pkg, "victim.txt");
  fs.writeFileSync(victim, "x\n");
  fs.chmodSync(victim, 0o664);
  const other = path.join(f.dir, "other-file");
  fs.writeFileSync(other, "theirs\n");
  fs.chmodSync(other, 0o666);
  hook(f, swapAtOpen(`fs.renameSync(${JSON.stringify(other)}, name);`));
  const r = f.run();
  assert.equal(r.status, 1, r.stderr);
  assert.ok(r.stderr.includes(`not narrowed: ${victim} was swapped for another entry after it was checked`), r.stderr);
  assert.equal(mode(victim).toString(8), "666"); // the swapped-in file (now at that name) was not changed
});

test("a folder swapped for a link between its open and the chdir into it is refused, and the folder behind the link is not walked", t => {
  const f = fixture(t);
  const sub = path.join(f.pkg, "sub");
  fs.mkdirSync(sub);
  fs.chmodSync(sub, 0o775);
  const outsideDir = path.join(f.dir, "outside-dir");
  fs.mkdirSync(outsideDir);
  const inside = path.join(outsideDir, "theirs.txt");
  fs.writeFileSync(inside, "x\n");
  fs.chmodSync(inside, 0o666);
  hook(f, `const realChdir = process.chdir; let done = false;
process.chdir = function (to) {
  if (!done && to === "sub") { done = true; fs.renameSync("sub", "sub.moved"); fs.symlinkSync(${JSON.stringify(outsideDir)}, "sub"); }
  return realChdir.call(this, to);
};`);
  const r = f.run();
  assert.equal(r.status, 1, r.stderr);
  assert.ok(r.stderr.includes(`not narrowed: ${sub} was swapped after it was opened`), r.stderr);
  assert.equal(mode(inside).toString(8), "666");
});

test("a folder moved out of the package while it is walked is refused when the walk climbs back", t => {
  const f = fixture(t);
  const sub = path.join(f.pkg, "sub");
  fs.mkdirSync(sub);
  fs.writeFileSync(path.join(sub, "a.txt"), "x\n");
  const outsideDir = path.join(f.dir, "outside-dir");
  fs.mkdirSync(outsideDir);
  hook(f, `const realReaddir = fs.readdirSync; let done = false;
fs.readdirSync = function (p, ...rest) {
  const names = realReaddir.call(this, p, ...rest);
  if (!done && path.basename(process.cwd()) === "sub") { done = true; fs.renameSync(process.cwd(), ${JSON.stringify(path.join(outsideDir, "sub"))}); }
  return names;
};`);
  const r = f.run();
  assert.equal(r.status, 1, r.stderr);
  assert.ok(r.stderr.includes(`not narrowed: ${f.pkg} was swapped while it was narrowed`), r.stderr);
});

test("a mode that cannot be changed stops the install, named (nothing is left half-done silently)", t => {
  const f = fixture(t);
  const open = path.join(f.pkg, "open.txt");
  fs.writeFileSync(open, "x\n");
  fs.chmodSync(open, 0o666);
  hook(f, `fs.fchmodSync = () => { const e = new Error("EPERM: operation not permitted, fchmod"); e.code = "EPERM"; throw e; };`);
  const r = f.run();
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /not narrowed: EPERM: operation not permitted, fchmod/);
  assert.match(r.stderr, /FAILED \[2\/4\] narrow the installed package/);
  assert.ok(!f.steps().includes("installed:setup"));
});

// verify-sec2 on the ocb half (finding 2): a change that is accepted and does nothing must never read as narrowed. After each fchmod
// the code reads the SAME descriptor again and stops, named, on any group or other write left.
test("a mode change that is accepted and does nothing stops the install, named, and nothing reads as narrowed", t => {
  const f = fixture(t);
  const open = path.join(f.pkg, "open.txt");
  fs.writeFileSync(open, "x\n");
  fs.chmodSync(open, 0o666);
  hook(f, `fs.fchmodSync = () => {};`);
  const r = f.run();
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /not narrowed: .* is still writable by group or others after its mode was changed/);
  assert.match(r.stderr, /FAILED \[2\/4\] narrow the installed package/);
  assert.doesNotMatch(r.stdout + r.stderr, /none is writable by group or others/);
  assert.equal(fs.lstatSync(open).mode & 0o777, 0o666);
  assert.ok(!f.steps().includes("installed:setup"));
});

test("anything in the package other than a folder, a regular file or a link stops the install, named", t => {
  const f = fixture(t);
  const fifo = path.join(f.pkg, "a-pipe");
  assert.equal(spawnSync("mkfifo", [fifo]).status, 0, "mkfifo is required for this row");
  const r = f.run();
  assert.equal(r.status, 1, r.stderr);
  assert.ok(r.stderr.includes(`not narrowed: ${fifo} is not a regular file or a folder`), r.stderr);
});

test("the install refuses to run as root, before anything is installed", t => {
  const f = fixture(t);
  hook(f, `process.getuid = () => 0;`);
  const r = f.run();
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /Refusing to install as root: run this as the user who will run OpenRig/);
  assert.match(r.stderr, /FAILED \[1\/4\] refuse to run as root/);
  assert.ok(!f.steps().includes("npm:install -g @openrig/cli"));
});

test("the narrowing code itself refuses to run as root", t => {
  const f = fixture(t);
  const js = narrowJs();
  hook(f, `process.getuid = () => 0;`);
  const r = spawnSync(process.execPath, ["-e", js, f.pkg], { env: { ...process.env, NODE_OPTIONS: f.env["NODE_OPTIONS"] }, encoding: "utf8" });
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /not narrowed: refusing to run as root/);
});

/**
 * The narrowing script embedded in install.sh.
 * @returns {string}
 */
function narrowJs() {
  const match = /^install_narrow_js=.*<<'NARROW_JS'\n([\s\S]*?)\nNARROW_JS$/m.exec(source);
  assert.ok(match, "install.sh embeds the narrowing script");
  const body = match[1];
  assert.ok(body !== undefined, "the embedded narrowing script has a body");
  return body + "\n";
}

// One code in two repos: ~/.agents scripts/openrig-deploy embeds the same text and pins the same sha256 (workspaces-ocb).
test("the narrowing code is the one pinned for both install.sh and openrig-deploy", () => {
  const js = narrowJs();
  assert.equal(crypto.createHash("sha256").update(js).digest("hex"), "14dc59b8b7190e0530b037cc79c42eac71dd4a9a4a79279cd9e352c41a3051a6");
});
