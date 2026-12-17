/**
 * workspaces-2l5: the owner-death watchdog of one fixture directory (runtime-probe-bound.test.ts). That file's after-row cleanup
 * stops every process a row's fixtures started, but only while the worker lives: a worker killed outright (SIGKILL, OOM, a stopped
 * run) runs no afterEach, and the fixtures' TERM-proof children ran on. This guard is armed per fixture directory, as o9o.163's
 * PrivateCoreGuard is per private core, and when its owner (the worker) is gone it stops the processes proven to be that directory's,
 * with the proof the after-row cleanup uses:
 *  - a pid the directory's `ids` file recorded at spawn, whose start token read now equals the recorded one;
 *  - or a process whose own arguments name the directory (a unique mkTemp path), as a whole argument or a path under it.
 * Never by pattern beyond that one directory. The proof is read again right before each SIGKILL. Bounded like orphan-reaper's
 * watchdog (OF-274): never pid 1, the watchdog itself, or an ancestor of the owner or of the process that armed it (read at arming);
 * never a process that started before the owner; and a pass that selects more than the cap signals none and writes one line to
 * stderr. Passes repeat until one selects no new pid (at most STOP_PASSES), since a fixture can start a child mid-sweep.
 *
 * The directory reaches the watchdog through its environment, never its arguments: a watchdog whose arguments named the directory
 * would be selected by that directory's own cleanup, and counted by every row that lists the processes naming it.
 */
import { spawnSync } from "node:child_process";
import { fixtureNumberText } from "./fixture-number-text.js";
import { ancestorsOf, hasProcFs, startToken, WATCHDOG_LAUNCHER, WATCHDOG_SELECTION_CAP } from "./orphan-reaper.js";

export const FIXTURE_GUARD_STOP_PASSES = 20;
/** How often the watchdog looks at its owner, in ms. */
export const FIXTURE_GUARD_POLL_MS = 200;

/** The watchdog: plain node, with every input in its environment (FIXTURE_GUARD_*). Exported so a test can read what it runs. */
export const FIXTURE_GUARD_PROGRAM = `"use strict";
const fs = require("node:fs");
const { execFileSync } = require("node:child_process");
const E = process.env;
const owner = Number(E.FIXTURE_GUARD_OWNER), ownerToken = E.FIXTURE_GUARD_OWNER_TOKEN || "", source = E.FIXTURE_GUARD_SOURCE;
const cap = Number(E.FIXTURE_GUARD_CAP), passes = Number(E.FIXTURE_GUARD_PASSES), dir = E.FIXTURE_GUARD_DIR || "";
const protectedPids = new Set((E.FIXTURE_GUARD_PROTECTED || "").split(" ").filter(Boolean).map(Number));
if (!dir.startsWith("/") || !ownerToken || !Number.isInteger(owner) || owner <= 1) process.exit(2);
const token = (pid) => {
  if (source === "proc") {
    try { const s = fs.readFileSync("/proc/" + pid + "/stat", "utf8"); const f = s.slice(s.lastIndexOf(")") + 2).split(" ")[19] || ""; return /^\\d+$/.test(f) ? f : ""; }
    catch { return ""; }
  }
  try { return execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], { env: { ...E, LC_ALL: "C" }, stdio: ["ignore", "pipe", "ignore"] }).toString().trim().replace(/\\s+/g, " "); }
  catch { return ""; }
};
const notBeforeOwner = (t) => source === "proc"
  ? /^\\d+$/.test(t) && Number(t) >= Number(ownerToken)
  : Number.isFinite(Date.parse(t)) && Date.parse(t) >= Date.parse(ownerToken);
const esc = dir.replace(/[.*+?^\${}()|[\\]\\\\]/g, "\\\\$&");
const namesDir = (args) => new RegExp("(^|\\\\s)" + esc + "(/\\\\S*)?(\\\\s|$)").test(args);
const recorded = () => {
  let text; try { text = fs.readFileSync(dir + "/ids", "utf8"); } catch { return []; }
  return text.split("\\n").map((l) => /^(\\d+) (.+)$/.exec(l)).filter(Boolean).map((m) => ({ pid: Number(m[1]), token: m[2] }));
};
const listing = () => {
  try {
    return execFileSync("ps", ["-A", "-o", "pid=,args="], { maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] }).toString().split("\\n")
      .map((l) => /^\\s*(\\d+)\\s+(.*)$/.exec(l)).filter(Boolean).map((m) => ({ pid: Number(m[1]), args: m[2] }));
  } catch { return []; }
};
const argsOf = (pid) => { try { return execFileSync("ps", ["-o", "args=", "-p", String(pid)], { stdio: ["ignore", "pipe", "ignore"] }).toString().trim(); } catch { return ""; } };
const maySignal = (pid, t) => Number.isInteger(pid) && pid > 1 && pid !== process.pid && !protectedPids.has(pid) && notBeforeOwner(t);
const proven = (pid, t) => token(pid) === t && (recorded().some((r) => r.pid === pid && r.token === t) || namesDir(argsOf(pid)));
const ownerAlive = () => { try { process.kill(owner, 0); } catch { return false; } return token(owner) === ownerToken; };
function sweep() {
  const seen = new Set();
  for (let pass = 0; pass < passes; pass++) {
    const selected = new Map();
    for (const r of recorded()) if (!seen.has(r.pid) && token(r.pid) === r.token && maySignal(r.pid, r.token)) selected.set(r.pid, r.token);
    for (const { pid, args } of listing()) {
      if (seen.has(pid) || selected.has(pid) || !namesDir(args)) continue;
      const t = token(pid);
      if (t && maySignal(pid, t)) selected.set(pid, t);
    }
    if (selected.size === 0) return;
    if (selected.size > cap) { process.stderr.write("fixture guard: " + selected.size + " processes selected, more than the cap of " + cap + "; signalling none\\n"); return; }
    for (const [pid, t] of selected) {
      seen.add(pid);
      if (proven(pid, t)) { try { process.kill(pid, "SIGKILL"); } catch {} }
    }
  }
}
const timer = setInterval(() => { if (!ownerAlive()) { clearInterval(timer); sweep(); process.exit(0); } }, Number(E.FIXTURE_GUARD_POLL_MS) || 200);
`;

export interface FixtureDirGuard {
  /** The watchdog's pid. */
  pid: number;
  /** Stops the watchdog (its own process group), only while its pid is still the process that was started. */
  disarm: () => void;
}

export interface FixtureDirGuardOptions {
  /** The process whose death triggers the sweep; default: this process (the test worker). */
  ownerPid?: number | undefined;
  /** Test seam: the cap on one pass's selection (default orphan-reaper's WATCHDOG_SELECTION_CAP). */
  maxSelected?: number;
  /** Test seam: a file descriptor for the watchdog's stderr (default: this process's stderr). */
  stderrFd?: number;
}

/**
 * Arms the watchdog for `dir`, an absolute fixture directory only its fixtures name. Throws, arming nothing, when the owner's start
 * or an ancestor cannot be read (the watchdog then could not show what it must never signal), as reapWhenOwnerDies does.
 */
export function armFixtureDirGuard(dir: string, options: FixtureDirGuardOptions = {}): FixtureDirGuard {
  if (!dir.startsWith("/")) throw new Error(`fixture guard: ${dir} is not an absolute directory`);
  const source = hasProcFs() ? "proc" : "ps";
  const owner = options.ownerPid ?? process.pid;
  const ownerToken = startToken(owner, source);
  if (ownerToken === "") throw new Error(`fixture guard: cannot read the start of the owner (pid ${String(owner)}), so it is not armed`);
  const protectedPids = [...new Set([...ancestorsOf(owner, source), ...ancestorsOf(process.pid, source)])];
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    FIXTURE_GUARD_OWNER: String(owner),
    FIXTURE_GUARD_OWNER_TOKEN: ownerToken,
    FIXTURE_GUARD_SOURCE: source,
    FIXTURE_GUARD_CAP: String(options.maxSelected ?? WATCHDOG_SELECTION_CAP),
    FIXTURE_GUARD_PASSES: String(FIXTURE_GUARD_STOP_PASSES),
    FIXTURE_GUARD_POLL_MS: String(FIXTURE_GUARD_POLL_MS),
    FIXTURE_GUARD_PROTECTED: protectedPids.join(" "),
    FIXTURE_GUARD_DIR: dir,
  };
  // Started through orphan-reaper's launcher, which exits at once: the watchdog is no descendant of the worker (a stopped run is
  // killed as a tree) and leads its own process group.
  const launched = spawnSync(process.execPath, ["-e", WATCHDOG_LAUNCHER, JSON.stringify([process.execPath, "-e", FIXTURE_GUARD_PROGRAM])], {
    env,
    stdio: ["ignore", "pipe", options.stderrFd ?? 2],
    encoding: "utf8",
    timeout: 30_000,
  });
  const spawnText = (value: string | null | undefined): string => value ?? "";
  const pid = Number(spawnText(launched.stdout).trim());
  if (launched.status !== 0 || !Number.isInteger(pid) || pid <= 0) {
    throw new Error(`fixture guard: could not start the watchdog (launcher exit ${fixtureNumberText(launched.status)}${launched.error ? `, ${launched.error.message}` : ""})`);
  }
  const armedToken = startToken(pid, source);
  return {
    pid,
    disarm: () => {
      if (armedToken === "" || startToken(pid, source) !== armedToken) return;
      try { process.kill(-pid, "SIGKILL"); } catch { /* already finished */ }
    },
  };
}
