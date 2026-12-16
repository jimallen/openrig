import { describe, expect, it, vi } from "vitest";
import { Command } from "commander";
import { statusCommand } from "../src/commands/status.js";
import { importCommand } from "../src/commands/import.js";
import { STATE_FILE } from "../src/daemon-lifecycle.js";
import { asDaemonClient } from "./helpers/mock-daemon-client.js";
import { asLifecycleDeps } from "./helpers/mock-lifecycle-deps.js";

const lifecycleDeps = asLifecycleDeps({
  exists: (path: string) => path === STATE_FILE,
  readFile: (path: string) => path === STATE_FILE ? JSON.stringify({ pid: 123, port: 7777, db: "test.sqlite", startedAt: "2026-05-04T00:00:00Z" }) : null,
  fetch: () => Promise.resolve({ ok: true }), isProcessAlive: () => true,
});

describe("previously repaired command gates", () => {
  it.each(["kernel", "summary"].flatMap(site => [200, 403, 503].map(status => ({ site, status }))))("status stops at a guided $site response (status=$status)", async ({ site, status }) => {
    const requests: string[] = [];
    const client = asDaemonClient({ get: (path: string) => {
      requests.push(path);
      if ((site === "kernel" && path === "/api/kernel/status") || (site === "summary" && path === "/api/rigs/summary")) return Promise.resolve({ status, data: { error: "refused", what_to_do: "Connect before status." } });
      return Promise.resolve({ status: 200, data: path === "/api/rigs/summary" ? [] : path === "/api/kernel/status" ? { kernel_state: "ready" } : {} });
    } });
    const out: string[] = [], err: string[] = [];
    const log = vi.spyOn(console, "log").mockImplementation((...values: unknown[]) => { out.push(values.map(String).join(" ")); });
    const error = vi.spyOn(console, "error").mockImplementation((...values: unknown[]) => { err.push(values.map(String).join(" ")); });
    const old = process.exitCode; process.exitCode = undefined;
    try {
      const program = new Command(); program.addCommand(statusCommand({ lifecycleDeps, clientFactory: () => client }));
      await program.parseAsync(["node", "rig", "status"]);
      expect(requests).toEqual(site === "summary" ? ["/api/rigs/summary"] : ["/api/rigs/summary", "/api/kernel/status"]);
      expect(err.join("\n").match(/Connect before status\./g)).toHaveLength(1);
      expect(process.exitCode).toBeTruthy();
      expect(out.join("\n")).not.toContain("Kernel: ready");
    } finally { log.mockRestore(); error.mockRestore(); process.exitCode = old; }
  });

  it.each(["--materialize-only", "--instantiate"].flatMap(mode => ["rig_name_running", "other"].flatMap(code => [200, 503].map(status => ({ mode, code, status }))))) (
    "$mode stops and prints guidance for $code (status=$status)", async ({ mode, code, status }) => {
      const requests: string[] = [];
      const client = asDaemonClient({ postText: (path: string) => {
        requests.push(path);
        return Promise.resolve({ status, data: { code, error: "refused", what_to_do: "Connect before import.", rigId: "fixture", specName: "fixture", nodes: [] } });
      } });
      const out: string[] = [], err: string[] = [];
      const log = vi.spyOn(console, "log").mockImplementation((...values: unknown[]) => { out.push(values.map(String).join(" ")); });
      const error = vi.spyOn(console, "error").mockImplementation((...values: unknown[]) => { err.push(values.map(String).join(" ")); });
      const old = process.exitCode; process.exitCode = undefined;
      try {
        const program = new Command(); program.addCommand(importCommand({ lifecycleDeps, clientFactory: () => client, readFile: () => "name: fixture\npods: []\n" }));
        await program.parseAsync(["node", "rig", "import", "fixture.yaml", mode]);
        expect(requests).toEqual([mode === "--instantiate" ? "/api/rigs/import" : "/api/rigs/import/materialize"]);
        expect(err.join("\n").match(/Connect before import\./g)).toHaveLength(1);
        expect(process.exitCode).toBeTruthy();
        expect(out.join("\n")).not.toContain("Rig created");
      } finally { log.mockRestore(); error.mockRestore(); process.exitCode = old; }
    },
  );

  it.each([
    { mode: "--workspace-only", path: "/api/rigs/import/workspace", extra: ["--target-rig", "fixture"] },
    { mode: "--preflight", path: "/api/rigs/import/preflight", extra: [] },
    { mode: "", path: "/api/rigs/import/validate", extra: [] },
  ].flatMap(row => [200, 302].map(status => ({ ...row, status }))))("$path stops on guided $status", async ({ mode, path, extra, status }) => {
    const requests: string[] = [];
    const client = asDaemonClient({ postText: (requested: string) => {
      requests.push(requested);
      return Promise.resolve({ status, data: { what_to_do: "Connect before import.", rigId: "fixture", changed: false, ready: true, valid: true } });
    } });
    const out: string[] = [], err: string[] = [];
    const log = vi.spyOn(console, "log").mockImplementation((...values: unknown[]) => { out.push(values.map(String).join(" ")); });
    const error = vi.spyOn(console, "error").mockImplementation((...values: unknown[]) => { err.push(values.map(String).join(" ")); });
    const old = process.exitCode; process.exitCode = undefined;
    try {
      const program = new Command(); program.addCommand(importCommand({ lifecycleDeps, clientFactory: () => client, readFile: () => "name: fixture\npods: []\n" }));
      await program.parseAsync(["node", "rig", "import", "fixture.yaml", ...(mode ? [mode] : []), ...extra]);
      expect(requests).toEqual([path]);
      expect(err.join("\n").match(/Connect before import\./g)).toHaveLength(1);
      expect(process.exitCode).toBe(1);
      expect(out).toEqual([]);
    } finally { log.mockRestore(); error.mockRestore(); process.exitCode = old; }
  });


  it.each([200, 302])("workspace-only retains unguided status %s behavior", async (status) => {
    const client = asDaemonClient({ postText: () => Promise.resolve({ status, data: { rigId: "fixture", changed: false } }) });
    const log = vi.spyOn(console, "log").mockImplementation(() => { /* noop */ });
    const old = process.exitCode; process.exitCode = undefined;
    try {
      const program = new Command(); program.addCommand(importCommand({ lifecycleDeps, clientFactory: () => client, readFile: () => "name: fixture\npods: []\n" }));
      await program.parseAsync(["node", "rig", "import", "fixture.yaml", "--workspace-only", "--target-rig", "fixture"]);
      expect(log).toHaveBeenCalledWith("Workspace already matches rig fixture");
      expect(process.exitCode).toBeUndefined();
    } finally { log.mockRestore(); process.exitCode = old; }
  });

});
