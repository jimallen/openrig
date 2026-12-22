// workspaces-o9o.81: the one implementation (plain ESM, so node --test scripts under scripts/ can use it too; test-ports.ts re-exports it
// with types from test-ports-core.d.mts). One way for a test to get a loopback port that something ELSE will bind later (a child daemon, a gate, a server
// started after the number is in hand), or that must stay refused.
//
// Asking the OS for a free port (listen on 0, read the port, close) and handing the number on leaves a window: until the later bind,
// the port is free again, and another test process doing the same can be handed the same number. Measured on release 4's suites: two
// copies of delivery-review.real (two heavy-run slots) took one port, so /api/health answered from the other run's daemon, and a
// scenario daemon died on EADDRINUSE. The OS cannot be told to keep the number; so every test process that probes this way records a
// claim on the number first, and skips a number another live test process has claimed:
//  - a claim is a file `<os.tmpdir()>/openrig-test-ports/<port>` holding the claimant's pid, written whole to an O_EXCL temp file
//    and published by link() (which fails if the claim exists), so a half-written claim is never visible;
//  - a claim whose pid is gone is reclaimable (moved aside atomically, so two reclaimers cannot both win);
//  - a process removes its own claims when it exits.
// What it cannot stop: a process that does not use this helper (an in-process server's own listen(0), anything outside the suites)
// taking the number in the window. It closes the case that was measured: one test process against another.
import { spawnSync } from "node:child_process";
import { closeSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const TEST_PORT_PROBE_SCRIPT = fileURLToPath(new URL("./test-port-probe.mjs", import.meta.url));

export const TEST_PORT_HOST = "127.0.0.1";

/** Resolved once: a test that stubs TMPDIR later must not move the claims of this process. */
export const TEST_PORT_CLAIMS_DIR = join(tmpdir(), "openrig-test-ports");

const mine = new Set();
let exitHook = false;

/** The OS's choice of a free loopback port, released at once. */
export function probeFreePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {   // loopback only, spelled out for the loopback census (test-listen-loopback-census)
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => (port ? resolve(port) : reject(new Error("the OS offered no port"))));
    });
  });
}

/** Where the kernel hands out ports on its own (a listen on 0, a connection's source port): Linux's ip_local_port_range, elsewhere the IANA range. */
export function ephemeralRange() {
  try {
    const [low, high] = readFileSync("/proc/sys/net/ipv4/ip_local_port_range", "utf8").trim().split(/\s+/).map(Number);
    if (low !== undefined && high !== undefined && Number.isInteger(low) && Number.isInteger(high) && low > 0 && high >= low) return { low, high };
  } catch { /* not Linux */ }
  return { low: 49152, high: 65535 };
}

/** The first number of the range kept for it. Unchanged name: callers use the low bound. */
export function ephemeralRangeLow() {
  return ephemeralRange().low;
}

/** The lowest loopback port the P37 fetch guard (packages/cli/test/fetch-guard.ts) permits to a test's global fetch without registration: below it, a
 *  loopback request reads as a leak to a canonical daemon port and is refused. A port a test fetches from has to be at or above it. */
export const FETCH_GUARD_MIN_PORT = 32768;

/**
 * The band probeStablePort draws from: loopback numbers the kernel never hands out by itself AND the fetch guard permits. On Linux's default range
 * (32768-60999) that is 61000-65535, on the IANA range (macOS: 49152-65535) it is 32768-49151.
 */
export function stablePortBand() {
  const { low, high } = ephemeralRange();
  if (high + 1 <= 65000) return { low: high + 1, high: 65535 };
  if (low - 1 >= FETCH_GUARD_MIN_PORT + 1000) return { low: FETCH_GUARD_MIN_PORT, high: low - 1 };
  throw new Error(`no loopback band outside the kernel's range ${low}-${high} and at or above the fetch guard's floor ${FETCH_GUARD_MIN_PORT}`);
}

function stableCandidate() {
  const band = stablePortBand();
  return band.low + Math.floor(Math.random() * (band.high - band.low + 1));
}

/**
 * A free loopback port OUTSIDE the range the kernel hands out by itself (workspaces-tg3o, d9e8). A port that a child daemon binds later, picked from the
 * OS's own range (probeFreePort), can be handed to any other process's listen on 0 in the window: the claim files only stop another test that uses
 * this helper. Measured: cross-host-messages.real and delivery-review.real each died at listen with EADDRINUSE (127.0.0.1:45315, :34749), ports in
 * sparky's 32768-60999, in a full run, and passed alone. The kernel never offers a number outside its range, so a stable port cannot be taken that way;
 * claimTestPort still keeps two test processes off one number. The band sits at or above the fetch guard's floor, so a test can fetch from it.
 */
export async function probeStablePort() {
  for (let i = 0; i < 200; i++) {
    const port = stableCandidate();
    const free = await new Promise((resolve) => {
      const srv = createServer();
      srv.once("error", () => resolve(false));
      srv.listen(port, "127.0.0.1", () => srv.close(() => resolve(true)));   // loopback only, spelled out for the loopback census (test-listen-loopback-census)
    });
    if (free) return port;
  }
  throw new Error("no free loopback port in the stable band after 200 tries");
}

/** probeStablePort for a caller that cannot await: each candidate is tried in a child process (a listen that closes at once), as claimTestPortSync always did. */
export function probeStablePortSync() {
  for (let i = 0; i < 200; i++) {
    const port = stableCandidate();
    const tried = spawnSync(process.execPath, [TEST_PORT_PROBE_SCRIPT, String(port)], { encoding: "utf8" });
    if (tried.status === 0) return port;
  }
  throw new Error("no free loopback port in the stable band after 200 tries");
}

/**
 * The code of a failed system call, or undefined for anything else thrown.
 * @param {unknown} error
 */
function errorCode(error) {
  return typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
}

/** @param {number} pid */
function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return errorCode(e) === "EPERM"; }
}

/** How long a claim that is empty or does not hold a pid is still treated as held: what a writer paused (or crashed) mid-write leaves. */
export const CLAIM_WRITE_GRACE_MS = 60_000;

/**
 * A claim file's state: "absent", or "held" with its owner pid, or "unreadable" (empty or not a pid) with its age in ms.
 * @param {string} file
 * @returns {{ state: "absent" } | { state: "held", owner: number } | { state: "unreadable", ageMs: number }}
 */
function claimState(file) {
  let text;
  let ageMs;
  try { text = readFileSync(file, "utf8"); ageMs = Date.now() - statSync(file).mtimeMs; } catch (e) { return errorCode(e) === "ENOENT" ? { state: "absent" } : { state: "unreadable", ageMs: 0 }; }
  const trimmed = text.trim();
  return /^[1-9][0-9]*$/.test(trimmed) ? { state: "held", owner: Number(trimmed) } : { state: "unreadable", ageMs };
}

/** @param {string} file */
function ownerOf(file) {
  const seen = claimState(file);
  return seen.state === "held" ? seen.owner : Number.NaN;
}

/** Publishes this process's claim on `file` atomically (workspaces-o9o.81, verify-qa review): the pid goes into a unique temp file, which is
 *  then hard-linked to the claim's name; link() fails with EEXIST when a claim is there, so a claim is either absent or complete, never half
 *  written. The temp file is removed whatever happens.
 *  @param {string} file */
function create(file) {
  const tmp = `${file}.writing-${process.pid}-${Math.random().toString(36).slice(2)}`;
  try {
    writeFileSync(tmp, String(process.pid), { flag: "wx" });
    try { linkSync(tmp, file); return true; } catch (e) { if (errorCode(e) === "EEXIST") return false; throw e; }
  } finally {
    try { unlinkSync(tmp); } catch { /* already gone */ }
  }
}

/** Serialize every create or reclaim of one port. A crash may leave `<port>.gate` behind: it remains visible and strands only that port
 *  until an operator clears the claims directory. A busy gate is never waited on or reclaimed, so a paused owner cannot be mistaken for dead.
 *  @param {string} file
 *  @param {() => boolean} operation */
function withPortGate(file, operation) {
  const gate = `${file}.gate`;
  let fd;
  try { fd = openSync(gate, "wx", 0o600); } catch (err) { if (errorCode(err) === "EEXIST") return false; throw err; }
  try {
    writeFileSync(fd, String(process.pid));
    return operation();
  } finally {
    try { closeSync(fd); } finally { try { unlinkSync(gate); } catch { /* a leftover gate stays fail-closed */ } }
  }
}

/**
 * Claims `port` for this process; false when another test process holds it. The states of a claim file, each with its answer:
 *  - absent: claimed now (atomically, above);
 *  - held by this process: false (never taken twice);
 *  - held by a live process: false;
 *  - held by a process that is gone: moved aside atomically and claimed (a claim made live meanwhile is put back);
 *  - empty or not a pid (a writer mid-write, or one that crashed mid-write): held for CLAIM_WRITE_GRACE_MS, then reclaimed like a dead one.
 * A port that is not a positive integer is refused, and no file is written for it.
 * @param {number} port
 */
export function claimPort(port) {
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return false;
  mkdirSync(TEST_PORT_CLAIMS_DIR, { recursive: true });
  const file = join(TEST_PORT_CLAIMS_DIR, String(port));
  return withPortGate(file, () => {
    if (create(file)) { remember(port); return true; }
    const seen = claimState(file);
    if (seen.state === "absent") return false;   // released meanwhile: the next offer will do
    if (seen.state === "held" && (seen.owner === process.pid || alive(seen.owner))) return false;
    if (seen.state === "unreadable" && seen.ageMs < CLAIM_WRITE_GRACE_MS) return false;
    if (!takeAsideIfDead(file)) return false;
    if (create(file)) { remember(port); return true; }
    return false;
  });
}

/** Removes a dead claimant's file (a pid that is gone, or empty or not a pid past CLAIM_WRITE_GRACE_MS): moved aside first, so only one
 *  remover's rename succeeds, then judged again; a claim made live meanwhile is put back. True when the file was removed. claimPort and
 *  sweepDeadClaims share it, so the two cannot disagree on what is dead.
 *  @param {string} file */
function takeAsideIfDead(file) {
  const aside = `${file}.stale-${process.pid}-${Math.random().toString(36).slice(2)}`;
  try { renameSync(file, aside); } catch { return false; }
  const moved = claimState(aside);
  const stillHeld = moved.state === "absent" || (moved.state === "held" && (moved.owner === process.pid || alive(moved.owner)))
    || (moved.state === "unreadable" && moved.ageMs < CLAIM_WRITE_GRACE_MS);
  if (stillHeld) { try { linkSync(aside, file); } catch { /* a newer claim is already there */ } try { unlinkSync(aside); } catch { /* gone */ } return false; }
  try { unlinkSync(aside); } catch { /* gone */ }
  return true;
}

/** How many entries of the claims folder one claimTestPort call sweeps at most (workspaces-bd1): the folder drains over calls, and no
 *  call pays for all of it. */
export const SWEEP_MAX_PER_CALL = 64;

const PORT_NAME = /^[1-9][0-9]*$/;
const TEMP_NAME = /^[1-9][0-9]*\.(writing|stale)-[0-9]+-[0-9a-z]+$/;

/**
 * workspaces-bd1: removes up to `limit` leftovers from the claims folder, each a single regular file it judged, never a folder and never
 * recursively. A test process killed before its exit hook leaves its claims (measured on Sparky 2026-11-19: 6,249 of 6,298 claims were a
 * dead pid's, plus 118 temp files), and claimPort reclaims one only when an offer lands on it. Removed:
 *  - a claim the claimPort rule proves dead (takeAsideIfDead: a pid that is gone, or empty or not a pid past CLAIM_WRITE_GRACE_MS);
 *  - a `<port>.writing-<pid>-<id>` or `<port>.stale-<pid>-<id>` temp file older than CLAIM_WRITE_GRACE_MS (a writer or a remover that died).
 * Kept: a live or own claim, a fresh unreadable claim, a fresh temp file, and anything else (a folder, a link, a name it does not know).
 * Returns how many files it removed.
 */
export function sweepDeadClaims(limit = SWEEP_MAX_PER_CALL) {
  let names;
  try { names = readdirSync(TEST_PORT_CLAIMS_DIR); } catch { return 0; }
  let removed = 0;
  for (const name of names) {
    if (removed >= limit) break;
    const file = join(TEST_PORT_CLAIMS_DIR, name);
    let st;
    try { st = lstatSync(file); } catch { continue; }
    if (!st.isFile()) continue;
    if (PORT_NAME.test(name)) {
      const removedClaim = withPortGate(file, () => {
        const seen = claimState(file);
        const dead = (seen.state === "held" && seen.owner !== process.pid && !alive(seen.owner))
          || (seen.state === "unreadable" && seen.ageMs >= CLAIM_WRITE_GRACE_MS);
        return dead && takeAsideIfDead(file);
      });
      if (removedClaim) removed += 1;
    } else if (TEMP_NAME.test(name) && Date.now() - st.mtimeMs >= CLAIM_WRITE_GRACE_MS) {
      try { unlinkSync(file); removed += 1; } catch { /* gone */ }
    }
  }
  return removed;
}

/** @param {number} port */
function remember(port) {
  mine.add(port);
  if (exitHook) return;
  exitHook = true;
  process.once("exit", () => { for (const p of mine) releasePort(p); });
}

/** Drops this process's claim on `port` (never another process's).
 *  @param {number} port */
export function releasePort(port) {
  const file = join(TEST_PORT_CLAIMS_DIR, String(port));
  if (ownerOf(file) === process.pid) { try { unlinkSync(file); } catch { /* already gone */ } }
  mine.delete(port);
}


/**
 * A loopback port for a server that something else binds later, or that must stay refused: the OS's free port, claimed for this
 * process so no other test process using this helper is handed it until this process exits (or releases it).
 * @param {import("./test-ports-core.d.mts").ClaimOptions} [opts]
 */
export async function claimTestPort(opts = {}) {
  sweepDeadClaims();
  const probe = opts.probe ?? probeStablePort;   // workspaces-d9e8: below the kernel's own range; probeFreePort (the OS's choice) stays available for a test of the cause
  const attempts = opts.attempts ?? 50;
  for (let i = 0; i < attempts; i += 1) {
    const port = await probe();
    if (claimPort(port)) return port;
  }
  throw new Error(`no unclaimed loopback port after ${attempts} offers (claims in ${TEST_PORT_CLAIMS_DIR})`);
}

/** The same, for a caller that cannot await: runs the probe in a child process. */
export function claimTestPortSync() {
  sweepDeadClaims();
  for (let i = 0; i < 50; i += 1) {
    const port = probeStablePortSync();
    if (claimPort(port)) return port;
  }
  throw new Error(`no unclaimed loopback port after 50 offers (claims in ${TEST_PORT_CLAIMS_DIR})`);
}
