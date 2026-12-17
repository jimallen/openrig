import { afterEach, describe, expect, it, vi } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { Command } from "commander";
import { requirementsCommand } from "../src/commands/requirements.js";
import { bootstrapCommand } from "../src/commands/bootstrap.js";
import { DaemonClient } from "../src/client.js";
import { STATE_FILE } from "../src/daemon-lifecycle.js";
import type { StatusDeps } from "../src/commands/status.js";

let server: http.Server | undefined;
let priorExitCode = process.exitCode;
afterEach(async () => {
  vi.restoreAllMocks();
  process.exitCode = priorExitCode;
  const activeServer = server;
  if (activeServer) {
    activeServer.closeAllConnections();
    await new Promise<void>((resolve) => activeServer.close(() => { resolve(); }));
    server = undefined;
  }
});

describe("bootstrap error statuses cannot certify readiness", () => {
  it.each([false, true])("bootstrap plan=%s prints daemon refusal guidance", async plan => {
    const body = { error: "outside tailnet", code: "outside_tailnet", what_to_do: "Connect to the trusted tailnet first" };
    const srv = http.createServer((req, res) => {
      req.resume();
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    });
    server = srv;
    await new Promise<void>(resolve => srv.listen(0, "127.0.0.1", resolve));
    const port = (srv.address() as AddressInfo).port;
    const deps: StatusDeps = {
      lifecycleDeps: { fetchListenerHealth: () => Promise.reject(new Error("unexpected listener health probe")),
        spawn: vi.fn(), fetch: vi.fn(() => Promise.resolve({ ok: true })), kill: vi.fn(),
        readFile: p => p === STATE_FILE ? JSON.stringify({ pid: 1, port, db: "test.sqlite", startedAt: "2026-09-30T00:00:00Z" }) : null,
        writeFile: vi.fn(), removeFile: vi.fn(), exists: p => p === STATE_FILE,
        mkdirp: vi.fn(), openForAppend: vi.fn(() => 3), isProcessAlive: vi.fn(() => true),
      },
      clientFactory: url => new DaemonClient(url),
    };
    priorExitCode = process.exitCode;
    process.exitCode = undefined;
    const error = vi.spyOn(console, "error").mockImplementation(() => { /* noop */ });
    vi.spyOn(console, "log").mockImplementation(() => { /* noop */ });
    await new Command().addCommand(bootstrapCommand(deps)).parseAsync(["node", "rig", "bootstrap", "/missing/spec.yaml", ...(plan ? ["--plan"] : [])]);
    expect(error.mock.calls.flat().join("\n")).toContain(body.what_to_do);
    expect(process.exitCode).toBe(2);
  });
  it.each([false, true])("bootstrap plan=%s preserves refusal body in JSON", async plan => {
    const body = { error: "outside tailnet", code: "outside_tailnet", what_to_do: "Connect to the trusted tailnet first" };
    const srv = http.createServer((req, res) => {
      req.resume();
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    });
    server = srv;
    await new Promise<void>(resolve => srv.listen(0, "127.0.0.1", resolve));
    const port = (srv.address() as AddressInfo).port;
    const deps: StatusDeps = {
      lifecycleDeps: { fetchListenerHealth: () => Promise.reject(new Error("unexpected listener health probe")),
        spawn: vi.fn(), fetch: vi.fn(() => Promise.resolve({ ok: true })), kill: vi.fn(),
        readFile: p => p === STATE_FILE ? JSON.stringify({ pid: 1, port, db: "test.sqlite", startedAt: "2026-09-30T00:00:00Z" }) : null,
        writeFile: vi.fn(), removeFile: vi.fn(), exists: p => p === STATE_FILE,
        mkdirp: vi.fn(), openForAppend: vi.fn(() => 3), isProcessAlive: vi.fn(() => true),
      },
      clientFactory: url => new DaemonClient(url),
    };
    priorExitCode = process.exitCode;
    process.exitCode = undefined;
    const log = vi.spyOn(console, "log").mockImplementation(() => { /* noop */ });
    await new Command().addCommand(bootstrapCommand(deps)).parseAsync(["node", "rig", "bootstrap", "/missing/spec.yaml", "--json", ...(plan ? ["--plan"] : [])]);
    expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toEqual({ ...body, ok: false });
    expect(process.exitCode).toBe(2);
  });
  it.each([400, 409, 500].flatMap((status) => [false, true].flatMap((json) => ["requirements", "bootstrap"].map((command) => ({ status, json, command })))))("$command HTTP$status json=$json exits with the failure", async ({ status, json, command }) => {
      const body = { status: "failed", stages: [{ stage: "resolve_spec", status: "failed", detail: { code: "file_not_found" } }], errors: ["Spec file not found"] };
      const srv = http.createServer((req, res) => { void (async () => {
        await new Promise<void>((resolve) => { req.on("end", resolve); req.resume(); }); /* actual wire request */
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(body));
      })(); });
      server = srv;
      await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
      const port = (srv.address() as AddressInfo).port;
      const deps: StatusDeps = {
        lifecycleDeps: { fetchListenerHealth: () => Promise.reject(new Error("unexpected listener health probe")),
          spawn: vi.fn(), fetch: vi.fn(() => Promise.resolve({ ok: true })), kill: vi.fn(),
          readFile: (p) => p === STATE_FILE ? JSON.stringify({ pid: 1, port, db: "test.sqlite", startedAt: "2026-09-30T00:00:00Z" }) : null,
          writeFile: vi.fn(), removeFile: vi.fn(), exists: (p) => p === STATE_FILE,
          mkdirp: vi.fn(), openForAppend: vi.fn(() => 3), isProcessAlive: vi.fn(() => true),
        },
        clientFactory: (url) => new DaemonClient(url),
      };
      priorExitCode = process.exitCode;
      process.exitCode = undefined;
      const output: string[] = [];
      const errors: string[] = [];
      vi.spyOn(console, "log").mockImplementation((...args) => output.push(args.join(" ")));
      vi.spyOn(console, "error").mockImplementation((...args) => errors.push(args.join(" ")));
      const program = new Command().exitOverride();
      program.addCommand(command === "requirements" ? requirementsCommand(deps) : bootstrapCommand(deps));
      await program.parseAsync(["node", "rig", command, "/missing/spec.yaml", ...(json ? ["--json"] : [])]);
      expect(process.exitCode).toBe(command === "bootstrap" ? (status === 409 ? 1 : 2) : (status >= 500 ? 2 : 1));
      expect(output.join("\n")).not.toContain("No requirements declared");
      if (json) expect(JSON.parse(output.join(""))).toEqual(body);
      else expect(errors.join("\n")).toContain("Spec file not found");
    });
});
