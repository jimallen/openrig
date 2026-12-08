import { Command } from "commander";
import { expect, it, vi } from "vitest";
import { specSourceCommand } from "../src/commands/spec-source.js";
import { STATE_FILE } from "../src/daemon-lifecycle.js";
import { asDaemonClient } from "./helpers/mock-daemon-client.js";
import { asLifecycleDeps } from "./helpers/mock-lifecycle-deps.js";

it.each([false, true])("spec-source set stops on a structured redirect refusal (json=%s)", async (json) => {
  const requests: string[] = [];
  const body = { error: "refused", what_to_do: "Connect before setting the spec source." };
  const deps = {
    lifecycleDeps: asLifecycleDeps({
      exists: (path: string) => path === STATE_FILE,
      readFile: (path: string) => path === STATE_FILE ? JSON.stringify({ pid: 123, port: 7777, db: "test.sqlite", startedAt: "2026-05-04T00:00:00Z" }) : null,
      fetch: () => Promise.resolve({ ok: true }), isProcessAlive: () => true,
    }),
    clientFactory: () => asDaemonClient({
      get: (path: string) => { requests.push(path); return Promise.resolve({ status: 200, data: [{ id: "fixture", name: "fixture", archivedAt: null }] }); },
      post: (path: string) => { requests.push(path); return Promise.resolve({ status: 302, data: body }); },
    }),
  };
  const stdout: string[] = [], stderr: string[] = [];
  const log = vi.spyOn(console, "log").mockImplementation((...values: unknown[]) => { stdout.push(values.map(String).join(" ")); });
  const error = vi.spyOn(console, "error").mockImplementation((...values: unknown[]) => { stderr.push(values.map(String).join(" ")); });
  const previousExit = process.exitCode; process.exitCode = undefined;
  try {
    const program = new Command(); program.addCommand(specSourceCommand(deps));
    await program.parseAsync(["node", "rig", "spec-source", "set", "fixture", "fixture.yaml", ...(json ? ["--json"] : [])]);
    expect(requests).toEqual(["/api/rigs/summary?includeArchived=true", "/api/rigs/fixture/spec-source"]);
    expect(process.exitCode).toBe(1);
    if (json) expect(JSON.parse(stdout.join("\n")) as unknown).toMatchObject({ ok: false, ...body });
    else expect(stdout).toEqual([]);
    expect(stderr.join("\n").match(/Connect before setting the spec source\./g)).toHaveLength(1);
  } finally { log.mockRestore(); error.mockRestore(); process.exitCode = previousExit; }
});
