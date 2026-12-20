// workspaces-y6h49 (path 2): on a real tmux server (a private socket directory, never the operator one) and real processes, stopping a
// failed handover successor reaches the agent itself. The agent runs as the foreground job of an interactive shell in the pane, a process
// group of its own, and installs a SIGHUP handler (as claude and the codex app-server do, measured by exec-cos on sparky 2026-12-20). Ending
// only the pane shell (what terminatePaneInPlace signals) leaves that agent running; stopForegroundJob ends it.
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createNodeProcessTable } from "../src/adapters/node-process-table.js";
import { nativeProcessListerOf, type NativeProcessRow } from "../src/domain/native-process-lineage.js";
import { stopForegroundJob, type ForegroundJobTerminal } from "../src/domain/terminal/foreground-job-stop.js";
import { privateTmuxEnv } from "./helpers/private-tmux-env.js";
import { must } from "./helpers/must.js";
import { waitBound, waitTimedOut } from "./helpers/wait-timeout.js";

// Each wait bound here is 5 s and stretches to 20 s under load (MAX_LOAD_SCALE 4); the KILL case also waits out the 2 s TERM bound.
vi.setConfig({ testTimeout: 60_000 });

const HAS_TOOLS = (() => {
  try {
    execFileSync("tmux", ["-V"], { stdio: "ignore" });
    execFileSync("bash", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

/** An agent stand-in: survives SIGHUP (and SIGTERM too when asked), and exits on its own after a minute so no probe outlives the run. */
function agentCommand(marker: string, ignoreTerm: boolean): string {
  const body = `process.title = "${marker}"; process.on("SIGHUP", () => {}); ${ignoreTerm ? 'process.on("SIGTERM", () => {}); ' : ""}setTimeout(() => process.exit(0), 60000); setInterval(() => {}, 1000);`;
  return `${process.execPath} -e '${body}'`;
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const sleep = (ms: number): Promise<void> => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

describe.skipIf(!HAS_TOOLS || process.platform === "win32")("stopping a failed handover successor reaches the agent process group, not only the shell (real tmux)", () => {
  let base: string | undefined;
  let env: NodeJS.ProcessEnv | undefined;
  const agents: number[] = [];
  const list = nativeProcessListerOf(createNodeProcessTable());
  const tmux = (...args: string[]): string => {
    if (!env) throw new Error("no private tmux environment: refusing to run tmux against an inherited server");
    return execFileSync("tmux", ["-f", "/dev/null", ...args], { env, encoding: "utf8" });
  };
  const panePid = (session: string): number => Number(tmux("display-message", "-p", "-t", `=${session}:`, "#{pane_pid}").trim());
  const terminal = (session: string, signals: string[]): ForegroundJobTerminal => ({
    readPanePid: () => Promise.resolve({ state: "pid", pid: panePid(session) }),
    signalPid: (pid, signal) => {
      signals.push(`${String(pid)} ${signal}`);
      try { process.kill(pid, `SIG${signal}`); } catch { /* the table read decides */ }
      return Promise.resolve({ ok: true });
    },
  });

  /** A pane whose interactive shell runs the agent stand-in in the foreground; resolves the agent pid once it holds the terminal. */
  async function paneWithAgent(session: string, ignoreTerm: boolean): Promise<{ shell: number; agent: number }> {
    tmux("new-session", "-d", "-s", session, "-x", "120", "-y", "20", "env HISTFILE=/dev/null bash --norc --noprofile -i");
    const shell = panePid(session);
    tmux("send-keys", "-t", `=${session}:`, agentCommand(`y6h49-agent-${session}`, ignoreTerm), "Enter");
    const bound = waitBound(5_000);
    for (;;) {
      const rows: NativeProcessRow[] = await list();
      const root = rows.find((row) => row.pid === shell);
      const agent = root?.tpgid && root.tpgid !== root.pgid ? rows.find((row) => row.pid === root.tpgid) : undefined;
      if (agent) {
        agents.push(agent.pid);
        return { shell, agent: agent.pid };
      }
      if (bound.expired()) throw waitTimedOut(`timed out waiting for the agent in ${session} to take the terminal`, bound, JSON.stringify(root ?? null));
      await sleep(50);
    }
  }

  beforeAll(() => {
    const root = realpathSync(mkdtempSync("/tmp/y6h49-"));
    base = root;
    env = privateTmuxEnv(root);
  });

  afterAll(() => {
    for (const pid of agents) { try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ } }
    if (env) { try { tmux("kill-server"); } catch { /* already gone */ } }
    if (base) rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const timing = { pollMs: 50, timeoutMs: 2_000, sleep };

  it("control: killing only the pane shell leaves an agent with a SIGHUP handler running", async () => {
    const { shell, agent } = await paneWithAgent("y6h49-control", false);
    process.kill(shell, "SIGKILL");
    for (let i = 0; i < 40 && alive(shell); i++) await sleep(50);
    expect(alive(shell)).toBe(false);
    await sleep(300);
    expect(alive(agent), "the agent survived the death of its shell").toBe(true);
  });

  it("stopForegroundJob ends the agent with TERM and leaves the shell to the caller", async () => {
    const { shell, agent } = await paneWithAgent("y6h49-term", false);
    const signals: string[] = [];
    expect(await stopForegroundJob(terminal("y6h49-term", signals), list, "unused", timing)).toBe("stopped");
    expect(signals).toEqual([`${String(agent)} TERM`]);
    expect(alive(agent), "the agent pid is gone").toBe(false);
    expect(alive(shell), "the shell is left to the caller").toBe(true);
  });

  it("review-258 F3: an agent run by a shell without job control, in the shell's own foreground group, is ended; stopped only once it is gone", async () => {
    const session = "y6h49-nojc";
    // A non-interactive shell does no job control: its child stays in the shell's process group, which keeps the terminal. The trailing
    // command keeps the shell from exec-ing the agent, so the pane root stays the shell.
    tmux("new-session", "-d", "-s", session, "-x", "120", "-y", "20", agentCommand("y6h49-agent-" + session, false) + "; true");
    const shell = panePid(session);
    let agent: number | undefined;
    const bound = waitBound(5_000);
    for (;;) {
      const rows: NativeProcessRow[] = await list();
      const root = rows.find((row) => row.pid === shell);
      agent = root?.pgid && root.tpgid === root.pgid ? rows.find((row) => row.pid !== shell && row.pgid === root.pgid)?.pid : undefined;
      if (agent) break;
      if (bound.expired()) throw waitTimedOut("timed out waiting for the agent in " + session + " to start in the shell's group", bound, JSON.stringify(root ?? null));
      await sleep(50);
    }
    agents.push(agent);
    const signals: string[] = [];
    expect(await stopForegroundJob(terminal(session, signals), list, "unused", timing)).toBe("stopped");
    expect(signals).toEqual([String(agent) + " TERM"]);
    expect(alive(agent), "the agent pid is gone").toBe(false);
  });

  it("stopForegroundJob ends an agent that ignores TERM with KILL", async () => {
    const { agent } = await paneWithAgent("y6h49-kill", true);
    const signals: string[] = [];
    expect(await stopForegroundJob(terminal("y6h49-kill", signals), list, "unused", timing)).toBe("stopped");
    expect(signals).toEqual([`${String(agent)} TERM`, `${String(agent)} KILL`]);
    expect(alive(agent)).toBe(false);
    expect(must(signals[1])).toContain("KILL");
  });
});
