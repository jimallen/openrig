import { afterEach, expect, it, vi } from "vitest";
import http from "node:http";
import { agentImageCommand } from "../src/commands/agent-image.js";
import { pluginCommand } from "../src/commands/plugin.js";
import { contextCommand } from "../src/commands/context.js";
import { specsCommand } from "../src/commands/specs.js";
import { DaemonClient } from "../src/client.js";
import { STATE_FILE } from "../src/daemon-lifecycle.js";
import { asLifecycleDeps } from "./helpers/mock-lifecycle-deps.js";
import { must } from "./helpers/must.js";

let server: http.Server | undefined;
afterEach(async () => {
  const activeServer = server;
  if (activeServer) { activeServer.closeAllConnections(); await new Promise<void>((resolve) => activeServer.close(() => { resolve(); })); server = undefined; }
  vi.restoreAllMocks(); process.exitCode = undefined;
});
const libraries = { plugins: { command: pluginCommand, route: "/api/plugins", verb: "list" },
  "agent-images": { command: agentImageCommand, route: "/api/agent-images/library", verb: "list" },
  "context-packs": { command: contextCommand, route: "/api/context-packs/library", verb: "list" },
  specs: { command: specsCommand, route: "/api/specs/library", verb: "ls" } };
it.each(Object.keys(libraries) as (keyof typeof libraries)[])("%s inventory rejects unsuccessful native HTTP responses in both output modes", async (kind) => {
  let status = 503;
  const library = libraries[kind];
  const route = library.route;
  const requests: string[] = [];
  const srv = http.createServer((req, res) => { requests.push(must(req.url, "req.url")); res.writeHead(status, { "Content-Type": "application/json" }); res.end("[]"); });
  server = srv;
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const port = (srv.address() as { port: number }).port;
  const deps = { clientFactory: (base: string) => new DaemonClient(base), lifecycleDeps: asLifecycleDeps({
    exists: (p: string) => p === STATE_FILE, readFile: () => JSON.stringify({ pid: process.pid, port, db: "fixture.sqlite", startedAt: new Date().toISOString() }),
    isProcessAlive: () => true, fetch: () => Promise.resolve(({ ok: true })),
  }) };
  const log = vi.spyOn(console, "log").mockImplementation(() => { /* noop */ });
  const error = vi.spyOn(console, "error").mockImplementation(() => { /* noop */ });
  for (const output of [[], ["--json"]]) {
    for (const code of [401, 503]) {
      status = code; process.exitCode = undefined; log.mockClear(); error.mockClear();
      const cmd = library.command(deps);
      await cmd.parseAsync([library.verb, ...output], { from: "user" });
      expect(process.exitCode).toBe(1);
      expect(error.mock.calls.flat().join(" ")).toContain(`HTTP ${String(code)}`);
      expect(log).not.toHaveBeenCalled();
    }
  }
  status = 200; process.exitCode = undefined; log.mockClear(); error.mockClear();
  const cmd = library.command(deps);
  await cmd.parseAsync([library.verb, "--json"], { from: "user" });
  expect(process.exitCode).toBeUndefined(); expect(error).not.toHaveBeenCalled();
  expect(JSON.parse(String(must(log.mock.calls[0], "log call")[0]))).toEqual([]);
  expect(requests).toEqual(Array(5).fill(route));
});
