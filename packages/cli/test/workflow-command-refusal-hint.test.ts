import { createServer } from "node:http";
import { describe, expect, it, vi } from "vitest";
import { Command } from "commander";
import { workflowCommand } from "../src/commands/workflow.js";
import { STATE_FILE } from "../src/daemon-lifecycle.js";
import { asDaemonClient } from "./helpers/mock-daemon-client.js";
import { asLifecycleDeps } from "./helpers/mock-lifecycle-deps.js";
import { must } from "./helpers/must.js";

describe("workflow command stream refusal guidance", () => {
  it.each(["run", "watch"].flatMap(verb => [200, 403, 401, 302, 503].flatMap(status => [false, true].map(json => ({ verb, json, status })))))(
    "$verb keeps stream refusal guidance (status=$status json=$json)", async ({ verb, json, status }) => {
      let streams = 0;
      const server = createServer((request, response) => {
        expect(request.url).toBe("/api/workflow/sse"); streams++;
        response.writeHead(status, { "content-type": "application/json" }); response.end(JSON.stringify({ error: "refused", what_to_do: "Connect before following workflows." }));
      });
      await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
      const address = server.address(); if (!address || typeof address === "string") throw new Error("missing fixture address");
      const requests: string[] = [];
      const deps = {
        lifecycleDeps: asLifecycleDeps({
          exists: (value: string) => value === STATE_FILE,
          readFile: (value: string) => value === STATE_FILE ? JSON.stringify({ pid: 123, port: address.port, db: "test.sqlite", startedAt: "2026-05-04T00:00:00Z" }) : null,
          fetch: () => Promise.resolve({ ok: true }), isProcessAlive: () => true,
        }),
        clientFactory: () => asDaemonClient({
          baseUrl: `http://127.0.0.1:${String(address.port)}`,
          get: (path: string) => { requests.push(path); return Promise.resolve({ status: 200, data: { instance: { instanceId: "fixture", status: "completed" }, trail: [] } }); },
          post: (path: string) => { requests.push(path); return Promise.resolve({ status: 200, data: { instance: { instanceId: "fixture" } } }); },
        }),
      };
      const stdout: string[] = [], stderr: string[] = [];
      const log = vi.spyOn(console, "log").mockImplementation((...values: unknown[]) => { stdout.push(values.map(String).join(" ")); });
      const err = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => { stderr.push(String(chunk)); return true; });
      const previousExit = process.exitCode; process.exitCode = undefined;
      try {
        const program = new Command(); program.addCommand(workflowCommand(deps));
        const args = verb === "run" ? ["run", "fixture.yaml", "--root-objective", "fixture", "--created-by", "a@b"] : ["watch", "fixture"];
        await program.parseAsync(["node", "rig", "workflow", ...args, ...(json ? ["--json"] : [])]);
        expect(streams).toBe(1);
        expect(requests).toEqual(verb === "run" ? ["/api/workflow/instantiate"] : []);
        expect(process.exitCode).toBe(1);
        if (json) {
          expect(stdout).toHaveLength(1);
          expect(JSON.parse(must(stdout[0], "JSON stdout line")) as unknown).toMatchObject({ ok: false, error: "refused", what_to_do: "Connect before following workflows." });
        } else {
          expect(stdout).toEqual(verb === "run" ? ["● instance fixture created — following"] : []);
        }
        expect(stderr.join("")).toContain("Connect before following workflows.");
      } finally { log.mockRestore(); err.mockRestore(); process.exitCode = previousExit; server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => { resolve(); })); }
    },
  );
});
