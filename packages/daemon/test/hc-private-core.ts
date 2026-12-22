import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { HcClient, resolveHcSocket } from "../src/adapters/hc-client.js";
import { ensurePrivateCoreConfig, hcCountedSocketBytes, hcScratchBase, hcScratchFallback, hcServerUntilUp, hcSocketFits, HC_SOCKET_PATH_LIMIT } from "./helpers/hc-scratch.js";
import { PrivateCoreGuard } from "./helpers/private-core-guard.js";
import { registerPrivateHcRoot } from "./helpers/private-hc-target.js";
import { waitBound, waitTimedOut } from "./helpers/wait-timeout.js";

export { hcServerUntilUp };

export const HC: string = spawnSync("sh", ["-c", "command -v hc"], { encoding: "utf8" }).stdout.trim();

/** A core of the test's own: its own HOME, session and XDG paths, so the host's core and the app are never contacted.
 *  Every pid this signals is read from this core's own `server.status` and checked against its environment first. */
export class PrivateCore {
  private readonly hc: string;
  readonly root: string;
  readonly env: NodeJS.ProcessEnv;
  readonly socketPath: string;
  /** This core's own config.toml (under its XDG_CONFIG_HOME). The core reads it for each delivery, so a test may rewrite it. */
  readonly configPath: string;
  readonly client: HcClient;
  /** workspaces-o9o.163: reaps this core if the worker dies before stop() (helpers/private-core-guard.ts). */
  private readonly guard: PrivateCoreGuard;

  /** `hc` is the binary on PATH; a test of this harness passes a stand-in. */
  constructor(tag: string, extraEnv: NodeJS.ProcessEnv = {}, hc: string = HC) {
    this.hc = hc;
    this.root = mkdtempSync(join(hcScratchBase(process.env, hcScratchFallback(tmpdir())), `hc-${tag}-`));
    registerPrivateHcRoot(this.root);
    this.env = {
      PATH: process.env["PATH"], HOME: join(this.root, "h"), HC_SESSION: `${tag}${String(process.pid)}`,
      XDG_CONFIG_HOME: join(this.root, "c"), XDG_DATA_HOME: join(this.root, "d"), XDG_STATE_HOME: join(this.root, "s"), XDG_RUNTIME_DIR: join(this.root, "r"),
      ...extraEnv,
      TSX_DISABLE_CACHE: "1",
    };
    this.configPath = join(this.root, "c", "herdr-core", "config.toml");
    try {
      this.guard = new PrivateCoreGuard(this.env, this.root, `hc-private-core:${tag}`, this.hc);
    } catch (error) {
      rmSync(this.root, { recursive: true, force: true });
      throw error;
    }
    for (const d of ["h", "c", "d", "s", "r"]) mkdirSync(join(this.root, d), { recursive: true, mode: 0o700 });
    // The core's own config (workspaces-xquh, helpers/hc-scratch.ts PRIVATE_CORE_CONFIG), under its own XDG_CONFIG_HOME, never the host's.
    ensurePrivateCoreConfig(this.env);
    this.socketPath = resolveHcSocket(this.env, this.env["HOME"]);
    // Measured as hc measures it (the socket plus HC_SOCKET_PATH_RESERVE), so a root hc would refuse is refused here first.
    if (!hcSocketFits(this.socketPath)) {
      rmSync(this.root, { recursive: true, force: true });
      throw new Error(`hc private core: the socket path would be ${String(hcCountedSocketBytes(this.socketPath))} bytes as hc counts it (limit ${String(HC_SOCKET_PATH_LIMIT)}): ${this.socketPath}`);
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
    const session = this.env["HC_SESSION"];
    const runtimeDir = this.env["XDG_RUNTIME_DIR"];
    if (session === undefined || runtimeDir === undefined) return false;
    const entry = `HC_SESSION=${session}`;
    try {
      if (existsSync("/proc/self/environ")) {
        // The session name alone is not an identity: another core made by the same test run can share it. The runtime dir is this core's own.
        const environ = readFileSync(`/proc/${String(pid)}/environ`, "utf8").split("\0");
        return environ.includes(entry) && environ.includes(`XDG_RUNTIME_DIR=${runtimeDir}`);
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
    const session = this.env["HC_SESSION"];
    if (session === undefined) return false;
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
    bound.observe(value); // progress: a changed value re-arms the stall window (workspaces-w8uy)
    if (bound.expired()) {
      const maybeString = (v: string | undefined): string | undefined => v;
      throw waitTimedOut(`timed out waiting for ${what}`, bound, (maybeString(JSON.stringify(value)) ?? String(value)).slice(0, 300));
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}
