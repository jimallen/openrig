import { describe, expect, it, vi } from "vitest";
import { Command } from "commander";
import { specSourceCommand } from "../src/commands/spec-source.js";
import { STATE_FILE } from "../src/daemon-lifecycle.js";
import { asDaemonClient } from "./helpers/mock-daemon-client.js";
import { asLifecycleDeps } from "./helpers/mock-lifecycle-deps.js";

describe("spec-source set non-success guidance", () => {
  it.each([302, 401].flatMap(code => [false, true].map(json => ({ code, json }))))(
    "retains explanation (status=$code json=$json)", async ({ code, json }) => {
      const requests: string[] = [];
      const body = code === 302 ? { changed: false, to: "fixture.yaml", what_to_do: "Connect before setting the spec source." } : { error: "refused", withheld_reason: "cross-origin-redirect" };
      const deps = {
        lifecycleDeps: asLifecycleDeps({
          exists: (value: string) => value === STATE_FILE,
          readFile: (value: string) => value === STATE_FILE ? JSON.stringify({ pid: 123, port: 7777, db: "test.sqlite", startedAt: "2026-05-04T00:00:00Z" }) : null,
          fetch: () => Promise.resolve({ ok: true }), isProcessAlive: () => true,
        }),
        clientFactory: () => asDaemonClient({
          get: (path: string) => { requests.push(path); return Promise.resolve({ status: 200, data: [{ id: "fixture", name: "fixture", archivedAt: null }] }); },
          post: (path: string) => { requests.push(path); return Promise.resolve({ status: code, data: body }); },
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
        if (json && code === 302) expect(JSON.parse(stdout.join("\n")) as unknown).toMatchObject({ ok: false, ...body });
        if (json && code === 401) expect(stdout).toEqual([]);
        expect(process.exitCode).toBe(1);
        const hint = code === 302 ? "Connect before setting the spec source." : "The credential was not sent after a redirect to a different origin.";
        expect(stderr.join("\n")).toContain(hint);
      } finally { log.mockRestore(); error.mockRestore(); process.exitCode = previousExit; }
    },
  );
});
