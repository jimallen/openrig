/**
 * workspaces-caj: ONE harness that drives the real `rig tui` safely, for TUI tests and for survey seats. Three surveys built their own
 * drivers on 2026-11-20, and two of them loaded Jim's ~/.tmux.conf, so tmux-continuum restored his real shells into their servers and a
 * keystroke ran in one (incident workspaces-ve1).
 *
 * threat (the unit's bead): in scope, an honest test or survey seat misusing the harness (a wrong target, the account's HOME, config,
 * tmux or hc server, a desktop window, leftover processes); out of scope, an adversary with the same uid racing the private root, and a
 * hostile `rig tui` binary.
 *
 * What it starts, all private and all its own:
 * - a daemon: spawnScenarioDaemon (the shipped `rig daemon start` under its own hermetic scaffold: a scrubbed environment, a scratch HOME
 *   and OPENRIG_HOME, its own loopback port; `env` below has OPENRIG_URL pointing at it). An optional fixture topology is brought up
 *   with `rig up` against it.
 * - a terminal server: startHcScratch, a private hc core (the repo's own terminal backend, not tmux): a private HOME, XDG dirs, session
 *   and socket, refused when the caller names a foreign core, with an owner-death watchdog. A private core reads nothing of the
 *   account's: every path it is given is inside its root.
 * - the TUI: `rig tui` in one terminal of that core, through a launcher script the harness writes, which runs it under `env -i` with only
 *   the scaffold's variables (no DISPLAY or WAYLAND_DISPLAY, so it cannot open a real window), sized through an hc attachment held
 *   for the run.
 * Every key it sends first re-reads the terminal (`hc get`) and refuses unless it is exactly its own: the launcher as its whole argv, its
 * own label, and the creation time it had when it started. The screen is `hc read`. Waits on the screen are bounded by load and give up
 * with the last screen. stop() ends only what it started, and checks that no process still carries its roots.
 */
import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statfsSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, normalize, relative, resolve } from "node:path";
import Database from "better-sqlite3";
import { parse as parseYaml } from "yaml";
import { HcAttach, type HcAttachment, type HcAttachEnd } from "../../../daemon/src/adapters/hc-attach.js";
import { findHc, startHcScratch, type HcScratch } from "../../../daemon/test/helpers/hc-scratch.js";
import { prepareHermeticEnv } from "../../../daemon/test/helpers/hermetic-env.js";
import { runRig, spawnScenarioDaemon, type RigResult, type ScenarioDaemon } from "../../../daemon/test/helpers/scenario-daemon.js";
import { MAX_LOAD_SCALE, waitBound, waitTimedOut } from "../../../daemon/test/helpers/wait-timeout.js";
import { checkDaemonAnswers, startDaemonAnswerServer, type DaemonAnswer, type DaemonAnswerServer } from "./daemon-answers.js";
import { formatRefusalMessage, parseJsonRefusalDocument, type DaemonRefusal } from "../../src/refusal.js";

/** The shipped `rig` (the built CLI): what `rig tui` and the daemon run from. */
export const RIG_BIN: string = resolve(import.meta.dirname, "../../../cli/dist/bin-wrapper.js");
/** Whether this host can run the harness: the CLI is built, an hc binary is installed, and /proc can enumerate processes (verify-sec2 F3). */
export const canRunTuiHarness = (): boolean => existsSync(RIG_BIN) && findHc() !== null && canEnumerateProcesses();

/** The harness label every terminal it starts carries, so a check can tell its own from any other. */
export const HARNESS_LABEL = "openrig.tui-harness";
/** Display and session variables the TUI must never see: with them it could open a real window or join the account's session. */
const NEVER_PASSED = /^(DISPLAY|WAYLAND_DISPLAY|DBUS_SESSION_BUS_ADDRESS|XAUTHORITY|TMUX|TMUX_PANE|HC_.*|SSH_AUTH_SOCK)$/;

export class TuiHarnessRefused extends Error {}

/** How long stop() waits for the last of its processes to exit (load-scaled; a caller's test timeout covers it x MAX_LOAD_SCALE). */
export const STOP_MS = 10_000;

/** workspaces-3xap: the screen of the ordinary views with its command line. The Startup screen (open until the first read of the daemon's rig list
 *  returns) draws "cmd ▸" too, and it takes the keys pressed on it and then stays open (a key during the read turns its automatic entry off), so a
 *  row that types waits for this, never for "cmd ▸" alone. */
export const PAST_STARTUP: RegExp = /^(?![\s\S]*START AND RETURN)[\s\S]*cmd ▸/;

interface TerminalInfo { address: string; argv: string[]; labels: Record<string, string>; created_ms: number; pid?: number | null }

export interface StartTuiHarnessOptions {
  cols: number;
  rows: number;
  /** The NAME of a stub fixture rig in the harness's own fixture tree (FIXTURE_ROOT/<name>.yaml), brought up against the private
   *  daemon before the TUI opens. Not a path: anything else is refused before any file is read (checkFixtureSource). */
  topology?: string;
  /** workspaces-h896: stub scripts to stage before `rig up`, by member (`<pod>.<member>` of the topology) to the NAME of a script in
   *  FIXTURE_ROOT/scripts (<name>.json). Each is written to the member's own cwd under the harness's seats folder, where the stub
   *  runner reads it (.openrig/stub/script.json): how a test stages a launch that fails (readiness "exit") or holds short of ready
   *  ("hold"). Refused before anything starts unless every name is a fixture script and every member is the topology's, with a cwd
   *  no other member shares (checkStubScripts). Needs a topology. */
  stubScripts?: Readonly<Record<string, string>>;
  /** workspaces-9asy: the NAME of a project in PROJECT_FIXTURE_ROOT/<name>/ (a project root: project.yaml, a README, missions/<mission>/slices/<slice>/),
   *  copied into the harness's own scaffold and made the daemon's workspace root (OPENRIG_WORKSPACE_ROOT, set on the scaffold env before the
   *  daemon starts), so the real TUI can open a project, its mission and its slice. Not a path: anything else is refused before any file is read
   *  (checkProjectFixture). */
  projectFixture?: string;
  /** workspaces-9asy: creates ONE queue item tagged to the fixture's slice (HARNESS_MISSION / HARNESS_SLICE), through the shipped `rig queue create`
   *  against the private daemon, so the slice's story reads (queue transitions, the action log) have a qitem to ask about. Needs projectFixture. */
  sliceQitem?: boolean;
  /** workspaces-9asy: reads of the slice detail to fail, by table, from the closed list BREAKABLE_READS: "absent" drops the table (a store without
   *  it), "broken" recreates it with a column the code does not find (a table that exists but cannot be read the way the code reads it). Applied by
   *  constant statements to the harness's own database, after the daemon is up and before the TUI opens. Needs projectFixture. */
  breakReads?: Readonly<Partial<Record<BreakableRead, "absent" | "broken">>>;
  /** workspaces-shud: seeds ONE constant active workflow instance (BOUND_WORKFLOW_INSTANCE) whose frontier is the fixture's slice qitem, so the slice detail
   *  reads workflow_step_trails (a slice unbound to a workflow never does). No caller SQL: the row is the helper's constants, inserted into the harness's
   *  own database after the daemon is up and BEFORE breakReads applies. Needs projectFixture and sliceQitem. */
  boundWorkflow?: boolean;
  /** workspaces-b5qy.1: marks the fixture's ONE slice qitem claimed (state in-progress, claimed_at a constant), by one constant statement on the harness's own
   *  database, so the mission's motion read (queue_transitions) has a claimed row to ask about; an unclaimed row is never asked. Applied after the daemon is up
   *  and BEFORE breakReads. Needs projectFixture and sliceQitem. */
  claimSliceQitem?: boolean;
  /** workspaces-2avb: answers the TUI gets instead of the private daemon's, by route (`GET /api/rigs/summary`): a status with a text body, or
   *  "no-answer" (the connection closes with nothing written). The harness then starts a loopback answer server in front of the private daemon
   *  (daemon-answers.ts) and points the TUI's OPENRIG_URL at it, so the CLI children the TUI starts (its crash-cart probe) reach it too; every
   *  route not listed is forwarded unchanged. Checked before anything starts (checkDaemonAnswers). Without it nothing changes. */
  daemonAnswers?: Readonly<Record<string, DaemonAnswer>>;
}
/** The options startTuiHarness takes; any other key is refused (verify-sec2 F3: the process root is not a caller's to choose). */
const OPTION_KEYS = new Set(["cols", "rows", "topology", "stubScripts", "projectFixture", "sliceQitem", "breakReads", "boundWorkflow", "claimSliceQitem", "daemonAnswers"]);

/** The harness's own fixture tree: the only place a topology, its culture file and its local agents may come from (verify-sec2 F2). */
export const FIXTURE_ROOT: string = resolve(import.meta.dirname, "../../../daemon/test/fixtures/scenarios");

export interface TuiHarness {
  /** The harness's own run id, carried in its terminal's label. */
  readonly id: string;
  /** workspaces-9asy: the staged project's root inside the scaffold (the daemon's workspace root), or null without projectFixture. */
  readonly projectRoot: string | null;
  /** The hc address of the TUI's terminal. */
  readonly terminal: string;
  /** The private daemon (its URL, and the scaffold environment the TUI runs under). */
  readonly daemon: ScenarioDaemon;
  /** The daemon scaffold's root: its HOME and OPENRIG_HOME are inside it. */
  readonly scaffoldRoot: string;
  /** workspaces-h896 (verify-sec2): how the topology's start was judged. "cli": from `rig up`'s own answer; "daemon-poll": the CLI
   *  stopped waiting (its fixed 120 s request bound) and the seats were read from the daemon (launchesSettled); "none": no topology. */
  readonly rigUpJudgedBy: "none" | "cli" | "daemon-poll";
  /** Every private root the harness made or had made: the scaffold's, its seats' hc core's (the daemon's XDG dirs point there), and
   *  the TUI's core's. Every path the TUI or a core is given is inside one of them. */
  readonly privateRoots: readonly string[];
  /** The exact environment the launcher gives the TUI. */
  readonly tuiEnv: Readonly<Record<string, string>>;
  /** The TUI's private terminal server's root and its environment (read-only copies: the server itself is not handed out, so a
   *  caller cannot run an arbitrary program or send to a terminal past the guard; verify-sec2 F1). */
  readonly coreRoot: string;
  readonly coreEnv: Readonly<Record<string, string | undefined>>;
  /** The launcher the TUI's terminal runs: its whole argv is [launcher]. */
  readonly launcher: string;
  /** workspaces-2avb: the answer server the TUI talks to, or null without daemonAnswers. served(route) counts the answers it gave for a route, forwarded(route)
   *  the requests it passed to the daemon. */
  readonly answers: Pick<DaemonAnswerServer, "url" | "served" | "forwarded" | "setAnswer" | "total"> | null;
  /** The TUI's process id, as hc reports it. */
  pid(): number | null;
  /** Bytes and termination observed on the harness's private attachment. */
  output(): string;
  waitForEnd(baseMs: number): Promise<HcAttachEnd>;
  /** The screen as text. */
  screen(): string;
  /** Presses keys in the TUI's terminal (hc key names: enter, esc, up, ctrl+c, a, ...), after checking it is still exactly its own. */
  keys(...keys: string[]): void;
  /** Presses keys in `address`, refused (TuiHarnessRefused) unless that terminal is exactly the harness's own. */
  keysTo(address: string, keys: string[]): void;
  /** Starts a decoy terminal in the TUI's core, running exactly `sleep 60` (nothing else can be run), with labels; returns its address.
   *  For rows that prove the guard refuses a terminal that is not the harness's own. */
  startDecoy(name: string, labels?: Record<string, string>): string;
  /** Waits until the screen matches, bounded by load (waitBound); gives up through waitTimedOut with the last screen. */
  waitForScreen(match: RegExp, baseMs: number, what: string): Promise<string>;
  /** Ends what it started (the terminal, the core, the daemon and its scaffold) and checks nothing of it is left. Idempotent. */
  stop(): Promise<void>;
}

/** `hc <sub> --json <rest>`, its answer unread: the flag goes right after the subcommand, never after a `--` that hands the rest
 *  to a program. */
function hcJson(core: HcScratch, [sub, ...rest]: [string, ...string[]]): unknown {
  const args = [sub, "--json", ...rest];
  const r = core.run(args);
  if (r.status !== 0) throw new Error(`hc ${args.join(" ")} failed (exit ${String(r.status ?? r.signal ?? "unknown")}): ${(r.stderr || r.stdout).trim()}`);
  const parsed: unknown = JSON.parse(r.stdout);
  return parsed;
}

type FixtureRootKey = "culture_file" | "pods" | "name";
type FixturePodKey = "id" | "members";
type FixtureMemberKey = "id" | "runtime" | "agent_ref" | "cwd";
type UpResultKey = "status" | "stages";
type UpStageKey = "status" | "stage" | "detail";
type UpDetailKey = "nodes" | "attentionNodes" | "code";
type NodeKey = "logicalId" | "status" | "startupStatus";
type PsEnvelopeKey = "truncated" | "entries";
const isRecord = <K extends string = never>(v: unknown): v is Record<string, unknown> & Partial<Record<K, unknown>> => typeof v === "object" && v !== null && !Array.isArray(v);
const field = (v: unknown, name: string, what: string): unknown => {
  if (!isRecord(v)) throw new Error(`hc ${what}: not an object`);
  return v[name];
};
const text = (v: unknown, name: string, what: string): string => {
  const f = field(v, name, what);
  if (typeof f !== "string") throw new Error(`hc ${what}: ${name} is not text`);
  return f;
};
/** The fields of `hc get --json` the guard reads, checked. */
function terminalInfo(v: unknown): TerminalInfo {
  const argvRaw = field(v, "argv", "get");
  const labelsRaw = field(v, "labels", "get");
  const created = field(v, "created_ms", "get");
  const pidRaw = field(v, "pid", "get");
  if (!Array.isArray(argvRaw) || !isRecord(labelsRaw) || typeof created !== "number") throw new Error("hc get: argv, labels or created_ms missing");
  const argv: string[] = [];
  for (const item of argvRaw) { const a: unknown = item; if (typeof a !== "string") throw new Error("hc get: argv holds a non-string"); argv.push(a); }
  const labels: Record<string, string> = {};
  for (const [k, value] of Object.entries(labelsRaw)) if (typeof value === "string") labels[k] = value;
  return { address: text(v, "address", "get"), argv, labels, created_ms: created, pid: typeof pidRaw === "number" ? pidRaw : null };
}

/** Starts `argv` in a background terminal of `core` (`hc run --bg`), with labels; returns its address. Internal: the harness runs
 *  only its own launcher and the fixed decoy through it. */
function runInBackground(core: HcScratch, name: string, argv: string[], labels: Record<string, string> = {}): string {
  const labelArgs = Object.entries(labels).flatMap(([k, v]) => ["--label", `${k}=${v}`]);
  return text(hcJson(core, ["run", "--bg", "--cwd", core.root, "--name", name, ...labelArgs, "--", ...argv]), "address", "run");
}

/** The live process table the harness's census reads: always this, never a caller's choice (verify-sec2 F3). */
const PROC_ROOT = "/proc";
/** statfs f_type of a proc filesystem (Linux PROC_SUPER_MAGIC): a directory that only looks like /proc is not one. */
const PROC_SUPER_MAGIC = 0x9fa0;

/**
 * Throws TuiHarnessRefused unless `procRoot` is a real proc filesystem with this process's environ in it: the only source an empty
 * census can be trusted from. The harness calls it with PROC_ROOT only; a test passes another root to see it refused.
 */
export function checkProcessCensus(procRoot: string): void {
  const refuse = (why: string): never => {
    throw new TuiHarnessRefused(`tui harness: refused: this host cannot enumerate processes by environment (${why}), so its teardown could not prove it left nothing (verify-sec2 F3)`);
  };
  if (!existsSync(join(procRoot, "self", "environ"))) refuse(`no ${join(procRoot, "self", "environ")}`);
  const type = statfsSync(procRoot).type;
  if (type !== PROC_SUPER_MAGIC) refuse(`${procRoot} is not a proc filesystem (type 0x${type.toString(16)})`);
}

/** Whether the live process table can be enumerated by environment (Linux /proc). */
export const canEnumerateProcesses = (): boolean => {
  try { checkProcessCensus(PROC_ROOT); return true; } catch { return false; }
};

/** The pids of this user's processes whose environment carries `needle` in any value, read from the live /proc. Throws where it
 *  cannot be read: an empty answer must mean none, never "could not look" (verify-sec2 F3). */
export function processesCarrying(needle: string): number[] {
  checkProcessCensus(PROC_ROOT);
  const out: number[] = [];
  for (const d of readdirSync(PROC_ROOT)) {
    if (!/^\d+$/.test(d) || Number(d) === process.pid) continue;
    try {
      if (readFileSync(join(PROC_ROOT, d, "environ"), "utf8").includes(needle)) out.push(Number(d));
    } catch { /* gone, or another user's */ }
  }
  return out;
}

const RIG_KEYS = new Set(["version", "name", "summary", "culture_file", "pods", "edges"]);
const POD_KEYS = new Set(["id", "label", "summary", "members", "edges"]);
const MEMBER_KEYS = new Set(["id", "agent_ref", "profile", "runtime", "cwd"]);

/**
 * workspaces-caj (verify-sec2 F2): the only topology the harness brings up is a stub fixture whose every member writes inside the
 * harness. `rig up` resolves a member's cwd against the folder it runs from and writes the seat's files there, and it leaves an
 * absolute cwd as it is, so a caller-chosen spec could direct writes anywhere. An allowlist, not a denylist: only the keys a stub
 * fixture needs; every member `runtime: stub` with a `local:` agent_ref and a cwd that is relative and stays inside. Anything else
 * (a workspace, services, startup files, another runtime, an absolute or climbing cwd) is refused (TuiHarnessRefused).
 */
/** A relative path that does not climb out of the folder it is resolved against. */
const staysInside = (p: string): boolean => p !== "" && !isAbsolute(p) && normalize(p).split(/[\\/]/)[0] !== "..";

export function checkFixtureTopology(text: string): void {
  const refuse = (why: string): never => { throw new TuiHarnessRefused(`tui harness: refused: the topology is not a stub fixture that stays inside the harness: ${why}`); };
  const spec: unknown = parseYaml(text);
  if (!isRecord<FixtureRootKey>(spec)) return refuse("not a mapping");
  for (const k of Object.keys(spec)) if (!RIG_KEYS.has(k)) refuse(`rig key ${k}`);
  if (spec.culture_file !== undefined && (typeof spec.culture_file !== "string" || !staysInside(spec.culture_file))) refuse(`culture_file ${JSON.stringify(spec.culture_file)}`);
  const pods = spec.pods;
  if (!Array.isArray(pods) || pods.length === 0) return refuse("no pods");
  for (const podItem of pods) {
    const pod: unknown = podItem;
    if (!isRecord<FixturePodKey>(pod)) return refuse("a pod is not a mapping");
    for (const k of Object.keys(pod)) if (!POD_KEYS.has(k)) refuse(`pod key ${k}`);
    const members = pod.members;
    if (!Array.isArray(members) || members.length === 0) return refuse("a pod has no members");
    for (const memberItem of members) {
      const m: unknown = memberItem;
      if (!isRecord<FixtureMemberKey>(m)) return refuse("a member is not a mapping");
      for (const k of Object.keys(m)) if (!MEMBER_KEYS.has(k)) refuse(`member key ${k}`);
      if (m.runtime !== "stub") refuse(`runtime ${String(m.runtime)}`);
      if (typeof m.agent_ref !== "string" || !m.agent_ref.startsWith("local:") || !staysInside(m.agent_ref.slice("local:".length))) refuse(`agent_ref ${JSON.stringify(m.agent_ref)}`);
      const cwd = m.cwd === undefined ? "." : m.cwd;
      if (typeof cwd !== "string" || cwd === "" || isAbsolute(cwd) || normalize(cwd).split(/[\\/]/)[0] === "..") refuse(`cwd ${JSON.stringify(cwd)}`);
    }
  }
}

/**
 * workspaces-caj (verify-sec2 F2, second review): the path of the fixture named `name` in `root`, refused (TuiHarnessRefused) unless
 * the name is a plain fixture name (checked before any file is read), the spec is a stub fixture (checkFixtureTopology), and the spec,
 * its culture file and every local agent it names resolve, through any symlink, inside `root`. `rig up` resolves those against the
 * spec's own folder, so a spec from anywhere else would read that folder's files. The harness passes FIXTURE_ROOT only.
 */
export function checkFixtureSource(name: string, root: string): string {
  const refuse = (why: string): never => { throw new TuiHarnessRefused(`tui harness: refused: the topology must be a fixture name in ${root}: ${why}`); };
  if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) refuse(`${JSON.stringify(name)} is not a fixture name (letters, digits and - only, no path)`);
  const realRoot = realpathSync(root);
  const within = (p: string, what: string): void => {
    if (!existsSync(p)) refuse(`${what} ${p} does not exist`);
    const rel = relative(realRoot, realpathSync(p));
    if (rel.startsWith("..") || isAbsolute(rel)) refuse(`${what} ${p} resolves outside it`);
  };
  const spec = join(root, `${name}.yaml`);
  within(spec, "the spec");
  const text = readFileSync(spec, "utf8");
  checkFixtureTopology(text);
  const parsed: unknown = parseYaml(text);
  if (!isRecord<FixtureRootKey>(parsed)) return refuse("not a mapping");
  if (typeof parsed.culture_file === "string") within(join(dirname(spec), parsed.culture_file), "its culture file");
  for (const pod of Array.isArray(parsed.pods) ? parsed.pods : []) {
    for (const m of isRecord<FixturePodKey>(pod) && Array.isArray(pod.members) ? pod.members : []) {
      if (isRecord<FixtureMemberKey>(m) && typeof m.agent_ref === "string") within(join(dirname(spec), m.agent_ref.slice("local:".length)), "its agent");
    }
  }
  return spec;
}

/** workspaces-9asy: the harness's own project fixtures: the only place a project may come from. */
export const PROJECT_FIXTURE_ROOT: string = join(FIXTURE_ROOT, "projects");
/** The mission and slice the staged project fixture holds (the names the fixture's folders carry). */
export const HARNESS_PROJECT = "harness-project";
export const HARNESS_MISSION = "harness-mission";
export const HARNESS_SLICE = "harness-slice";
/** A project fixture is a handful of small files; anything bigger is not one. */
export const PROJECT_FIXTURE_MAX_ENTRIES = 200;
export const PROJECT_FIXTURE_MAX_BYTES = 1_048_576;

/**
 * workspaces-9asy: the path of the project fixture named `name` in `root`, refused (TuiHarnessRefused) unless the name is a plain fixture name
 * (checked before any file is read), the folder is a real folder inside `root` (not a symlink, through any link), it holds a project.yaml, and
 * everything under it is a regular file or folder (no symlink, socket, device or fifo), within the entry and byte caps.
 */
export function checkProjectFixture(name: string, root: string = PROJECT_FIXTURE_ROOT): string {
  const refuse = (why: string): never => { throw new TuiHarnessRefused(`tui harness: refused: projectFixture must be a project fixture name in ${root}: ${why}`); };
  if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) refuse(`${JSON.stringify(name)} is not a fixture name (letters, digits and - only, no path)`);
  const dir = join(root, name);
  if (!existsSync(dir)) refuse(`${dir} does not exist`);
  if (!lstatSync(dir).isDirectory()) refuse(`${dir} is not a folder (a symlink is not one)`);
  const rel = relative(realpathSync(root), realpathSync(dir));
  if (rel.startsWith("..") || isAbsolute(rel)) refuse(`${dir} resolves outside it`);
  let entries = 0;
  let bytes = 0;
  const walk = (d: string): void => {
    for (const entry of readdirSync(d)) {
      const p = join(d, entry);
      const st = lstatSync(p);
      entries += 1;
      if (entries > PROJECT_FIXTURE_MAX_ENTRIES) refuse(`more than ${String(PROJECT_FIXTURE_MAX_ENTRIES)} entries`);
      if (st.isSymbolicLink()) refuse(`${p} is a symlink`);
      if (st.isDirectory()) walk(p);
      else if (st.isFile()) { bytes += st.size; if (bytes > PROJECT_FIXTURE_MAX_BYTES) refuse(`more than ${String(PROJECT_FIXTURE_MAX_BYTES)} bytes`); }
      else refuse(`${p} is not a file or a folder`);
    }
  };
  walk(dir);
  if (!existsSync(join(dir, "project.yaml"))) refuse(`${dir} has no project.yaml`);
  return dir;
}

/** workspaces-9asy (verify-sec F1): a path the exported helpers write to must resolve, by realpath, under the scaffold root. A path that does not exist yet
 *  (a destination) is resolved through its deepest existing ancestor, so a linked folder on the way out of the scaffold is caught as well. Refused
 *  (TuiHarnessRefused) otherwise; returns the resolved path. */
export function insideScaffold(scaffoldRoot: string, path: string, what: string): string {
  const refuse = (why: string): never => { throw new TuiHarnessRefused(`tui harness: refused: ${what}: ${why}`); };
  if (!isAbsolute(path)) refuse(`${JSON.stringify(path)} is not an absolute path`);
  if (!isAbsolute(scaffoldRoot)) refuse(`the scaffold root ${JSON.stringify(scaffoldRoot)} is not an absolute path`);
  let head = resolve(path);
  const tail: string[] = [];
  while (!existsSync(head)) { tail.unshift(head.slice(dirname(head).length + 1)); const up = dirname(head); if (up === head) break; head = up; }
  const real = join(realpathSync(head), ...tail);
  const rel = relative(realpathSync(scaffoldRoot), real);
  if (rel === ".." || rel.startsWith("../") || isAbsolute(rel)) refuse(`${real} lies outside the scaffold ${scaffoldRoot}`);
  return real;
}

/** Copies the project fixture `name` of `root` into `dest` (a folder that must not exist, absolute, inside `scaffoldRoot` by realpath), file by file,
 *  every path checked inside `dest` (under); returns `dest`. checkProjectFixture runs first, so nothing is read or written for a refused name or
 *  a destination outside the scaffold. */
export function stageProjectFixture(name: string, dest: string, scaffoldRoot: string, root: string = PROJECT_FIXTURE_ROOT): string {
  const from = checkProjectFixture(name, root);
  if (!isAbsolute(dest)) throw new TuiHarnessRefused(`tui harness: refused: staging the project: the destination ${JSON.stringify(dest)} is not an absolute path`);
  insideScaffold(scaffoldRoot, dest, "staging the project");
  if (existsSync(dest)) throw new TuiHarnessRefused(`tui harness: refused: staging the project: the destination ${dest} already exists`);
  const copy = (rel: string): void => {
    const src = under(from, rel, "a project fixture path");
    const out = under(dest, rel, "a staged project path");
    if (lstatSync(src).isDirectory()) {
      mkdirSync(out, { recursive: true, mode: 0o700 });
      for (const entry of readdirSync(src)) copy(join(rel, entry));
    } else copyFileSync(src, out);
  };
  mkdirSync(dest, { mode: 0o700 });
  for (const entry of readdirSync(from)) copy(entry);
  return dest;
}

/** workspaces-9asy: the reads of the slice detail a test may fail, each with its constant statements: "absent" drops the table, "broken" drops
 *  it and recreates it with one column the readers do not find. No caller SQL: the options pick a name and a mode from this table. */
export const BREAKABLE_READS = {
  mission_control_actions: { absent: ["DROP TABLE IF EXISTS mission_control_actions"], broken: ["DROP TABLE IF EXISTS mission_control_actions", "CREATE TABLE mission_control_actions (action_id TEXT)"] },
  queue_transitions: { absent: ["DROP TABLE IF EXISTS queue_transitions"], broken: ["DROP TABLE IF EXISTS queue_transitions", "CREATE TABLE queue_transitions (qitem_id TEXT)"] },
  queue_transition_wakes: { broken: ["DROP TABLE IF EXISTS queue_transition_wakes", "CREATE TABLE queue_transition_wakes (qitem_id TEXT)"] },
  workflow_step_trails: { absent: ["DROP TABLE IF EXISTS workflow_step_trails"], broken: ["DROP TABLE IF EXISTS workflow_step_trails", "CREATE TABLE workflow_step_trails (instance_id TEXT, step_id TEXT)"] },
} as const;
export type BreakableRead = keyof typeof BREAKABLE_READS;
interface ReadBreak { readonly absent?: readonly string[]; readonly broken: readonly string[] }
/** The constant statements for one table and mode, or undefined when the table has no such mode. queue_transition_wakes has no "absent": its reader
 *  learns whether the table exists once, when it is built (SqliteQueueWakes), so dropping the table under a running daemon reads as unreadable, not absent. */
function breakStatements(table: BreakableRead, mode: "absent" | "broken"): readonly string[] | undefined {
  const entry: ReadBreak = BREAKABLE_READS[table];
  return entry[mode];
}

/** The summary of the one queue item sliceQitem creates (and the only one the bound workflow's frontier names). */
export const HARNESS_QITEM_SUMMARY = "A queue item on the harness slice.";

/** workspaces-shud: the one workflow instance boundWorkflow seeds; every field is a constant of the harness. */
export const BOUND_WORKFLOW_INSTANCE = { instanceId: "harness-workflow-instance", workflowName: "harness-workflow", stepId: "harness-step" } as const;

/** Inserts the bound workflow instance into the harness's own database (the path from harnessDbPath), by one constant statement: active, its frontier the
 *  fixture's single slice qitem. Refused (TuiHarnessRefused) unless the database resolves under the scaffold, exactly one queue item has the fixture's summary,
 *  and the instance is not already there. */
export function seedBoundWorkflow(dbPath: string, scaffoldRoot: string): void {
  const db = new Database(insideScaffold(scaffoldRoot, dbPath, "the database"), { fileMustExist: true });
  try {
    db.pragma("busy_timeout = 5000");
    db.transaction(() => {
      const packets = db.prepare("SELECT qitem_id FROM queue_items WHERE summary = ?").all(HARNESS_QITEM_SUMMARY) as { qitem_id: string }[];
      const [packet] = packets;
      if (packets.length !== 1 || !packet) throw new TuiHarnessRefused(`tui harness: refused: boundWorkflow needs exactly one slice queue item, found ${String(packets.length)}`);
      const present = db.prepare("SELECT COUNT(*) AS n FROM workflow_instances WHERE instance_id = ?").get(BOUND_WORKFLOW_INSTANCE.instanceId) as { n: number };
      if (present.n !== 0) throw new TuiHarnessRefused(`tui harness: refused: boundWorkflow: the instance ${BOUND_WORKFLOW_INSTANCE.instanceId} already exists`);
      db.prepare(`INSERT INTO workflow_instances (instance_id, workflow_name, workflow_version, created_by_session, created_at, status, current_frontier_json, current_step_id, hop_count)
        VALUES (?, ?, '1', 'harness@scratch', '2026-11-25T00:00:00.000Z', 'active', ?, ?, 0)`)
        .run(BOUND_WORKFLOW_INSTANCE.instanceId, BOUND_WORKFLOW_INSTANCE.workflowName, JSON.stringify([packet.qitem_id]), BOUND_WORKFLOW_INSTANCE.stepId);
    // workspaces-cuie7: BEGIN IMMEDIATE acquires the write lock up front so SQLite's busy_timeout
    // waits for concurrent daemon background writers instead of failing immediately on a DEFERRED read->write upgrade.
    }).immediate();
  } finally { db.close(); }
}

/** workspaces-b5qy.1: the instant claimSliceQitem gives the claimed fixture qitem. */
export const CLAIMED_SLICE_QITEM_AT = "2026-11-25T00:00:00.000Z";

/** Marks the fixture's one slice qitem claimed in the harness's own database (the path from harnessDbPath), by one constant statement. Refused
 *  (TuiHarnessRefused) unless the database resolves under the scaffold and exactly one queue item has the fixture's summary and is still pending. */
export function claimHarnessSliceQitem(dbPath: string, scaffoldRoot: string): void {
  const db = new Database(insideScaffold(scaffoldRoot, dbPath, "the database"), { fileMustExist: true });
  try {
    db.pragma("busy_timeout = 5000");
    db.transaction(() => {
      const packets = db.prepare("SELECT qitem_id, state FROM queue_items WHERE summary = ?").all(HARNESS_QITEM_SUMMARY) as { qitem_id: string; state: string }[];
      const [packet] = packets;
      if (packets.length !== 1 || !packet) throw new TuiHarnessRefused(`tui harness: refused: claimSliceQitem needs exactly one slice queue item, found ${String(packets.length)}`);
      if (packet.state !== "pending") throw new TuiHarnessRefused(`tui harness: refused: claimSliceQitem: the slice queue item is ${packet.state}, not pending`);
      db.prepare("UPDATE queue_items SET state = 'in-progress', claimed_at = ? WHERE qitem_id = ?").run(CLAIMED_SLICE_QITEM_AT, packet.qitem_id);
    }).immediate();
  } finally { db.close(); }
}

/** The break options, refused (TuiHarnessRefused) unless every table is on the closed list and every mode is "absent" or "broken". */
export function checkBreakReads(breaks: Readonly<Record<string, string>>): [BreakableRead, "absent" | "broken"][] {
  const out: [BreakableRead, "absent" | "broken"][] = [];
  for (const [table, mode] of Object.entries(breaks)) {
    if (!Object.hasOwn(BREAKABLE_READS, table)) throw new TuiHarnessRefused(`tui harness: refused: breakReads: ${JSON.stringify(table)} is not one of ${Object.keys(BREAKABLE_READS).join(", ")}`);
    if (mode !== "absent" && mode !== "broken") throw new TuiHarnessRefused(`tui harness: refused: breakReads: ${table}: mode ${JSON.stringify(mode)} is not "absent" or "broken"`);
    if (!breakStatements(table as BreakableRead, mode)) throw new TuiHarnessRefused(`tui harness: refused: breakReads: ${table} has no "${mode}" mode`);
    out.push([table as BreakableRead, mode]);
  }
  return out;
}

/** The harness's own database inside its scaffold: <stateDir>/scenario.db, real-pathed, refused (TuiHarnessRefused) unless it is a regular file (not
 *  a symlink) that lies inside the scaffold root. The harness never opens a database outside its own scaffold. */
export function harnessDbPath(scaffoldRoot: string, stateDir: string): string {
  const refuse = (why: string): never => { throw new TuiHarnessRefused(`tui harness: refused: the database: ${why}`); };
  const db = join(stateDir, "scenario.db");
  if (!existsSync(db)) refuse(`${db} does not exist`);
  if (lstatSync(db).isSymbolicLink()) refuse(`${db} is a symlink`);
  const real = realpathSync(db);
  const rel = relative(realpathSync(scaffoldRoot), real);
  if (rel.startsWith("..") || isAbsolute(rel)) refuse(`${real} lies outside the scaffold ${scaffoldRoot}`);
  return real;
}

/** Applies the breaks to the harness's own database (the path from harnessDbPath), in one transaction, by the constant statements. */
export function applyReadBreaks(dbPath: string, scaffoldRoot: string, breaks: readonly [BreakableRead, "absent" | "broken"][]): void {
  // verify-sec F1: the helper itself refuses a database that does not resolve, by realpath, under the scaffold.
  const db = new Database(insideScaffold(scaffoldRoot, dbPath, "the database"), { fileMustExist: true });
  try {
    db.pragma("busy_timeout = 5000");
    db.transaction(() => { for (const [table, mode] of breaks) for (const statement of breakStatements(table, mode) ?? []) db.exec(statement); }).immediate();
  } finally { db.close(); }
}

/** The environment a helper's CLI call may run under: refused (TuiHarnessRefused) unless it names the harness's own daemon and nothing else, so a
 *  `rig queue create` can only reach the private daemon. OPENRIG_URL is the daemon's URL; no other OPENRIG_/RIGGED_ URL, host or port names
 *  anything else; HOME and OPENRIG_HOME are inside the scaffold. */
export function assertPrivateDaemonEnv(env: Readonly<Record<string, string | undefined>>, daemonUrl: string, scaffoldRoot: string): void {
  const refuse = (why: string): never => { throw new TuiHarnessRefused(`tui harness: refused: the CLI call's environment: ${why}`); };
  if (env["OPENRIG_URL"] !== daemonUrl) refuse(`OPENRIG_URL ${JSON.stringify(env["OPENRIG_URL"])} is not the harness's daemon ${daemonUrl}`);
  for (const k of ["RIGGED_URL", "OPENRIG_HOST", "RIGGED_HOST", "OPENRIG_PORT", "RIGGED_PORT"]) {
    const v = env[k];
    if (v !== undefined && v !== "" && v !== daemonUrl && v !== new URL(daemonUrl).port && v !== new URL(daemonUrl).hostname) refuse(`${k}=${JSON.stringify(v)} names something other than the harness's daemon`);
  }
  for (const k of ["HOME", "OPENRIG_HOME"]) {
    const v = env[k];
    const rel = v === undefined ? ".." : relative(resolve(scaffoldRoot), resolve(v));
    if (rel.startsWith("..") || isAbsolute(rel)) refuse(`${k}=${JSON.stringify(v)} is not inside the scaffold ${scaffoldRoot}`);
  }
}

/** How long `rig up` of a fixture topology may take before the harness gives up, load-scaled (waitBound). Seats launch one at a
 *  time, about 4.5 s each on Sparky (workspaces-h896: 12 seats ~55 s, 22 ~105 s), so a 24-seat fixture takes about 110 s of it unloaded. A
 *  test that starts a topology needs a timeout of at least RIG_UP_MS x MAX_LOAD_SCALE (checked by waitBound inside a test). */
export const RIG_UP_MS = 180_000;

/** A relative path, checked by staysInside, joined under `base`; refused (TuiHarnessRefused) if the join lands anywhere else. */
function under(base: string, rel: string, what: string): string {
  const out = resolve(base, rel);
  const back = relative(resolve(base), out);
  if (!staysInside(rel) || back.startsWith("..") || isAbsolute(back)) throw new TuiHarnessRefused(`tui harness: refused: ${what} ${JSON.stringify(rel)} is not inside ${base}`);
  return out;
}

/**
 * workspaces-h896: copies the fixture named `name` in FIXTURE_ROOT into `dest`, a folder that must not exist yet, and returns the
 * copy's path: the spec, its culture file and every local agent folder it names, each at the same relative path, and nothing else,
 * plus an empty folder for each member's cwd (preflight wants it to exist). Not exported (verify-sec2, h896 review): its only caller
 * is startTuiHarness, with its fixed FIXTURE_ROOT and a destination in its own fresh scaffold. It still applies checkFixtureSource
 * before anything is read or written, and every path it writes is checked inside `dest` (under).
 * `rig up` overrides every member's cwd with its own working folder when the spec lives inside the OpenRig install (as the repo's
 * fixtures do), so seats would all share one cwd; from a copy outside it, a member's relative cwd resolves against the copy, so each
 * seat has its own. A symlink anywhere in what is copied is refused (TuiHarnessRefused): it could lead out of the tree.
 */
function stageFixture(name: string, dest: string): string {
  const refuse = (why: string): never => { throw new TuiHarnessRefused(`tui harness: refused: staging the fixture: ${why}`); };
  const spec = checkFixtureSource(name, FIXTURE_ROOT);
  if (!isAbsolute(dest)) refuse(`the destination ${JSON.stringify(dest)} is not an absolute path`);
  if (existsSync(dest)) refuse(`the destination ${dest} already exists`);
  const from = dirname(spec);
  const copy = (rel: string): void => {
    const src = under(from, rel, "a fixture path");
    const st = lstatSync(src);
    if (st.isSymbolicLink()) refuse(`${src} is a symlink`);
    const out = under(dest, rel, "a staged path");
    if (st.isDirectory()) {
      mkdirSync(out, { recursive: true, mode: 0o700 });
      for (const entry of readdirSync(src)) copy(join(rel, entry));
    } else if (st.isFile()) {
      mkdirSync(dirname(out), { recursive: true, mode: 0o700 });
      copyFileSync(src, out);
    } else refuse(`${src} is not a file or a folder`);
  };
  const parsed: unknown = parseYaml(readFileSync(spec, "utf8"));
  if (!isRecord<FixtureRootKey>(parsed)) return refuse("not a mapping");
  mkdirSync(dest, { mode: 0o700 });
  copy(relative(from, spec));
  if (typeof parsed.culture_file === "string") copy(normalize(parsed.culture_file));
  const agents: Set<string> = new Set();
  const cwds: Set<string> = new Set();
  for (const pod of Array.isArray(parsed.pods) ? parsed.pods : []) {
    for (const m of isRecord<FixturePodKey>(pod) && Array.isArray(pod.members) ? pod.members : []) {
      if (isRecord<FixtureMemberKey>(m) && typeof m.agent_ref === "string") agents.add(normalize(m.agent_ref.slice("local:".length)));
      if (isRecord<FixtureMemberKey>(m)) cwds.add(normalize(typeof m.cwd === "string" ? m.cwd : "."));
    }
  }
  for (const a of agents) copy(a);
  for (const c of cwds) mkdirSync(under(dest, c, "a member's cwd"), { recursive: true, mode: 0o700 });
  return under(dest, relative(from, spec), "the staged spec");
}

/**
 * workspaces-h896: whether a `rig up --json` that exited non-zero is the outcome staged scripts ask for and nothing else: a partial
 * import whose seats needing attention are exactly `members` (the ones given a script), every other seat launched. Anything else
 * (another seat blocked, a failed stage, unreadable output) is a failed start.
 *
 * workspaces-q6h1: when no seat launched, the daemon takes its all-attention path, whose blocked import_rig stage carries
 * `attentionNodes` (code attention_required) and no `nodes`. That path leaves a failed seat out of attentionNodes, so the list alone
 * cannot say every other seat is fine: the shape is accepted only when its seats, `members` and `roster` (every `<pod>.<member>` of
 * the staged topology) are one and the same set, i.e. every seat was given a script and every one needs attention. A response
 * carrying both shapes, or neither, is a failed start. And (verify-sec, q6h1 review; CoS ruling) import_rig must be the answer's
 * SOLE blocked stage and every other stage "ok": another blocked or failed stage (verify_runtimes' runtime_missing, say) is a
 * startup failure of its own, never read as started.
 *
 * workspaces-e8r5: the same rule holds for the mixed answer (some seats launched): its nodes come from the one import_rig stage,
 * and every other stage is "ok". In both shapes that stage must be blocked with code attention_required (a skipped import_rig is a
 * failed start), and no other stage may carry nodes or attentionNodes (verify-sec, e8r5 review; CoS ruling).
 */
/** workspaces-ob79.3: extract a guided refusal document from `rig up --json` stdout, including 2xx guided refusals. */
export function rigUpRefusal(stdout: string): DaemonRefusal | null {
  return parseJsonRefusalDocument(stdout, { method: "POST", route: "/api/rigs/up" });
}

export function onlyStagedBlocked(stdout: string, members: readonly string[], roster: readonly string[]): boolean {
  if (members.length === 0) return false;
  if (rigUpRefusal(stdout) !== null) return false;
  let parsed: unknown;
  try { parsed = JSON.parse(stdout); } catch { return false; }
  if (!isRecord<UpResultKey>(parsed) || parsed.status !== "partial" || !Array.isArray(parsed.stages)) return false;
  const nodes: unknown[] = [];
  const allAttention: unknown[] = [];
  // workspaces-e8r5 (CoS ruling): in either shape exactly one stage, import_rig, carries the seats, and every other stage is "ok". A
  // second blocked stage (verify_runtimes' runtime_missing, say), a skipped or failed one, or seats on any other stage is a failed start.
  let importStages = 0;
  let othersOk = true;
  for (const stage of parsed.stages) {
    if (!isRecord<UpStageKey>(stage)) return false;
    if (stage.status === "failed") return false;
    const detail = isRecord<UpDetailKey>(stage.detail) ? stage.detail : undefined;
    const detailNodes: unknown = detail?.nodes;
    const attentionNodes: unknown = detail?.attentionNodes;
    // verify-sec (e8r5 review), CoS ruling: the seats come only from import_rig blocked with attention_required, in either shape.
    const importStage = stage.stage === "import_rig" && stage.status === "blocked" && detail?.code === "attention_required";
    if (importStage && Array.isArray(detailNodes)) {
      const list: readonly unknown[] = detailNodes;
      nodes.push(...list);
      importStages += 1;
      continue;
    }
    if (importStage && Array.isArray(attentionNodes)) {
      const list: readonly unknown[] = attentionNodes;
      allAttention.push(...list);
      importStages += 1;
      continue;
    }
    if (stage.status !== "ok" || detailNodes !== undefined || attentionNodes !== undefined) othersOk = false;
  }
  if (importStages !== 1 || !othersOk) return false;
  if (allAttention.length > 0) {
    // A seat with no string id reads "?", which no member is; members is not empty (above), so neither is a matching roster.
    const ids = allAttention.map((n) => (isRecord<NodeKey>(n) && typeof n.logicalId === "string" ? n.logicalId : "?"));
    const same = (a: readonly string[], b: readonly string[]): boolean => [...a].sort().join("\n") === [...b].sort().join("\n");
    return same(ids, members) && same(members, roster);
  }
  return launchesAsStaged(nodes.map((n) => (isRecord<NodeKey>(n) ? { logicalId: n.logicalId, status: n.status } : null)), members, false);
}

/** workspaces-q6h1: whether startTuiHarness reads a `rig up` answer as started: a clean exit, or exactly what the staged scripts
 *  ask for (onlyStagedBlocked), judged against the whole roster of the spec it staged, never only the scripted members. */
export function upAsStaged(up: Pick<RigResult, "code" | "stdout">, members: readonly string[], stagedSpec: string): boolean {
  if (rigUpRefusal(up.stdout) !== null) return false;
  return up.code === 0 || onlyStagedBlocked(up.stdout, members, topologyRoster(stagedSpec));
}

export type RigUpOutcome =
  | { kind: "started" }
  | { kind: "refused"; refusal: DaemonRefusal }
  | { kind: "poll" }
  | { kind: "failed" };

/** workspaces-ob79.3: classify a `rig up --json` result; a guided refusal document is never started and never polls. */
export function evaluateRigUpOutcome(
  up: Pick<RigResult, "code" | "stdout" | "stderr">,
  members: readonly string[],
  stagedSpec: string,
): RigUpOutcome {
  const refusal = rigUpRefusal(up.stdout);
  if (refusal !== null) return { kind: "refused", refusal };
  if (upAsStaged(up, members, stagedSpec)) return { kind: "started" };
  if (`${up.stdout}${up.stderr}`.includes(UP_STILL_IN_PROGRESS)) return { kind: "poll" };
  return { kind: "failed" };
}

/** workspaces-q6h1: every seat of a topology spec, as `<pod>.<member>` (the ids rig up reports), in spec order. */
export function topologyRoster(specPath: string): string[] {
  const parsed: unknown = parseYaml(readFileSync(specPath, "utf8"));
  const out: string[] = [];
  for (const pod of isRecord<FixtureRootKey>(parsed) && Array.isArray(parsed.pods) ? parsed.pods : []) {
    if (!isRecord<FixturePodKey>(pod) || typeof pod.id !== "string") continue;
    for (const m of Array.isArray(pod.members) ? pod.members : []) if (isRecord<FixtureMemberKey>(m) && typeof m.id === "string") out.push(`${pod.id}.${m.id}`);
  }
  return out;
}

/**
 * Whether a rig's seats came up as the staged scripts ask: every seat `launched`, except exactly `members`, which need attention.
 * With `allLaunchedIsFine`, a rig with no scripted members passes when every seat launched (the daemon-poll path after the CLI's
 * own request timed out, where a clean start has no other evidence).
 */
export function launchesAsStaged(nodes: readonly ({ logicalId: unknown; status: unknown } | null)[], members: readonly string[], allLaunchedIsFine: boolean): boolean {
  const blocked: string[] = [];
  for (const n of nodes) {
    if (n === null || typeof n.logicalId !== "string") return false;
    if (n.status === "attention_required") blocked.push(n.logicalId);
    else if (n.status !== "launched") return false;
  }
  if (blocked.length === 0) return allLaunchedIsFine && members.length === 0 && nodes.length > 0;
  return [...blocked].sort().join("\n") === [...members].sort().join("\n");
}

/** workspaces-n12k: what a screen wait has seen so far: how many reads, how many of them differed from the one before, and when the last difference was. */
export class ScreenWatch {
  private reads = 1;
  private changes = 0;
  private lastChangeAt: number | null = null;
  private previous: string;
  constructor(first: string) { this.previous = first; }
  read(screen: string, now: number): void {
    this.reads++;
    if (screen !== this.previous) { this.changes++; this.lastChangeAt = now; this.previous = screen; }
  }
  evidence(now: number, screen: string): { reads: number; changes: number; lastChangeAgoMs: number | null; screen: string } {
    return { reads: this.reads, changes: this.changes, lastChangeAgoMs: this.lastChangeAt === null ? null : now - this.lastChangeAt, screen };
  }
}

/**
 * workspaces-n12k: the evidence a screen wait gives up with, from its own counters. A real-TUI row failed with a blank screen at load 47 and nothing said whether the
 * TUI had drawn nothing or drawn and stalled; now the text says how many reads and screen changes the wait saw, how long before the end the last change was, and
 * whether the last screen was blank, followed by its last 12 lines.
 */
export function screenWaitEvidence(w: { reads: number; changes: number; lastChangeAgoMs: number | null; screen: string }): string {
  const blank = w.screen.trim() === "";
  const history = w.changes > 0 && w.lastChangeAgoMs !== null ? `the last ${String(w.lastChangeAgoMs)} ms before the end` : "it never changed from the first read";
  return `${String(w.reads)} screen read(s), ${String(w.changes)} change(s): ${history}; the screen ${blank ? "was blank at the end" : "showed"}:\n${w.screen.trimEnd().split("\n").slice(-12).join("\n")}`;
}

/** The CLI's own `rig up` request is bounded at 120 s (LONG_RUNNING_UP_TIMEOUT_MS) and says the daemon may still be working. */
const UP_STILL_IN_PROGRESS = "may STILL BE IN PROGRESS";

/**
 * workspaces-h896: after `rig up`'s CLI stopped waiting (its fixed 120 s request bound; the daemon goes on launching), wait for the
 * daemon itself: poll `rig ps --nodes --rig <name>` until it lists `expected` seats and none is pending, within `bound`; then judge
 * them as launchesAsStaged does. Seats launch one at a time, so a large fixture outruns the CLI's bound under load.
 */
async function launchesSettled(
  rigName: string, expected: number, members: readonly string[], env: Record<string, string | undefined>, cwd: string,
  bound: ReturnType<typeof waitBound>,
): Promise<{ ok: boolean; last: string }> {
  for (;;) {
    const ps = await runRig(["ps", "--nodes", "--rig", rigName, "--json", "--fields", "logicalId,startupStatus"], env, RIG_BIN, 30_000, cwd);
    const psRefusal = parseJsonRefusalDocument(ps.stdout, { method: "GET", route: "/api/ps" });
    if (psRefusal !== null) return { ok: false, last: `refused: ${formatRefusalMessage(psRefusal)}` };
    const last = ps.stdout.slice(0, 2000);
    let parsed: unknown;
    try { parsed = ps.code === 0 ? JSON.parse(ps.stdout) : null; } catch { parsed = null; }
    // A bare list, or the envelope `rig ps` uses when it declares its scope ({ entries, truncated }); a truncated list is no census.
    const rows: unknown = Array.isArray(parsed) ? parsed : isRecord<PsEnvelopeKey>(parsed) && parsed.truncated !== true ? parsed.entries : null;
    if (Array.isArray(rows)) {
      const list: readonly unknown[] = rows;
      const nodes = list.map((r) => (isRecord<NodeKey>(r) ? { logicalId: r.logicalId, status: r.startupStatus === "ready" ? "launched" : r.startupStatus } : null));
      if (nodes.length === expected && nodes.every((n) => n !== null && n.status !== "pending" && n.status !== null && n.status !== undefined)) {
        return { ok: launchesAsStaged(nodes, members, true), last };
      }
    }
    if (bound.expired()) return { ok: false, last };
    await new Promise((r) => setTimeout(r, 2_000));
  }
}

/** Where the stub runner reads its script, relative to a seat's cwd (the daemon's STUB_SCRIPT_SUBPATH). */
const STUB_SCRIPT_SUBPATH = join(".openrig", "stub", "script.json");

/**
 * workspaces-h896: the stub scripts to stage, as [member, member cwd (relative, checked), script path in the fixture tree]. Refused
 * (TuiHarnessRefused) unless the fixture named `name` in FIXTURE_ROOT passes checkFixtureSource (applied here, before its spec is
 * read), each key is a member of that topology, each value a plain script name whose file resolves, through any symlink, inside
 * FIXTURE_ROOT/scripts, and no other member of the topology shares a scripted member's cwd (the runner reads its script from its
 * cwd, so a shared cwd would give the script to both). Not exported (verify-sec2, h896 review): startTuiHarness is its only caller.
 */
function checkStubScripts(scripts: Readonly<Record<string, string>>, name: string): [string, string, string][] {
  const refuse = (why: string): never => { throw new TuiHarnessRefused(`tui harness: refused: stubScripts: ${why}`); };
  const spec = checkFixtureSource(name, FIXTURE_ROOT);
  const parsed: unknown = parseYaml(readFileSync(spec, "utf8"));
  const members: Map<string, string> = new Map();
  for (const pod of isRecord<FixtureRootKey>(parsed) && Array.isArray(parsed.pods) ? parsed.pods : []) {
    if (!isRecord<FixturePodKey>(pod) || typeof pod.id !== "string") continue;
    for (const m of Array.isArray(pod.members) ? pod.members : []) {
      if (isRecord<FixtureMemberKey>(m) && typeof m.id === "string") members.set(`${pod.id}.${m.id}`, normalize(typeof m.cwd === "string" ? m.cwd : "."));
    }
  }
  const scriptsRoot = realpathSync(join(FIXTURE_ROOT, "scripts"));
  const out: [string, string, string][] = [];
  for (const [member, name] of Object.entries(scripts)) {
    const cwd = members.get(member);
    if (cwd === undefined) return refuse(`${JSON.stringify(member)} is not a member of the topology (<pod>.<member>)`);
    if (typeof name !== "string" || !/^[a-z0-9][a-z0-9-]*$/.test(name)) refuse(`${JSON.stringify(name)} is not a script name (letters, digits and - only, no path)`);
    const file = join(FIXTURE_ROOT, "scripts", `${name}.json`);
    if (!existsSync(file)) refuse(`the script ${file} does not exist`);
    const rel = relative(scriptsRoot, realpathSync(file));
    if (rel.startsWith("..") || isAbsolute(rel)) refuse(`the script ${file} resolves outside ${scriptsRoot}`);
    const sharing = [...members].filter(([other, c]) => other !== member && c === cwd).map(([other]) => other);
    if (sharing.length > 0) refuse(`${member}'s cwd ${JSON.stringify(cwd)} is shared with ${sharing.join(", ")}, so its script would be theirs too`);
    if (!staysInside(cwd)) refuse(`${member}'s cwd ${JSON.stringify(cwd)} is not a relative path inside the copy`);
    out.push([member, cwd, file]);
  }
  return out;
}

/** Stops every harness, each attempted whatever the others did, and throws their failures together: a teardown that fails must fail
 *  the test that ran it, never be read as clean (verify-sec2 F4). */
export async function stopHarnesses(harnesses: readonly Pick<TuiHarness, "stop">[]): Promise<void> {
  const errors: unknown[] = [];
  for (const h of harnesses) await h.stop().catch((e: unknown) => errors.push(e));
  if (errors.length > 0) throw new AggregateError(errors, "tui harness: a harness did not stop cleanly");
}

/** workspaces-2avb: the daemonAnswers option, checked (checkDaemonAnswers) and refused as the harness refuses (TuiHarnessRefused); null when absent. */
function checkHarnessAnswers(answers: unknown): ReadonlyMap<string, DaemonAnswer> | null {
  if (answers === undefined) return null;
  try { return checkDaemonAnswers(answers); }
  catch (e) { throw new TuiHarnessRefused(e instanceof Error ? e.message : String(e), { cause: e }); }
}

export async function startTuiHarness(opts: StartTuiHarnessOptions): Promise<TuiHarness> {
  return startTuiHarnessUnchecked(opts);
}

/** Untyped entry point for negative-validation tests; startTuiHarness delegates directly here so both run the exact same guards. */
export async function startTuiHarnessUnchecked(rawOpts: unknown): Promise<TuiHarness> {
  if (!isRecord<keyof StartTuiHarnessOptions>(rawOpts)) throw new TuiHarnessRefused("tui harness: refused: options must be an object");
  // Every refusal comes before anything is started or written, and the topology's before any file is read.
  for (const k of Object.keys(rawOpts)) {
    if (!OPTION_KEYS.has(k)) throw new TuiHarnessRefused(`tui harness: refused: unknown option ${k} (the options are ${[...OPTION_KEYS].join(", ")}; the process root is always ${PROC_ROOT})`);
  }
  const cols = rawOpts.cols;
  const rows = rawOpts.rows;
  if (typeof cols !== "number" || typeof rows !== "number") throw new TuiHarnessRefused("tui harness: refused: cols and rows must be numbers");
  const topologyName = rawOpts.topology;
  if (topologyName !== undefined && typeof topologyName !== "string") throw new TuiHarnessRefused("tui harness: refused: topology must be a string");
  const topology = topologyName === undefined ? null : checkFixtureSource(topologyName, FIXTURE_ROOT);
  if (rawOpts.stubScripts !== undefined && topology === null) throw new TuiHarnessRefused("tui harness: refused: stubScripts needs a topology");
  let stubScripts: Record<string, string> | undefined;
  if (rawOpts.stubScripts !== undefined) {
    if (!isRecord(rawOpts.stubScripts)) throw new TuiHarnessRefused("tui harness: refused: stubScripts must be an object");
    stubScripts = {};
    for (const [k, v] of Object.entries(rawOpts.stubScripts)) {
      if (typeof v !== "string") throw new TuiHarnessRefused(`tui harness: refused: stubScripts: ${JSON.stringify(k)} script name must be a string`);
      stubScripts[k] = v;
    }
  }
  const staged = stubScripts === undefined || topologyName === undefined ? [] : checkStubScripts(stubScripts, topologyName);
  const projectName = rawOpts.projectFixture;
  if (projectName !== undefined && typeof projectName !== "string") throw new TuiHarnessRefused("tui harness: refused: projectFixture must be a string");
  if (projectName !== undefined) checkProjectFixture(projectName);
  if ((rawOpts.sliceQitem !== undefined || rawOpts.breakReads !== undefined) && projectName === undefined) throw new TuiHarnessRefused("tui harness: refused: sliceQitem and breakReads need a projectFixture");
  if (rawOpts.boundWorkflow !== undefined && (rawOpts.boundWorkflow !== true || rawOpts.sliceQitem !== true)) throw new TuiHarnessRefused("tui harness: refused: boundWorkflow needs a projectFixture and sliceQitem (and is true or omitted)"); // sliceQitem itself needs a projectFixture, refused above
  if (rawOpts.claimSliceQitem !== undefined && (rawOpts.claimSliceQitem !== true || rawOpts.sliceQitem !== true)) throw new TuiHarnessRefused("tui harness: refused: claimSliceQitem needs a projectFixture and sliceQitem (and is true)");
  let breakReadsMap: Record<string, string> | undefined;
  if (rawOpts.breakReads !== undefined) {
    if (!isRecord(rawOpts.breakReads)) throw new TuiHarnessRefused("tui harness: refused: breakReads must be an object");
    breakReadsMap = {};
    for (const [k, v] of Object.entries(rawOpts.breakReads)) {
      if (typeof v !== "string") throw new TuiHarnessRefused(`tui harness: refused: breakReads: ${k}: mode ${JSON.stringify(v)} is not "absent" or "broken"`);
      breakReadsMap[k] = v;
    }
  }
  const breaks = breakReadsMap === undefined ? [] : checkBreakReads(breakReadsMap);
  const answerList = checkHarnessAnswers(rawOpts.daemonAnswers);
  checkProcessCensus(PROC_ROOT);
  const id = randomBytes(6).toString("hex");
  // The scaffold's own environment starts from PATH alone; spawning the daemon also starts the scaffold's private hc core (its seats'),
  // and daemon.stop() takes both down with the scaffold. A daemon that fails to start leaves the scaffold to remove here.
  const scaffold = prepareHermeticEnv({ baseEnv: { PATH: process.env["PATH"] } });
  let daemon: ScenarioDaemon;
  let projectRoot: string | null = null;
  try {
    // workspaces-9asy: the project is staged in the scaffold and named as the workspace root BEFORE the daemon starts, which reads it at start.
    if (projectName !== undefined) {
      projectRoot = stageProjectFixture(projectName, join(scaffold.root, "project"), scaffold.root);
      scaffold.env["OPENRIG_WORKSPACE_ROOT"] = projectRoot;
    }
    daemon = await spawnScenarioDaemon(scaffold, { rigBin: RIG_BIN });
  } catch (error) {
    // A cleanup that fails too is reported with the start's error, never dropped.
    try { scaffold.cleanup(); } catch (cleanupError) { throw new AggregateError([error, cleanupError], "tui harness: the daemon did not start, and the scaffold's cleanup failed", { cause: cleanupError }); }
    throw error;
  }
  let core: HcScratch | null = null;
  let attachment: HcAttachment | null = null;
  let answerServer: DaemonAnswerServer | null = null;
  let stopped = false;
  const stopAll = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    const errors: unknown[] = [];
    if (attachment) await attachment.detach().catch((e: unknown) => errors.push(e));
    if (core) { try { core.cleanup(); } catch (e) { errors.push(e); } }
    if (answerServer) await answerServer.close().catch((e: unknown) => errors.push(e));
    await daemon.stop().catch((e: unknown) => errors.push(e));
    // Nothing of it may outlive it: no process may still carry any of its private roots (a core restarted under the seats' core's
    // identity outlived its watchdog in a mutant run, workspaces-caj battery C11). Waited for, bounded, and named if it stays.
    const roots = [scaffold.root, ...(scaffold.hcCore ? [scaffold.hcCore.root] : []), ...(core ? [core.root] : [])];
    const left = (): number[] => roots.flatMap((r) => processesCarrying(r));
    const bound = waitBound(STOP_MS);
    while (left().length > 0) {
      if (bound.expired()) { errors.push(waitTimedOut("tui harness: processes still carry its private roots", bound, `pids ${left().join(",")}`)); break; }
      await new Promise((r) => setTimeout(r, 100));
    }
    if (errors.length > 0) throw new AggregateError(errors, "tui harness: teardown failed");
  };
  try {
    let rigUpJudgedBy: TuiHarness["rigUpJudgedBy"] = "none";
    if (topology !== null && topologyName !== undefined) {
      // From a folder of the scaffold's own, on a copy of the fixture staged there (workspaces-h896): a member's relative cwd
      // resolves against the copy, so each seat has its own and the seats' files land in the scaffold.
      const seats = join(scaffold.root, "seats");
      mkdirSync(seats, { mode: 0o700 });
      const stagedSpec = stageFixture(topologyName, join(seats, "fixture"));
      // Each staged script into its member's own cwd (checked relative and not climbing, and inside this fresh copy), never
      // over a file already there (wx).
      for (const [, cwd, file] of staged) {
        const target = join(under(dirname(stagedSpec), cwd, "a scripted member's cwd"), STUB_SCRIPT_SUBPATH);
        mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
        writeFileSync(target, readFileSync(file), { flag: "wx", mode: 0o600 });
      }
      // workspaces-oa25: the CLI's kill is a CEILING at the load cap (RIG_UP_MS x MAX_LOAD_SCALE), not the load read once at the start: a run
      // that began at a load of 7 (x1.00) and then met a load of 200 was killed at 180 s having done what a loaded host needs 219 s for. A run
      // that does not need the ceiling never reaches it. The wait is judged by the bound below, re-read when the CLI is done.
      const up = await runRig(["up", stagedSpec, "--json", "--yes"], daemon.readEnv, RIG_BIN, RIG_UP_MS * MAX_LOAD_SCALE, seats);
      const bound = waitBound(RIG_UP_MS);   // the daemon-poll phase and the message below read the load as it is NOW
      const members = staged.map(([member]) => member);
      const outcome = evaluateRigUpOutcome(up, members, stagedSpec);
      if (outcome.kind === "refused") {
        throw new Error(`tui harness: rig up ${topology} refused (exit ${String(up.code)}): ${formatRefusalMessage(outcome.refusal)}`);
      }
      let started = outcome.kind === "started";
      rigUpJudgedBy = "cli";
      let settledLast = "";
      if (outcome.kind === "poll") {
        const spec: unknown = parseYaml(readFileSync(stagedSpec, "utf8"));
        const pods: unknown = isRecord<FixtureRootKey>(spec) ? spec.pods : undefined;
        const expected = Array.isArray(pods) ? pods.reduce((sum: number, pod: unknown) => sum + (isRecord<FixturePodKey>(pod) && Array.isArray(pod.members) ? pod.members.length : 0), 0) : 0;
        const rigName = isRecord<FixtureRootKey>(spec) && typeof spec.name === "string" ? spec.name : "";
        rigUpJudgedBy = "daemon-poll";
        const settled = await launchesSettled(rigName, expected, members, daemon.readEnv, seats, bound);
        started = settled.ok;
        settledLast = ` (the CLI stopped waiting; the daemon's seats then read: ${settled.last})`;
      }
      if (!started) {
        const late = up.timedOut ? ` (the CLI was killed at its ${String(RIG_UP_MS * MAX_LOAD_SCALE)} ms ceiling, RIG_UP_MS x ${String(MAX_LOAD_SCALE)}; 1-minute load now ${bound.reading.load1.toFixed(2)} on ${String(bound.reading.cores)} cores)` : "";
        throw new Error(`tui harness: rig up ${topology} failed (exit ${String(up.code)})${late}${settledLast}: ${(up.stderr || up.stdout).slice(0, 2000)}`);
      }
    }
    if (rawOpts.sliceQitem === true) {
      assertPrivateDaemonEnv(daemon.readEnv, daemon.baseUrl, scaffold.root);
      const created = await runRig(["queue", "create", "--source", "harness@scratch", "--destination", "human@kernel", "--mission", HARNESS_MISSION, "--slice", HARNESS_SLICE, "--tags", `project:${HARNESS_PROJECT}`, "--body", "a queue item on the harness slice", "--summary", HARNESS_QITEM_SUMMARY, "--evidence-ref", "missions/harness-mission/README.md", "--json"], daemon.readEnv, RIG_BIN, 60_000, scaffold.root);
      const createdRefusal = parseJsonRefusalDocument(created.stdout, { method: "POST", route: "/api/queue" });
      if (createdRefusal !== null) throw new Error(`tui harness: rig queue create refused (exit ${String(created.code)}): ${formatRefusalMessage(createdRefusal)}`);
      if (created.code !== 0) throw new Error(`tui harness: rig queue create failed (exit ${String(created.code)}): ${`${created.stderr}\n${created.stdout}`.slice(-3000)}`);
    }
    if (rawOpts.claimSliceQitem === true) claimHarnessSliceQitem(harnessDbPath(scaffold.root, scaffold.stateDir), scaffold.root);
    if (rawOpts.boundWorkflow === true) seedBoundWorkflow(harnessDbPath(scaffold.root, scaffold.stateDir), scaffold.root);
    if (breaks.length > 0) applyReadBreaks(harnessDbPath(scaffold.root, scaffold.stateDir), scaffold.root, breaks);
    core = startHcScratch();
    // The TUI's whole environment: the scaffold's (private HOME and OPENRIG_HOME, OPENRIG_URL at the private daemon), minus anything
    // that names a display, a session bus or another terminal server, plus a terminal type.
    const env: Record<string, string> = { TERM: "xterm-256color" };
    for (const [k, v] of Object.entries(daemon.readEnv)) if (v !== undefined && !NEVER_PASSED.test(k)) env[k] = v;
    // workspaces-2avb: with daemonAnswers the TUI's daemon is the answer server in front of the private one. OPENRIG_URL is the one variable
    // that names the daemon here (the scenario daemon sets no OPENRIG_PORT or host), and the TUI's CLI children inherit it (main.ts execFile).
    if (answerList !== null) {
      answerServer = await startDaemonAnswerServer(answerList, daemon.baseUrl);
      env["OPENRIG_URL"] = answerServer.url;
    }
    const launcher = join(core.root, "tui-launcher.sh");
    const assigns = Object.entries(env).map(([k, v]) => `'${k}=${v.replace(/'/g, "'\\''")}'`).join(" ");
    writeFileSync(launcher, `#!/bin/sh\nexec env -i ${assigns} '${process.execPath}' '${RIG_BIN}' tui\n`, { mode: 0o700 });
    const terminal = runInBackground(core, `tui-${id}`, [launcher], { [HARNESS_LABEL]: id });
    const own = terminalInfo(hcJson(core, ["get", terminal]));
    if (own.argv.length !== 1 || own.argv[0] !== launcher) throw new Error(`tui harness: the terminal it started runs ${JSON.stringify(own.argv)}, not its launcher`);
    const createdMs = own.created_ms;
    let captured = "";
    const observed: { end: HcAttachEnd | null } = { end: null };
    attachment = await new HcAttach(core.socketPath).open({ terminal, cols, rows }, {
      onData: (bytes) => { captured = (captured + bytes.toString("utf8")).slice(-65_536); }, onEnd: (end) => { observed.end = end; },
    });
    const scratch = core;

    const guard = (address: string): void => {
      let info: TerminalInfo;
      try { info = terminalInfo(hcJson(scratch, ["get", address])); } catch (e) {
        throw new TuiHarnessRefused(`tui harness: refused, ${address} cannot be read: ${e instanceof Error ? e.message : String(e)}`);
      }
      const ownTerminal = info.address === terminal && info.argv.length === 1 && info.argv[0] === launcher
        && info.labels[HARNESS_LABEL] === id && info.created_ms === createdMs;
      if (!ownTerminal) throw new TuiHarnessRefused(`tui harness: refused, ${address} is not the harness's own terminal (argv ${JSON.stringify(info.argv)})`);
    };
    const keysTo = (address: string, keys: string[]): void => {
      guard(address);
      const r = scratch.run(["keys", address, ...keys]);
      if (r.status !== 0) throw new Error(`hc keys failed (exit ${String(r.status ?? r.signal ?? "unknown")}): ${(r.stderr || r.stdout).trim()}`);
    };
    const screen = (): string => text(hcJson(scratch, ["read", terminal]), "text", "read");
    const activeAnswerServer = answerServer;
    return {
      id, projectRoot, terminal, daemon, scaffoldRoot: scaffold.root, rigUpJudgedBy, tuiEnv: env, launcher,
      answers: activeAnswerServer === null ? null : {
        url: activeAnswerServer.url, served: (route: string) => activeAnswerServer.served(route), forwarded: (route: string) => activeAnswerServer.forwarded(route),
        setAnswer: (route: string, answer: DaemonAnswer) => { activeAnswerServer.setAnswer(route, answer); }, total: () => activeAnswerServer.total(),
      },
      coreRoot: scratch.root, coreEnv: Object.freeze({ ...scratch.env }),
      startDecoy: (name, labels = {}) => runInBackground(scratch, name, ["sleep", "60"], labels),
      privateRoots: [scaffold.root, ...(scaffold.hcCore ? [scaffold.hcCore.root] : []), scratch.root],
      pid: () => terminalInfo(hcJson(scratch, ["get", terminal])).pid ?? null,
      output: () => captured,
      waitForEnd: async (baseMs) => {
        const bound = waitBound(baseMs);
        while (!observed.end) {
          if (bound.expired()) throw waitTimedOut("tui harness: terminal did not end", bound, captured.slice(-2000));
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        return observed.end;
      },
      screen,
      keys: (...keys: string[]) => { keysTo(terminal, keys); },
      keysTo,
      waitForScreen: async (match, baseMs, what) => {
        const bound = waitBound(baseMs);
        let last = screen();
        // workspaces-n12k: the wait counts what it saw, so a timeout says whether the TUI drew nothing or drew and then stalled. It does not feed the bound (no progress rule).
        const watch = new ScreenWatch(last);
        while (!match.test(last)) {
          if (bound.expired()) throw waitTimedOut(`tui harness: timed out waiting for ${what}`, bound, screenWaitEvidence(watch.evidence(Date.now(), last)));
          await new Promise((r) => setTimeout(r, 100));
          last = screen();
          watch.read(last, Date.now());
        }
        return last;
      },
      stop: stopAll,
    };
  } catch (error) {
    // A start that failed still tears down what it had started; a teardown that fails too is reported with it, never dropped.
    const teardown = await stopAll().then(() => null, (e: unknown) => e);
    if (teardown !== null) throw new AggregateError([error, teardown], "tui harness: the start failed, and so did its teardown", { cause: error });
    throw error;
  }
}
