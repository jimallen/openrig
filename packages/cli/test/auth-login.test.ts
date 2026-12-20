// workspaces-fuenh — primary done-defining test for `rig auth login --runtime claude|codex`.
// Proves end-to-end:
// - A seat on its own Claude home and a seat on the default home come out as two homes, each with its
//   own exact login command and with the state from a real status check run with that home set/unset.
// - Codex seats resolve default shared CODEX_HOME vs per-seat CODEX_HOME, each with its own command.
// - --all shows logged-in homes too; default hides locally logged-in homes and keeps not_logged_in / unavailable.
// - --rig filters to one rig; --host routes over HTTP to the remote daemon with probe=1.
// - Host name and hedged macOS (darwin) SSH/local-terminal note are shown on darwin and omitted on linux.
// - Read-only + zero-secret leak-hunt: auth files hold a canary SENTINEL and stub CLIs emit SENTINEL on
//   stdout and stderr; SENTINEL never appears in stdout, stderr, JSON, or errors, and no login is ever run.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DaemonClient } from "../src/client.js";
import { authCommand, type AuthCommandDeps } from "../src/commands/auth.js";
import {
  buildAuthLoginPayload,
  formatAuthLoginHuman,
  parseSeatLoginHomesResponse,
  type AuthLoginDaemonReport,
} from "../src/lib/auth-login.js";
import { asLifecycleDeps } from "./helpers/mock-lifecycle-deps.js";

const SENTINEL = "CANARY_AUTH_LOGIN_SECRET_f9e8d7c6_NEVER_PRINT";
const CLI_ENTRY = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src/index.ts");

function runRealCliSubprocess(
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<{ stdout: string; stderr: string; exitCode: number | null }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", CLI_ENTRY, ...args], {
      env: { ...env, TSX_DISABLE_CACHE: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => { outChunks.push(chunk); });
    child.stderr.on("data", (chunk: Buffer) => { errChunks.push(chunk); });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`real CLI subprocess timed out: ${args.join(" ")}`));
    }, 20_000);
    child.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve({
        stdout: Buffer.concat(outChunks).toString("utf8"),
        stderr: Buffer.concat(errChunks).toString("utf8"),
        exitCode: code,
      });
    });
  });
}

const servers: http.Server[] = [];

async function startStubDaemon(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<{ url: string; port: number }> {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve();
    });
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("failed to bind stub daemon");
  return { url: `http://127.0.0.1:${String(addr.port)}`, port: addr.port };
}

beforeEach(() => {
  vi.stubEnv("OPENRIG_URL", "");
  vi.stubEnv("RIGGED_URL", "");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  while (servers.length > 0) {
    const s = servers.pop();
    if (s) {
      s.closeAllConnections();
      await new Promise<void>((resolve) => {
        s.close(() => {
          resolve();
        });
      });
    }
  }
});

function runningLifecycleDeps(port: number) {
  return asLifecycleDeps({
    exists: () => true,
    readFile: () => JSON.stringify({ pid: process.pid, port, host: "127.0.0.1" }),
    isProcessAlive: () => true,
    fetch: (url) => globalThis.fetch(url),
  });
}

async function runAuthCli(
  args: string[],
  deps: AuthCommandDeps,
): Promise<{ stdout: string; stderr: string; exitCode: number | undefined }> {
  const outChunks: string[] = [];
  const errChunks: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  const origExit = process.exitCode;
  process.exitCode = undefined;
  console.log = (...a: unknown[]) => void outChunks.push(a.map(String).join(" "));
  console.error = (...a: unknown[]) => void errChunks.push(a.map(String).join(" "));
  let exitCode: number | undefined;
  try {
    const cmd = authCommand({
      resolveHostOverride: (explicit) => explicit,
      ...deps,
    });
    await cmd.parseAsync(args, { from: "user" });
    exitCode = process.exitCode;
  } finally {
    console.log = origLog;
    console.error = origErr;
    process.exitCode = origExit;
  }
  return { stdout: outChunks.join("\n"), stderr: errChunks.join("\n"), exitCode };
}

describe("rig auth login end-to-end (workspaces-fuenh)", () => {
  it("lists a seat on its own Claude home and a seat on the default home as two homes, each with its own command and real status-check state", async () => {
    const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), "auth-login-claude-"));
    try {
    const defaultClaudeHome = path.join(fixtureRoot, ".claude");
    const seatClaudeHome = path.join(fixtureRoot, ".claude-seat");
    const binDir = path.join(fixtureRoot, "bin");
    const callsLog = path.join(fixtureRoot, "claude-calls.log");
    fs.mkdirSync(defaultClaudeHome, { recursive: true });
    fs.mkdirSync(seatClaudeHome, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });

    // Plant secret auth files — must never be opened, printed, or modified.
    const defaultCred = path.join(defaultClaudeHome, ".credentials.json");
    const seatCred = path.join(seatClaudeHome, ".credentials.json");
    const credContent = JSON.stringify({ claudeAiOauth: { accessToken: SENTINEL } });
    fs.writeFileSync(defaultCred, credContent, { mode: 0o600 });
    fs.writeFileSync(seatCred, credContent, { mode: 0o600 });

    // Real stub `claude` executable: logs args & CLAUDE_CONFIG_DIR, loudly writes SENTINEL to stdout & stderr,
    // returns exit 0 for unset CLAUDE_CONFIG_DIR (default home) and exit 1 for seatClaudeHome.
    fs.writeFileSync(
      path.join(binDir, "claude"),
      `#!/bin/sh
echo "$*|\${CLAUDE_CONFIG_DIR-__UNSET__}" >> "${callsLog}"
echo "${SENTINEL}"
echo "${SENTINEL}" 1>&2
if [ "$1" = "auth" ] && [ "$2" = "status" ]; then
  if [ "\${CLAUDE_CONFIG_DIR-__UNSET__}" = "__UNSET__" ]; then
    exit 0
  fi
  if [ "\${CLAUDE_CONFIG_DIR-__UNSET__}" = "${seatClaudeHome}" ]; then
    exit 1
  fi
  exit 2
fi
exit 99
`,
      { mode: 0o755 },
    );

    const requestedPaths: string[] = [];
    const daemonReport: AuthLoginDaemonReport = {
      runtime: "claude",
      rig: null,
      host: { id: "stu", name: "stu", platform: "darwin", homeDir: fixtureRoot },
      statusCheckScope: "local_only",
      homes: [
        {
          home: defaultClaudeHome,
          source: "daemon_default",
          envVar: null,
          envValue: null,
          loginCommand: "claude auth login",
          seats: [{ rigName: "openrig", logicalId: "exec.cos", sessionName: "exec-cos@openrig", lifecycleState: "running" }],
        },
        {
          home: seatClaudeHome,
          source: "seat_home",
          envVar: "CLAUDE_CONFIG_DIR",
          envValue: seatClaudeHome,
          loginCommand: `CLAUDE_CONFIG_DIR=${seatClaudeHome} claude auth login`,
          seats: [{ rigName: "openrig", logicalId: "build.impl", sessionName: "build-impl@openrig", lifecycleState: "running" }],
        },
      ],
    };

    const { url, port } = await startStubDaemon((req, res) => {
      requestedPaths.push(req.url ?? "");
      if (req.url === "/healthz") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ status: "ok", pid: process.pid }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(daemonReport));
    });

    // Inject an ambient CLAUDE_CONFIG_DIR to prove default-home probing explicitly unsets it!
    const cliEnv: NodeJS.ProcessEnv = {
      HOME: fixtureRoot,
      PATH: `${binDir}:${process.env["PATH"] ?? ""}`,
      CLAUDE_CONFIG_DIR: "/ambient/poison/must-not-leak-to-default-home",
    };
    const deps: AuthCommandDeps = {
      env: cliEnv,
      lifecycleDeps: runningLifecycleDeps(port),
      clientFactory: () => new DaemonClient(url),
    };

    // 1. Default (without --all): only the not_logged_in seat home is listed, with its exact command and macOS note.
    const needed = await runAuthCli(["login", "--runtime", "claude"], deps);
    expect(needed.exitCode).toBeUndefined();
    expect(needed.stderr).toBe("");
    expect(needed.stdout).toContain("Host: stu (darwin)");
    expect(needed.stdout).toContain("Run login commands on host: stu");
    expect(needed.stdout).toContain("if a status check over SSH disagrees with a local terminal, trust the local terminal");
    expect(needed.stdout).not.toContain("keychain is not available over SSH");
    expect(needed.stdout).toContain("local only");
    expect(needed.stdout).toContain(`Home: ${seatClaudeHome} (seat home)`);
    expect(needed.stdout).toContain("State: not_logged_in");
    expect(needed.stdout).toContain("Seats: build-impl@openrig");
    expect(needed.stdout).toContain(`Command: CLAUDE_CONFIG_DIR=${seatClaudeHome} claude auth login`);
    expect(needed.stdout).not.toContain("exec-cos@openrig");
    expect(needed.stdout).not.toContain(SENTINEL);

    // 2. With --all --json: BOTH homes appear as two distinct homes, each with its own command and probed state.
    const allJson = await runAuthCli(["login", "--runtime", "claude", "--all", "--json"], deps);
    expect(allJson.exitCode).toBeUndefined();
    expect(allJson.stderr).toBe("");
    expect(allJson.stdout).not.toContain(SENTINEL);
    const parsed = JSON.parse(allJson.stdout) as {
      runtime: string;
      runOnHost: string;
      macosNote: string | null;
      statusCheckScope: string;
      totalHomes: number;
      homes: { home: string; source: string; envVar: string | null; envValue: string | null; state: string; loginCommand: string; seats: { sessionName: string }[] }[];
    };
    expect(parsed.runtime).toBe("claude");
    expect(parsed.runOnHost).toBe("stu");
    expect(parsed.macosNote).toContain("if a status check over SSH disagrees with a local terminal, trust the local terminal");
    expect(parsed.macosNote).not.toContain("keychain is not available over SSH");
    expect(parsed.statusCheckScope).toBe("local_only");
    expect(parsed.totalHomes).toBe(2);
    expect(parsed.homes).toEqual([
      {
        home: defaultClaudeHome,
        source: "daemon_default",
        envVar: null,
        envValue: null,
        state: "logged_in",
        loginCommand: "claude auth login",
        seats: [{ rigName: "openrig", logicalId: "exec.cos", sessionName: "exec-cos@openrig", lifecycleState: "running" }],
      },
      {
        home: seatClaudeHome,
        source: "seat_home",
        envVar: "CLAUDE_CONFIG_DIR",
        envValue: seatClaudeHome,
        state: "not_logged_in",
        loginCommand: `CLAUDE_CONFIG_DIR=${seatClaudeHome} claude auth login`,
        seats: [{ rigName: "openrig", logicalId: "build.impl", sessionName: "build-impl@openrig", lifecycleState: "running" }],
      },
    ]);

    // Verify stub invocations: ONLY `auth status` ran (NEVER `auth login`), with exact env per home!
    const calls = fs.readFileSync(callsLog, "utf8").trim().split("\n");
    expect(calls).toEqual([
      "auth status|__UNSET__",
      `auth status|${seatClaudeHome}`,
      "auth status|__UNSET__",
      `auth status|${seatClaudeHome}`,
    ]);
    // Verify auth files were untouched.
    expect(fs.readFileSync(defaultCred, "utf8")).toBe(credContent);
    expect(fs.readFileSync(seatCred, "utf8")).toBe(credContent);
    expect(requestedPaths.filter((p) => p.startsWith("/api/"))).toEqual([
      "/api/seat/login-homes?runtime=claude",
      "/api/seat/login-homes?runtime=claude",
    ]);
    } finally {
      fs.rmSync(fixtureRoot, { recursive: true, force: true });
    }
  });

  it("lists Codex homes (shared default vs seat-owned CODEX_HOME) with exact CODEX_HOME commands, omits macOS note on Linux, and never leaks tokens", async () => {
    const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), "auth-login-codex-"));
    try {
    const sharedCodex = path.join(fixtureRoot, ".codex");
    const seatCodex = path.join(fixtureRoot, ".openrig", "codex-seats", "verify-sec@openrig");
    const binDir = path.join(fixtureRoot, "bin");
    const callsLog = path.join(fixtureRoot, "codex-calls.log");
    fs.mkdirSync(sharedCodex, { recursive: true });
    fs.mkdirSync(seatCodex, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });

    fs.writeFileSync(path.join(sharedCodex, "auth.json"), JSON.stringify({ tokens: { refresh_token: SENTINEL } }), { mode: 0o600 });
    fs.writeFileSync(path.join(seatCodex, "auth.json"), JSON.stringify({ tokens: { refresh_token: SENTINEL } }), { mode: 0o600 });

    fs.writeFileSync(
      path.join(binDir, "codex"),
      `#!/bin/sh
echo "$*|\${CODEX_HOME-__UNSET__}" >> "${callsLog}"
echo "${SENTINEL}"
echo "${SENTINEL}" 1>&2
if [ "$1" = "login" ] && [ "$2" = "status" ]; then
  if [ "\${CODEX_HOME-__UNSET__}" = "${sharedCodex}" ]; then exit 1; fi
  if [ "\${CODEX_HOME-__UNSET__}" = "${seatCodex}" ]; then exit 1; fi
fi
exit 99
`,
      { mode: 0o755 },
    );

    const daemonReport: AuthLoginDaemonReport = {
      runtime: "codex",
      rig: "openrig",
      host: { id: "sparky", name: "sparky", platform: "linux", homeDir: fixtureRoot },
      statusCheckScope: "local_only",
      homes: [
        {
          home: sharedCodex,
          source: "daemon_default",
          envVar: "CODEX_HOME",
          envValue: sharedCodex,
          loginCommand: `CODEX_HOME=${sharedCodex} codex login`,
          seats: [{ rigName: "openrig", logicalId: "verify.qa", sessionName: "verify-qa@openrig", lifecycleState: "running" }],
        },
        {
          home: seatCodex,
          source: "seat_home",
          envVar: "CODEX_HOME",
          envValue: seatCodex,
          loginCommand: `CODEX_HOME=${seatCodex} codex login`,
          seats: [{ rigName: "openrig", logicalId: "verify.sec", sessionName: "verify-sec@openrig", lifecycleState: "running" }],
        },
      ],
    };

    const seenUrls: string[] = [];
    const { url, port } = await startStubDaemon((req, res) => {
      seenUrls.push(req.url ?? "");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(req.url === "/healthz" ? { status: "ok", pid: process.pid } : daemonReport));
    });

    const out = await runAuthCli(["login", "--runtime", "codex", "--rig", "openrig"], {
      env: { HOME: fixtureRoot, PATH: `${binDir}:${process.env["PATH"] ?? ""}` },
      lifecycleDeps: runningLifecycleDeps(port),
      clientFactory: () => new DaemonClient(url),
    });

    expect(out.exitCode).toBeUndefined();
    expect(out.stderr).toBe("");
    expect(out.stdout).toContain("Host: sparky (linux)");
    expect(out.stdout).not.toContain("macOS note:");
    expect(out.stdout).toContain(`Command: CODEX_HOME=${sharedCodex} codex login`);
    expect(out.stdout).toContain(`Command: CODEX_HOME=${seatCodex} codex login`);
    expect(out.stdout).not.toContain(SENTINEL);
    expect(seenUrls.filter((u) => u.startsWith("/api/"))).toEqual(["/api/seat/login-homes?runtime=codex&rig=openrig"]);
    expect(fs.readFileSync(callsLog, "utf8").trim().split("\n")).toEqual([
      `login status|${sharedCodex}`,
      `login status|${seatCodex}`,
    ]);
    } finally {
      fs.rmSync(fixtureRoot, { recursive: true, force: true });
    }
  });

  it("routes --host <id> to the remote daemon with probe=1 and never probes the local machine", async () => {
    const seenUrls: string[] = [];
    const remoteReport: AuthLoginDaemonReport = {
      runtime: "claude",
      rig: null,
      host: { id: "stu", name: "stu", platform: "darwin", homeDir: "/Users/jima" },
      statusCheckScope: "local_only",
      homes: [
        {
          home: "/Users/jima/.claude-cel",
          source: "seat_home",
          envVar: "CLAUDE_CONFIG_DIR",
          envValue: "/Users/jima/.claude-cel",
          loginCommand: "CLAUDE_CONFIG_DIR=/Users/jima/.claude-cel claude auth login",
          seats: [{ rigName: "cel", logicalId: "build.impl", sessionName: "build-impl@cel", lifecycleState: "running" }],
          state: "not_logged_in",
        },
      ],
    };
    const { url } = await startStubDaemon((req, res) => {
      seenUrls.push(req.url ?? "");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(remoteReport));
    });

    let localProbeCalled = 0;
    const out = await runAuthCli(["login", "--runtime", "claude", "--host", "stu"], {
      clientFactory: (u) => new DaemonClient(u),
      loginHomeStatus: () => {
        localProbeCalled += 1;
        return "logged_in";
      },
      hostRegistryLoader: () => ({
        ok: true,
        registry: {
          version: 1,
          hosts: [{ id: "stu", transport: "http", url }],
        },
      }),
    });

    expect(out.exitCode).toBeUndefined();
    expect(localProbeCalled).toBe(0);
    expect(seenUrls).toEqual(["/api/seat/login-homes?runtime=claude&probe=1"]);
    expect(out.stdout).toContain("[via host=stu");
    expect(out.stdout).toContain("Run login commands on host: stu");
    expect(out.stdout).toContain("macOS note:");
    expect(out.stdout).toContain("CLAUDE_CONFIG_DIR=/Users/jima/.claude-cel claude auth login");
  });

  it("rejects unsupported runtimes, surfaces daemon refusal hints, and reports all-logged-in cleanly", async () => {
    const badHuman = await runAuthCli(["login", "--runtime", "pi"], {});
    expect(badHuman.exitCode).toBe(1);
    expect(badHuman.stderr).toContain("unsupported_runtime");

    const badJson = await runAuthCli(["login", "--runtime", "claude-code", "--json"], {});
    expect(badJson.exitCode).toBe(1);
    expect(JSON.parse(badJson.stdout)).toMatchObject({ ok: false, error: "unsupported_runtime" });

    // Refusal hint (403 outside_tailnet with what_to_do)
    const refusalDaemon = await startStubDaemon((req, res) => {
      if (req.url === "/healthz") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ status: "ok", pid: process.pid }));
        return;
      }
      res.writeHead(403, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "outside_tailnet", what_to_do: "connect to the tailnet first" }));
    });
    const refused = await runAuthCli(["login", "--runtime", "claude"], {
      lifecycleDeps: runningLifecycleDeps(refusalDaemon.port),
      clientFactory: () => new DaemonClient(refusalDaemon.url),
    });
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr).toContain("outside_tailnet");
    expect(refused.stderr).toContain("connect to the tailnet first");

    // All homes logged in without --all
    const singleHome = {
      home: "/home/jima/.claude",
      source: "daemon_default" as const,
      envVar: null,
      envValue: null,
      loginCommand: "claude auth login",
      seats: [{ rigName: "openrig", logicalId: "exec.cos", sessionName: "exec-cos@openrig", lifecycleState: "running" }],
    };
    const allOkReport: AuthLoginDaemonReport = {
      runtime: "claude",
      rig: null,
      host: { id: "sparky", name: "sparky", platform: "linux", homeDir: "/home/jima" },
      statusCheckScope: "local_only",
      homes: [singleHome],
    };
    const payload = buildAuthLoginPayload({
      report: allOkReport,
      resolvedHomes: [{ ...singleHome, state: "logged_in" }],
      all: false,
    });
    const humanLines = formatAuthLoginHuman(payload).join("\n");
    expect(humanLines).toContain("All 1 claude login home on sparky are locally logged in");
    expect(humanLines).toContain("--all");
    expect(humanLines).toContain("local only");

    // Parser rejects malformed daemon responses cleanly
    expect(parseSeatLoginHomesResponse(null)).toBeNull();
    expect(parseSeatLoginHomesResponse({ runtime: "pi", homes: [] })).toBeNull();
    expect(parseSeatLoginHomesResponse({
      runtime: "claude",
      rig: null,
      host: { id: "h", name: "h", platform: "linux" },
      statusCheckScope: "local_only",
      homes: [],
    })).toBeNull();
  });

  it("real CLI subprocess: checks & targets the daemon HOME when caller HOME differs and never leaks child stdout/stderr (kills stdio:inherit)", async () => {
    const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), "auth-login-proc-"));
    try {
      const callerHome = path.join(fixtureRoot, "caller-home");
      const daemonHome = path.join(fixtureRoot, "daemon-home");
      const openrigHome = path.join(fixtureRoot, "openrig-home");
      const binDir = path.join(fixtureRoot, "bin");
      const loginCallsLog = path.join(fixtureRoot, "login-calls.log");
      fs.mkdirSync(callerHome, { recursive: true });
      fs.mkdirSync(path.join(daemonHome, ".claude"), { recursive: true });
      fs.mkdirSync(openrigHome, { recursive: true });
      fs.mkdirSync(binDir, { recursive: true });

      // Marker file controls which HOME reports logged_in (exit 0) vs not_logged_in (exit 1).
      const loggedInHomeMarker = path.join(fixtureRoot, "logged-in-home.txt");
      fs.writeFileSync(
        path.join(binDir, "claude"),
        `#!/bin/sh
echo "${SENTINEL}"
echo "${SENTINEL}" 1>&2
if [ "$1" = "auth" ] && [ "$2" = "login" ]; then
  echo "login|\${HOME-__UNSET__}|\${CLAUDE_CONFIG_DIR-__UNSET__}" >> "${loginCallsLog}"
  exit 0
fi
if [ "$1" = "auth" ] && [ "$2" = "status" ]; then
  OK_HOME="$(cat "${loggedInHomeMarker}")"
  if [ "\${CLAUDE_CONFIG_DIR-__UNSET__}" = "__UNSET__" ] && [ "\${HOME-__UNSET__}" = "$OK_HOME" ]; then
    exit 0
  fi
  exit 1
fi
exit 99
`,
        { mode: 0o755 },
      );

      const daemonReport: AuthLoginDaemonReport = {
        runtime: "claude",
        rig: null,
        host: { id: "sparky", name: "sparky", platform: "linux", homeDir: daemonHome },
        statusCheckScope: "local_only",
        homes: [
          {
            home: path.join(daemonHome, ".claude"),
            source: "daemon_default",
            envVar: null,
            envValue: null,
            loginCommand: "claude auth login",
            seats: [{ rigName: "openrig", logicalId: "exec.cos", sessionName: "exec-cos@openrig", lifecycleState: "running" }],
          },
        ],
      };

      const { port } = await startStubDaemon((req, res) => {
        res.writeHead(200, { "content-type": "application/json" });
        if (req.url === "/healthz") {
          res.end(JSON.stringify({ status: "ok", pid: process.pid }));
          return;
        }
        res.end(JSON.stringify(daemonReport));
      });

      fs.writeFileSync(
        path.join(openrigHome, "daemon.json"),
        JSON.stringify({ pid: process.pid, port, host: "127.0.0.1", db: path.join(openrigHome, "db.sqlite"), startedAt: "2026-12-20T00:00:00Z" }),
      );

      const childEnv: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: callerHome,
        OPENRIG_HOME: openrigHome,
        OPENRIG_URL: "",
        RIGGED_URL: "",
        CLAUDE_CONFIG_DIR: "",
        PATH: `${binDir}:${process.env["PATH"] ?? ""}`,
      };

      // Direction A: callerHome is logged in, daemonHome is NOT logged in.
      // Default output (no --all) MUST NOT hide daemonHome, MUST NOT leak SENTINEL on real OS stdout/stderr,
      // and executing its printed command under callerHome MUST target daemonHome with CLAUDE_CONFIG_DIR unset.
      fs.writeFileSync(loggedInHomeMarker, callerHome);
      const runAJson = await runRealCliSubprocess(["auth", "login", "--runtime", "claude", "--json"], childEnv);
      expect(runAJson.exitCode).toBe(0);
      expect(runAJson.stderr).not.toContain(SENTINEL);
      expect(runAJson.stdout).not.toContain(SENTINEL);
      const payloadA = JSON.parse(runAJson.stdout) as {
        totalHomes: number;
        homeMismatchNote: string | null;
        homes: { home: string; state: string; loginCommand: string }[];
      };
      expect(payloadA.totalHomes).toBe(1);
      expect(payloadA.homeMismatchNote).toContain(daemonHome);
      expect(payloadA.homes).toHaveLength(1);
      const homeRow = payloadA.homes[0];
      expect(homeRow?.home).toBe(path.join(daemonHome, ".claude"));
      expect(homeRow?.state).toBe("not_logged_in");
      expect(homeRow?.loginCommand).toContain(`HOME=${daemonHome}`);

      // Actually execute the printed command under callerHome and prove it targets daemonHome with CLAUDE_CONFIG_DIR unset!
      const execCmd = spawnSync("/bin/sh", ["-c", homeRow?.loginCommand ?? ""], {
        env: { HOME: callerHome, PATH: `${binDir}:${process.env["PATH"] ?? ""}` },
        encoding: "utf8",
        timeout: 5_000,
      });
      expect(execCmd.status).toBe(0);
      expect(fs.readFileSync(loginCallsLog, "utf8").trim()).toBe(`login|${daemonHome}|__UNSET__`);

      // Human output also checks real OS stdout/stderr and shows the home mismatch note.
      const runAHuman = await runRealCliSubprocess(["auth", "login", "--runtime", "claude"], childEnv);
      expect(runAHuman.exitCode).toBe(0);
      expect(runAHuman.stdout).not.toContain(SENTINEL);
      expect(runAHuman.stderr).not.toContain(SENTINEL);
      expect(runAHuman.stdout).toContain("Home note:");
      expect(runAHuman.stdout).toContain(`Command: HOME=${daemonHome} claude auth login`);

      // Direction B (opposite fixture): callerHome is logged OUT, daemonHome is logged IN.
      // Default output (no --all) MUST show 0 needed logins (no false login command), with zero SENTINEL leak.
      fs.writeFileSync(loggedInHomeMarker, daemonHome);
      const runBJson = await runRealCliSubprocess(["auth", "login", "--runtime", "claude", "--json"], childEnv);
      expect(runBJson.exitCode).toBe(0);
      expect(runBJson.stdout).not.toContain(SENTINEL);
      expect(runBJson.stderr).not.toContain(SENTINEL);
      const payloadB = JSON.parse(runBJson.stdout) as { totalHomes: number; homes: unknown[] };
      expect(payloadB.totalHomes).toBe(1);
      expect(payloadB.homes).toEqual([]);
    } finally {
      fs.rmSync(fixtureRoot, { recursive: true, force: true });
    }
  }, 30_000);
});
