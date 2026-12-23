// workspaces-0k7b3: scripts/verify-packaged-builtins.mjs must stay off the host's hc core. Its startup step runs the assembled
// createDaemon() under a temporary OPENRIG_HOME, and createDaemon() connects to the hc core its env names and, when none answers,
// starts one (hc-core-watch.ts connectHcCore, unless OPENRIG_HC_NO_START_CORE=1). These tests run the real probe against an
// assembled package built from this tree, with the host's hc locations moved under a scratch dir: a fake core listens where the
// host's would be, and the only hc, systemd-run and herdr-app on PATH are recorders. The real core and the user manager are
// never reached, whatever the probe does.
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync, chmodSync, existsSync } from "node:fs";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { scrubInheritedGitEnv } from "./hermetic-fixture-git-env.mjs";

scrubInheritedGitEnv();

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PROBE = join(REPO, "scripts", "verify-packaged-builtins.mjs");
const STARTUP = join(REPO, "packages", "daemon", "dist", "startup.js");
const SHA = "0123456789abcdef0123456789abcdef01234567";
/** The hc variables a seat or a hermetic test env carries; the probe child gets none of them from this process. */
const INHERITED_HC = ["HC_SOCKET", "HC_SESSION", "HC_SCOPE", "HC_TERMINAL_ID", "HC_TERMINAL_SOCKET", "OPENRIG_HC_NO_START_CORE", "XDG_RUNTIME_DIR", "XDG_STATE_HOME"];

/**
 * An assembled package as build-package.sh lays it out, as far as the probe reads it: both build-info files naming SHA clean, the
 * five built-in policies, and the daemon's compiled startup (a link to this tree's build, so its imports resolve beside it).
 * @param {string} root
 * @returns {string}
 */
function assembledPackage(root) {
  const cli = join(root, "cli");
  const buildInfo = "export const BUILD_INFO = { commit: " + JSON.stringify(SHA) + ", dirty: false };\n";
  mkdirSync(join(cli, "dist"), { recursive: true });
  writeFileSync(join(cli, "dist", "build-info.js"), buildInfo);
  mkdirSync(join(cli, "daemon", "dist"), { recursive: true });
  writeFileSync(join(cli, "daemon", "dist", "build-info.js"), buildInfo);
  symlinkSync(STARTUP, join(cli, "daemon", "dist", "startup.js"));
  const policies = join(cli, "daemon", "policies", "builtin");
  mkdirSync(policies, { recursive: true });
  const source = join(REPO, "packages", "daemon", "policies", "builtin");
  for (const name of readdirSync(source)) copyFileSync(join(source, name), join(policies, name));
  return cli;
}

/**
 * A folder whose hc, systemd-run and herdr-app only append their argv to calls.log and fail.
 * @param {string} root
 * @returns {{ bin: string, calls: string }}
 */
function recorders(root) {
  const bin = join(root, "bin");
  const calls = join(root, "calls.log");
  mkdirSync(bin, { recursive: true });
  for (const name of ["hc", "systemd-run", "herdr-app"]) {
    const p = join(bin, name);
    writeFileSync(p, "#!/bin/sh\nprintf '%s %s\\n' " + JSON.stringify(name) + " \"$*\" >> " + JSON.stringify(calls) + "\nexit 1\n");
    chmodSync(p, 0o755);
  }
  return { bin, calls };
}

/**
 * Runs the probe with the host's hc locations under root: XDG_RUNTIME_DIR (where hc puts the core's socket on Linux),
 * XDG_STATE_HOME and HOME, and the recorders first on PATH.
 * @param {string} root
 * @param {string} cli
 * @param {string} bin
 * @param {NodeJS.ProcessEnv} [extra] what a seat would add (its own HC_SOCKET)
 */
async function runProbe(root, cli, bin, extra = {}) {
  /** @type {NodeJS.ProcessEnv} */
  const env = { ...process.env };
  for (const name of INHERITED_HC) delete env[name];
  env["XDG_RUNTIME_DIR"] = join(root, "run");
  env["XDG_STATE_HOME"] = join(root, "state");
  env["HOME"] = join(root, "home");
  env["PATH"] = bin + ":" + (process.env["PATH"] ?? "");
  Object.assign(env, extra);
  mkdirSync(join(root, "home"), { recursive: true });
  return await new Promise((resolveRun, reject) => {
    const child = spawn(process.execPath, [PROBE, cli, SHA], { env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (c) => { out += String(c); });
    child.stderr.on("data", (c) => { out += String(c); });
    const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error("probe did not finish in 90 s:\n" + out)); }, 90_000);
    child.on("close", (code) => { clearTimeout(timer); resolveRun({ code, out }); });
  });
}

test("the compiled daemon the probe drives is built (the probe tests below need it)", () => {
  assert.ok(existsSync(STARTUP), STARTUP + " is missing: run npm run build first");
});

for (const location of /** @type {const} */ (["XDG_RUNTIME_DIR", "HC_SOCKET"])) test("with a core listening where the host names it (" + location + "), the probe never connects to it and starts nothing", async () => {
  const root = mkdtempSync(join(tmpdir(), "vpb-"));
  const connections = { count: 0 };
  /** @type {import("node:net").Socket[]} */
  const held = [];
  const server = createServer((socket) => { connections.count += 1; held.push(socket); socket.on("error", () => {}); });
  try {
    const cli = assembledPackage(root);
    const { bin, calls } = recorders(root);
    const socketPath = join(root, "run", "herdr-core", "default.sock");
    mkdirSync(dirname(socketPath), { recursive: true });
    await new Promise((r) => server.listen(socketPath, () => r(undefined)));
    const run = /** @type {{ code: number | null, out: string }} */ (await runProbe(root, cli, bin, location === "HC_SOCKET" ? { HC_SOCKET: socketPath } : {}));
    assert.match(run.out, /PASS: packaged built-ins verified/, "the probe ran its startup step to the end:\n" + run.out);
    assert.equal(run.code, 0, run.out);
    assert.equal(connections.count, 0, "the probe connected to the core at the host's socket " + String(connections.count) + " time(s):\n" + run.out);
    assert.equal(existsSync(calls) ? readFileSync(calls, "utf8") : "", "", "the probe ran hc, systemd-run or herdr-app");
  } finally {
    for (const socket of held) socket.destroy();
    await new Promise((r) => server.close(() => r(undefined)));
    rmSync(root, { recursive: true, force: true });
  }
});

test("with no core running, the probe starts none (no hc server start, no systemd-run)", async () => {
  const root = mkdtempSync(join(tmpdir(), "vpb-"));
  try {
    const cli = assembledPackage(root);
    const { bin, calls } = recorders(root);
    mkdirSync(join(root, "run"), { recursive: true });
    const run = /** @type {{ code: number | null, out: string }} */ (await runProbe(root, cli, bin));
    assert.match(run.out, /PASS: packaged built-ins verified/, "the probe ran its startup step to the end:\n" + run.out);
    assert.equal(run.code, 0, run.out);
    assert.equal(existsSync(calls) ? readFileSync(calls, "utf8") : "", "", "the probe tried to start a core");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
