// Shared private-hc harness for the OF-200 shell-paste-race real suites.
// Each sibling `shell-paste-race*.real.test.ts` owns its own PrivateCore so Vitest workers run them in parallel
// without sharing global `TestRunner.getCurrentTest()` state across concurrent `waitBound()` calls.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HcAttach } from "../../src/adapters/hc-attach.js";
import type { HcClient, HcTerminal } from "../../src/adapters/hc-client.js";
import { HcHost, hcTerminalName } from "../../src/adapters/hc-host.js";
import { HcInput, type HcShellCommandOptions } from "../../src/adapters/hc-input.js";
import { PrivateCore } from "../hc-private-core.js";
import { waitBound, waitTimedOut, MAX_LOAD_SCALE } from "./wait-timeout.js";
import { must } from "./must.js";

export const SHELLS: string[] = ["/bin/zsh", "/bin/bash"].filter((candidate) => existsSync(candidate));
export const wait = (ms: number): Promise<unknown> => new Promise((resolve) => setTimeout(resolve, ms));

/** Raw mode, bracketed paste on (as Pi and Codex turn it on), writes its pid when ready, logs every byte it reads. With `repaint` it also draws
 *  about 20 times a second, which is what a real agent does and what makes the core hold a send for seconds. */
const STUB = `
import os, sys, tty, select
ready, log = sys.argv[1], sys.argv[2]
repaint = len(sys.argv) > 3 and sys.argv[3] == "repaint"
tty.setraw(0)
os.write(1, b"\\x1b[?2004h")
open(ready, "w").write(str(os.getpid()))
while True:
    r, _, _ = select.select([0], [], [], 0.05)
    if r:
        d = os.read(0, 65536)
        if not d:
            break
        open(log, "ab").write(d)
    elif repaint:
        os.write(1, b".")
`;

/** The option sets the runtimes' adapters pass (census: launch-as-terminal-program-census.test.ts), and the command shape each hands over. */
export type Shape = "runner" | "runnerStaged" | "codex" | "managed" | "classic";
export const SHAPES: Record<Shape, { options: HcShellCommandOptions; why: string }> = {
  runner: { options: { stageIfLong: true, execInScript: true, asTerminalProgram: true }, why: "Pi, OMP, PDA and the stub: the script execs the runner, which is the terminal's own process" },
  runnerStaged: { options: { stageIfLong: true, execInScript: true, asTerminalProgram: true }, why: "the same runner with a command too long to type (a real Pi launch with its env wrapper is), so it goes in a staged script: `exec /bin/sh <script>` and the script execs the runner" },
  codex: { options: { asTerminalProgram: true }, why: "Codex: the script is the terminal's program and the agent is its child (what the pump's agent check expects)" },
  managed: { options: { asTerminalProgram: true }, why: "managed Claude: `cd <cwd> && env -i claude ...`, a compound command, run by the script as a child" },
  classic: { options: { sourceInPane: true, asTerminalProgram: true }, why: "classic Claude: an rc function, so the launch is sourced in the pane shell, which then ends" },
};

export interface Trial {
  seat: string;
  address: string;
  pid: number;
  canary: string;
  log: string;
  body: string;
  shape: Shape;
  shell: string;
}

export interface Outcome {
  canary: boolean;
  reads: number;
  sent: string;
}

export async function until<T>(read: () => T | Promise<T>, accept: (value: T) => boolean, what: string, ms = 15_000): Promise<T> {
  const bound = waitBound(ms);
  for (;;) {
    const value = await read();
    if (accept(value)) return value;
    if (bound.expired()) throw waitTimedOut(`timed out waiting for ${what}`, bound);
    await wait(50);
  }
}

export interface ShellPasteRaceHarness {
  core: PrivateCore;
  root: string;
  readonly client: HcClient;
  readonly input: HcInput;
  readonly stubPath: string;
  hostFor: (shell: string) => HcHost;
  seat: (shape?: Shape, shell?: string, repaint?: boolean) => Promise<Trial>;
  teardown: (t: Trial) => Promise<void>;
  readCount: (t: Trial) => number;
  alive: (pid: number) => boolean;
  race: (killAfterMs: number | null, shape?: Shape, shell?: string, repaint?: boolean) => Promise<Outcome>;
  sweep: (offsets: number[], shape: Shape, shell: string, repaint?: boolean) => Promise<number[]>;
  registerShapeSuite: (shapes: readonly Shape[]) => void;
}

export function createShellPasteRaceHarness(tag: string): ShellPasteRaceHarness {
  // The shared private core: its root comes from hcScratchBase (the run's scratch root), its socket path is measured against the limit before hc is
  // asked, and the isolation census knows its maker.
  const core = new PrivateCore(tag);
  const root = core.root;
  const env = core.env;
  let client: HcClient;
  let input: HcInput;
  let stubPath: string;
  let n = 0;
  const hosts: Map<string, HcHost> = new Map();

  /** The host for a pane shell: the login shell a seat's terminal starts with. */
  const hostFor = (shell: string): HcHost => {
    if (!hosts.has(shell)) hosts.set(shell, new HcHost(client, { daemonEnv: { PATH: process.env["PATH"], HOME: env["HOME"], SHELL: shell } }));
    return must(hosts.get(shell));
  };

  beforeAll(() => {
    core.start();
    client = core.client;
    input = new HcInput(client, new HcAttach(core.socketPath), { deliveryTimeoutMs: 8_000 });
    stubPath = join(root, "stub.py");
    writeFileSync(stubPath, STUB);
    // A classic Claude is an rc function. Both shells read it as a login shell they are started as (zsh: .zshrc; bash: .bash_profile). A zsh with
    // no startup file in its HOME runs zsh-newuser-install on Linux, an interactive menu that swallows the typed launch line (measured on Sparky,
    // zsh 5.9), so every seat's HOME has one; a seat's real HOME does.
    const rc = `stubagent() { python3 -I ${stubPath} "$@"; }\n`;
    writeFileSync(join(must(env["HOME"]), ".zshrc"), rc);
    writeFileSync(join(must(env["HOME"]), ".bash_profile"), rc);
  }, 30_000);

  afterAll(() => { core.stop(); });

  /** A seat as production makes it, with the stub agent running in it for 0.3 s: the age at which the finding measured the core's hold. */
  async function seat(shape: Shape = "runner", shell: string = must(SHELLS[0]), repaint = false): Promise<Trial> {
    const id = ++n;
    const seatName = `sp${String(id)}@race`;
    const address = hcTerminalName(seatName);
    const ready = join(root, `r${String(id)}.ready`);
    const log = join(root, `r${String(id)}.log`);
    const canary = join(root, `r${String(id)}.canary`);
    expect(await hostFor(shell).createSession(seatName, root)).toMatchObject({ ok: true });
    const tail = `${ready} ${log}${repaint ? " repaint" : ""}${shape === "runnerStaged" ? ` ${"p".repeat(600)}` : ""}`;
    const command = shape === "classic" ? `stubagent ${tail}` : shape === "managed" ? `cd ${root} && python3 -I ${stubPath} ${tail}` : `python3 -I ${stubPath} ${tail}`;
    // The sourced launch reads the pane shell from the terminal's foreground, which hc reports about 0.4 s after a start (claude-interactive-launch.test.ts).
    if (shape === "classic") for (let i = 0; i < 200 && !(await client.call<HcTerminal>("terminal.get", { terminal: address })).foreground?.name; i++) await wait(25);
    const launched = await input.sendShellCommand(seatName, command, undefined, SHAPES[shape].options);
    expect(launched).toMatchObject({ ok: true });
    const started = waitBound(15_000);
    while (!existsSync(ready)) {
      if (started.expired()) throw waitTimedOut("timed out waiting for the stub agent to start", started);
      await wait(50);
    }
    await wait(300);
    return { seat: seatName, address, pid: Number(readFileSync(ready, "utf8")), canary, log, body: `touch ${canary}; echo TOK${String(id)}`, shape, shell };
  }

  const teardown = async (t: Trial) => { try { await client.call("terminal.kill", { terminal: t.address }); } catch { /* already finished */ } };
  const readCount = (t: Trial) => existsSync(t.log) ? (readFileSync(t.log, "utf8").match(/TOK/g) ?? []).length : 0;
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

  /** Send the message and kill the agent `killAfterMs` after the call began (null: leave it alive). Returns what ran. */
  async function race(killAfterMs: number | null, shape: Shape = "runner", shell: string = must(SHELLS[0]), repaint = false): Promise<Outcome> {
    const t = await seat(shape, shell, repaint);
    try {
      const sending = input.submitText(t.seat, t.body).then((r) => (r.ok ? "accepted" : r.code), (e: unknown) => `threw ${(e as Error).message}`);
      if (killAfterMs !== null) {
        await wait(killAfterMs);
        try { process.kill(t.pid, "SIGKILL"); } catch { /* already gone */ }
      }
      const sent = await sending;
      await wait(2_500);
      return { canary: existsSync(t.canary), reads: readCount(t), sent };
    } finally {
      await teardown(t);
    }
  }

  /** The offsets (ms after the call began) at which the shell ran the message, with what each send came to, for the log. */
  async function sweep(offsets: number[], shape: Shape, shell: string, repaint = false): Promise<number[]> {
    const hits: number[] = [];
    const table: string[] = [];
    for (const offset of offsets) {
      const outcome = await race(offset, shape, shell, repaint);
      table.push(`${shape}/${shell.split("/").slice(-1).join("")}${repaint ? "/repaint" : ""} kill+${String(offset)}ms: send ${outcome.sent}, canary ${String(outcome.canary)}, agent read ${String(outcome.reads)}x`);
      if (outcome.canary) hits.push(offset);
    }
    console.log(table.join("\n"));
    return hits;
  }

  function registerShapeSuite(shapes: readonly Shape[]): void {
    describe.each(shapes)("launch shape %s", (shape) => {
      it("control: with the agent alive the message is read by the agent once and no shell runs it", async () => {
      const outcome = await race(null, shape);
      expect(outcome).toMatchObject({ sent: "accepted", reads: 1, canary: false });
    }, 40_000 * MAX_LOAD_SCALE);

      // These offsets are inside the core's hold on a seat 0.3 s after its agent started (measured 0.45 s here, finding section 1b). Before the fix every
      // one was a canary on the runner shape: the shell above the dead agent ran the message. This row was `it.fails` until the launch stopped leaving
      // a shell above the agent.
      it("OF-200 sweep: killing the agent while its message is in flight must not run the message in a shell", async () => {
      const hits = await sweep(shape === "runner" ? [0, 100, 200, 300] : [0, 150, 300], shape, must(SHELLS[0]));
      expect(hits, `kill offsets (ms) at which the login shell ran the message (${SHAPES[shape].why})`).toEqual([]);
    }, 120_000 * MAX_LOAD_SCALE);

      it("dead first: a message sent to a seat whose agent already died is refused as a stopped seat, types nothing, and no shell runs it", async () => {
      const t = await seat(shape);
      try {
        process.kill(t.pid, "SIGKILL");
        await wait(1_000);
        const sent = await input.submitText(t.seat, t.body);
        expect(sent).toMatchObject({ ok: false, code: "session_not_found" });
        await wait(1_500);
        expect({ canary: existsSync(t.canary), reads: readCount(t) }).toEqual({ canary: false, reads: 0 });
      } finally {
        await teardown(t);
      }
    }, 40_000 * MAX_LOAD_SCALE);

      it("killed after the message was read: the agent read it once and no shell runs anything later", async () => {
      const t = await seat(shape);
      try {
        expect(await input.submitText(t.seat, t.body)).toMatchObject({ ok: true });
        await until(() => readCount(t), (c) => c === 1, "the agent's read");
        process.kill(t.pid, "SIGKILL");
        await wait(2_500);
        expect({ canary: existsSync(t.canary), reads: readCount(t) }).toEqual({ canary: false, reads: 1 });
      } finally {
        await teardown(t);
      }
    }, 40_000 * MAX_LOAD_SCALE);
    });
  }

  return {
    core,
    root,
    get client() { return client; },
    get input() { return input; },
    get stubPath() { return stubPath; },
    hostFor,
    seat,
    teardown,
    readCount,
    alive,
    race,
    sweep,
    registerShapeSuite,
  };
}
