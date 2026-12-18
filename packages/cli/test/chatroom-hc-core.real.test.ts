// @gate-subprocess-targets: none
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Command } from "commander";
import { resolveHcSocket } from "@openrig/daemon/hc";
import { chatroomCommand, realHcDeps, type ChatroomHcDeps } from "../src/commands/chatroom.js";
import { DaemonClient } from "../src/client.js";
import { STATE_FILE, type DaemonState, type LifecycleDeps } from "../src/daemon-lifecycle.js";
import type { StatusDeps } from "../src/commands/status.js";
import { mkHcTestRoot, hcServerUntilUp, overlayProcessEnv, privateCoreEnv } from "../../daemon/test/helpers/hc-scratch.js";
import { MAX_LOAD_SCALE, waitBound, waitTimedOut } from "../../daemon/test/helpers/wait-timeout.js";
import { PrivateCoreGuard } from "../../daemon/test/helpers/private-core-guard.js";

const HC = spawnSync("sh", ["-c", "command -v hc"], { encoding: "utf8" }).stdout.trim();

// The four names the daemon never hands to a seat or to a core it starts (hc-seat.ts OPERATOR_SECRET_ENV_NAMES, restated here).
const SECRETS = ["OPENRIG_AUTH_BEARER_TOKEN", "OPENRIG_TERMINAL_BEARER_TOKEN", "SLACK_BOT_TOKEN", "SLACK_APP_TOKEN"] as const;
const SECRET_VALUE = (name: string): string => `w31-fake-${name.toLowerCase()}`;

// workspaces-pjlxm: whether a core that `hc run` starts IMPLICITLY takes the caller's environment, by herdr-core version. 0.1.22: yes (this
// file's control proved it on every gate until 2026-12-12). 0.1.23: no, it loads the non-interactive login shell's exports (upstream c0a21b9
// "isolate core autostart environment", docs/commands.md; measured 2026-12-12 on a private 0.1.23 core: neither the core nor its terminal held
// a caller variable). A version not listed fails the autostart row until it is measured. An EXPLICIT `hc server start` takes the caller's
// environment on every version (documented for 0.1.23 as "Start a stopped core using this shell's environment"; measured): the control.
const AUTOSTART_TAKES_CALLER_ENV: Readonly<Record<string, boolean>> = { "0.1.22": true, "0.1.23": false };

function restoreSecret(name: (typeof SECRETS)[number], value: string | undefined): void {
  switch (name) {
    case "OPENRIG_AUTH_BEARER_TOKEN": if (value === undefined) delete process.env["OPENRIG_AUTH_BEARER_TOKEN"]; else process.env["OPENRIG_AUTH_BEARER_TOKEN"] = value; break;
    case "OPENRIG_TERMINAL_BEARER_TOKEN": if (value === undefined) delete process.env["OPENRIG_TERMINAL_BEARER_TOKEN"]; else process.env["OPENRIG_TERMINAL_BEARER_TOKEN"] = value; break;
    case "SLACK_BOT_TOKEN": if (value === undefined) delete process.env["SLACK_BOT_TOKEN"]; else process.env["SLACK_BOT_TOKEN"] = value; break;
    case "SLACK_APP_TOKEN": if (value === undefined) delete process.env["SLACK_APP_TOKEN"]; else process.env["SLACK_APP_TOKEN"] = value; break;
  }
}

function lifecycle(port: number): StatusDeps {
  const state: DaemonState = { pid: 123, port, db: "t.sqlite", startedAt: "2026-04-01T00:00:00Z" };
  const base: LifecycleDeps = { fetchListenerHealth: () => Promise.reject(new Error("unexpected listener health probe")),
    spawn: () => { throw new Error("the lifecycle never spawns here"); },
    fetch: vi.fn(() => Promise.resolve({ ok: true })),
    kill: vi.fn(() => true),
    readFile: vi.fn((p: string) => (p === STATE_FILE ? JSON.stringify(state) : null)),
    writeFile: vi.fn(),
    removeFile: vi.fn(),
    exists: vi.fn((p: string) => p === STATE_FILE),
    mkdirp: vi.fn(),
    openForAppend: vi.fn(() => 3),
    isProcessAlive: vi.fn(() => true),
  };
  return { lifecycleDeps: base, clientFactory: (url) => new DaemonClient(url) };
}

/**
 * Security review F6 (`hc run` in `rig chatroom watch --terminal` had no guard against a wrong core), on a PRIVATE core only (own HOME,
 * XDG paths and HC_SESSION under one temp root, as hc-core-probe.real.test.ts). The caller's env holds fake operator secrets, as a CLI
 * that talks to an authenticated daemon does. The real `hc run` is used (realHcDeps); only the program the terminal runs is replaced by
 * one that writes its own env to a file, so what the core hands a terminal is read, not assumed.
 */
describe.skipIf(!HC)("rig chatroom watch --terminal never starts or feeds a core (private core)", () => {
  const root = mkHcTestRoot("crhc-");
  const envFile = join(root, "terminal-env.txt");
  const env = privateCoreEnv(root, "w31");
  /** The second core of the control row, under r2; the third, of the autostart row, under r3. */
  const env2 = privateCoreEnv(root, "w31c", "2");
  const env3 = privateCoreEnv(root, "w31a", "3");
  // workspaces-djh: each guard reaps its core (serve, hold, terminal programs) if the worker dies before the core is stopped.
  const guard = new PrivateCoreGuard(env, root, "chatroom-hc-core.real", HC);
  const guard2 = new PrivateCoreGuard(env2, root, "chatroom-hc-core.real:control", HC);
  const guard3 = new PrivateCoreGuard(env3, root, "chatroom-hc-core.real:autostart", HC);
  let overlay: ReturnType<typeof overlayProcessEnv> | undefined;
  const savedSecrets: Map<(typeof SECRETS)[number], string | undefined> = new Map();
  let armed = false;
  const socket = () => resolveHcSocket(env);
  let server: http.Server | undefined;
  let port: number;

  beforeAll(async () => {
    expect(Object.keys(process.env).filter((key) => key.startsWith("HC_"))).toEqual([]);
    // Both cores' folders before arming: a guard arms only on a runtime dir that exists and resolves inside the root (workspaces-1lk).
    for (const d of ["h", "c", "d", "s", "r", "h2", "c2", "d2", "s2", "r2", "h3", "c3", "d3", "s3", "r3"]) mkdirSync(join(root, d), { recursive: true, mode: 0o700 });
    // Before any core can start, and before process.env carries env: a watchdog inherits process.env, and one holding a core's
    // runtime dir would be selected by that core's guard.
    guard.arm();
    armed = true;
    guard2.arm();
    guard3.arm();
    overlay = overlayProcessEnv(env);
    for (const name of SECRETS) {
      savedSecrets.set(name, process.env[name]);
      process.env[name] = SECRET_VALUE(name);
    }
    server = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify([{ id: "rig-1", name: "my-rig", nodeCount: 1 }]));
    });
    const activeServer = server;
    port = await new Promise<number>((resolve) => activeServer.listen(0, "127.0.0.1", () => {
      const address = activeServer.address();
      resolve(typeof address === "object" && address ? address.port : 0);
    }));
  });
  afterAll(() => {
    server?.close();
    if (armed) {
      spawnSync(HC, ["server", "stop"], { env, stdio: "ignore" });
      guard.releaseWhenStopped();  // a core not seen stopped keeps its guard, which reaps it when the worker exits
      guard2.releaseWhenStopped();  // the control row stops its own core in its finally
      guard3.releaseWhenStopped();  // and so does the autostart row
    }
    for (const [name, value] of savedSecrets) restoreSecret(name, value);
    overlay?.restore();
    rmSync(root, { recursive: true, force: true });
    for (const [name, value] of savedSecrets) {
      expect(process.env[name]).toBe(value);
      expect(Object.hasOwn(process.env, name)).toBe(value !== undefined);
    }
    for (const [key, value] of overlay?.saved ?? []) {
      expect(process.env[key]).toBe(value);
      expect(Object.hasOwn(process.env, key)).toBe(value !== undefined);
    }
  });

  // The program writes to a temporary name and renames it: `env > file` creates the file empty before `env` writes, and the tests poll for the
  // file's existence, so a read could land in between and see '' (measured: a reader spinning on existsSync saw an empty file in 300 of 300
  // trials of `env > f`, 0 of 300 with write-then-rename).
  /** The real hc seam, with the program replaced: `sh -c 'env > file' x` after `chatroom watch my-rig` lands in sh as $0 and arguments. */
  const deps: ChatroomHcDeps = { ...realHcDeps, selfArgv: () => ["sh", "-c", `env > ${envFile}.tmp && mv ${envFile}.tmp ${envFile}`, "x"] };

  async function watch(): Promise<number | undefined> {
    const prog = new Command();
    prog.exitOverride();
    prog.addCommand(chatroomCommand(lifecycle(port), deps));
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const before = process.exitCode;
    process.exitCode = undefined;
    try { await prog.parseAsync(["node", "rig", "chatroom", "watch", "my-rig", "--terminal"]); } finally { log.mockRestore(); err.mockRestore(); }
    const code = typeof process.exitCode === "number" ? process.exitCode : undefined;
    process.exitCode = before;
    return code;
  }

  it("with no core: refuses with exit 1, and no core was started by the call", async () => {
    expect(existsSync(socket())).toBe(false);
    expect(await watch()).toBe(1);
    expect(existsSync(socket())).toBe(false);
  });

  it("with a core the caller did not start (clean env): the terminal runs, and neither its env nor the core's holds an operator secret", async () => {
    const cleanEnv: NodeJS.ProcessEnv = { ...env };  // no secrets: how the daemon starts a core
    hcServerUntilUp(HC, cleanEnv, "start");
    expect(existsSync(socket())).toBe(true);
    expect(await watch()).toBeUndefined();
    const bound = waitBound(10_000);
    while (!existsSync(envFile)) {
      if (bound.expired()) throw waitTimedOut(`the terminal wrote no env file: ${envFile}`, bound);
      await new Promise((r) => setTimeout(r, 100));
    }
    const terminalEnv = readFileSync(envFile, "utf8");
    expect(terminalEnv).toContain("OPENRIG_URL=http://127.0.0.1:");  // positive control: this is the terminal's env, and the daemon address is in it
    for (const name of SECRETS) expect(terminalEnv).not.toContain(name);
    // `--all`: the program is `env > file`, which exits at once, and a plain `hc ls` hides a finished terminal (measured on macOS,
    // hc 0.1.16: live at 100 ms, `{"hidden_finished":1,"terminals":[]}` by 2 s). Whether the terminal is still live when `ls` runs is a race.
    const ls = spawnSync(HC, ["ls", "--all", "--json"], { env: cleanEnv, encoding: "utf8" }).stdout;
    expect(ls).toContain("cr-951006fa75ef7730ec3258ce");  // the terminal is on this core: cr- + 24 hex of sha256("my-rig") (shasum -a 256)
  }, 20_000 * MAX_LOAD_SCALE);   // its wait stretches up to MAX_LOAD_SCALE under load (workspaces-0w6)

  it("control: a core started by a caller holding the secrets hands them to a terminal (the hazard the guard closes)", async () => {
    const dirs = ["h2", "c2", "d2", "s2", "r2"];
    for (const d of dirs) mkdirSync(join(root, d), { recursive: true, mode: 0o700 });
    const file2 = join(root, "control-env.txt");
    try {
      expect(existsSync(resolveHcSocket(env2))).toBe(false);
      const callerEnv = { ...env2, ...Object.fromEntries(SECRETS.map((n) => [n, SECRET_VALUE(n)])) };
      hcServerUntilUp(HC, callerEnv, "start");   // explicit: the caller's environment on every version (see AUTOSTART_TAKES_CALLER_ENV)
      expect(existsSync(resolveHcSocket(env2))).toBe(true);
      // the terminal is run by a client WITHOUT the secrets: what reaches it is the core's
      expect(spawnSync(HC, ["run", "--bg", "--name", "ctl", "--", "sh", "-c", `env > ${file2}.tmp && mv ${file2}.tmp ${file2}`], { env: env2, encoding: "utf8" }).status).toBe(0);
      const bound = waitBound(10_000);
      while (!existsSync(file2)) {
        if (bound.expired()) throw waitTimedOut(`the control terminal wrote no env file: ${file2}`, bound);
        await new Promise((r) => setTimeout(r, 100));
      }
      const terminalEnv = readFileSync(file2, "utf8");
      for (const name of SECRETS) expect(terminalEnv).toContain(name);
    } finally {
      spawnSync(HC, ["server", "stop"], { env: env2, stdio: "ignore" });
    }
  }, 20_000 * MAX_LOAD_SCALE);

  it("autostart: a core that `hc run` starts implicitly takes the caller's environment exactly on the versions listed (re-measure an unlisted one)", async () => {
    const file3 = join(root, "autostart-env.txt");
    const version = /\b(\d+\.\d+\.\d+)\b/.exec(spawnSync(HC, ["--version"], { encoding: "utf8" }).stdout)?.[1] ?? "unknown";
    const expected = AUTOSTART_TAKES_CALLER_ENV[version];
    expect(expected, `herdr-core ${version}: measure whether an implicitly started core takes the caller's environment and add it to AUTOSTART_TAKES_CALLER_ENV`).toBeTypeOf("boolean");
    try {
      expect(existsSync(resolveHcSocket(env3))).toBe(false);
      const callerEnv = { ...env3, ...Object.fromEntries(SECRETS.map((n) => [n, SECRET_VALUE(n)])) };
      expect(spawnSync(HC, ["run", "--bg", "--name", "auto", "--", "sh", "-c", `env > ${file3}.tmp && mv ${file3}.tmp ${file3}`], { env: callerEnv, encoding: "utf8" }).status).toBe(0);
      expect(existsSync(resolveHcSocket(env3))).toBe(true);   // the run started the core
      const bound = waitBound(10_000);
      while (!existsSync(file3)) {
        if (bound.expired()) throw waitTimedOut(`the autostart terminal wrote no env file: ${file3}`, bound);
        await new Promise((r) => setTimeout(r, 100));
      }
      const terminalEnv = readFileSync(file3, "utf8");
      expect(terminalEnv).toContain(`XDG_RUNTIME_DIR=${env3.XDG_RUNTIME_DIR ?? ""}`);   // positive control: this core's terminal
      for (const name of SECRETS) expect(terminalEnv.includes(`${name}=${SECRET_VALUE(name)}`), `${name} on ${version}`).toBe(expected);
    } finally {
      spawnSync(HC, ["server", "stop"], { env: env3, stdio: "ignore" });
    }
  }, 20_000 * MAX_LOAD_SCALE);
});
