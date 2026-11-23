import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { HcClient, resolveHcSocket } from "../src/adapters/hc-client.js";
import { hcCountedSocketBytes, hcScratchBase, hcScratchFallback, hcServerUntilUp, hcSocketFits, HC_SOCKET_PATH_LIMIT } from "./helpers/hc-scratch.js";
import { PrivateCoreGuard } from "./helpers/private-core-guard.js";
import { registerPrivateHcRoot } from "./helpers/private-hc-target.js";
import { waitBound, waitTimedOut } from "./helpers/wait-timeout.js";

export { hcServerUntilUp };

export const HC = spawnSync("sh", ["-c", "command -v hc"], { encoding: "utf8" }).stdout.trim();

/** What every private core is configured with. herdr-core 0.1.22 holds a send for a person's unfinished draft for `draft_wait` seconds after
 *  the last key (default 60, hc --skill); 0.1.18 waited only for the ~3 s quiet pause after the last key. These tests drive a "person" that
 *  types `p` every 400 ms and then stops, and expect a send to land a few seconds after, so each core keeps ONLY the quiet pause: the core's
 *  own `draft_wait = 0` (measured 2026-11-23: with it the text reaches the program 3.0 s after the person stops; without it, never within the
 *  test's bound). A longer timeout would hide the hold, not set it; a test that wants the hold writes its own value to `core.configPath`. */
export const PRIVATE_CORE_CONFIG = "draft_wait = 0\n";

/** A core of the test's own: its own HOME, session and XDG paths, so the host's core and the app are never contacted.
 *  Every pid this signals is read from this core's own `server.status` and checked against its environment first. */
export class PrivateCore {
  readonly root: string;
  readonly env: NodeJS.ProcessEnv;
  readonly socketPath: string;
  /** This core's own config.toml (under its XDG_CONFIG_HOME). The core reads it for each delivery, so a test may rewrite it. */
  readonly configPath: string;
  readonly client: HcClient;
  /** workspaces-o9o.163: reaps this core if the worker dies before stop() (helpers/private-core-guard.ts). */
  private readonly guard: PrivateCoreGuard;

  /** `hc` is the binary on PATH; a test of this harness passes a stand-in. */
  constructor(tag: string, extraEnv: NodeJS.ProcessEnv = {}, private readonly hc: string = HC) {
    this.root = mkdtempSync(join(hcScratchBase(process.env, hcScratchFallback(tmpdir())), `hc-${tag}-`));
    registerPrivateHcRoot(this.root);
    this.env = {
      PATH: process.env.PATH, HOME: join(this.root, "h"), HC_SESSION: `${tag}${process.pid}`,
      XDG_CONFIG_HOME: join(this.root, "c"), XDG_DATA_HOME: join(this.root, "d"), XDG_STATE_HOME: join(this.root, "s"), XDG_RUNTIME_DIR: join(this.root, "r"),
      ...extraEnv,
    };
    this.configPath = join(this.root, "c", "herdr-core", "config.toml");
    try {
      this.guard = new PrivateCoreGuard(this.env, this.root, `hc-private-core:${tag}`, this.hc);
    } catch (error) {
      rmSync(this.root, { recursive: true, force: true });
      throw error;
    }
    for (const d of ["h", "c", "d", "s", "r"]) mkdirSync(join(this.root, d), { recursive: true, mode: 0o700 });
    // The core's own config (workspaces-xquh), under its own XDG_CONFIG_HOME, never the host's ~/.config/herdr-core.
    mkdirSync(join(this.root, "c", "herdr-core"), { recursive: true, mode: 0o700 });
    writeFileSync(this.configPath, PRIVATE_CORE_CONFIG, { mode: 0o600 });
    this.socketPath = resolveHcSocket(this.env, this.env.HOME);
    // Measured as hc measures it (the socket plus HC_SOCKET_PATH_RESERVE), so a root hc would refuse is refused here first.
    if (!hcSocketFits(this.socketPath)) {
      rmSync(this.root, { recursive: true, force: true });
      throw new Error(`hc private core: the socket path would be ${hcCountedSocketBytes(this.socketPath)} bytes as hc counts it (limit ${HC_SOCKET_PATH_LIMIT}): ${this.socketPath}`);
    }
    this.client = new HcClient(this.socketPath);
  }

  start(): void {
    this.serverUntilUp("start");
  }

  restart(): void {
    this.serverUntilUp("restart");
  }

  /**
   * workspaces-o9o.80: hc gives a new core 5 s to come up and then gives up, exit 5 with "core did not start within 5 s", leaving
   * no core running. On a loaded host that budget is missed now and then: measured on Sparky with hc 0.1.18, 1 restart in 15 to 25
   * failed that way with 40 busy processes on 20 cores, and a release full suite lost hc-delivery.real.test.ts's core to it, so
   * every later row found no socket. The terminals' holder outlives it, and `hc server start` then brings the core back with
   * them (measured: 19 ms, the terminal still live). So a start or restart hc refused for that reason, and only that one, is
   * followed by `server start`, at most 3 times; any other failure throws with hc's own message, as it always threw.
   */
  private serverUntilUp(verb: "start" | "restart"): void {
    this.guard.arm(); // before the core exists: the window in which a killed worker leaves it behind begins at start
    hcServerUntilUp(this.hc, this.env, verb);
  }

  stop(): void {
    spawnSync(this.hc, ["server", "stop"], { env: this.env, stdio: "ignore" });
    this.guard.releaseWhenStopped(); // a core not seen stopped keeps its guard, which reaps it when the worker ends
    rmSync(this.root, { recursive: true, force: true });
  }

  /**
   * The pid is this core's own process (or its holder): on Linux its environment names this core's session and its runtime dir (/proc). Elsewhere `ps -Ewwo`
   * shows the environment of an ordinary child, but not of hc 0.1.17's core, which is `hc --hc-launchd`, parent 1, and shows none; then the
   * process is identified by the socket it listens on (`lsof -U`): this core's own socket path exactly, or a holder socket in the same
   * directory under this session's name. A real core listens on the account's path, never on a path under this test's root, so no pid of
   * a real core can pass. False when unreadable.
   */
  isMine(pid: number): boolean {
    const entry = `HC_SESSION=${this.env.HC_SESSION}`;
    try {
      if (existsSync("/proc/self/environ")) {
        // The session name alone is not an identity: another core made by the same test run can share it. The runtime dir is this core's own.
        const environ = readFileSync(`/proc/${pid}/environ`, "utf8").split("\0");
        return environ.includes(entry) && environ.includes(`XDG_RUNTIME_DIR=${this.env.XDG_RUNTIME_DIR}`);
      }
      const out = spawnSync("ps", ["-Ewwo", "command=", "-p", String(pid)], { encoding: "utf8" });
      if (out.status !== 0) return false;
      // The entry must be a whole word of the environment, and absent from the arguments `ps -o command` alone reports.
      const argv = spawnSync("ps", ["-wwo", "command=", "-p", String(pid)], { encoding: "utf8" }).stdout;
      if (` ${out.stdout.trim()} `.includes(` ${entry} `) && !` ${argv.trim()} `.includes(` ${entry} `)) return true;
      return this.listensOnMySocket(pid);
    } catch {
      return false;
    }
  }

  /** True when the process holds a listening unix socket that is this core's socket, or this session's holder socket beside it. */
  private listensOnMySocket(pid: number): boolean {
    const lsof = ["/usr/sbin/lsof", "/usr/bin/lsof"].find((candidate) => existsSync(candidate));
    if (!lsof) return false;
    const out = spawnSync(lsof, ["-nP", "-a", "-p", String(pid), "-U", "-Fn"], { encoding: "utf8" });
    const names = out.stdout.split("\n").filter((line) => line.startsWith("n/")).map((line) => line.slice(1));
    const session = this.env.HC_SESSION as string;
    return names.some((name) => name === this.socketPath || (dirname(name) === dirname(this.socketPath) && basename(name).startsWith(`${session}.holder.`) && name.endsWith(".sock")));
  }

  async corePid(): Promise<number> {
    return (await this.client.call<{ pid: number }>("server.status")).pid;
  }

  async holderPid(): Promise<number> {
    const status = await this.client.call<{ holder: { pid: number } | null }>("server.status");
    if (!status.holder) throw new Error("no holder");
    return status.holder.pid;
  }
}

export async function until<T>(read: () => T | Promise<T>, accept: (value: T) => boolean, what: string, ms = 8000): Promise<T> {
  const bound = waitBound(ms);
  for (;;) {
    const value = await read();
    if (accept(value)) return value;
    if (bound.expired()) throw waitTimedOut(`timed out waiting for ${what}`, bound, `${JSON.stringify(value)?.slice(0, 300)}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}
