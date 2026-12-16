import { describe, expect, it, vi } from "vitest";
import { Command } from "commander";
import { packageCommand } from "../src/commands/package.js";
import { STATE_FILE } from "../src/daemon-lifecycle.js";
import { asDaemonClient } from "./helpers/mock-daemon-client.js";
import { asLifecycleDeps } from "./helpers/mock-lifecycle-deps.js";

describe.each([200, 403, 401, 302, 503])("package refusal guidance (status=%s)", (code) => {
  it.each([
    { args: ["validate", "fixture"], path: "/api/packages/validate" },
    { args: ["plan", "fixture"], path: "/api/packages/plan" },
    { args: ["install", "fixture"], path: "/api/packages/install" },
    { args: ["rollback", "fixture"], path: "/api/packages/fixture/rollback" },
    { args: ["list"], path: "/api/packages" },
  ])("$path retains the daemon guidance", async ({ args, path }) => {
    const requests: string[] = [];
    const reply = (url: string) => { requests.push(url); return Promise.resolve({ status: code, data: { error: "refused", what_to_do: "Connect before managing packages.", valid: true } }); };
    const deps = {
      lifecycleDeps: asLifecycleDeps({
        exists: (value: string) => value === STATE_FILE,
        readFile: (value: string) => value === STATE_FILE ? JSON.stringify({ pid: 123, port: 7777, db: "test.sqlite", startedAt: "2026-05-04T00:00:00Z" }) : null,
        fetch: () => Promise.resolve({ ok: true }), isProcessAlive: () => true,
      }),
      clientFactory: () => asDaemonClient({ get: reply, post: reply }),
    };
    const stdout: string[] = [], stderr: string[] = [];
    const log = vi.spyOn(console, "log").mockImplementation((...values: unknown[]) => { stdout.push(values.map(String).join(" ")); });
    const error = vi.spyOn(console, "error").mockImplementation((...values: unknown[]) => { stderr.push(values.map(String).join(" ")); });
    const previousExit = process.exitCode; process.exitCode = undefined;
    try {
      const program = new Command(); program.addCommand(packageCommand(deps));
      await program.parseAsync(["node", "rig", "package", ...args]);
      expect(requests).toEqual([path]); expect(process.exitCode).toBe(1); expect(stdout).toEqual([]);
      expect(stderr.join("\n")).toContain("Connect before managing packages.");
    } finally { log.mockRestore(); error.mockRestore(); process.exitCode = previousExit; }
  });
});

it.each([false, true])("keeps package 503 behavior with and without guidance (guided=%s)", async (guided) => {
  const deps = {
    lifecycleDeps: asLifecycleDeps({
      exists: (value: string) => value === STATE_FILE,
      readFile: (value: string) => value === STATE_FILE ? JSON.stringify({ pid: 123, port: 7777, db: "test.sqlite", startedAt: "2026-05-04T00:00:00Z" }) : null,
      fetch: () => Promise.resolve({ ok: true }), isProcessAlive: () => true,
    }),
    clientFactory: () => asDaemonClient({ get: () => Promise.resolve({ status: 503, data: guided ? { what_to_do: "non-403 guidance" } : { error: "unavailable" } }) }),
  };
  const error = vi.spyOn(console, "error").mockImplementation(() => { /* noop */ });
  const previousExit = process.exitCode; process.exitCode = undefined;
  try {
    const program = new Command(); program.addCommand(packageCommand(deps));
    await program.parseAsync(["node", "rig", "package", "list"]);
    const output = error.mock.calls.flat().join("\n");
    if (guided) {
      expect(output).toContain("what to do: non-403 guidance");
      expect(process.exitCode).toBe(1);
    } else {
      expect(output).toBe("Failed to list packages");
      expect(process.exitCode).toBe(1);
    }
  } finally { error.mockRestore(); process.exitCode = previousExit; }
});
