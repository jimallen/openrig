import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import { must } from "./helpers/must.js";
import { stubChildProcess } from "./helpers/stub-child-process.js";
import { asDaemonClient } from "./helpers/mock-daemon-client.js";
import http from "node:http";
import { EventEmitter } from "node:events";
import { Command } from "commander";
import { formatRemoteUpFailure, upCommand } from "../src/commands/up.js";
import { DaemonClient } from "../src/client.js";
import { LOG_FILE, STATE_FILE, type LifecycleDeps, type DaemonState } from "../src/daemon-lifecycle.js";
import type { StatusDeps } from "../src/commands/status.js";
import { HC_TESTED_VERSION } from "../src/tmux-health.js";

function mockLifecycleDeps(overrides?: Partial<LifecycleDeps>): LifecycleDeps {
  return { fetchListenerHealth: () => Promise.reject(new Error("unexpected listener health probe")),
    acquireStartLock: () => ({ recordChild: vi.fn(), release: vi.fn() }),
    spawn: vi.fn(() => stubChildProcess({ pid: 1, unref: vi.fn() })),
    fetch: vi.fn(() => Promise.resolve({ ok: true })),
    kill: vi.fn(() => true),
    readFile: vi.fn(() => null),
    writeFile: vi.fn(),
    removeFile: vi.fn(),
    exists: vi.fn(() => false),
    mkdirp: vi.fn(),
    openForAppend: vi.fn(() => 3),
    isProcessAlive: vi.fn(() => true),
    ...overrides,
  };
}

async function captureLogs(fn: () => Promise<void>): Promise<{ logs: string[]; stdout: string[]; stderr: string[]; exitCode: number | undefined }> {
  const logs: string[] = [];
  const stdout: string[] = [];
  const stderr: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  const origExitCode = process.exitCode;
  process.exitCode = undefined;
  console.log = (...args: unknown[]) => { const line = args.join(" "); logs.push(line); stdout.push(line); };
  console.error = (...args: unknown[]) => { const line = args.join(" "); logs.push(line); stderr.push(line); };
  try { await fn(); } finally { console.log = origLog; console.error = origErr; }
  const exitCode = process.exitCode;
  process.exitCode = origExitCode;
  return { logs, stdout, stderr, exitCode };
}

async function captureRefusal(fn: () => Promise<void>): Promise<{ logs: string[]; exitCode: number | undefined }> {
  const logs: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;
  const originalExitCode = process.exitCode;
  process.exitCode = undefined;
  console.log = (...args: unknown[]) => logs.push(args.join(" "));
  console.error = (...args: unknown[]) => logs.push(args.join(" "));
  try {
    await fn();
    return { logs, exitCode: process.exitCode };
  } finally {
    console.log = originalLog;
    console.error = originalError;
    process.exitCode = originalExitCode;
  }
}

function runningDeps(port: number): StatusDeps {
  return {
    lifecycleDeps: mockLifecycleDeps({
      exists: vi.fn((p: string) => p === STATE_FILE),
      readFile: vi.fn((p: string) => {
        if (p === STATE_FILE) return JSON.stringify({ pid: 123, port, db: "test.sqlite", startedAt: "2026-03-26T00:00:00Z" });
        return null;
      }),
      fetch: vi.fn(() => Promise.resolve({ ok: true })),
    }),
    clientFactory: (baseUrl) => new DaemonClient(baseUrl),
  };
}

function healthyPreflightExec(cmd: string): Promise<string> {
  if (cmd === "hc --version") return Promise.resolve(`hc ${HC_TESTED_VERSION}`);
  return Promise.resolve("");
}

describe("Up CLI", () => {
  let server: http.Server;
  let port: number;
  let refuseUp = false;
  let refusedSummaryPath: string | null = null;
  let upRequests = 0;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (chunk: string) => { body += chunk; });
      req.on("end", () => {

      if (req.method === "GET" && req.url === refusedSummaryPath) {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "outside tailnet", code: "outside_tailnet", what_to_do: "Connect to the trusted tailnet first" }));
        return;
      }
      if (refusedSummaryPath && req.method === "GET" && req.url === "/api/rigs/summary") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end("[]");
        return;
      }

      if (req.url === "/api/up" && req.method === "POST") {
        upRequests++;
        if (refuseUp) {
          res.writeHead(403, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "outside tailnet", code: "outside_tailnet", what_to_do: "Connect to the trusted tailnet first" }));
          return;
        }
        const parsed = JSON.parse(body) as { sourceRef?: string; plan?: boolean };
        if (String(parsed.sourceRef).includes("reinstall-cause")) {
          const code = (/reinstall-cause-([\w]+)\.rigbundle$/.exec(String(parsed.sourceRef)))?.[1];
          res.writeHead(code ? 400 : 500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ status: "failed", code, errors: ["Install target has different content at README.md"], warnings: ["Original files are kept at /fixture/backup"], stages: [] }));
          return;
        }
        if (parsed.plan) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ status: "planned", runId: "run-1", stages: [{ stage: "resolve_spec", status: "ok" }], errors: [], warnings: [] }));
        } else {
          res.writeHead(201, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ status: "completed", runId: "run-2", rigId: "rig-1", stages: [{ stage: "resolve_spec", status: "ok" }, { stage: "import_rig", status: "ok" }], errors: [], warnings: [], attachCommand: "tmux attach -t dev-impl@test-rig" }));
        }
      } else {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "not found" }));
      }
          });
    });
    await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
    port = (server.address() as { port: number }).port;
  });

  afterAll(() => { server.close(); });

  function makeCmd(): Command {
    const prog = new Command();
    prog.exitOverride();
    prog.addCommand(upCommand(runningDeps(port)));
    return prog;
  }

  it.each([false, true].flatMap(json => [200, 409].map(status => ({ json, status }))))("up preserves info refusal guidance and continues preflight (json=$json status=$status)", async ({ json, status }) => {
    const hint = "Connect before checking the install root.";
    const requests: Record<string, unknown>[] = [];
    const listeners = server.listeners("request");
    server.removeAllListeners("request");
    server.on("request", (req: http.IncomingMessage, res: http.ServerResponse) => {
      let body = "";
      req.on("data", (chunk: Buffer) => { body += chunk.toString(); });
      req.on("end", () => {
        res.setHeader("Content-Type", "application/json");
        if (req.url === "/api/info") { res.writeHead(403); res.end(JSON.stringify({ error: "denied", what_to_do: hint })); return; }
        if (req.url === "/api/up") {
          requests.push(JSON.parse(body) as Record<string, unknown>);
          res.writeHead(status); res.end(JSON.stringify(status === 200 ? { status: "completed", stages: [] } : { error: "preflight conflict", code: "fixture_conflict" })); return;
        }
        res.writeHead(404); res.end("{}");
      });
    });
    const logs: string[] = [], errors: string[] = [];
    const log = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => { logs.push(args.map(String).join(" ")); });
    const error = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => { errors.push(args.map(String).join(" ")); });
    const originalExit = process.exitCode; process.exitCode = undefined;
    try {
      await makeCmd().parseAsync(["node", "rig", "up", "/fixture/rig.yaml", ...(json ? ["--json"] : [])]);
      expect(requests).toHaveLength(1);
      expect(requests[0]?.["cwdOverride"]).toBeUndefined();
      expect(process.exitCode).toBe(status === 409 ? 1 : undefined);
      if (json) expect(JSON.parse(logs.join("\n"))).toMatchObject({ infoRefusal: { what_to_do: hint }, ...(status === 409 ? { code: "fixture_conflict" } : { status: "completed" }) });
      else expect(errors.join("\n")).toContain(hint);
      if (!json && status === 409) expect(errors.join("\n")).toContain("preflight conflict");
    } finally {
      log.mockRestore(); error.mockRestore(); process.exitCode = originalExit;
      server.removeAllListeners("request");
      for (const listener of listeners) server.on("request", listener as (...args: unknown[]) => void);
    }
  });

  it.each([false, true])("up prints daemon refusal guidance (remote=%s)", async (remote) => {
    refuseUp = true;
    const prog = new Command();
    prog.exitOverride();
    const deps = { ...runningDeps(port), hostRegistryLoader: () => ({ ok: true as const, registry: { hosts: [{ id: "h1", transport: "http" as const, url: `http://127.0.0.1:${String(port)}` }] } }) };
    prog.addCommand(upCommand(deps));
    try {
      const { logs, exitCode } = await captureLogs(() => prog.parseAsync(["node", "rig", "up", "/fixture/rig.yaml", ...(remote ? ["--host", "h1"] : [])]).then(() => { /* noop */ }));
      expect(logs.join("\n")).toContain("Connect to the trusted tailnet first");
      expect(exitCode).toBe(remote ? 1 : 2);
    } finally { refuseUp = false; }
  });

  it.each([false, true])("up preserves daemon guidance in JSON (remote=%s)", async remote => {
    refuseUp = true;
    const prog = new Command();
    prog.exitOverride();
    const deps = { ...runningDeps(port), hostRegistryLoader: () => ({ ok: true as const, registry: { hosts: [{ id: "h1", transport: "http" as const, url: `http://127.0.0.1:${String(port)}` }] } }) };
    prog.addCommand(upCommand(deps));
    try {
      const { stdout, stderr, exitCode } = await captureLogs(() => prog.parseAsync(["node", "rig", "up", "/fixture/rig.yaml", "--json", ...(remote ? ["--host", "h1"] : [])]).then(() => { /* noop */ }));
      expect(JSON.parse(stdout.join("\n"))).toMatchObject(remote ? { ok: false, what_to_do: "Connect to the trusted tailnet first", data: { what_to_do: "Connect to the trusted tailnet first" } } : { ok: false, what_to_do: "Connect to the trusted tailnet first" });
      expect(stderr.join("\n")).toContain("what to do: Connect to the trusted tailnet first");
      expect(exitCode).toBe(1);
    } finally { refuseUp = false; }
  });

  it.each(["/api/rigs/summary", "/api/rigs/summary?archived=only"])("up stops and prints guidance when %s is refused", async (path) => {
    refusedSummaryPath = path;
    upRequests = 0;
    try {
      const { logs, exitCode } = await captureRefusal(() => makeCmd().parseAsync(["node", "rig", "up", "my-rig"]).then(() => { /* noop */ }));
      expect(logs.join("\n")).toContain("Connect to the trusted tailnet first");
      expect(exitCode).toBe(1);
      expect(upRequests).toBe(0);
    } finally { refusedSummaryPath = null; }
  });

  it.each(["/api/rigs/summary", "/api/rigs/summary?archived=only"])("up preserves refused %s guidance in JSON", async path => {
    refusedSummaryPath = path;
    upRequests = 0;
    try {
      const { logs, exitCode } = await captureRefusal(() => makeCmd().parseAsync(["node", "rig", "up", "my-rig", "--json"]).then(() => { /* noop */ }));
      expect(JSON.parse(must(logs.find(line => line.startsWith("{")), "JSON refusal line"))).toMatchObject({ what_to_do: "Connect to the trusted tailnet first" });
      expect(exitCode).toBe(1);
      expect(upRequests).toBe(0);
    } finally { refusedSummaryPath = null; }
  });

  it("local bundle reinstall renders errors[] and file disposition instead of unknown error", async () => {
    const { logs, exitCode } = await captureLogs(() => makeCmd().parseAsync(["node", "rig", "up", "reinstall-cause.rigbundle"]).then(() => { /* noop */ }));
    expect(exitCode).toBe(2);
    expect(logs.join("\n")).toContain("different content at README.md");
    expect(logs.join("\n")).toContain("Original files are kept at /fixture/backup");
    expect(logs.join("\n")).not.toContain("unknown error");
  });

  it.each(["validation_failed", "preflight_failed", "cycle_error", "generation_unconfirmed", "target_conflict"])("round 2: %s prints file disposition once", async code => {
    const { logs, exitCode } = await captureLogs(() => makeCmd().parseAsync(["node", "rig", "up", `reinstall-cause-${code}.rigbundle`]).then(() => { /* noop */ }));
    expect(exitCode).toBe(2);
    expect(logs.join("\n").match(/Original files are kept at \/fixture\/backup/g)).toHaveLength(1);
  });

  it("renders structured remote up failures and attention hints as text", () => {
    const lines = formatRemoteUpFailure("build-host", {
      error: "HTTP 409",
      data: {
        error: {
          fact: "Seat trust approval is required.",
          consequence: "The rig was not fully started.",
          action: "Attach to the affected seat and approve the prompt.",
        },
        attentionNodes: [{ logicalId: "worker", sessionName: "worker@demo", reason: "hook trust" }],
      },
    });

    expect(lines.join("\n")).toContain("Error on host build-host: HTTP 409");
    expect(lines.join("\n")).toContain("Seat trust approval is required.");
    expect(lines.join("\n")).toContain("worker (worker@demo): hook trust");
    expect(lines.join("\n")).not.toContain("[object Object]");
  });

  it("renders message-only and partial remote error bodies without unsafe stringification", () => {
    expect(formatRemoteUpFailure("build-host", {
      error: "HTTP 500", data: { error: "daemon startup failed", code: "daemon_start_failed" },
    }).join("\n")).toContain("daemon startup failed");
    expect(formatRemoteUpFailure("build-host", {
      error: "HTTP 502", data: { error: { fact: "Remote proxy rejected the request." } },
    }).join("\n")).toContain("Error: Remote proxy rejected the request.");
    const malformed = formatRemoteUpFailure("build-host", { error: "HTTP 502", data: { error: { unknown: true } } });
    expect(malformed.join("\n")).toContain("did not return a recognized error message");
    expect(malformed.join("\n")).not.toContain("[object Object]");
  });

  it("help positions managed apps as first-class launch targets", () => {
    const logs: string[] = [];
    const cmd = must(makeCmd().commands.find((c) => c.name() === "up"), "up subcommand");
    cmd.configureOutput({ writeOut: (str) => logs.push(str), writeErr: (str) => logs.push(str) });
    cmd.outputHelp();
    const help = logs.join("");
    expect(help).toContain("Launch a rig or managed app from a spec, library entry, or bundle");
    const flat = help.replace(/\s+/g, " ");
    expect(flat).toContain("Install target for a .rigbundle (default: current directory)");
    expect(flat).toContain("relative member cwds resolve against it; --cwd still overrides launch cwd");
    expect(flat).not.toContain("does not change agent cwd");
    expect(help).toContain("--cwd <path>");
    expect(help).toContain("rig up secrets-manager");
  });

  // T7: up from .yaml -> stages + rig ID
  it("up prints stages and rig ID", async () => {
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "up", "/tmp/rig.yaml"]);
    });
    expect(logs.some((l) => l.includes("resolve_spec"))).toBe(true);
    expect(logs.some((l) => l.includes("rig-1"))).toBe(true);
    expect(logs.some((l) => l.includes("completed"))).toBe(true);
  });

  // T8: up --plan
  it("up --plan prints planned status", async () => {
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "up", "/tmp/rig.yaml", "--plan"]);
    });
    expect(logs.some((l) => l.includes("planned"))).toBe(true);
  });

  // T9: --yes sends autoApprove
  it("up --yes sends autoApprove=true", async () => {
    let lastBody: Record<string, unknown> = {};
    const origListeners = server.listeners("request");
    server.removeAllListeners("request");
    server.on("request", (req: http.IncomingMessage, res: http.ServerResponse) => {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (chunk: string) => { body += chunk; });
      req.on("end", () => {
      if (req.url === "/api/up") {
        lastBody = JSON.parse(body) as Record<string, unknown>;
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "completed", runId: "r", rigId: "g", stages: [], errors: [] }));
        return;
      }
      // OPR.0.3.2.22 Bug 3 — path-form sourceRef triggers a /api/info
      // call for install-root awareness; respond with a 404 so the CLI
      // falls through (this test does not exercise the install-internal
      // path-form gate).
      res.writeHead(404).end();
          });
    });

    await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "up", "/tmp/rig.yaml", "--yes"]);
    });

    expect(lastBody["autoApprove"]).toBe(true);

    server.removeAllListeners("request");
    for (const l of origListeners) server.on("request", l as (...args: unknown[]) => void);
  });

  // T10: --json
  it("up --json outputs parseable JSON", async () => {
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "up", "/tmp/rig.yaml", "--json"]);
    });
    const parsed = JSON.parse(logs.join("")) as { status: string };
    expect(parsed.status).toBe("completed");
  });

  // T12: Failure -> exit 2
  it("failure response returns exit 2", async () => {
    const failServer = http.createServer((_, res) => {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "failed", error: "boom", stages: [], errors: ["boom"] }));
    });
    await new Promise<void>((resolve) => { failServer.listen(0, "127.0.0.1", resolve); });
    const failPort = (failServer.address() as { port: number }).port;

    const prog = new Command();
    prog.exitOverride();
    prog.addCommand(upCommand(runningDeps(failPort)));

    const { exitCode } = await captureLogs(async () => {
      await prog.parseAsync(["node", "rig", "up", "/tmp/rig.yaml"]);
    });

    expect(exitCode).toBe(2);
    failServer.close();
  });

  it("agent_ref resolution failures include local-ref guidance", async () => {
    const failServer = http.createServer((_, res) => {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        status: "failed",
        error: "dev.impl: agent_ref resolution failed: No agent.yaml found at /tmp/agents/impl/agent.yaml",
        stages: [],
        errors: [],
      }));
    });
    await new Promise<void>((resolve) => { failServer.listen(0, "127.0.0.1", resolve); });
    const failPort = (failServer.address() as { port: number }).port;

    const prog = new Command();
    prog.exitOverride();
    prog.addCommand(upCommand(runningDeps(failPort)));

    const { logs, exitCode } = await captureLogs(async () => {
      await prog.parseAsync(["node", "rig", "up", "/tmp/rig.yaml"]);
    });

    const output = logs.join("\n");
    expect(output).toContain("agent_ref resolution failed");
    expect(output).toContain("local: agent_ref paths resolve relative to the rig spec directory");
    expect(exitCode).toBe(2);
    failServer.close();
  });

  it("prints the Compose project conflict and retry instruction without generic boot failure", async () => {
    const message = "Replacement has multiple predecessor Compose projects (rig-1: old; rig-2: other). Set services.project_name in the rig spec YAML to the project you intend to use, then re-run the same command. No services were started.";
    const prog = new Command();
    prog.exitOverride();
    prog.addCommand(upCommand({ ...runningDeps(port), clientFactory: () => asDaemonClient({
      post: () => Promise.resolve({ status: 400, data: { status: "failed", code: "compose_project_conflict", stages: [], errors: [message] } }),
    }) }));
    const { logs, exitCode } = await captureLogs(async () => {
      await prog.parseAsync(["node", "rig", "up", "/tmp/rig.yaml"]);
    });
    expect(logs.join("\n")).toContain(message);
    expect(logs.join("\n")).not.toContain("unknown error");
    expect(exitCode).toBe(2);
  });

  // T13: Relative path resolved to absolute before sending
  it("resolves relative path to absolute in POST body", async () => {
    let lastBody: Record<string, unknown> = {};
    const origListeners = server.listeners("request");
    server.removeAllListeners("request");
    server.on("request", (req: http.IncomingMessage, res: http.ServerResponse) => {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (chunk: string) => { body += chunk; });
      req.on("end", () => {
      if (req.url === "/api/up") {
        lastBody = JSON.parse(body) as Record<string, unknown>;
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "completed", runId: "r", rigId: "g", stages: [], errors: [] }));
        return;
      }
      // OPR.0.3.2.22 Bug 3 /api/info fallback (404 → CLI falls through).
      res.writeHead(404).end();
          });
    });

    await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "up", "relative/spec.yaml"]);
    });

    // sourceRef must be an absolute path, not the raw relative input
    expect(lastBody["sourceRef"]).toMatch(/^\//);
    expect((lastBody["sourceRef"] as string).endsWith("relative/spec.yaml")).toBe(true);

    server.removeAllListeners("request");
    for (const l of origListeners) server.on("request", l as (...args: unknown[]) => void);
  });

  it("up from .rigbundle defaults targetRoot to current working directory", async () => {
    let lastBody: Record<string, unknown> = {};
    const origListeners = server.listeners("request");
    server.removeAllListeners("request");
    server.on("request", (req: http.IncomingMessage, res: http.ServerResponse) => {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (chunk: string) => { body += chunk; });
      req.on("end", () => {
      if (req.url === "/api/up") {
        lastBody = JSON.parse(body) as Record<string, unknown>;
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "completed", runId: "r", rigId: "g", stages: [], errors: [] }));
      }
          });
    });

    await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "up", "/tmp/demo.rigbundle"]);
    });

    expect(lastBody["sourceRef"]).toBe("/tmp/demo.rigbundle");
    expect(lastBody["targetRoot"]).toBe(process.cwd());

    server.removeAllListeners("request");
    for (const l of origListeners) server.on("request", l as (...args: unknown[]) => void);
  });

  it("up from .rigbundle preserves explicit --target", async () => {
    let lastBody: Record<string, unknown> = {};
    const origListeners = server.listeners("request");
    server.removeAllListeners("request");
    server.on("request", (req: http.IncomingMessage, res: http.ServerResponse) => {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (chunk: string) => { body += chunk; });
      req.on("end", () => {
      if (req.url === "/api/up") {
        lastBody = JSON.parse(body) as Record<string, unknown>;
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "completed", runId: "r", rigId: "g", stages: [], errors: [] }));
      }
          });
    });

    await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "up", "/tmp/demo.rigbundle", "--target", "/tmp/custom-root"]);
    });

    expect(lastBody["targetRoot"]).toBe("/tmp/custom-root");

    server.removeAllListeners("request");
    for (const l of origListeners) server.on("request", l as (...args: unknown[]) => void);
  });

  it("up from .rigbundle resolves a relative --target against the client cwd on the local route", async () => {
    let lastBody: Record<string, unknown> = {};
    const origListeners = server.listeners("request");
    server.removeAllListeners("request");
    server.on("request", (req: http.IncomingMessage, res: http.ServerResponse) => {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (chunk: string) => { body += chunk; });
      req.on("end", () => {
      if (req.url === "/api/up") {
        lastBody = JSON.parse(body) as Record<string, unknown>;
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "completed", runId: "r", rigId: "g", stages: [], errors: [] }));
      }
          });
    });

    await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "up", "/tmp/demo.rigbundle", "--target", "rel/target-root"]);
    });

    expect(lastBody["targetRoot"]).toBe(`${process.cwd()}/rel/target-root`);

    server.removeAllListeners("request");
    for (const l of origListeners) server.on("request", l as (...args: unknown[]) => void);
  });

  it("up from .rigbundle with --cwd and no --target keeps the default target and sends --cwd only as cwdOverride", async () => {
    let lastBody: Record<string, unknown> = {};
    const origListeners = server.listeners("request");
    server.removeAllListeners("request");
    server.on("request", (req: http.IncomingMessage, res: http.ServerResponse) => {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (chunk: string) => { body += chunk; });
      req.on("end", () => {
      if (req.url === "/api/up") {
        lastBody = JSON.parse(body) as Record<string, unknown>;
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "completed", runId: "r", rigId: "g", stages: [], errors: [] }));
      }
          });
    });

    await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "up", "/tmp/demo.rigbundle", "--cwd", "rel/launch-dir"]);
    });

    expect(lastBody["targetRoot"]).toBe(process.cwd());
    expect(lastBody["cwdOverride"]).toBe(`${process.cwd()}/rel/launch-dir`);

    server.removeAllListeners("request");
    for (const l of origListeners) server.on("request", l as (...args: unknown[]) => void);
  });

  it("up from a library name defaults cwdOverride to the caller working directory", async () => {
    let lastBody: Record<string, unknown> = {};
    const origListeners = server.listeners("request");
    server.removeAllListeners("request");
    server.on("request", (req: http.IncomingMessage, res: http.ServerResponse) => {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (chunk: string) => { body += chunk; });
      req.on("end", () => {

      if ((req.url ?? "").startsWith("/api/specs/library") && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify([
          {
            id: "builtin:rig:demo",
            kind: "rig",
            name: "demo",
            version: "0.0.0",
            sourceType: "builtin",
            sourcePath: "/install/@openrig/cli/daemon/specs/rigs/launch/demo/rig.yaml",
            relativePath: "rigs/launch/demo/rig.yaml",
            updatedAt: "2026-04-10T00:00:00Z",
          },
        ]));
        return;
      }

      if (req.url === "/api/rigs/summary" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify([]));
        return;
      }

      if (req.url === "/api/up" && req.method === "POST") {
        lastBody = JSON.parse(body) as Record<string, unknown>;
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "completed", runId: "r", rigId: "g", stages: [], errors: [] }));
        return;
      }

      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "not found" }));
          });
    });

    try {
      await captureLogs(async () => {
        await makeCmd().parseAsync(["node", "rig", "up", "demo"]);
      });

      expect(lastBody["sourceRef"]).toBe("/install/@openrig/cli/daemon/specs/rigs/launch/demo/rig.yaml");
      expect(lastBody["cwdOverride"]).toBe(process.cwd());
    } finally {
      server.removeAllListeners("request");
      for (const l of origListeners) server.on("request", l as (...args: unknown[]) => void);
    }
  });

  // #226: a launch from '/' continues, and the person is told why their agents would work in '/'.
  // Only the cwd the CLI defaults warns; an explicit --cwd / is the person's choice.
  it.each([
    { args: ["demo"], warns: true },
    { args: ["demo", "--cwd", "/"], warns: false },
  ])("up $args from / sends cwdOverride / and warns only when / was defaulted", async ({ args, warns }) => {
    let lastBody: Record<string, unknown> = {};
    const origListeners = server.listeners("request");
    server.removeAllListeners("request");
    server.on("request", (req: http.IncomingMessage, res: http.ServerResponse) => {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (chunk: string) => { body += chunk; });
      req.on("end", () => {
      const reply = (status: number, data: unknown) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(data)); };
      if ((req.url ?? "").startsWith("/api/specs/library")) { reply(200, [{
        id: "builtin:rig:demo", kind: "rig", name: "demo", version: "0.0.0", sourceType: "builtin",
        sourcePath: "/install/@openrig/cli/daemon/specs/rigs/launch/demo/rig.yaml", relativePath: "rigs/launch/demo/rig.yaml", updatedAt: "2026-04-10T00:00:00Z",
      }]); return; }
      if (req.url === "/api/rigs/summary") { reply(200, []); return; }
      if (req.url === "/api/up") { lastBody = JSON.parse(body) as Record<string, unknown>; reply(201, { status: "completed", runId: "r", rigId: "g", stages: [], errors: [] }); return; }
      reply(404, { error: "not found" });
          });
    });
    const cwd = vi.spyOn(process, "cwd").mockReturnValue("/");
    try {
      const { logs, exitCode } = await captureLogs(async () => {
        await makeCmd().parseAsync(["node", "rig", "up", ...args]);
      });
      expect(lastBody["cwdOverride"]).toBe("/");
      expect(exitCode).toBeUndefined();
      expect(logs.some((l) => l.includes("warning:") && l.includes("--cwd <project dir>"))).toBe(warns);
    } finally {
      cwd.mockRestore();
      server.removeAllListeners("request");
      for (const l of origListeners) server.on("request", l as (...args: unknown[]) => void);
    }
  });

  it("up --cwd sends absolute cwdOverride", async () => {
    let lastBody: Record<string, unknown> = {};
    const origListeners = server.listeners("request");
    server.removeAllListeners("request");
    server.on("request", (req: http.IncomingMessage, res: http.ServerResponse) => {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (chunk: string) => { body += chunk; });
      req.on("end", () => {
      if (req.url === "/api/up") {
        lastBody = JSON.parse(body) as Record<string, unknown>;
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "completed", runId: "r", rigId: "g", stages: [], errors: [] }));
      }
          });
    });

    await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "up", "/tmp/rig.yaml", "--cwd", "relative/project"]);
    });

    expect(lastBody["cwdOverride"]).toMatch(/^\//);
    expect((lastBody["cwdOverride"] as string).endsWith("relative/project")).toBe(true);

    server.removeAllListeners("request");
    for (const l of origListeners) server.on("request", l as (...args: unknown[]) => void);
  });

  // OPR.0.3.2.22 Bug 3 — path-form `rig up <spec-inside-install>` without
  // --cwd should default cwdOverride to process.cwd() so the spec's
  // member-level cwd: "." does not resolve into the OpenRig install root
  // and trip getOpenRigInstallCwdError at preflight. The bare-name form
  // is already rescued at the resolveLibrarySpec branch (covered by the
  // earlier library-name test); this pins the path-form gap.
  it.each(["rigs", "..cache"])("up path-form spec inside install root (%s) defaults cwdOverride to caller cwd and prints notice", async (directory) => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const os = await import("node:os");

    const installRoot = fs.mkdtempSync(path.join(os.tmpdir(), "up-bug3-install-"));
    const specPath = path.join(installRoot, directory, "demo", "rig.yaml");
    fs.mkdirSync(path.dirname(specPath), { recursive: true });
    fs.writeFileSync(specPath, "version: '0.2'\nname: demo\npods: []\nedges: []\n");

    let lastBody: Record<string, unknown> = {};
    let infoCalls = 0;
    const origListeners = server.listeners("request");
    server.removeAllListeners("request");
    server.on("request", (req: http.IncomingMessage, res: http.ServerResponse) => {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (chunk: string) => { body += chunk; });
      req.on("end", () => {
      if (req.url === "/api/info" && req.method === "GET") {
        infoCalls += 1;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ installRoot }));
        return;
      }
      if (req.url === "/api/up" && req.method === "POST") {
        lastBody = JSON.parse(body) as Record<string, unknown>;
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "completed", runId: "r", rigId: "g", stages: [], errors: [] }));
        return;
      }
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "not found" }));
          });
    });

    try {
      const { logs } = await captureLogs(async () => {
        await makeCmd().parseAsync(["node", "rig", "up", specPath]);
      });
      expect(infoCalls, "expected /api/info to be queried for install-root awareness").toBe(1);
      expect(lastBody["cwdOverride"]).toBe(process.cwd());
      expect(logs.some((l) => l.includes("Defaulting cwd to current directory because the spec lives inside the OpenRig install"))).toBe(true);
    } finally {
      server.removeAllListeners("request");
      for (const l of origListeners) server.on("request", l as (...args: unknown[]) => void);
      fs.rmSync(installRoot, { recursive: true, force: true });
    }
  });

  it("up path-form spec OUTSIDE install root leaves cwdOverride undefined", async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const os = await import("node:os");

    const installRoot = fs.mkdtempSync(path.join(os.tmpdir(), "up-bug3-install-"));
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "up-bug3-project-"));
    const specPath = path.join(projectRoot, "rig.yaml");
    fs.writeFileSync(specPath, "version: '0.2'\nname: outside-rig\npods: []\nedges: []\n");

    let lastBody: Record<string, unknown> = {};
    const origListeners = server.listeners("request");
    server.removeAllListeners("request");
    server.on("request", (req: http.IncomingMessage, res: http.ServerResponse) => {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (chunk: string) => { body += chunk; });
      req.on("end", () => {
      if (req.url === "/api/info" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ installRoot }));
        return;
      }
      if (req.url === "/api/up" && req.method === "POST") {
        lastBody = JSON.parse(body) as Record<string, unknown>;
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "completed", runId: "r", rigId: "g", stages: [], errors: [] }));
        return;
      }
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "not found" }));
          });
    });

    try {
      const { logs } = await captureLogs(async () => {
        await makeCmd().parseAsync(["node", "rig", "up", specPath]);
      });
      expect(lastBody["cwdOverride"]).toBeUndefined();
      expect(logs.some((l) => l.includes("Defaulting cwd to current directory because the spec lives inside the OpenRig install"))).toBe(false);
    } finally {
      server.removeAllListeners("request");
      for (const l of origListeners) server.on("request", l as (...args: unknown[]) => void);
      fs.rmSync(installRoot, { recursive: true, force: true });
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  it("up apply uses a long-running daemon timeout budget", async () => {
    let timeoutMs: number | undefined;
    const post = vi.fn((_path: string, _body: unknown, options?: { timeoutMs?: number }) => {
      timeoutMs = options?.timeoutMs;
      return Promise.resolve({
        status: 201,
        data: { status: "completed", runId: "r", rigId: "g", stages: [], errors: [], warnings: [] },
      });
    });

    const deps: StatusDeps = {
      lifecycleDeps: runningDeps(port).lifecycleDeps,
      clientFactory: () => asDaemonClient({ post }),
    };

    const prog = new Command();
    prog.exitOverride();
    prog.addCommand(upCommand({ ...deps, preflightExec: healthyPreflightExec }));

    await captureLogs(async () => {
      await prog.parseAsync(["node", "rig", "up", "/tmp/rig.yaml"]);
    });

    expect(timeoutMs).toBe(120_000);
  });

  // NS-T14: fresh boot handoff includes dashboard URL + attach command
  it("fresh boot success shows dashboard URL and attach command", async () => {
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "up", "/tmp/test.yaml"]);
    });
    const output = logs.join("\n");
    expect(output).toContain("Dashboard: rig ui open");
    expect(output).toContain("Attach:");
    expect(output).toContain("tmux attach -t dev-impl@test-rig");
  });

  it("restored rig output prints degraded rig result and exits nonzero", async () => {
    const origListeners = server.listeners("request");
    server.removeAllListeners("request");
    server.on("request", (req: http.IncomingMessage, res: http.ServerResponse) => {
      if (req.url === "/api/rigs/summary" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify([{ id: "rig-1", name: "restore-me", nodeCount: 1 }]));
        return;
      }
      if (req.url === "/api/up" && req.method === "POST") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          status: "restored",
          rigId: "rig-1",
          rigName: "restore-me",
          rigResult: "partially_restored",
          nodes: [{ logicalId: "worker", status: "fresh" }],
          warnings: [],
        }));
        return;
      }
      res.writeHead(404).end();
    });

    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "up", "restore-me"]);
    });

    server.removeAllListeners("request");
    for (const l of origListeners) server.on("request", l as (...args: unknown[]) => void);

    const output = logs.join("\n");
    expect(output).toContain("Result: partially_restored");
    expect(output).toContain("worker: fresh");
    expect(exitCode).toBe(1);
  });

  it("restored rig validation block prints not_attempted blockers and exits nonzero", async () => {
    const origListeners = server.listeners("request");
    server.removeAllListeners("request");
    server.on("request", (req: http.IncomingMessage, res: http.ServerResponse) => {
      if (req.url === "/api/rigs/summary" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify([{ id: "rig-1", name: "restore-me", nodeCount: 1 }]));
        return;
      }
      if (req.url === "/api/up" && req.method === "POST") {
        res.writeHead(409, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          status: "not_attempted",
          rigId: "rig-1",
          rigName: "restore-me",
          error: "Restore pre-validation failed; no restore mutation was attempted.",
          code: "pre_restore_validation_failed",
          snapshotId: "snap-1",
          preRestoreSnapshotId: null,
          rigResult: "not_attempted",
          nodes: [],
          warnings: [],
          blockers: [{
            code: "required_startup_file_missing",
            severity: "critical",
            logicalId: "worker",
            path: "/workspace/app/STARTUP.md",
            message: "Required startup file is missing for worker: /workspace/app/STARTUP.md",
            remediation: "Restore the missing startup file or capture a new snapshot before retrying restore.",
          }],
        }));
        return;
      }
      res.writeHead(404).end();
    });

    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "up", "restore-me"]);
    });

    server.removeAllListeners("request");
    for (const l of origListeners) server.on("request", l as (...args: unknown[]) => void);

    const output = logs.join("\n");
    expect(output).toContain("Result: not_attempted");
    expect(output).toContain("Required startup file is missing");
    expect(output).toContain("/workspace/app/STARTUP.md");
    expect(output).toContain("Restore the missing startup file");
    expect(exitCode).toBe(1);
  });

  // PNS-T06: fresh boot warnings (e.g. transcript attach failures) surface to stderr
  it("fresh boot success prints warnings when present", async () => {
    const origListeners = server.listeners("request");
    server.removeAllListeners("request");
    server.on("request", (req: http.IncomingMessage, res: http.ServerResponse) => {
      req.resume();
      req.on("end", () => {
        if (req.url === "/api/up" && req.method === "POST") {
          res.writeHead(201, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            status: "completed", runId: "run-3", rigId: "rig-2",
            stages: [{ stage: "import_rig", status: "ok" }],
            errors: [],
            warnings: ["Transcript capture failed for dev-impl@test-rig: pipe-pane failed", "Startup submission unverified in dev-impl@test-rig: capture unavailable"],
          }));
        } else {
          res.writeHead(404).end();
        }
      });
    });

    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "up", "/tmp/test.yaml"]);
    });
    const output = logs.join("\n");
    expect(output).toContain("warning: Transcript capture failed");
    expect(output).toContain("Startup submission unverified in dev-impl@test-rig");

    server.removeAllListeners("request");
    for (const l of origListeners) server.on("request", l as (...args: unknown[]) => void);
  });

  // PNS-T03: rig up aborts on preflight failure (daemon not running, port in use)
  it("up aborts with preflight error when daemon not running and port in use", async () => {
    // Start a TCP server on a port to trigger port-in-use
    const net = await import("node:net");
    const blockingServer = net.createServer();
    await new Promise<void>((resolve) => blockingServer.listen(0, "127.0.0.1", resolve));
    const blockedPort = (blockingServer.address() as { port: number }).port;

    // Create deps where daemon is NOT running (triggers auto-start → preflight)
    const stoppedDeps: StatusDeps = {
      lifecycleDeps: {
        ...mockLifecycleDeps(),
        exists: vi.fn(() => false), // No daemon.json → stopped
        readFile: vi.fn(() => null),
        fetch: vi.fn(() => { return Promise.reject(new Error("refused")); }),
      },
      clientFactory: (baseUrl) => new DaemonClient(baseUrl),
    };

    // Set OPENRIG_PORT to the blocked port so preflight detects collision
    const savedPort = process.env["OPENRIG_PORT"];
    process.env["OPENRIG_PORT"] = String(blockedPort);

    const prog = new Command();
    prog.exitOverride();
    prog.addCommand(upCommand(stoppedDeps));

    const { logs, exitCode } = await captureLogs(async () => {
      try {
        await prog.parseAsync(["node", "rig", "up", "/tmp/test.yaml"]);
      } catch { /* commander may throw on exitOverride */ }
    });
    blockingServer.close();
    if (savedPort !== undefined) process.env["OPENRIG_PORT"] = savedPort;
    else delete process.env["OPENRIG_PORT"];

    const output = logs.join("\n");
    expect(output).toContain("port");
    expect(exitCode).toBe(1);
  });

  it("auto-start uses resolved daemon port instead of default 7433", async () => {
    const savedPort = process.env["OPENRIG_PORT"];
    process.env["OPENRIG_PORT"] = "7461";

    let daemonState: DaemonState | null = null;
    let daemonStarted = false;
    let spawnedPort: string | undefined;
    let clientBaseUrl: string | undefined;

    const deps: StatusDeps = {
      lifecycleDeps: {
        ...mockLifecycleDeps(),
        exists: vi.fn((p: string) => p === STATE_FILE ? daemonState !== null : false),
        readFile: vi.fn((p: string) => p === STATE_FILE && daemonState ? JSON.stringify(daemonState) : null),
        writeFile: vi.fn((p: string, content: string) => {
          if (p === STATE_FILE) daemonState = JSON.parse(content) as DaemonState;
        }),
        openForAppend: vi.fn(() => 3),
        mkdirp: vi.fn(),
        spawn: vi.fn((_cmd: string, _args: string[], opts: { env?: Record<string, string | undefined> }) => {
          daemonStarted = true;
          spawnedPort = opts.env?.["OPENRIG_PORT"];
          return stubChildProcess(Object.assign(new EventEmitter(), { pid: 321, exitCode: null, signalCode: null, unref: vi.fn() }));
        }),
        fetch: vi.fn((url: string) => {
          if (!daemonStarted) return Promise.reject(new Error(`refused:${url}`));
          return Promise.resolve({ ok: url === "http://127.0.0.1:7461/healthz", json: () => Promise.resolve({ pid: 321, bind: { mode: "explicit", hosts: ["127.0.0.1"], tailscaleDetected: false } }) });
        }),
      },
      clientFactory: (baseUrl) => {
        clientBaseUrl = baseUrl;
        return asDaemonClient({
          post: vi.fn(() => Promise.resolve({
            status: 201,
            data: { status: "completed", rigId: "rig-1", stages: [], errors: [], warnings: [] },
          })),
        });
      },
    };

    const prog = new Command();
    prog.exitOverride();
    prog.addCommand(upCommand({ ...deps, preflightExec: healthyPreflightExec }));

    const { exitCode } = await captureLogs(async () => {
      await prog.parseAsync(["node", "rig", "up", "/tmp/test.yaml"]);
    });

    if (savedPort !== undefined) process.env["OPENRIG_PORT"] = savedPort;
    else delete process.env["OPENRIG_PORT"];

    expect(exitCode).toBeUndefined();
    expect(spawnedPort).toBe("7461");
    expect(clientBaseUrl).toBe("http://127.0.0.1:7461");
  });

  // bug-fix slice auth-bearer-tailscale-trust forward-fix #2: `rig up`
  // auto-start path was the second product launch path materializing
  // the default daemon.host into OPENRIG_HOST. S20 re-grounded the env half:
  // source=default → omit (daemon multi-binds); source=env is the overloaded
  // ROUTING channel and NEVER creates bind intent (r2 NOT-CLEAR at 95150982d:
  // this very suite carried a positive pin REQUIRING the incident behavior).
  describe("auth-bearer-tailscale-trust: up auto-start respects daemon.host source", () => {
    function makeAutoStartDeps(captureSpawn: (env: Record<string, string>) => void): StatusDeps {
      let daemonState: DaemonState | null = null;
      let daemonStarted = false;
      return {
        lifecycleDeps: {
          ...mockLifecycleDeps(),
          exists: vi.fn((p: string) => p === STATE_FILE ? daemonState !== null : false),
          readFile: vi.fn((p: string) => p === STATE_FILE && daemonState ? JSON.stringify(daemonState) : null),
          writeFile: vi.fn((p: string, content: string) => {
            if (p === STATE_FILE) daemonState = JSON.parse(content) as DaemonState;
          }),
          openForAppend: vi.fn(() => 3),
          mkdirp: vi.fn(),
          spawn: vi.fn((_cmd: string, _args: string[], opts: { env?: Record<string, string> }) => {
            daemonStarted = true;
            captureSpawn(opts.env ?? {});
            return stubChildProcess(Object.assign(new EventEmitter(), { pid: 999, exitCode: null, signalCode: null, unref: vi.fn() }));
          }),
          fetch: vi.fn((url: string) => {
            if (!daemonStarted) return Promise.reject(new Error(`refused:${url}`));
            return Promise.resolve({ ok: url.includes("/healthz"), json: () => Promise.resolve({ pid: 999, bind: { mode: "explicit", hosts: ["127.0.0.1"], tailscaleDetected: false } }) });
          }),
        },
        clientFactory: () => asDaemonClient({
          post: vi.fn(() => Promise.resolve({
            status: 201,
            data: { status: "completed", rigId: "rig-1", stages: [], errors: [], warnings: [] },
          })),
        }),
      };
    }

    it("default (no env, no config) does NOT export OPENRIG_HOST so daemon multi-binds", async () => {
      const savedHost = process.env["OPENRIG_HOST"];
      const savedPort = process.env["OPENRIG_PORT"];
      delete process.env["OPENRIG_HOST"];
      process.env["OPENRIG_PORT"] = "7471";

      let spawnedEnv: Record<string, string> = {};
      const deps = makeAutoStartDeps((env) => { spawnedEnv = env; });

      const prog = new Command();
      prog.exitOverride();
      prog.addCommand(upCommand({ ...deps, preflightExec: healthyPreflightExec }));

      await captureLogs(async () => {
        await prog.parseAsync(["node", "rig", "up", "/tmp/test.yaml"]);
      });

      if (savedHost === undefined) delete process.env["OPENRIG_HOST"];
      else process.env["OPENRIG_HOST"] = savedHost;
      if (savedPort === undefined) delete process.env["OPENRIG_PORT"];
      else process.env["OPENRIG_PORT"] = savedPort;

      expect(spawnedEnv["OPENRIG_HOST"]).toBeUndefined();
      expect(spawnedEnv["OPENRIG_PORT"]).toBe("7471");
    });

    it("S20: env-sourced OPENRIG_HOST creates NO bind intent through up auto-start (routing never crosses)", async () => {
      const savedHost = process.env["OPENRIG_HOST"];
      const savedPort = process.env["OPENRIG_PORT"];
      // Use a distinct value so the discriminator can't pass vacuously:
      // 100.64.55.66 is a tailscale CGNAT address — operator-explicit
      // bind would normally be honored as-is.
      process.env["OPENRIG_HOST"] = "100.64.55.66";
      process.env["OPENRIG_PORT"] = "7472";

      let spawnedEnv: Record<string, string> = {};
      const deps = makeAutoStartDeps((env) => { spawnedEnv = env; });

      const prog = new Command();
      prog.exitOverride();
      prog.addCommand(upCommand({ ...deps, preflightExec: healthyPreflightExec }));

      await captureLogs(async () => {
        await prog.parseAsync(["node", "rig", "up", "/tmp/test.yaml"]);
      });

      if (savedHost === undefined) delete process.env["OPENRIG_HOST"];
      else process.env["OPENRIG_HOST"] = savedHost;
      if (savedPort === undefined) delete process.env["OPENRIG_PORT"];
      else process.env["OPENRIG_PORT"] = savedPort;

      // S20 (r2 blocker repair): env-sourced OPENRIG_HOST is ROUTING state — the
      // auto-start must create NO bind intent from it and the routing var must not
      // cross into the daemon env (the incident: injected 127.0.0.1 took single-bind
      // and dropped the Tailscale listener).
      expect(spawnedEnv["OPENRIG_BIND_HOST"]).toBeUndefined();
      expect(spawnedEnv["OPENRIG_HOST"]).toBeUndefined();
      expect(spawnedEnv["OPENRIG_PORT"]).toBe("7472");
    });
  });

  // The child stays up and never answers /healthz, so startDaemon spends all of its polls, then reports what the
  // daemon log says. An injected monotonic clock advances with each sleep so this exercises the production deadline quickly.
  it("up surfaces the real daemon auto-start failure instead of a generic hint", async () => {
    const savedPort = process.env["OPENRIG_PORT"];
    process.env["OPENRIG_PORT"] = "7463";
    const child = Object.assign(new EventEmitter(), { pid: 4242, exitCode: null as number | null, signalCode: null as NodeJS.Signals | null, unref: vi.fn() });
    let now = 0;
    const sleep = vi.fn((ms: number) => { now += ms; return Promise.resolve(); });
    const deps: StatusDeps = {
      lifecycleDeps: {
        ...mockLifecycleDeps(),
        spawn: vi.fn(() => stubChildProcess(child)),
        kill: vi.fn((pid: number, signal: string) => {
          if (pid !== child.pid) return false;
          child.signalCode = signal as NodeJS.Signals;
          child.emit("exit", null, signal);
          return true;
        }),
        exists: vi.fn(() => false),
        readFile: vi.fn((p: string) => {
          if (p === LOG_FILE) {
            return [
              "Error: The module '/tmp/better_sqlite3.node'",
              "was compiled against a different Node.js version using",
              "NODE_MODULE_VERSION 127. This version of Node.js requires",
              "NODE_MODULE_VERSION 141.",
              "code: 'ERR_DLOPEN_FAILED'",
            ].join("\n");
          }
          return null;
        }),
        fetch: vi.fn(() => { return Promise.reject(new Error("refused")); }),
        sleep,
        startupNow: () => now,
      },
      clientFactory: (baseUrl) => new DaemonClient(baseUrl),
    };

    const prog = new Command();
    prog.exitOverride();
    prog.addCommand(upCommand({ ...deps, preflightExec: healthyPreflightExec }));

    const { logs, exitCode } = await captureLogs(async () => {
      await prog.parseAsync(["node", "rig", "up", "/tmp/test.yaml"]);
    });
    if (savedPort !== undefined) process.env["OPENRIG_PORT"] = savedPort;
    else delete process.env["OPENRIG_PORT"];

    const output = logs.join("\n");
    expect(output).toContain("better-sqlite3");
    expect(output).toContain("Node");
    expect(output).not.toContain("Failed to auto-start daemon. Start manually with: rig daemon start");
    expect(exitCode).toBe(2);
    // Every poll pauses for 250 ms until the 180-second ceiling, then the child is stopped.
    expect(sleep.mock.calls.filter(([ms]) => ms === 250)).toHaveLength(720);
    expect(deps.lifecycleDeps.kill).toHaveBeenCalledWith(4242, "SIGTERM");
  }, 15000);

  it("up with library name matching existing rig shows ambiguity error", async () => {
    // Mock server that has both a library spec and an existing rig named "my-rig"
    let startupRequests = 0;
    const origListeners = server.listeners("request");
    server.removeAllListeners("request");
    server.on("request", (req: http.IncomingMessage, res: http.ServerResponse) => {
      const url = decodeURIComponent(req.url ?? "");
      if (url === "/api/up") startupRequests++;
      if (url.startsWith("/api/specs/library")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify([{ id: "lib1", name: "alpha", sourcePath: "/specs/alpha.yaml" }]));
      } else if (url === "/api/rigs/summary") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify([{ id: "r1", name: "alpha", nodeCount: 1 }]));
      } else {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({}));
      }
    });

    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "up", "alpha"]);
    });

    server.removeAllListeners("request");
    for (const l of origListeners) server.on("request", l as (...args: unknown[]) => void);

    expect(logs.join("\n")).toContain("ambiguous");
    expect(logs.join("\n")).toContain("existing rig restore target");
    expect(logs.join("\n")).toContain("/specs/alpha.yaml");
    expect(logs.join("\n")).toContain("rig up alpha --existing");
    expect(logs.join("\n")).not.toContain("rename or remove");
    expect(startupRequests).toBe(0);
    expect(exitCode).toBe(1);
  });

  it.each([
    ["fresh alias", [], [], false, 0, "first-project"],
    ["existing starter", [{ id: "new-rig", name: "starter" }], [], false, 1, "first-project"],
    ["existing old name", [{ id: "old-rig", name: "first-project" }], [], false, 1, "first-project"],
    ["archived starter", [], [{ id: "archived-new", name: "starter" }], false, 1, "first-project"],
    ["archived old name", [], [{ id: "archived-old", name: "first-project" }], false, 1, "first-project"],
    ["explicit old restore", [{ id: "old-rig", name: "first-project" }], [], true, 0, "first-project"],
    ["explicit library ID", [{ id: "new-rig", name: "starter" }], [], false, 0, "starter-spec"],
  ] as const)("first-project routing: %s", async (_label, active, archived, existing, exit, input) => {
    const originalListeners = server.listeners("request").slice();
    server.removeAllListeners("request");
    const posts: Record<string, unknown>[] = [];
    const requests: string[] = [];
    server.on("request", (req, res) => {
      requests.push(req.url ?? "");
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (chunk: string) => { body += chunk; });
      req.on("end", () => {
      res.writeHead(200, { "Content-Type": "application/json" });
      if (req.url === "/api/rigs/summary") res.end(JSON.stringify(active));
      else if (req.url === "/api/rigs/summary?archived=only") res.end(JSON.stringify(archived));
      else if (req.url?.startsWith("/api/specs/library")) res.end(JSON.stringify([{
        id: "starter-spec", name: "starter", kind: "rig", sourceType: "builtin", sourcePath: "/builtin/starter/rig.yaml",
      }]));
      else if (req.url === "/api/up") {
        posts.push(JSON.parse(body) as Record<string, unknown>);
        res.end(JSON.stringify({ status: "planned", runId: "alias-plan", stages: [], errors: [], warnings: [] }));
      } else res.end("{}");
          });
    });
    try {
      const result = await captureLogs(async () => {
        await makeCmd().parseAsync(["node", "rig", "up", input, "--plan", "--json", ...(existing ? ["--existing"] : [])]);
      });
      expect(result.exitCode ?? 0).toBe(exit);
      if (exit) {
        expect(posts).toHaveLength(0);
        if (archived.length) expect(result.logs.join("\n")).toContain(`rig unarchive ${archived[0].id}`);
        else expect(result.logs.join("\n")).toContain(`rig up ${must(active[0], "active rig").name} --existing`);
      } else {
        expect(posts).toHaveLength(1);
        const firstPost = must(posts[0], "first /api/up post");
        expect(firstPost["sourceRef"]).toBe(existing ? "first-project" : "/builtin/starter/rig.yaml");
        if (existing) expect(requests.some((url) => url.startsWith("/api/specs/library"))).toBe(false);
        else expect(firstPost["cwdOverride"]).toBe(process.cwd());
        expect(result.logs.filter((line) => line.startsWith("{")).map((line) => JSON.parse(line) as unknown)).toHaveLength(1);
      }
    } finally {
      server.removeAllListeners("request");
      for (const listener of originalListeners) server.on("request", listener as (req: http.IncomingMessage, res: http.ServerResponse) => void);
    }
  });

  it("preserves a refusal while checking the resolved first-project alias", async () => {
    const originalListeners = server.listeners("request").slice();
    server.removeAllListeners("request");
    let archivedReads = 0;
    let posts = 0;
    server.on("request", (req, res) => {
      res.setHeader("Content-Type", "application/json");
      if (req.url === "/api/rigs/summary") res.end("[]");
      else if (req.url === "/api/rigs/summary?archived=only") {
        archivedReads++;
        if (archivedReads === 2) {
          res.writeHead(403);
          res.end(JSON.stringify({ error: "outside tailnet", code: "outside_tailnet", what_to_do: "Connect to the trusted tailnet first" }));
        } else res.end("[]");
      } else if (req.url?.startsWith("/api/specs/library")) {
        res.end(JSON.stringify([{ id: "starter-spec", name: "starter", kind: "rig", sourceType: "builtin", sourcePath: "/builtin/starter/rig.yaml" }]));
      } else {
        if (req.url === "/api/up") posts++;
        res.end("{}");
      }
    });
    try {
      const { logs, exitCode } = await captureRefusal(() => makeCmd().parseAsync(["node", "rig", "up", "first-project", "--json"]).then(() => { /* noop */ }));
      expect(archivedReads).toBe(2);
      expect(JSON.parse(must(logs.find(line => line.startsWith("{")), "JSON refusal line"))).toMatchObject({ what_to_do: "Connect to the trusted tailnet first" });
      expect(posts).toBe(0);
      expect(exitCode).toBe(1);
    } finally {
      server.removeAllListeners("request");
      for (const listener of originalListeners) server.on("request", listener as (req: http.IncomingMessage, res: http.ServerResponse) => void);
    }
  });

  it("up resolves a same-name rig and workflow to the rig library entry", async () => {
    const origListeners = server.listeners("request");
    let lastBody: Record<string, unknown> = {};
    server.removeAllListeners("request");
    server.on("request", (req: http.IncomingMessage, res: http.ServerResponse) => {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (chunk: string) => { body += chunk; });
      req.on("end", () => {
      const url = decodeURIComponent(req.url ?? "");
      if (url === "/api/specs/library?kind=rig") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify([{ id: "rig1", kind: "rig", name: "conveyor", sourceType: "builtin", sourcePath: "/specs/rigs/conveyor/rig.yaml" }]));
      } else if (url === "/api/rigs/summary") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify([]));
      } else if (url === "/api/up" && req.method === "POST") {
        lastBody = JSON.parse(body) as Record<string, unknown>;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "planned", runId: "r", stages: [], errors: [] }));
      } else {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: `unexpected request: ${req.method ?? ""} ${url}` }));
      }
          });
    });

    const { exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "up", "conveyor", "--plan"]);
    });

    server.removeAllListeners("request");
    for (const l of origListeners) server.on("request", l as (...args: unknown[]) => void);

    expect(lastBody["sourceRef"]).toBe("/specs/rigs/conveyor/rig.yaml");
    expect(lastBody["cwdOverride"]).toBe(process.cwd());
    expect(exitCode).toBeUndefined();
  });

  // OF-32: a library spec reached through a link launches by its real path and sends the link path too, so the
  // rig records the spelling whose target can later move to a new release.
  it.each([
    [{ linkPath: "/home/u/.openrig/specs/team/rig.yaml" }, "/home/u/.openrig/specs/team/rig.yaml"],
    [{}, undefined],
  ] as const)("up <library name> with entry %j sends specSourceRef %s", async (extra, expected) => {
    const origListeners = server.listeners("request");
    let lastBody: Record<string, unknown> = {};
    server.removeAllListeners("request");
    server.on("request", (req: http.IncomingMessage, res: http.ServerResponse) => {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (chunk: string) => { body += chunk; });
      req.on("end", () => {
      const url = decodeURIComponent(req.url ?? "");
      if (url === "/api/specs/library?kind=rig") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify([{ id: "rig-team", kind: "rig", name: "team", sourceType: "user_file", sourcePath: "/rel/26408ed/rigs/team/rig.yaml", ...extra }]));
      } else if (url === "/api/rigs/summary") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify([]));
      } else if (url === "/api/up" && req.method === "POST") {
        lastBody = JSON.parse(body) as Record<string, unknown>;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "planned", runId: "r", stages: [], errors: [] }));
      } else {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: `unexpected request: ${req.method ?? ""} ${url}` }));
      }
          });
    });

    const { exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "up", "team", "--plan"]);
    });

    server.removeAllListeners("request");
    for (const l of origListeners) server.on("request", l as (...args: unknown[]) => void);

    expect(lastBody["sourceRef"]).toBe("/rel/26408ed/rigs/team/rig.yaml");
    expect(lastBody["specSourceRef"]).toBe(expected);
    expect(exitCode).toBeUndefined();
  });

  it.each([false, true])("up --existing bypasses library-name ambiguity with plan=%s", async (plan) => {
    const origListeners = server.listeners("request");
    let lastBody: Record<string, unknown> = {};
    server.removeAllListeners("request");
    server.on("request", (req: http.IncomingMessage, res: http.ServerResponse) => {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (chunk: string) => { body += chunk; });
      req.on("end", () => {
      if (req.url === "/api/rigs/summary" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify([{ id: "r1", name: "alpha", nodeCount: 1, lifecycleState: "recoverable" }]));
      } else if (req.url === "/api/up" && req.method === "POST") {
        lastBody = JSON.parse(body) as Record<string, unknown>;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "restored", rigId: "r1", rigName: "alpha", rigResult: "restored", nodes: [], warnings: [] }));
      } else {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: `unexpected request: ${req.method ?? ""} ${req.url ?? ""}` }));
      }
          });
    });

    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "up", "alpha", "--existing", ...(plan ? ["--plan"] : [])]);
    });

    server.removeAllListeners("request");
    for (const l of origListeners) server.on("request", l as (...args: unknown[]) => void);

    expect(lastBody["sourceRef"]).toBe("alpha");
    expect(lastBody["plan"]).toBe(plan);
    expect(logs.join("\n")).toContain('Recovering rig "alpha" from latest snapshot or current DB state');
    expect(exitCode).toBeUndefined();
  });

  // L2 wording divergence: rig name in recoverable state -> "Recovering ..."; stopped -> "Turning on ..."
  it("up <rig-name> prints 'Recovering ... from latest snapshot' when lifecycleState=recoverable", async () => {
    const origListeners = server.listeners("request");
    server.removeAllListeners("request");
    server.on("request", (req: http.IncomingMessage, res: http.ServerResponse) => {
      req.resume();
      req.on("end", () => {
      if (req.url === "/api/specs/library" && req.method === "GET") {
        // No library match — falls through to existing-rig path
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify([]));
      } else if (req.url === "/api/rigs/summary" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify([{ id: "r-rec", name: "stale-velocity", nodeCount: 4, lifecycleState: "recoverable" }]));
      } else if (req.url === "/api/up" && req.method === "POST") {
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "restored", rigId: "r-rec", rigName: "stale-velocity", rigResult: "restored", nodes: [], warnings: [] }));
      } else {
        res.writeHead(404);
        res.end();
      }
          });
    });

    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "up", "stale-velocity"]);
    });

    server.removeAllListeners("request");
    for (const l of origListeners) server.on("request", l as (...args: unknown[]) => void);

    const output = logs.join("\n");
    expect(output).toContain('Recovering rig "stale-velocity" from latest snapshot or current DB state');
    expect(output).not.toContain('Turning on rig "stale-velocity"');
    expect(exitCode).toBeUndefined(); // 0
  });

  it("up <rig-name> prints 'Turning on ...' when lifecycleState=stopped (no usable snapshot)", async () => {
    const origListeners = server.listeners("request");
    server.removeAllListeners("request");
    server.on("request", (req: http.IncomingMessage, res: http.ServerResponse) => {
      req.resume();
      req.on("end", () => {
      if (req.url === "/api/specs/library" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify([]));
      } else if (req.url === "/api/rigs/summary" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify([{ id: "r-stop", name: "fresh-rig", nodeCount: 1, lifecycleState: "stopped" }]));
      } else if (req.url === "/api/up" && req.method === "POST") {
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "completed", rigId: "r-stop", stages: [], errors: [], warnings: [] }));
      } else {
        res.writeHead(404);
        res.end();
      }
          });
    });

    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "up", "fresh-rig"]);
    });

    server.removeAllListeners("request");
    for (const l of origListeners) server.on("request", l as (...args: unknown[]) => void);

    const output = logs.join("\n");
    expect(output).toContain('Turning on rig "fresh-rig"');
    expect(output).not.toContain('Recovering rig "fresh-rig"');
    expect(exitCode).toBeUndefined();
  });

  it("up <rig-name> prints no recovery wording when lifecycleState=running (already up)", async () => {
    const origListeners = server.listeners("request");
    server.removeAllListeners("request");
    server.on("request", (req: http.IncomingMessage, res: http.ServerResponse) => {
      req.resume();
      req.on("end", () => {
      if (req.url === "/api/specs/library" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify([]));
      } else if (req.url === "/api/rigs/summary" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify([{ id: "r-run", name: "live-rig", nodeCount: 1, lifecycleState: "running" }]));
      } else if (req.url === "/api/up" && req.method === "POST") {
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "completed", rigId: "r-run", stages: [], errors: [], warnings: [] }));
      } else {
        res.writeHead(404);
        res.end();
      }
          });
    });

    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "up", "live-rig"]);
    });

    server.removeAllListeners("request");
    for (const l of origListeners) server.on("request", l as (...args: unknown[]) => void);

    const output = logs.join("\n");
    expect(output).not.toContain("Recovering rig");
    expect(output).not.toContain("Turning on rig");
    expect(exitCode).toBeUndefined();
  });

  it("up --json suppresses the wording prefix even for recoverable rigs (machine output stays clean)", async () => {
    const origListeners = server.listeners("request");
    server.removeAllListeners("request");
    server.on("request", (req: http.IncomingMessage, res: http.ServerResponse) => {
      req.resume();
      req.on("end", () => {
      if (req.url === "/api/specs/library" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify([]));
      } else if (req.url === "/api/rigs/summary" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify([{ id: "r-rec", name: "json-rig", nodeCount: 1, lifecycleState: "recoverable" }]));
      } else if (req.url === "/api/up" && req.method === "POST") {
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "restored", rigId: "r-rec", rigName: "json-rig", rigResult: "restored", nodes: [], warnings: [] }));
      } else {
        res.writeHead(404);
        res.end();
      }
          });
    });

    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "up", "json-rig", "--json"]);
    });

    server.removeAllListeners("request");
    for (const l of origListeners) server.on("request", l as (...args: unknown[]) => void);

    // The body must be valid JSON (no preceding "Recovering ..." text).
    const joined = logs.join("");
    expect(() => { JSON.parse(joined); }).not.toThrow();
  });

  // OPR.0.3.3.19 AC-7: a name matching ONLY an archived rig is refused with an
  // honest error pointing at `rig unarchive` - never a silent restore.
  it("up <archived-name> refuses with an honest unarchive error and never posts /api/up", async () => {
    const origListeners = server.listeners("request");
    let upHit = false;
    server.removeAllListeners("request");
    server.on("request", (req: http.IncomingMessage, res: http.ServerResponse) => {
      req.resume();
      req.on("end", () => {
      if (req.url === "/api/rigs/summary" && req.method === "GET") {
        // No ACTIVE rig of this name (default summary excludes archived).
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify([]));
      } else if (req.url === "/api/rigs/summary?archived=only" && req.method === "GET") {
        // The name matches an archived rig.
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify([{ id: "r-arc", name: "tidy-me", nodeCount: 2 }]));
      } else if (req.url === "/api/up" && req.method === "POST") {
        upHit = true;
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "completed", rigId: "r-arc", stages: [], errors: [], warnings: [] }));
      } else {
        res.writeHead(404);
        res.end();
      }
          });
    });

    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "up", "tidy-me"]);
    });

    server.removeAllListeners("request");
    for (const l of origListeners) server.on("request", l as (...args: unknown[]) => void);

    const output = logs.join("\n");
    expect(output).toContain('Rig "tidy-me" is archived');
    // Remediation must name the rig ID (rig unarchive resolves by id, not name).
    expect(output).toContain("rig unarchive r-arc");
    expect(output).not.toContain("rig unarchive tidy-me");
    expect(upHit).toBe(false); // no silent restore
    expect(exitCode).toBe(1);
  });

  // OPR.0.3.3.19 AC-7 (json): same refusal, machine-readable.
  it("up <archived-name> --json emits a rig_archived error object and exits 1", async () => {
    const origListeners = server.listeners("request");
    let upHit = false;
    server.removeAllListeners("request");
    server.on("request", (req: http.IncomingMessage, res: http.ServerResponse) => {
      req.resume();
      req.on("end", () => {
      if (req.url === "/api/rigs/summary" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify([]));
      } else if (req.url === "/api/rigs/summary?archived=only" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify([{ id: "r-arc", name: "tidy-me", nodeCount: 2 }]));
      } else if (req.url === "/api/up" && req.method === "POST") {
        upHit = true;
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "completed" }));
      } else {
        res.writeHead(404);
        res.end();
      }
          });
    });

    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "up", "tidy-me", "--json"]);
    });

    server.removeAllListeners("request");
    for (const l of origListeners) server.on("request", l as (...args: unknown[]) => void);

    const parsed = JSON.parse(logs.join("")) as { error: string; action: string; archivedRigIds: string[] };
    expect(parsed.error).toBe("rig_archived");
    // Action targets the rig ID (rig unarchive resolves by id, not name).
    expect(parsed.action).toBe("rig unarchive r-arc");
    expect(parsed.archivedRigIds).toEqual(["r-arc"]);
    expect(upHit).toBe(false);
    expect(exitCode).toBe(1);
  });

  // OPR.0.3.3.19 AC-7 (ambiguous): a name shared by multiple archived rigs must
  // surface the id list, not guess a single (wrong) target.
  it("up <archived-name> with multiple archived id matches lists each id, never posts /api/up", async () => {
    const origListeners = server.listeners("request");
    let upHit = false;
    server.removeAllListeners("request");
    server.on("request", (req: http.IncomingMessage, res: http.ServerResponse) => {
      req.resume();
      req.on("end", () => {
      if (req.url === "/api/rigs/summary" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify([]));
      } else if (req.url === "/api/rigs/summary?archived=only" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify([
          { id: "r-arc-1", name: "dupe", nodeCount: 1 },
          { id: "r-arc-2", name: "dupe", nodeCount: 1 },
        ]));
      } else if (req.url === "/api/up" && req.method === "POST") {
        upHit = true;
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "completed" }));
      } else {
        res.writeHead(404);
        res.end();
      }
          });
    });

    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "up", "dupe"]);
    });

    server.removeAllListeners("request");
    for (const l of origListeners) server.on("request", l as (...args: unknown[]) => void);

    const output = logs.join("\n");
    expect(output).toContain("rig unarchive r-arc-1");
    expect(output).toContain("rig unarchive r-arc-2");
    expect(upHit).toBe(false);
    expect(exitCode).toBe(1);
  });

  // L3b: manual-fallback note printed when restore came from a non-auto-pre-down snapshot.
  it("L3b: prints manual-fallback note when daemon restored from a manual snapshot", async () => {
    const origListeners = server.listeners("request");
    server.removeAllListeners("request");
    server.on("request", (req: http.IncomingMessage, res: http.ServerResponse) => {
      req.resume();
      req.on("end", () => {
      if (req.url === "/api/specs/library" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify([]));
      } else if (req.url === "/api/rigs/summary" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify([{ id: "r-l3b", name: "manual-only-rig", nodeCount: 1, lifecycleState: "recoverable" }]));
      } else if (req.url === "/api/up" && req.method === "POST") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "restored", rigId: "r-l3b", rigName: "manual-only-rig", rigResult: "fully_restored", nodes: [], warnings: [], snapshotKind: "manual" }));
      } else {
        res.writeHead(404);
        res.end();
      }
          });
    });

    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "up", "manual-only-rig"]);
    });

    server.removeAllListeners("request");
    for (const l of origListeners) server.on("request", l as (...args: unknown[]) => void);

    const output = logs.join("\n");
    expect(output).toContain("Restoring from manual snapshot (kind=manual); no auto-pre-down snapshot available.");
    expect(output).toContain('Rig "manual-only-rig" restored');
    expect(exitCode).toBeUndefined();
  });

  it("L3b: does NOT print manual-fallback note when restore came from auto-pre-down", async () => {
    const origListeners = server.listeners("request");
    server.removeAllListeners("request");
    server.on("request", (req: http.IncomingMessage, res: http.ServerResponse) => {
      req.resume();
      req.on("end", () => {
      if (req.url === "/api/specs/library" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify([]));
      } else if (req.url === "/api/rigs/summary" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify([{ id: "r-l3b-auto", name: "auto-rig", nodeCount: 1, lifecycleState: "recoverable" }]));
      } else if (req.url === "/api/up" && req.method === "POST") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "restored", rigId: "r-l3b-auto", rigName: "auto-rig", rigResult: "fully_restored", nodes: [], warnings: [], snapshotKind: "auto-pre-down" }));
      } else {
        res.writeHead(404);
        res.end();
      }
          });
    });

    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "up", "auto-rig"]);
    });

    server.removeAllListeners("request");
    for (const l of origListeners) server.on("request", l as (...args: unknown[]) => void);

    const output = logs.join("\n");
    expect(output).not.toContain("Restoring from manual snapshot");
    expect(output).toContain('Rig "auto-rig" restored');
  });

  // Agent Starter v1 vertical M2 R2 — CLI plan smoke proves resolved
  // starter contents reach plan output (Path A from the M2 R2 dispatch
  // packet). The daemon's plan-mode response carries a `resolve_starter`
  // stage with the resolved starter ResolvedStartupFile shape; the CLI's
  // --json mode renders the full daemon response, so the starter content
  // surfaces verbatim in plan output. M2 R1 only asserted argument
  // forwarding, which proved nothing about plan visibility of starter
  // resolution.
  it("M2 R2: rig up --plan --json against a starter_ref fixture spec surfaces resolved starter contents", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cli-up-starter-r2-"));
    const specPath = path.join(tmpDir, "starter-fixture.yaml");
    fs.writeFileSync(specPath, `version: "0.2"
name: starter-cli-smoke
pods:
  - id: dev
    label: Development
    members:
      - id: impl
        agent_ref: local:agents/impl
        profile: default
        runtime: claude-code
        cwd: .
        starter_ref:
          name: openrig-builder-base--claude-code
    edges: []
edges: []
`, "utf-8");

    let lastBody: Record<string, unknown> = {};
    const origListeners = server.listeners("request");
    server.removeAllListeners("request");
    server.on("request", (req: http.IncomingMessage, res: http.ServerResponse) => {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (chunk: string) => { body += chunk; });
      req.on("end", () => {
      if (req.url === "/api/up" && req.method === "POST") {
        lastBody = JSON.parse(body) as Record<string, unknown>;
        // Plan-mode response that carries the resolved starter. The CLI's
        // --json branch (commands/up.ts:175-181) prints the full response
        // verbatim — so the starter content reaches operator output as
        // structured data they can inspect or pipe into other tools.
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          status: "planned",
          runId: "starter-run",
          stages: [
            { stage: "resolve_spec", status: "ok" },
            {
              stage: "resolve_starter",
              status: "ok",
              detail: {
                memberId: "dev.impl",
                starterRef: "openrig-builder-base--claude-code",
                starterContent: [
                  {
                    path: "openrig-builder-base--claude-code.yaml",
                    ownerRoot: "/fixture/registry",
                    deliveryHint: "guidance_merge",
                    appliesOn: ["fresh_start"],
                    required: true,
                  },
                ],
              },
            },
          ],
          errors: [],
          warnings: [],
        }));
      } else {
        res.writeHead(404);
        res.end();
      }
          });
    });

    try {
      const { logs } = await captureLogs(async () => {
        await makeCmd().parseAsync(["node", "rig", "up", specPath, "--plan", "--json"]);
      });
      const output = logs.join("\n");
      // The CLI's --json mode emits a single JSON.stringify(res.data) line.
      // Parse it and verify the starter content reached plan output.
      const parsed = JSON.parse(output) as {
        status: string;
        stages: { stage: string; status: string; detail?: Record<string, unknown> }[];
      };
      expect(parsed.status).toBe("planned");
      const resolveStarter = must(parsed.stages.find((s) => s.stage === "resolve_starter"), "resolve_starter stage");
      expect(resolveStarter.status).toBe("ok");
      const starterContent = resolveStarter.detail?.["starterContent"];
      expect(starterContent, "expected resolved starter contents in plan output").toBeDefined();
      expect(Array.isArray(starterContent)).toBe(true);
      if (!Array.isArray(starterContent)) throw new Error("expected starterContent array");
      expect(starterContent.length).toBeGreaterThan(0);
      const firstStarter: unknown = starterContent[0];
      if (typeof firstStarter !== "object" || firstStarter === null) throw new Error("expected starter content entry");
      expect("path" in firstStarter ? firstStarter.path : undefined).toBe("openrig-builder-base--claude-code.yaml");
      expect("deliveryHint" in firstStarter ? firstStarter.deliveryHint : undefined).toBe("guidance_merge");
      expect("appliesOn" in firstStarter ? firstStarter.appliesOn : undefined).toEqual(["fresh_start"]);

      // Belt-and-suspenders: argument forwarding still asserted so the
      // smoke also catches CLI request-shape regressions.
      expect(lastBody["sourceRef"]).toBe(specPath);
      expect(lastBody["plan"]).toBe(true);
    } finally {
      server.removeAllListeners("request");
      for (const l of origListeners) server.on("request", l as (...args: unknown[]) => void);
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
