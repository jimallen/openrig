import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { makeOwnedTemp, removeOwnedTemp } from "@openrig/daemon/owned-temp";

export const GUIDED_REFUSAL = { error: "ob79_refusal", what_to_do: "Connect to the trusted tailnet." } as const;

const WORKER_SCRIPT = fileURLToPath(new URL("./guided-refusal-worker.mjs", import.meta.url));
const DIST_INDEX = fileURLToPath(new URL("../../dist/index.js", import.meta.url));
const DIST_BIN_WRAPPER = fileURLToPath(new URL("../../dist/bin-wrapper.js", import.meta.url));
/** The environment of a CLI process whose process table holds only itself (own-processes-only.mjs). */
export const OWN_PROCESSES_ONLY = { NODE_OPTIONS: "--import=" + new URL("./own-processes-only.mjs", import.meta.url).href };
const SCRUBBED_ENV_KEY = /^(OPENRIG_|RIGGED_|RIG_|AWS_|SSH_|TMUX|CLAUDE_|CODEX_)/;

export interface RunResult {
  stdout: string;
  stderr: string;
  exit: number | null;
}

export interface RunOptions {
  json?: boolean;
  env?: Record<string, string> | undefined;
  omitOpenrigUrl?: boolean | undefined;
}

function readMessageField(raw: unknown, key: string): unknown {
  return typeof raw === "object" && raw !== null ? Reflect.get(raw, key) : undefined;
}

function buildScrubbedEnv(home: string, url: string, opts?: RunOptions): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !SCRUBBED_ENV_KEY.test(key)) {
      env[key] = value;
    }
  }
  Object.assign(env, {
    HOME: home,
    OPENRIG_HOME: home,
    ...(opts?.omitOpenrigUrl ? {} : { OPENRIG_URL: url }),
    OPENRIG_SESSION_NAME: "ob79@stub",
    XDG_CONFIG_HOME: join(home, "config"),
    XDG_CACHE_HOME: join(home, "cache"),
    XDG_STATE_HOME: join(home, "state"),
    AWS_CONFIG_FILE: "/dev/null",
    AWS_SHARED_CREDENTIALS_FILE: "/dev/null",
    ...opts?.env,
  });
  return env;
}

/** Spawns a one-shot Node process (used for custom entrypoints and tests relying on module-load OPENRIG_HOME / daemon.json). */
async function runOneShot(cli: string, cliArgs: string[], cwd: string, env: Record<string, string>): Promise<RunResult> {
  const child = spawn(process.execPath, [cli, ...cliArgs], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (part: string) => { stdout += part; });
  child.stderr.setEncoding("utf8").on("data", (part: string) => { stderr += part; });
  const exit = await new Promise<number | null>((resolve, reject) => {
    const timer = setTimeout(() => child.kill(), 15_000);
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    child.once("close", (code) => { clearTimeout(timer); resolve(code); });
  });
  return { stdout, stderr, exit };
}

function needsFreshProcess(home: string, opts?: RunOptions): boolean {
  if (opts?.omitOpenrigUrl) return true;
  if (opts?.env && ("OPENRIG_HOME" in opts.env || "RIGGED_HOME" in opts.env || "HOME" in opts.env)) {
    return true;
  }
  return existsSync(join(home, "daemon.json")) || existsSync(join(home, "openrig.sqlite"));
}

/**
 * Persistent isolated Node worker executing the real built `dist/index.js` via `runProgram(createProgram(), argv)`.
 * Amortizes the ~370ms Node + 85-command ESM import cost across all rows in a vitest worker instead of paying it
 * per command x status under gate load.
 */
class PersistentCliWorker {
  private child: ChildProcess | null = null;
  private workerHome: string | null = null;
  private readyPromise: Promise<ChildProcess> | null = null;
  private nextId = 1;
  private tail: Promise<void> = Promise.resolve();
  private exitHookInstalled = false;

  private ensureExitHook(): void {
    if (this.exitHookInstalled) return;
    this.exitHookInstalled = true;
    process.once("exit", () => {
      this.kill();
    });
  }

  private kill(): void {
    const current = this.child;
    const home = this.workerHome;
    this.child = null;
    this.workerHome = null;
    this.readyPromise = null;
    if (current && !current.killed && current.exitCode === null) {
      current.kill();
    }
    if (home) {
      try {
        removeOwnedTemp(home);
      } catch {
        /* best-effort temp cleanup */
      }
    }
  }

  private setIdleRef(child: ChildProcess, active: boolean): void {
    if (active) {
      child.ref();
      child.channel?.ref();
    } else {
      child.unref();
      child.channel?.unref();
    }
  }

  private async ensureReady(): Promise<ChildProcess> {
    if (this.child && this.child.connected && this.child.exitCode === null && this.readyPromise) {
      return this.readyPromise;
    }
    this.kill();
    this.ensureExitHook();

    const workerHome = makeOwnedTemp(join(tmpdir(), "openrig-refusal-worker-"));
    this.workerHome = workerHome;
    const baseEnv: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined && !SCRUBBED_ENV_KEY.test(key)) {
        baseEnv[key] = value;
      }
    }
    Object.assign(baseEnv, {
      HOME: workerHome,
      OPENRIG_HOME: workerHome,
      XDG_CONFIG_HOME: join(workerHome, "config"),
      XDG_CACHE_HOME: join(workerHome, "cache"),
      XDG_STATE_HOME: join(workerHome, "state"),
      AWS_CONFIG_FILE: "/dev/null",
      AWS_SHARED_CREDENTIALS_FILE: "/dev/null",
    });
    const child = spawn(process.execPath, [WORKER_SCRIPT, DIST_INDEX, DIST_BIN_WRAPPER], {
      cwd: workerHome,
      env: baseEnv,
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    this.child = child;
    child.once("exit", () => {
      if (this.child === child) {
        this.child = null;
        this.readyPromise = null;
        const staleHome = this.workerHome;
        this.workerHome = null;
        if (staleHome) {
          try {
            removeOwnedTemp(staleHome);
          } catch {
            /* best-effort temp cleanup */
          }
        }
      }
    });

    const ready: Promise<ChildProcess> = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error("guided-refusal CLI worker timed out starting"));
      }, 15_000);
      const onMessage = (raw: unknown) => {
        if (readMessageField(raw, "type") === "ready") {
          cleanup();
          resolve(child);
        }
      };
      const onError = (error: Error) => {
        cleanup();
        reject(error);
      };
      const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
        cleanup();
        reject(new Error(`guided-refusal CLI worker exited before ready (code=${String(code)}, signal=${String(signal)})`));
      };
      const cleanup = () => {
        clearTimeout(timer);
        child.off("message", onMessage);
        child.off("error", onError);
        child.off("exit", onExit);
      };
      child.on("message", onMessage);
      child.once("error", onError);
      child.once("exit", onExit);
    });

    this.readyPromise = ready;
    return ready;
  }

  async run(args: string[], cwd: string, env: Record<string, string>): Promise<RunResult> {
    const previous = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    try {
      const child = await this.ensureReady();
      this.setIdleRef(child, true);
      const id = this.nextId++;
      try {
        return await new Promise<RunResult>((resolve, reject) => {
          const timer = setTimeout(() => {
            cleanup();
            this.kill();
            resolve({ stdout: "", stderr: "guided-refusal CLI worker timed out", exit: null });
          }, 15_000);
          const onMessage = (raw: unknown) => {
            if (readMessageField(raw, "type") !== "result" || readMessageField(raw, "id") !== id) return;
            cleanup();
            const stdout = readMessageField(raw, "stdout");
            const stderr = readMessageField(raw, "stderr");
            const exit = readMessageField(raw, "exit");
            resolve({
              stdout: typeof stdout === "string" ? stdout : "",
              stderr: typeof stderr === "string" ? stderr : "",
              exit: typeof exit === "number" ? exit : null,
            });
          };
          const onError = (error: Error) => {
            cleanup();
            this.kill();
            reject(error);
          };
          const onExit = (code: number | null) => {
            cleanup();
            resolve({ stdout: "", stderr: "", exit: code });
          };
          const cleanup = () => {
            clearTimeout(timer);
            child.off("message", onMessage);
            child.off("error", onError);
            child.off("exit", onExit);
          };
          child.on("message", onMessage);
          child.once("error", onError);
          child.once("exit", onExit);
          child.send({ type: "run", id, args, cwd, env });
        });
      } finally {
        if (this.child === child && child.connected && child.exitCode === null) {
          this.setIdleRef(child, false);
        }
      }
    } finally {
      release();
    }
  }
}

const sharedWorker = new PersistentCliWorker();

/** A loopback-only fake daemon and private home for process-level command rows. */
interface Answer { status: number; body: unknown; headers?: Record<string, string> | undefined }
export async function guidedRefusalDaemon(options: { responses?: Record<string, Answer | Answer[]> | (() => Record<string, Answer | Answer[]>) } = {}) {
  const requests: string[] = [];
  const home = await mkdtemp(join(tmpdir(), "openrig-refusal-"));
  const server = createServer((request, response) => {
    requests.push(`${request.method ?? ""} ${request.url ?? ""}`);
    const healthy = request.url === "/healthz";
    const key = `${request.method ?? ""} ${request.url ?? ""}`;
    const responses = typeof options.responses === "function" ? options.responses() : options.responses;
    const configured = responses?.[key];
    const chosen = Array.isArray(configured) ? configured[requests.filter((entry) => entry === key).length - 1] : configured;
    response.writeHead(chosen?.status ?? (healthy ? 200 : 403), { "content-type": "application/json", ...chosen?.headers });
    response.end(JSON.stringify(chosen ? chosen.body : healthy ? { ok: true } : GUIDED_REFUSAL));
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected a loopback listener");
  const url = `http://127.0.0.1:${String(address.port)}`;

  async function run(args: string[], entry?: string, opts?: RunOptions): Promise<RunResult> {
    const env = buildScrubbedEnv(home, url, opts);
    const cliArgs = opts?.json === false ? [...args] : [...args, "--json"];
    if (entry !== undefined) {
      return runOneShot(entry, cliArgs, home, env);
    }
    if (needsFreshProcess(home, opts)) {
      return runOneShot(DIST_BIN_WRAPPER, cliArgs, home, env);
    }
    return sharedWorker.run(cliArgs, home, env);
  }

  async function close() {
    await new Promise<void>((resolve, reject) => server.close((error) => { if (error) reject(error); else resolve(); }));
    await rm(home, { recursive: true, force: true });
  }
  return { url, home, requests, run, close };
}
