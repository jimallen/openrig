import { describe, expect, it, vi } from "vitest";
import { Command } from "commander";
import { requirementsCommand } from "../src/commands/requirements.js";
import { STATE_FILE } from "../src/daemon-lifecycle.js";
import { asDaemonClient } from "./helpers/mock-daemon-client.js";
import { asLifecycleDeps } from "./helpers/mock-lifecycle-deps.js";

describe.each([200, 403, 401, 302, 503])("requirements refusal guidance (status=%s)", (code) => {
  it.each([false, true])("keeps 403 guidance (json=%s)", async (json) => {
    const requests: string[] = [];
    const deps = {
      lifecycleDeps: asLifecycleDeps({
        exists: (path: string) => path === STATE_FILE,
        readFile: (path: string) => path === STATE_FILE ? JSON.stringify({ pid: 123, port: 7777, db: "test.sqlite", startedAt: "2026-05-04T00:00:00Z" }) : null,
        fetch: () => Promise.resolve({ ok: true }), isProcessAlive: () => true,
      }),
      clientFactory: () => asDaemonClient({ post: (path: string) => {
        requests.push(path);
        return Promise.resolve({ status: code, data: { error: "refused", what_to_do: "Connect before checking requirements." } });
      } }),
    };
    const stdout: string[] = [], stderr: string[] = [];
    const log = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => { stdout.push(args.map(String).join(" ")); });
    const error = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => { stderr.push(args.map(String).join(" ")); });
    const previousExit = process.exitCode; process.exitCode = undefined;
    try {
      const program = new Command(); program.addCommand(requirementsCommand(deps));
      await program.parseAsync(["node", "rig", "requirements", "fixture.yaml", ...(json ? ["--json"] : [])]);
      expect(requests).toEqual(["/api/bootstrap/plan"]);
      expect(process.exitCode).toBe(code >= 500 ? 2 : 1);
      if (json) expect(JSON.parse(stdout.join("\n")) as unknown).toMatchObject({ ok: false, error: "refused", what_to_do: "Connect before checking requirements." });
      else expect(stdout).toEqual([]);
      expect([...stdout, ...stderr].join("\n")).toContain("Connect before checking requirements.");
    } finally { log.mockRestore(); error.mockRestore(); process.exitCode = previousExit; }
  });
});

describe("requirements non-refusal failures", () => {
  it.each([false, true].flatMap(json => [false, true].map(guided => ({ json, guided }))))("keeps 503 behavior (json=%s)", async ({ json, guided }) => {
    const deps = {
      lifecycleDeps: asLifecycleDeps({
        exists: (path: string) => path === STATE_FILE,
        readFile: (path: string) => path === STATE_FILE ? JSON.stringify({ pid: 123, port: 7777, db: "test.sqlite", startedAt: "2026-05-04T00:00:00Z" }) : null,
        fetch: () => Promise.resolve({ ok: true }), isProcessAlive: () => true,
      }),
      clientFactory: () => asDaemonClient({ post: () => Promise.resolve({ status: 503, data: { error: "unavailable", ...(guided ? { what_to_do: "non-403 guidance" } : {}) } }) }),
    };
    const stdout: string[] = [], stderr: string[] = [];
    const log = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => { stdout.push(args.map(String).join(" ")); });
    const error = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => { stderr.push(args.map(String).join(" ")); });
    const previousExit = process.exitCode; process.exitCode = undefined;
    try {
      const program = new Command(); program.addCommand(requirementsCommand(deps));
      await program.parseAsync(["node", "rig", "requirements", "fixture.yaml", ...(json ? ["--json"] : [])]);
      expect(process.exitCode).toBe(2);
      if (json) expect(JSON.parse(stdout.join("\n")) as unknown).toEqual({ error: "unavailable", ...(guided ? { ok: false, what_to_do: "non-403 guidance" } : {}) });
      if (guided) {
        expect(stderr.join("\n")).toContain("what to do: non-403 guidance");
      } else {
        expect(stderr.join("\n")).toBe(json ? "" : "unavailable");
      }
    } finally { log.mockRestore(); error.mockRestore(); process.exitCode = previousExit; }
  });
});
