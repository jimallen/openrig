import { systemClock } from "../../daemon/src/adapters/system-clock.js";
import { afterEach, expect, it, vi } from "vitest";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import type {} from "../../daemon/src/routes/app-context.js";
import { asLifecycleDeps } from "./helpers/mock-lifecycle-deps.js";
import { Command } from "commander";
import { psCommand } from "../src/commands/ps.js";
import { DaemonClient } from "../src/client.js";
import { STATE_FILE } from "../src/daemon-lifecycle.js";
import { psRoutes } from "../../daemon/src/routes/ps.js";
import { PsProjectionService } from "../../daemon/src/domain/ps-projection.js";
import { SqlitePsProjectionFacts } from "../../daemon/src/adapters/sqlite-ps-projection-facts.js";
import { createFullTestDb } from "../../daemon/test/helpers/test-app.js";
import { inventoryOver } from "../../daemon/test/helpers/seat-inventory.js";
import { must } from "./helpers/must.js";

let close: (() => Promise<void>) | undefined;
afterEach(async () => { await close?.(); close = undefined; vi.restoreAllMocks(); });

async function fixture() {
  const db = createFullTestDb();
  db.prepare("INSERT INTO rigs (id, name) VALUES ('r', 'fixture')").run();
  db.prepare("INSERT INTO nodes (id, rig_id, logical_id) VALUES ('n', 'r', 'builder')").run();
  db.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES ('s', 'n', 'fixture-builder', 'running')").run();
  db.prepare("INSERT INTO rigs (id, name, archived_at) VALUES ('archived', 'archived-fixture', datetime('now'))").run();
  db.prepare("INSERT INTO nodes (id, rig_id, logical_id) VALUES ('archived-n', 'archived', 'builder')").run();
  db.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES ('archived-s', 'archived-n', 'archived-builder', 'running')").run();
  const app = new Hono();
  app.use("*", async (c, next) => { c.set("psProjectionService", new PsProjectionService({ clock: systemClock, facts: new SqlitePsProjectionFacts(db), inventory: inventoryOver(db) })); await next(); });
  app.route("/api/ps", psRoutes);
  const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
  await new Promise<void>((resolve) => server.on("listening", resolve));
  const port = (server.address() as { port: number }).port;
  close = () => new Promise<void>((resolve, reject) => { server.close((err) => { db.close(); if (err) reject(err); else resolve(); }); });
  const client = new DaemonClient(`http://127.0.0.1:${String(port)}`);
  const deps = { clientFactory: () => client, lifecycleDeps: asLifecycleDeps({
    exists: (p: string) => p === STATE_FILE,
    readFile: () => JSON.stringify({ pid: 123, port, db: "fixture.sqlite", startedAt: new Date().toISOString() }),
    fetch: () => Promise.resolve(({ ok: true })), isProcessAlive: () => true,
    spawn: vi.fn(), kill: vi.fn(), writeFile: vi.fn(), removeFile: vi.fn(), mkdirp: vi.fn(), openForAppend: vi.fn(),
  }) };
  const command = new Command().addCommand(psCommand(deps));
  return { client, command };
}

it("serves running-seat/load measurements without changing the ordinary bare-array projection", async () => {
  const { client } = await fixture();
  const normal = await client.get("/api/ps");
  expect(Array.isArray(normal.data)).toBe(true);
  expect(normal.data).toHaveLength(1);
  const response = await client.get<{ cpuCount: number; runningSeats: number; capture: { rotatingSeats: number; maxIdleIntervalMs: number | null } }>("/api/ps/resources");
  expect(response.status).toBe(200);
  expect(response.data.runningSeats).toBe(2);
  expect(response.data.cpuCount).toBeGreaterThan(0);
  expect(response.data.capture.rotatingSeats).toBe(0);
  expect(response.data.capture.maxIdleIntervalMs).toBeNull();
});

it("renders both native HTTP JSON and explicit human resource semantics", async () => {
  const { command } = await fixture();
  const log = vi.spyOn(console, "log").mockImplementation(() => { /* noop */ });
  await command.parseAsync(["node", "rig", "ps", "--resources", "--json"]);
  expect(JSON.parse(String(must(log.mock.calls[0], "json log call")[0]))).toMatchObject({ runningSeats: 2 });
  log.mockClear();
  await command.parseAsync(["node", "rig", "ps", "--resources"]);
  expect(log.mock.calls.flat().join("\n")).toContain(process.platform === "win32" ? "unavailable on this platform" : "not CPU utilization");
  expect(log.mock.calls.flat().join("\n")).toContain("not daemon CPU time");
  expect(log.mock.calls.flat().join("\n")).toContain("unavailable ms idle ceiling");
  expect(log.mock.calls.flat().join("\n")).not.toContain("0 ms idle ceiling");
});

async function remoteFixture(status: 200 | 401 | 403 | 404 | 429 | 500) {
  vi.stubEnv("OPENRIG_RESOURCE_TEST_BEARER", "public-fixture-token");
  let authorization: string | undefined;
  const app = new Hono();
  app.get("/api/ps/resources", (c) => {
    authorization = c.req.header("authorization");
    if (status === 200) return c.json({ cpuCount: 4, runningSeats: 2, loadAverage: null, loadPerCpu: null,
      capture: { rotatingSeats: 2, idleSeats: 1, captures: 4, failures: 0, capturedBytes: 100,
        captureDurationMs: 10, activeIntervalMs: 2000, maxIdleIntervalMs: 6000, lines: 1000 } });
    return c.json({ error: "fixture failure" }, status);
  });
  const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
  await new Promise<void>((resolve) => server.on("listening", resolve));
  const port = (server.address() as { port: number }).port;
  close = () => new Promise<void>((resolve, reject) => server.close((error) => { if (error) reject(error); else resolve(); }));
  const command = new Command().addCommand(psCommand({
    clientFactory: (url) => new DaemonClient(url),
    lifecycleDeps: asLifecycleDeps({ exists: () => false, readFile: () => null }),
    hostRegistryLoader: () => ({ ok: true, registry: { hosts: [{ id: "fixture-host", transport: "http", url: `http://127.0.0.1:${String(port)}` }] } }),
  }));
  return { command, authorization: () => authorization };
}

it("names the registered remote host in successful human resource output", async () => {
  const { command } = await remoteFixture(200);
  const log = vi.spyOn(console, "log").mockImplementation(() => { /* noop */ });
  await command.parseAsync(["node", "rig", "ps", "--host", "fixture-host", "--resources"]);
  expect(must(log.mock.calls[0], "human log call")[0]).toBe("Host: fixture-host · 4 available CPUs · 2 running seats");
  expect(log.mock.calls.flat().join("\n")).toContain("6000 ms idle ceiling");
});

it.each([401, 403, 429, 500] as const)("preserves remote resource HTTP %s JSON classification and exit status through the actual transport, which sends no bearer (workspaces-06u5)", async (status) => {
  const { command, authorization } = await remoteFixture(status);
  const log = vi.spyOn(console, "log").mockImplementation(() => { /* noop */ });
  const error = vi.spyOn(console, "error").mockImplementation(() => { /* noop */ });
  const previousExitCode = process.exitCode;
  process.exitCode = undefined;
  try {
    await command.parseAsync(["node", "rig", "ps", "--host", "fixture-host", "--resources", "--json"]);
    expect(authorization()).toBeUndefined(); // the stubbed token in the environment is never read or sent
    expect(process.exitCode).toBe(1);
    expect(error).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(must(log.mock.calls[0], "error log call")[0]))).toEqual({
      ok: false, cross_host: { host: "fixture-host" },
      failedStep: status === 401 || status === 403 ? "permission-gate" : "remote-command-failed",
      error: `HTTP ${String(status)}`,
    });
  } finally { process.exitCode = previousExitCode; vi.unstubAllEnvs(); }
});

it("names the remote host for a human permission failure", async () => {
  const { command } = await remoteFixture(403);
  const log = vi.spyOn(console, "log").mockImplementation(() => { /* noop */ });
  const error = vi.spyOn(console, "error").mockImplementation(() => { /* noop */ });
  const previousExitCode = process.exitCode;
  process.exitCode = undefined;
  try {
    await command.parseAsync(["node", "rig", "ps", "--host", "fixture-host", "--resources"]);
    expect(process.exitCode).toBe(1);
    expect(log).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith("cross-host (host=fixture-host): HTTP 403");
  } finally { process.exitCode = previousExitCode; vi.unstubAllEnvs(); }
});

it.each([false, true])("retains the older-daemon HTTP404 diagnostic and exit2 with json=%s", async (json) => {
  const { command } = await remoteFixture(404);
  const log = vi.spyOn(console, "log").mockImplementation(() => { /* noop */ });
  const error = vi.spyOn(console, "error").mockImplementation(() => { /* noop */ });
  const previousExitCode = process.exitCode;
  process.exitCode = undefined;
  try {
    await command.parseAsync(["node", "rig", "ps", "--host", "fixture-host", "--resources", ...(json ? ["--json"] : [])]);
    expect(process.exitCode).toBe(2);
    expect(log).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith("Host resource measurements unavailable (HTTP 404); this host may need a newer daemon.");
  } finally { process.exitCode = previousExitCode; vi.unstubAllEnvs(); }
});
