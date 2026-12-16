import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Command } from "commander";
import { afterEach, describe, expect, it, vi } from "vitest";
import { daemonCommand, realDeps } from "../src/commands/daemon.js";

const GUIDE = { error: "outside_tailnet", what_to_do: "Connect to the trusted tailnet." } as const;
const HINT = `what to do: ${GUIDE.what_to_do}`;
const CLI_BIN = fileURLToPath(new URL("../dist/bin-wrapper.js", import.meta.url));

interface StubDaemon {
  port: number;
  url: string;
  home: string;
  requests: string[];
  close: () => Promise<void>;
}

async function startHealthzStub(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<StubDaemon> {
  const requests: string[] = [];
  const home = mkdtempSync(join(tmpdir(), "omdx-status-"));
  mkdirSync(join(home, "openrig"), { recursive: true });
  const server = createServer((req, res) => {
    requests.push(`${req.method ?? "GET"} ${req.url ?? "/"}`);
    handler(req, res);
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Expected a private loopback TCP port");
  return {
    port: addr.port,
    url: `http://127.0.0.1:${String(addr.port)}`,
    home,
    requests,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => { resolve(); }));
      rmSync(home, { recursive: true, force: true });
    },
  };
}

function stubPrivateHomeEnv(stub: StubDaemon): void {
  vi.stubEnv("HOME", stub.home);
  vi.stubEnv("OPENRIG_HOME", join(stub.home, "openrig"));
  vi.stubEnv("RIGGED_HOME", undefined);
  vi.stubEnv("OPENRIG_URL", "");
  vi.stubEnv("RIGGED_URL", undefined);
  vi.stubEnv("OPENRIG_HOST", "127.0.0.1");
  vi.stubEnv("RIGGED_HOST", undefined);
  vi.stubEnv("OPENRIG_PORT", String(stub.port));
  vi.stubEnv("RIGGED_PORT", undefined);
}

async function runInProcessStatus(stub: StubDaemon, json: boolean): Promise<{
  stdout: string[];
  stderr: string[];
  exitCode: typeof process.exitCode;
}> {
  stubPrivateHomeEnv(stub);
  process.exitCode = undefined;
  const stdout: string[] = [];
  const stderr: string[] = [];
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => { stdout.push(args.map(String).join(" ")); });
  vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => { stderr.push(args.map(String).join(" ")); });
  await new Command()
    .addCommand(daemonCommand(realDeps()))
    .parseAsync(["node", "rig", "daemon", "status", ...(json ? ["--json"] : [])]);
  return { stdout, stderr, exitCode: process.exitCode };
}

async function runCliChild(stub: StubDaemon, args: string[]): Promise<{
  stdout: string;
  stderr: string;
  exit: number | null;
}> {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^(OPENRIG_|RIGGED_|RIG_|AWS_|SSH_|TMUX|CLAUDE_|CODEX_)/.test(key)),
  );
  Object.assign(env, {
    HOME: stub.home,
    OPENRIG_HOME: join(stub.home, "openrig"),
    OPENRIG_HOST: "127.0.0.1",
    OPENRIG_PORT: String(stub.port),
    XDG_CONFIG_HOME: join(stub.home, "config"),
    XDG_CACHE_HOME: join(stub.home, "cache"),
    XDG_STATE_HOME: join(stub.home, "state"),
  });
  const child = spawn(process.execPath, [CLI_BIN, ...args], {
    cwd: stub.home,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
  const exit = await new Promise<number | null>((resolve, reject) => {
    const timer = setTimeout(() => child.kill(), 15_000);
    child.once("error", (err) => { clearTimeout(timer); reject(err); });
    child.once("close", (code) => { clearTimeout(timer); resolve(code); });
  });
  return { stdout, stderr, exit };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  process.exitCode = undefined;
});

describe("workspaces-omdx: rig daemon status reports guided /healthz answers via healthzAnswerOf", () => {
  it.each([403, 200])("human mode reports a guided HTTP %s /healthz refusal once and exits 1", async (status) => {
    const stub = await startHealthzStub((_req, res) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(GUIDE));
    });
    try {
      const out = await runInProcessStatus(stub, false);
      expect(stub.requests).toEqual(["GET /healthz"]);
      expect(out.exitCode).toBe(1);
      expect(out.stdout).toEqual([]);
      expect(out.stderr[0]).toContain(`port ${String(stub.port)}`);
      expect(out.stderr[0]).toContain("outside_tailnet");
      expect(out.stderr.filter((line) => line === HINT)).toEqual([HINT]);
      expect(out.stderr.join("\n")).not.toContain("Recovery: restart the daemon");
    } finally {
      await stub.close();
    }
  });

  it.each([403, 200])("--json mode emits one refusal JSON document and one stderr hint for guided HTTP %s, exiting 1", async (status) => {
    const stub = await startHealthzStub((_req, res) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(GUIDE));
    });
    try {
      const out = await runInProcessStatus(stub, true);
      expect(stub.requests).toEqual(["GET /healthz"]);
      expect(out.exitCode).toBe(1);
      expect(out.stdout).toHaveLength(1);
      const parsed: unknown = JSON.parse(out.stdout[0] ?? "");
      expect(parsed).toMatchObject({
        ok: false,
        state: "running",
        running: true,
        port: stub.port,
        url: stub.url,
        error: "outside_tailnet",
        what_to_do: GUIDE.what_to_do,
      });
      expect(out.stderr.filter((line) => line === HINT)).toEqual([HINT]);
    } finally {
      await stub.close();
    }
  });

  it("uses healthzAnswerOf HTTP status fallback and trims what_to_do when error is omitted", async () => {
    const stub = await startHealthzStub((_req, res) => {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ what_to_do: "  Retry from the trusted host.  " }));
    });
    try {
      const out = await runInProcessStatus(stub, true);
      expect(out.exitCode).toBe(1);
      expect(out.stdout).toHaveLength(1);
      const parsed: unknown = JSON.parse(out.stdout[0] ?? "");
      expect(parsed).toMatchObject({
        ok: false,
        error: "HTTP 401",
        what_to_do: "Retry from the trusted host.",
      });
      expect(out.stderr).toEqual(["what to do: Retry from the trusted host."]);
    } finally {
      await stub.close();
    }
  });

  it.each([403, 200])("treats an over-16 KiB guided /healthz body as unguided (HTTP %s)", async (status) => {
    const oversized = JSON.stringify({ ...GUIDE, padding: "x".repeat(16 * 1024) });
    const stub = await startHealthzStub((_req, res) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(oversized);
    });
    try {
      const out = await runInProcessStatus(stub, true);
      expect(out.exitCode).toBeUndefined();
      expect(out.stderr).toEqual([]);
      expect(out.stdout).toHaveLength(1);
      const parsed: unknown = JSON.parse(out.stdout[0] ?? "");
      expect(parsed).toEqual({
        state: "running",
        running: true,
        port: stub.port,
        url: stub.url,
      });
    } finally {
      await stub.close();
    }
  });

  it("accepts a guided /healthz body exactly at the 16 KiB limit", async () => {
    const prefix = '{"error":"outside_tailnet","what_to_do":"Connect.","pad":"';
    const suffix = '"}';
    const exact = prefix + "x".repeat(16 * 1024 - prefix.length - suffix.length) + suffix;
    expect(new TextEncoder().encode(exact)).toHaveLength(16 * 1024);
    const stub = await startHealthzStub((_req, res) => {
      res.writeHead(403, { "content-type": "application/json" });
      res.end(exact);
    });
    try {
      const out = await runInProcessStatus(stub, true);
      expect(out.exitCode).toBe(1);
      expect(JSON.parse(out.stdout[0] ?? "")).toMatchObject({
        ok: false,
        error: "outside_tailnet",
        what_to_do: "Connect.",
      });
      expect(out.stderr).toEqual(["what to do: Connect."]);
    } finally {
      await stub.close();
    }
  });

  it("preserves unguided 503 behavior in both human and --json modes", async () => {
    const stub = await startHealthzStub((_req, res) => {
      res.writeHead(503, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "unavailable" }));
    });
    try {
      const human = await runInProcessStatus(stub, false);
      expect(human.exitCode).toBeUndefined();
      expect(human.stderr).toEqual([]);
      expect(human.stdout.join("\n")).toContain("UNHEALTHY: healthz failed");

      const json = await runInProcessStatus(stub, true);
      expect(json.exitCode).toBeUndefined();
      expect(json.stderr).toEqual([]);
      expect(JSON.parse(json.stdout[0] ?? "")).toEqual({
        state: "running",
        running: true,
        port: stub.port,
        url: stub.url,
      });
    } finally {
      await stub.close();
    }
  });

  it("preserves healthy 200 behavior in both human and --json modes", async () => {
    const stub = await startHealthzStub((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "ok" }));
    });
    try {
      const human = await runInProcessStatus(stub, false);
      expect(human.exitCode).toBeUndefined();
      expect(human.stderr).toEqual([]);
      expect(human.stdout).toEqual([`Daemon running on port ${String(stub.port)}`]);

      const json = await runInProcessStatus(stub, true);
      expect(json.exitCode).toBeUndefined();
      expect(json.stderr).toEqual([]);
      expect(JSON.parse(json.stdout[0] ?? "")).toEqual({
        state: "running",
        running: true,
        port: stub.port,
        url: stub.url,
      });
    } finally {
      await stub.close();
    }
  });

  it("built CLI child exits 1 and surfaces the guided 403 /healthz refusal once in human and --json modes", async () => {
    const stub = await startHealthzStub((_req, res) => {
      res.writeHead(403, { "content-type": "application/json" });
      res.end(JSON.stringify(GUIDE));
    });
    try {
      const human = await runCliChild(stub, ["daemon", "status"]);
      expect(human.exit).toBe(1);
      expect(human.stdout).toBe("");
      expect(human.stderr.trim().split("\n").filter((line) => line === HINT)).toEqual([HINT]);
      expect(human.stderr).toContain("outside_tailnet");

      const json = await runCliChild(stub, ["daemon", "status", "--json"]);
      expect(json.exit).toBe(1);
      expect(JSON.parse(json.stdout)).toMatchObject({
        ok: false,
        state: "running",
        running: true,
        port: stub.port,
        url: stub.url,
        error: "outside_tailnet",
        what_to_do: GUIDE.what_to_do,
      });
      expect(json.stderr.trim().split("\n").filter((line) => line === HINT)).toEqual([HINT]);
      expect(stub.requests).toEqual(["GET /healthz", "GET /healthz"]);
    } finally {
      await stub.close();
    }
  }, 20_000);
});
