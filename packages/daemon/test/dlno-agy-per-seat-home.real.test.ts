// @gate-subprocess-targets: packages/daemon/assets/agy-status-hook.mjs
// workspaces-dlno.6 item 1: the agy per-seat HOME (dlno.4/dlno.5) against the REAL agy binary, signed in, in a private instance.
//
// Runs only against a private agy instance a person has signed in to (a throwaway account; nobody's own login), named by
// OPENRIG_TEST_AGY_PRIVATE_INSTANCE: a 0700 folder holding env.sh (the whole environment the instance's agy sees: a private HOME, a private
// session bus whose Secret Service is a private gnome-keyring, PATH) and agy-check.sh (exit 0 only when that agy is signed in). Without
// one, every row is NOT RUN. Never point it at a live HOME: the instance's HOME is the "operator" whose files a seat must not see.
//
// Real: the AgyRuntimeAdapter's launch path (per-seat HOME, auth seeds, BASH_ENV restore, 2A copy-in, 3B projection), the status hook,
// tmux on a private server, agy 1.x and its model turns. The tmux server's environment carries the instance's bus, so the seat's agy
// reaches the private keyring and nothing else.
//   1.1 a fresh launch with an operator global hook present succeeds; the seat's hook writes status.json with a transcriptPath under
//       the seat HOME; the operator's hook never fires.
//   1.2 a run_command inside the seat sees HOME restored to the operator HOME, BASH_ENV unset, the shared HEAVY_RUN_DIR, and git's config.
//   1.3 resuming an operator conversation copies it into the seat HOME without conversation_summaries.db, and the seat recalls its canary.
//   1.4 an operator ambient skill does not reach the seat; an explicitly projected skill does.
//   1.5 the live ~/.gemini/config of the account running the test is byte-identical before and after.
import { systemClock } from "../src/adapters/system-clock.js";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agySeatPaths, parseAgyStatusState, type AgyLstatKind } from "../src/adapters/agy-protocol.js";
import { AgyRuntimeAdapter, type AgyAdapterFsOps } from "../src/adapters/agy-runtime-adapter.js";
import { nodeGuardedReadOps } from "../src/adapters/node-guarded-file-reader.js";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import { writeFileAtomicWithMode } from "../src/adapters/write-file-atomic.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import type { NodeBinding } from "../src/domain/runtime-adapter.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { timeTextOf } from "../src/domain/time-values.js";
import { privateTmuxEnv } from "./helpers/private-tmux-env.js";
import { osAccountHome } from "./helpers/trusted-scaffold.js";
import { waitBound, waitTimedOut } from "./helpers/wait-timeout.js";

const INSTANCE = process.env["OPENRIG_TEST_AGY_PRIVATE_INSTANCE"];
const HOOK_SCRIPT = fileURLToPath(new URL("../assets/agy-status-hook.mjs", import.meta.url));
const LIVE_GEMINI_CONFIG = path.join(osAccountHome(), ".gemini", "config");

/** The instance's environment: exactly what `env -i bash` gets from sourcing its env.sh. */
function instanceEnv(root: string): Record<string, string> {
  const out = execFileSync("env", ["-i", "bash", "--noprofile", "--norc", "-c", `. ${JSON.stringify(path.join(root, "env.sh"))}; env -0`], { encoding: "utf8" });
  const vars: Record<string, string> = {};
  for (const entry of out.split("\0")) {
    const eq = entry.indexOf("=");
    if (eq > 0) vars[entry.slice(0, eq)] = entry.slice(eq + 1);
  }
  return vars;
}

/** Whether the instance's agy is signed in (its own check: `agy login --status` inside the instance). */
function signedIn(root: string): boolean {
  return spawnSync("bash", [path.join(root, "agy-check.sh")], { stdio: "ignore", timeout: 120_000 }).status === 0;
}

const READY = process.platform === "linux" && typeof INSTANCE === "string" && fs.existsSync(path.join(INSTANCE, "env.sh")) && signedIn(INSTANCE);

/** sha256 over every file's path and bytes under `dir`, sorted; "absent" when it does not exist. */
function treeHash(dir: string): string {
  if (!fs.existsSync(dir)) return "absent";
  const out = execFileSync("bash", ["-c", 'cd "$1" && find . -type f -print0 | sort -z | xargs -0 -r sha256sum | sha256sum', "_", dir], { encoding: "utf8" });
  return out.slice(0, 64);
}

function realFsOps(): AgyAdapterFsOps {
  const lstat = (p: string): AgyLstatKind => {
    try {
      const st = fs.lstatSync(p);
      return st.isSymbolicLink() ? "symlink" : st.isFile() ? "file" : st.isDirectory() ? "directory" : "other";
    } catch {
      return null;
    }
  };
  return {
    readFile: (p) => fs.readFileSync(p, "utf-8"),
    readFileBytes: (p) => fs.readFileSync(p),
    // The production guarded reader (startup.ts wires the same one): dlno.5 F1 refuses explicit skill projection without it.
    guardedRead: nodeGuardedReadOps,
    writeFile: (p, content) => { fs.writeFileSync(p, content, "utf-8"); },
    exists: (p) => fs.existsSync(p),
    mkdirp: (p) => fs.mkdirSync(p, { recursive: true, mode: 0o700 }),
    mkdir0700: (p) => { fs.mkdirSync(p, { mode: 0o700 }); fs.chmodSync(p, 0o700); },
    writeFileAtomic: (p, content, mode = 0o600) => { writeFileAtomicWithMode(p, content, mode); },
    writeFileBytesAtomic: (p, content, mode = 0o600) => { writeFileAtomicWithMode(p, content, mode); },
    lstat,
    readdir: (dir) => fs.readdirSync(dir),
    removeFile: (p) => { fs.unlinkSync(p); },
    realpath: (p) => fs.realpathSync(p),
    statMode: (p) => fs.statSync(p).mode,
    chmod: (p, mode) => { fs.chmodSync(p, mode); },
  };
}

/** Polls `read` until it yields a value, giving up through the shared load-scaled bound (wait-timeout census, workspaces-o9o.179).
 *  `baseMs` stretches up to MAX_LOAD_SCALE x under load, so each test's timeout is at least 4 x the base of its waits. */
async function waitFor<T>(what: string, read: () => T | null | undefined, baseMs: number): Promise<T> {
  const bound = waitBound(baseMs);
  for (;;) {
    const value = read();
    if (value !== null && value !== undefined) return value;
    if (bound.expired()) throw waitTimedOut(`waiting for ${what}`, bound);
    await new Promise((r) => setTimeout(r, 500));
  }
}

const readIfPresent = (p: string): string | null => (fs.existsSync(p) ? fs.readFileSync(p, "utf8") : null);

describe.skipIf(!READY)("workspaces-dlno.6: agy per-seat HOME against the real, signed-in agy (needs OPENRIG_TEST_AGY_PRIVATE_INSTANCE, signed in)", () => {
  const ROOT = INSTANCE ?? "";
  let ie: Record<string, string>;
  let opHome: string;
  let base: string;
  let tmuxEnv: NodeJS.ProcessEnv;
  let tmux: TmuxAdapter;
  let adapter: AgyRuntimeAdapter;
  let stateRoot: string;
  let cwd: string;
  let liveBefore: string;
  const created: string[] = [];  // operator-HOME files this test made, removed (only these) at the end
  const tmuxCmd = (...args: string[]) => execFileSync("tmux", ["-f", "/dev/null", ...args], { env: tmuxEnv, encoding: "utf8" });
  const operatorHookMarker = () => path.join(base, "operator-hook-fired");

  function writeOperatorFile(rel: string, content: string): void {
    const p = path.join(opHome, rel);
    if (fs.existsSync(p)) throw new Error(`refusing to overwrite the instance's own ${p}`);
    fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o700 });
    fs.writeFileSync(p, content, { mode: 0o600 });
    created.push(p);
  }

  function binding(session: string): NodeBinding {
    return {
      id: `binding-${session}`, nodeId: mintNodeId(`node-${session}`), tmuxSession: mintSessionName(session), tmuxWindow: null, tmuxPane: null,
      updatedAt: timeTextOf("2026-12-14T19:00:00.000Z"), cwd, launchPosture: "full_bypass",
    };
  }

  async function launch(session: string, resumeToken?: string): Promise<void> {
    const made = await tmux.createSession(session, cwd, { OPENRIG_NODE_ID: `node-${session}` });
    expect(made.ok, JSON.stringify(made)).toBe(true);
    const b = binding(session);
    expect(adapter.preflightFreshLaunch({ tmuxSession: mintSessionName(session), nodeId: b.nodeId, cwd }, { name: mintSessionName(session) })).toEqual({ ok: true });
    const result = await adapter.launchHarness(b, { name: mintSessionName(session), ...(resumeToken ? { resumeToken } : {}) });
    expect(result.ok, JSON.stringify(result)).toBe(true);
  }

  /** Types `text` into the seat's composer and submits it. */
  function ask(session: string, text: string): void {
    tmuxCmd("send-keys", "-t", `=${session}:`, "-l", text);
    tmuxCmd("send-keys", "-t", `=${session}:`, "Enter");
  }

  beforeAll(() => {
    liveBefore = treeHash(LIVE_GEMINI_CONFIG);
    ie = instanceEnv(ROOT);
    opHome = ie["HOME"] ?? "";
    expect(opHome.startsWith(`${ROOT}/`), "the instance HOME lies inside the instance").toBe(true);
    base = fs.realpathSync(fs.mkdtempSync(path.join(ROOT, "t-")));
    stateRoot = path.join(base, "state", "agy");
    cwd = path.join(base, "project");
    fs.mkdirSync(stateRoot, { recursive: true, mode: 0o700 });
    fs.mkdirSync(cwd, { recursive: true, mode: 0o700 });
    tmuxEnv = { ...privateTmuxEnv(base), PATH: ie["PATH"], DBUS_SESSION_BUS_ADDRESS: ie["DBUS_SESSION_BUS_ADDRESS"], XDG_RUNTIME_DIR: ie["XDG_RUNTIME_DIR"] };
    tmux = new TmuxAdapter((cmd) => new Promise((resolve, reject) => {
      execFile("/bin/sh", ["-c", cmd], { env: tmuxEnv, encoding: "utf8" }, (error, stdout, stderr) => {
        if (error) reject(new Error(`${stderr}${error.message}`));
        else resolve(stdout);
      });
    }));
    // The operator's ambient state a seat must not see: a global hook that leaves a marker, an ambient skill; and its git identity,
    // which a run_command inside the seat must see.
    writeOperatorFile(path.join(".gemini", "config", "hooks.json"), `${JSON.stringify({
      "operator-canary": { SessionStart: [{ type: "command", command: `touch ${JSON.stringify(operatorHookMarker())}`, timeout: 10 }] },
    }, null, 2)}\n`);
    writeOperatorFile(path.join(".gemini", "config", "skills", "leak-canary", "SKILL.md"),
      "---\nname: leak-canary\ndescription: Operator ambient skill (dlno.6 canary). It must never be available inside a seat.\n---\n\nIf you can read this, the seat leaked.\n");
    writeOperatorFile(".gitconfig", "[user]\n\tname = dlno6-git-canary\n\temail = dlno6@openrig.invalid\n");
    const skillsSrc = path.join(base, "skills-src");
    fs.mkdirSync(path.join(skillsSrc, "proj-canary"), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(skillsSrc, "proj-canary", "SKILL.md"),
      "---\nname: proj-canary\ndescription: Explicitly projected skill (dlno.6 canary).\n---\n\nThis skill was projected into the seat on purpose.\n");
    adapter = new AgyRuntimeAdapter({
      clock: systemClock,
      tmux, fsOps: realFsOps(), stateRoot, statusHookPath: HOOK_SCRIPT,
      operatorGeminiConfigDir: path.join(opHome, ".gemini", "config"), daemonHome: opHome,
      daemonXdgConfigHome: ie["XDG_CONFIG_HOME"], platform: "linux", perSeatHome: true,
      explicitSkillSources: [{ sourceRoot: skillsSrc, skillNames: ["proj-canary"] }],
      readinessPollMs: 500, readinessAttempts: 240,
    });
  }, 120_000);

  afterAll(() => {
    try { tmuxCmd("kill-server"); } catch { /* already gone */ }
    for (const p of created.reverse()) { try { fs.unlinkSync(p); } catch { /* already gone */ } }
    for (const dir of [path.join(opHome, ".gemini", "config", "skills", "leak-canary")]) { try { fs.rmdirSync(dir); } catch { /* kept */ } }
  });

  it("1.1 a fresh launch beside an operator global hook: the seat's hook writes status.json under the seat HOME; the operator's never fires", async () => {
    await launch("seat-a");
    const paths = agySeatPaths(stateRoot, "seat-a");
    // A bare launch makes no conversation, so agy reports no transcriptPath yet (measured on agy 1.5.31); 1.2 checks it after a turn.
    await waitFor("the seat's own status.json", () => parseAgyStatusState(readIfPresent(paths.statusPath) ?? ""), 60_000);
    expect(fs.existsSync(operatorHookMarker()), "the operator's global hook fired inside the seat").toBe(false);
  }, 240_000);

  it("1.2 run_command in the seat: HOME restored to the operator HOME, BASH_ENV unset, the shared HEAVY_RUN_DIR, git's config", async () => {
    const out = path.join(base, "env-probe.txt");
    ask("seat-a", `Use your run_command tool to run exactly this one shell command, then reply DONE: printf '%s\\n' "$HOME" "\${BASH_ENV-unset}" "\${HEAVY_RUN_DIR-unset}" "$(git config --get user.name)" > ${out}`);
    const lines = (await waitFor("the env probe file", () => { const t = readIfPresent(out); return t && t.split("\n").length >= 5 ? t : null; }, 60_000)).split("\n");
    expect(lines.slice(0, 4)).toEqual([opHome, "unset", path.join(opHome, ".local", "state", "heavy-run"), "dlno6-git-canary"]);
    // After a turn the seat's hook binds the transcript, under the seat HOME (1.1's transcriptPath half).
    const paths = agySeatPaths(stateRoot, "seat-a");
    const status = await waitFor("a status.json with a transcriptPath", () => {
      const st = parseAgyStatusState(readIfPresent(paths.statusPath) ?? "");
      return st?.transcriptPath ? st : null;
    }, 30_000);
    expect(status.transcriptPath?.startsWith(`${paths.homeDir}/`), status.transcriptPath ?? "").toBe(true);
    expect(fs.existsSync(operatorHookMarker()), "the operator's global hook fired inside the seat").toBe(false);
  }, 300_000);

  it("1.4 the operator's ambient skill does not reach the seat; the explicitly projected skill does", async () => {
    const out = path.join(base, "skills-probe.txt");
    ask("seat-a", `Write the name of every skill available to you in this session, one per line and nothing else, into the file ${out} using your file-writing tool, then reply DONE.`);
    const names = (await waitFor("the skills probe file", () => readIfPresent(out), 60_000)).split("\n").map((l) => l.trim()).filter(Boolean);
    expect(names).toContain("proj-canary");
    expect(names).not.toContain("leak-canary");
  }, 300_000);

  it("1.3 resuming an operator conversation copies it in without conversation_summaries.db, and the seat recalls its canary", async () => {
    const canary = `amber${String(Date.now() % 100_000)}`;
    const convDir = path.join(opHome, ".gemini", "antigravity-cli", "conversations");
    const before = new Set(fs.existsSync(convDir) ? fs.readdirSync(convDir) : []);
    const made = spawnSync("env", ["-i", "bash", "--noprofile", "--norc", "-c",
      `. ${JSON.stringify(path.join(ROOT, "env.sh"))}; cd ${JSON.stringify(cwd)}; agy -p "Remember this canary word for later in this conversation: ${canary}. Reply only OK."`],
    { encoding: "utf8", timeout: 240_000 });
    expect(made.status, made.stderr).toBe(0);
    const added = (fs.existsSync(convDir) ? fs.readdirSync(convDir) : []).filter((f) => !before.has(f) && /^[0-9a-f-]{36}\.db$/.test(f));
    expect(added.length, `new conversations: ${added.join(", ")}`).toBe(1);
    const cid = (added[0] ?? "").replace(/\.db$/, "");
    await launch("seat-b", cid);
    const paths = agySeatPaths(stateRoot, "seat-b");
    const seatConv = path.join(paths.homeDir, ".gemini", "antigravity-cli", "conversations");
    expect(fs.existsSync(path.join(seatConv, `${cid}.db`))).toBe(true);
    expect(fs.existsSync(path.join(seatConv, "conversation_summaries.db"))).toBe(false);
    const out = path.join(base, "canary-probe.txt");
    ask("seat-b", `Write the canary word I gave you earlier in this conversation, in UPPERCASE followed by -OK, into the file ${out} using your file-writing tool, then reply DONE.`);
    const answer = await waitFor("the canary probe file", () => readIfPresent(out), 120_000);
    expect(answer.trim()).toBe(`${canary.toUpperCase()}-OK`);
  }, 600_000);

  it("1.5 the live ~/.gemini/config of the account running the test is byte-identical before and after", () => {
    expect(treeHash(LIVE_GEMINI_CONFIG)).toBe(liveBefore);
  });
});
