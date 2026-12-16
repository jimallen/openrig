import { describe, expect, it, vi } from "vitest";
import { Command } from "commander";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { specsCommand } from "../src/commands/specs.js";
import { STATE_FILE } from "../src/daemon-lifecycle.js";
import { asDaemonClient } from "./helpers/mock-daemon-client.js";
import { asLifecycleDeps } from "./helpers/mock-lifecycle-deps.js";

describe.each([403, 401, 302, 503])("specs refusal guidance (status=%s)", (code) => {
  it.each([false, true])("list retains 403 guidance (json=%s)", async (json) => {
    const requests: string[] = [];
    const deps = {
      lifecycleDeps: asLifecycleDeps({
        exists: (path: string) => path === STATE_FILE,
        readFile: (path: string) => path === STATE_FILE ? JSON.stringify({ pid: 123, port: 7777, db: "test.sqlite", startedAt: "2026-05-04T00:00:00Z" }) : null,
        fetch: () => Promise.resolve({ ok: true }), isProcessAlive: () => true,
      }),
      clientFactory: () => asDaemonClient({ get: (path: string) => {
        requests.push(path);
        return Promise.resolve({ status: code, data: { error: "refused", what_to_do: "Connect before listing specs." } });
      } }),
    };
    const stdout: string[] = [], stderr: string[] = [];
    const log = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => { stdout.push(args.map(String).join(" ")); });
    const error = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => { stderr.push(args.map(String).join(" ")); });
    const previousExit = process.exitCode; process.exitCode = undefined;
    try {
      const program = new Command(); program.addCommand(specsCommand(deps));
      await program.parseAsync(["node", "rig", "specs", "ls", ...(json ? ["--json"] : [])]);
      expect(requests).toEqual(["/api/specs/library"]);
      expect(process.exitCode).toBe(code >= 500 ? 2 : 1);
      if (json) expect(JSON.parse(stdout.join("\n")) as unknown).toMatchObject({ ok: false, error: "refused", what_to_do: "Connect before listing specs." });
      else expect(stdout.join("\n")).toBe("");
      expect(stderr.join("\n")).toContain("Connect before listing specs.");
    } finally { log.mockRestore(); error.mockRestore(); process.exitCode = previousExit; }
  });
});

describe.each([200, 403, 401, 302, 503])("spec request paths retain refusal guidance (status=%s)", (code) => {
  const entry = { id: "rig:fixture:1", name: "fixture", kind: "rig", sourceType: "user_file", sourcePath: "/fixture", version: "1" };
  const library = "/api/specs/library";
  const entryPath = `${library}/${encodeURIComponent(entry.id)}`;
  const rows = [
    { name: "show lookup", args: ["show", "fixture"], paths: [library] },
    { name: "preview lookup", args: ["preview", "fixture"], paths: [library] },
    { name: "remove lookup", args: ["remove", "fixture"], paths: [library] },
    { name: "rename lookup", args: ["rename", "fixture", "renamed"], paths: [library] },
    { name: "preview", args: ["preview", "fixture"], paths: [library, `${entryPath}/review`] },
    { name: "sync", args: ["sync"], paths: [`${library}/sync`] },
    { name: "remove", args: ["remove", "fixture"], paths: [library, entryPath] },
    { name: "rename", args: ["rename", "fixture", "renamed"], paths: [library, `${entryPath}/rename`] },
  ];
  it.each(rows.flatMap(row => [false, true].map(json => ({ ...row, json }))))(
    "$name retains guidance (json=$json)", async ({ args, paths, json }) => {
      const requests: string[] = [];
      const reply = (path: string) => {
        requests.push(path);
        return Promise.resolve(requests.length < paths.length
          ? { status: 200, data: [entry] }
          : { status: code, data: { error: "refused", what_to_do: "Connect before using specs." } });
      };
      const deps = {
        lifecycleDeps: asLifecycleDeps({
          exists: (path: string) => path === STATE_FILE,
          readFile: (path: string) => path === STATE_FILE ? JSON.stringify({ pid: 123, port: 7777, db: "test.sqlite", startedAt: "2026-05-04T00:00:00Z" }) : null,
          fetch: () => Promise.resolve({ ok: true }), isProcessAlive: () => true,
        }),
        clientFactory: () => asDaemonClient({ get: reply, post: reply, delete: reply }),
      };
      const stdout: string[] = [], stderr: string[] = [];
      const log = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => { stdout.push(args.map(String).join(" ")); });
      const error = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => { stderr.push(args.map(String).join(" ")); });
      const previousExit = process.exitCode; process.exitCode = undefined;
      try {
        const program = new Command(); program.addCommand(specsCommand(deps));
        await program.parseAsync(["node", "rig", "specs", ...args, ...(json ? ["--json"] : [])]);
        expect(requests).toEqual(paths);
        expect(process.exitCode).toBe(code >= 500 ? 2 : 1);
        if (json) {
          expect(JSON.parse(stdout.join("\n")) as unknown).toMatchObject({ ok: false, error: "refused", what_to_do: "Connect before using specs." });
        } else expect(stdout).toEqual([]);
        expect(stderr.join("\n")).not.toContain("entries.find is not a function");
        expect(stderr.join("\n").match(/Connect before using specs\./g)).toHaveLength(1);
      } finally { log.mockRestore(); error.mockRestore(); process.exitCode = previousExit; }
    },
  );
});

describe.each([400, 403, 401, 302, 503])("spec installation retains refusal guidance (status=%s)", (code) => {
  it.each(["rig review", "agent review", "library sync"].flatMap(site => [false, true].map(json => ({ site, json }))))(
    "$site keeps the daemon guidance (json=$json)", async ({ site, json }) => {
      const home = mkdtempSync(join(tmpdir(), "openrig-qa-specs-refusal-"));
      const oldHome = process.env["OPENRIG_HOME"]; process.env["OPENRIG_HOME"] = home;
      const source = join(home, "fixture.yaml"); writeFileSync(source, "name: fixture\n");
      const requests: string[] = [];
      const deps = {
        lifecycleDeps: asLifecycleDeps({
          exists: (path: string) => path === STATE_FILE,
          readFile: (path: string) => path === STATE_FILE ? JSON.stringify({ pid: 123, port: 7777, db: "test.sqlite", startedAt: "2026-05-04T00:00:00Z" }) : null,
          fetch: () => Promise.resolve({ ok: true }), isProcessAlive: () => true,
        }),
        clientFactory: () => asDaemonClient({ post: (path: string) => {
          requests.push(path);
          const refused = site === "rig review" && path === "/api/specs/review/rig" || site === "agent review" && path === "/api/specs/review/agent" || site === "library sync" && path === "/api/specs/library/sync";
          if (refused) return Promise.resolve({ status: code, data: { error: "refused", what_to_do: "Connect before installing specs." } });
          if (site !== "library sync") return Promise.resolve({ status: 400, data: { error: "invalid" } });
          return Promise.resolve({ status: 200, data: { name: "fixture" } });
        } }),
      };
      const stdout: string[] = [], stderr: string[] = [];
      const log = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => { stdout.push(args.map(String).join(" ")); });
      const error = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => { stderr.push(args.map(String).join(" ")); });
      const previousExit = process.exitCode; process.exitCode = undefined;
      try {
        const program = new Command(); program.addCommand(specsCommand(deps));
        await program.parseAsync(["node", "rig", "specs", "add", source, ...(json ? ["--json"] : [])]);
        const endpoint = site === "rig review" ? "/api/specs/review/rig" : site === "agent review" ? "/api/specs/review/agent" : "/api/specs/library/sync";
        expect(requests).toEqual(site === "rig review" ? [endpoint] : site === "agent review" ? ["/api/specs/review/rig", endpoint] : ["/api/specs/review/rig", endpoint]);
        expect(process.exitCode).toBe(code >= 500 ? 2 : 1);
        if (json) {
          expect(JSON.parse(stdout.join("\n")) as unknown).toMatchObject({ ok: false, error: "refused", what_to_do: "Connect before installing specs." });
        } else {
          expect(stdout).toEqual([]);
          expect(stderr.join("\n")).toContain(`Daemon refused the request (HTTP ${String(code)})`);
        }
        expect(stderr.join("\n").match(/Connect before installing specs\./g)).toHaveLength(1);
        expect(stderr.join("\n")).not.toContain("not a valid RigSpec");
        expect([...stdout, ...stderr].join("\n")).toContain("Connect before installing specs.");
      } finally {
        log.mockRestore(); error.mockRestore(); process.exitCode = previousExit;
        if (oldHome === undefined) delete process.env["OPENRIG_HOME"]; else process.env["OPENRIG_HOME"] = oldHome;
        rmSync(home, { recursive: true, force: true });
      }
    },
  );
});

describe("spec non-refusal failures", () => {
  it.each([false, true].flatMap(json => [false, true].map(guided => ({ json, guided }))))("keeps 503 list handling unchanged (json=%s)", async ({ json, guided }) => {
    const deps = {
      lifecycleDeps: asLifecycleDeps({
        exists: (path: string) => path === STATE_FILE,
        readFile: (path: string) => path === STATE_FILE ? JSON.stringify({ pid: 123, port: 7777, db: "test.sqlite", startedAt: "2026-05-04T00:00:00Z" }) : null,
        fetch: () => Promise.resolve({ ok: true }), isProcessAlive: () => true,
      }),
      clientFactory: () => asDaemonClient({ get: () => Promise.resolve({ status: 503, data: guided ? { what_to_do: "non-403 guidance" } : { error: "unavailable" } }) }),
    };
    const error = vi.spyOn(console, "error").mockImplementation(() => { /* noop */ });
    const previousExit = process.exitCode; process.exitCode = undefined;
    try {
      const program = new Command(); program.addCommand(specsCommand(deps));
      await program.parseAsync(["node", "rig", "specs", "ls", ...(json ? ["--json"] : [])]);
      const output = error.mock.calls.flat().join("\n");
      if (guided) {
        expect(output).toContain("what to do: non-403 guidance");
        expect(process.exitCode).toBe(2);
      } else {
        expect(output).toBe("Daemon returned HTTP 503");
        expect(process.exitCode).toBe(1);
      }
    } finally { error.mockRestore(); process.exitCode = previousExit; }
  });
});
