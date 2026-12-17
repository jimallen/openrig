import { systemClock as c1CaptureClock } from "../src/adapters/system-clock.js";
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { TmuxAdapter, type TmuxFileOps } from "../src/adapters/tmux.js";
import type { SeatDeliveryGuard } from "../src/domain/seat-delivery-guard.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { must } from "./helpers/must.js";

// The daemon runs every `run(argv, legacy)` call as argv on POSIX. A legacy string that a shell would split
// differently from its argv means the shell path and the argv path hand tmux different arguments. A real
// /bin/sh is the oracle: it unquotes each legacy string exactly as `exec` did.

const runFile = promisify(execFile);
const SOURCE = fileURLToPath(new URL("../src/adapters/tmux.ts", import.meta.url));

/** One /bin/sh run unquotes every command: each prints its words NUL-terminated, then a lone SOH record. */
async function shellWords(cmds: string[]): Promise<string[][]> {
  const script = cmds.map((cmd) => `printf '%s\\0' ${cmd}; printf '\\001\\0'`).join("\n");
  const { stdout } = await runFile("/bin/sh", ["-c", script], { maxBuffer: 16 * 1024 * 1024 });
  const out: string[][] = [[]];
  for (const word of stdout.split("\0").slice(0, -1)) {
    if (word === "\u0001") out.push([]);
    else must(out.at(-1)).push(word);
  }
  out.pop();
  return out;
}

function runSites(): number[] {
  return readFileSync(SOURCE, "utf8").split("\n")
    .flatMap((line, i) => line.includes('this.run(') ? [i + 1] : []);
}

interface RunCall { site: number; argv: string[]; legacy: string }

const SESSION = "seat'q a";
const TARGET = { nodeId: mintNodeId("node-1"), session: SESSION, occupant: "occupant-1", pane: "%1" };

function respond(cmd: string, failing: string[]): string {
  const sub = cmd.split(" ")[1] ?? "";
  if (failing.includes(sub)) throw new Error(`Command failed: ${cmd}\ncan't find session: missing`);
  switch (sub) {
    case "list-sessions": return `${SESSION}\nalpha\n`;
    case "list-panes": return "%1|0|/w|80|24|1\n";
    case "display-message":
      return cmd.includes("session_id") ? "$7\n" : cmd.includes("pane_pid") ? "4242\n" : "1\n";
    case "show-environment": {
      // A value holding a `$` is measured (the adapter writes a scratch variable and reads it back): the scratch variable prints
      // as the value did, so the one candidate that repeats the shown text round-trips.
      const probe = /(OPENRIG_TMUX_ESCAPE_PROBE_[0-9a-f]+)/.exec(cmd);
      if (probe) return `${probe[0]}=a$b\n`;
      return cmd.includes("DOLLAR_KEY") ? "DOLLAR_KEY=a$b\n" : "OPENRIG_NODE_ID=n1\nCLAUDECODE=1\nHERDR_PANE_ID=p1\nANTHROPIC_API_KEY=it's\n";
    }
    case "new-session": return "%1\n";
    default: return "";
  }
}

/** A shell-path adapter whose every run() call records its caller line, its argv and the string exec received. */
function recordingAdapter(calls: RunCall[], opts: { failing?: string[]; guard?: boolean } = {}): TmuxAdapter {
  const execs: string[] = [];
  const fileOps: TmuxFileOps = {
    writeFile: async () => { await Promise.resolve(); },
    unlink: async () => { await Promise.resolve(); },
    tmpName: () => "/tmp/a b/it's.txt",
    bufferName: () => "openrig_1_buf",
  };
  const adapter = new TmuxAdapter((cmd) => {
    execs.push(cmd);
    return Promise.resolve(respond(cmd, opts.failing ?? []));
  }, fileOps);
  if (opts.guard) {
    adapter.deliveryGuard = stubOf<SeatDeliveryGuard>({
      maybeTarget: () => TARGET,
      target: () => TARGET,
      ownsLifecycle: () => false,
      checkInput: () => { return; },
      input: (_name, fn) => fn(),
      operation: (_name, fn) => fn(),
      humanInput: (_name, fn) => fn(),
    });
  }
  const origRun = Reflect.get(adapter, "run") as (argv: string[], legacy?: string) => Promise<string>;
  const original = origRun.bind(adapter);
  Reflect.set(adapter, "run", async (argv: string[], legacy?: string) => {
    const frame = /src\/adapters\/tmux\.ts:(\d+):\d+/.exec(new Error().stack ?? "");
    const before = execs.length;
    try {
      return await original(argv, legacy);
    } finally {
      calls.push({ site: Number(frame?.[1]), argv, legacy: must(execs[before]) });
    }
  });
  return adapter;
}

async function driveEveryMethod(): Promise<RunCall[]> {
  const calls: RunCall[] = [];
  const a = recordingAdapter(calls);
  await a.startServer();
  await a.listSessions();
  await a.listWindows(SESSION);
  await a.listPanes(SESSION);
  await a.listPanes("=seat:1");
  await a.probeSession(SESSION);
  await a.hasSession(SESSION);
  await a.createSession(SESSION, "/w x", { PATH: "/a b:$HOME", HOME: "it's" });
  // The credential channel: source-file, and the cleanup when it cannot be delivered.
  await a.createSession(SESSION, "/w x", { ANTHROPIC_API_KEY: "it's" });
  await a.respawnPane("%1", "codex", { env: { ANTHROPIC_API_KEY: "it's" } });
  const withoutCredential = recordingAdapter(calls);
  withoutCredential.issueSeatCredentialsWith({ issue: () => ({ ok: true, value: null, giveBack: () => { return; } }) });
  await withoutCredential.respawnPane("%1", "codex", { env: { OPENRIG_NODE_ID: "n1" } });
  await recordingAdapter(calls, { failing: ["source-file"] }).createSession(SESSION, undefined, { ANTHROPIC_API_KEY: "it's" });
  // A respawn that does not happen puts the session environment back (OF-113): the old value through the file, the
  // other key unset.
  await recordingAdapter(calls, { failing: ["respawn-pane"] }).respawnPane("%1", "codex", { env: { ANTHROPIC_API_KEY: "new", OPENRIG_NEW_SECRET: "new" } });
  await a.sendText(SESSION, "hello");
  await a.sendText(SESSION, "1", undefined, { bracketed: false });
  await a.sendShellCommand(SESSION, "echo 'hi there'", undefined, { sourceInPane: true });
  await a.sendShellCommand(SESSION, "echo current launch", undefined, { asTerminalProgram: true });
  await a.sendKeys(SESSION, ["Enter; rm -rf /", "C-c"]);
  await a.setWindowOption(SESSION, "@openrig x", "a b'c");
  await a.resizeWindow(SESSION, 120, 40);
  await a.killSession(SESSION);
  await a.respawnPane("%1", "codex resume 'tok en'", { cwd: "/w x", env: { USER: "b c", LOGNAME: "it's" } });
  await a.respawnPane("%1");
  // A name an earlier occupant had that the successor must not inherit (a seat's cleared CLAUDE_CONFIG_DIR).
  await a.respawnPane("%1", "sh", { unsetEnv: ["CLAUDE_CONFIG_DIR"] });
  await a.getPaneLocalOption("%1", "remain-on-exit");
  await a.restorePaneOption("%1", "remain-on-exit", "on");
  await a.restorePaneOption("%1", "remain-on-exit", null);
  await a.capturePaneHistory("%1");
  await a.setRemainOnExit("%1", true);
  await a.isPaneDead("%1");
  await a.signalPaneProcess("%1", "TERM");
  await a.getPanePid(SESSION);
  await a.readPanePid(SESSION);
  await a.getDefaultShell();
  await a.getPaneCommand(SESSION);
  await a.getSessionEnv(SESSION, "OPENRIG_NODE_ID");
  await a.getSessionEnv(SESSION, "DOLLAR_KEY"); // a $ in the value is measured: scratch variable set, read back, unset
  await a.hasSessionEnv(SESSION, "OPENRIG_NODE_ID");
  await a.startPipePane(mintSessionName(SESSION), "/tmp/out dir/it's.log");
  await a.stopPipePane(mintSessionName(SESSION));
  await a.capturePanesContent([SESSION, "alpha", "missing"], 50, c1CaptureClock);
  // workspaces-o9o.28: transcript rotation's joined capture (`-J`), batched and per target.
  await a.capturePanesContent([SESSION, "alpha"], 50, c1CaptureClock, { joinWrappedLines: true });
  await a.capturePaneContent(SESSION, 30, { joinWrappedLines: true });
  await a.capturePaneContent(SESSION, 30);
  await a.capturePaneContent(SESSION, 30, { escapeSequences: true });
  await a.capturePaneScreen(SESSION);
  await a.getPaneCursorPosition(SESSION);
  await a.setSessionOption(SESSION, "@openrig-x", "a b'c");
  await a.setServerOption("copy-command", "pbcopy -x 'y'");
  await a.showServerOption("copy-command");
  await a.getSessionOption(mintSessionName(SESSION), "@openrig-x");
  await a.readSessionOption(mintSessionName(SESSION), "@openrig-x");
  await a.readAllSessionWindowActivity();
  await a.readAllPaneProcesses();
  await a.readPaneLastActivity(SESSION);
  await a.listClients();
  await a.switchClient("/dev/ttys001", SESSION);
  // A failed paste deletes the loaded buffer; the guarded kill reads the session id first.
  await recordingAdapter(calls, { failing: ["paste-buffer"] }).sendText(SESSION, "hello");
  await recordingAdapter(calls, { guard: true }).killSession(SESSION);
  return calls;
}

// One /bin/sh spawn can take seconds on a loaded host with endpoint scanning.
describe.skipIf(process.platform === "win32")("tmux argv and legacy shell strings", { timeout: 120000 }, () => {
  it("the oracle unquotes the way tmux receives arguments", async () => {
    expect(await shellWords([`tmux 'a b' "#{x}|#{y}" 'it'"'"'s' \\; -S -5`, "tmux -V"]))
      .toEqual([["tmux", "a b", "#{x}|#{y}", "it's", ";", "-S", "-5"], ["tmux", "-V"]]);
  });

  it("every run() call site hands tmux the same arguments on both paths", async () => {
    const calls = await driveEveryMethod();
    expect([...new Set(calls.map((c) => c.site))].sort((x, y) => x - y)).toEqual(runSites());
    const words = await shellWords(calls.map((c) => c.legacy));
    expect(words).toHaveLength(calls.length);
    calls.forEach((c, i) => {
      expect(words[i], `tmux.ts:${String(c.site)} ${c.legacy}`).toEqual(c.argv);
    });
  });
});
