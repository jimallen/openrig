import { describe, expect, it, vi } from "vitest";
import { Command } from "commander";
import { execFileSync } from "node:child_process";
import { hermeticGitEnv } from "./helpers/hermetic-git-env.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addGitContext } from "../src/lib/context-git.js";
import { contextCommand } from "../src/commands/context.js";
import { STATE_FILE } from "../src/daemon-lifecycle.js";
import { asDaemonClient } from "./helpers/mock-daemon-client.js";
import { asLifecycleDeps } from "./helpers/mock-lifecycle-deps.js";

describe.each([200, 403, 401, 302, 503])("context refusal guidance (status=%s)", (code) => {
  it.each([false, true])("list retains a 403 hint without writing prose to stdout (json=%s)", async (json) => {
    const requests: string[] = [];
    const deps = {
      lifecycleDeps: asLifecycleDeps({
        exists: (path: string) => path === STATE_FILE,
        readFile: (path: string) => path === STATE_FILE ? JSON.stringify({ pid: 123, port: 7777, db: "test.sqlite", startedAt: "2026-05-04T00:00:00Z" }) : null,
        fetch: () => Promise.resolve({ ok: true }),
        isProcessAlive: () => true,
      }),
      clientFactory: () => asDaemonClient({ get: (path: string) => {
        requests.push(path);
        return Promise.resolve({ status: code, data: { error: "refused", what_to_do: "Connect before listing context packs." } });
      } }),
    };
    const stdout: string[] = [], stderr: string[] = [];
    const log = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => { stdout.push(args.map(String).join(" ")); });
    const error = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => { stderr.push(args.map(String).join(" ")); });
    const previousExit = process.exitCode; process.exitCode = undefined;
    try {
      const program = new Command(); program.addCommand(contextCommand(deps));
      await program.parseAsync(["node", "rig", "context", "list", ...(json ? ["--json"] : [])]);
      expect(requests).toEqual(["/api/context-packs/library"]);
      expect(process.exitCode).toBe(code >= 500 ? 2 : 1);
      if (json) expect(JSON.parse(stdout.join("\n")) as unknown).toMatchObject({ ok: false, error: "refused", what_to_do: "Connect before listing context packs." });
      else expect(stdout.join("\n")).toBe("");
      expect(stderr.join("\n")).toContain("Connect before listing context packs.");
    } finally { log.mockRestore(); error.mockRestore(); process.exitCode = previousExit; }
  });
});

describe.each([200, 403, 401, 302, 404, 503])("context request paths retain refusal guidance (status=%s)", (code) => {
  const pack = { name: "fixture", relativePath: "packs/fixture", sourcePath: "/fixture", sourceType: "user_file", files: [] };
  const byRef = "/api/context-packs/library/by-ref?ref=packs%2Ffixture";
  const preview = "/api/context-packs/library/by-ref/preview?ref=packs%2Ffixture";
  const address = "/api/context-packs/library/resolve-address?address=packs%2Ffixture%2Ffile";
  const resolverRows = [
    { name: "show by ref", args: ["show", "packs/fixture"], paths: [byRef] },
    { name: "show by name", args: ["show", "fixture"], paths: ["/api/context-packs/library"] },
    { name: "preview by ref", args: ["preview", "packs/fixture"], paths: [byRef] },
    { name: "preview by name", args: ["preview", "fixture"], paths: ["/api/context-packs/library"] },
    { name: "get by name", args: ["get", "fixture"], paths: ["/api/context-packs/library"] },
    { name: "profile by ref", args: ["profile", "packs/fixture", "--situation", "fresh", "--runtime", "claude-code"], paths: [byRef] },
    { name: "profile by name", args: ["profile", "fixture", "--situation", "fresh", "--runtime", "claude-code"], paths: ["/api/context-packs/library"] },
    { name: "source inspect by ref", args: ["source", "inspect", "packs/fixture"], paths: [byRef] },
    { name: "source inspect by name", args: ["source", "inspect", "fixture"], paths: ["/api/context-packs/library"] },
    { name: "source update by ref", args: ["source", "update", "packs/fixture"], paths: [byRef] },
    { name: "source update by name", args: ["source", "update", "fixture"], paths: ["/api/context-packs/library"] },
  ];
  const directRows = [
    { name: "preview body", args: ["preview", "packs/fixture"], paths: [byRef, preview] },
    { name: "get exact ref", args: ["get", "packs/fixture"], paths: [byRef] },
    { name: "get fragment", args: ["get", "packs/fixture/file#heading"], paths: ["/api/context-packs/library/resolve-address?address=packs%2Ffixture%2Ffile%23heading"] },
    { name: "get address fallback", args: ["get", "packs/fixture/file"], paths: ["/api/context-packs/library/by-ref?ref=packs%2Ffixture%2Ffile", address], fallback: true },
    { name: "get preview", args: ["get", "packs/fixture"], paths: [byRef, preview] },
    { name: "profile body", args: ["profile", "packs/fixture", "--situation", "fresh", "--runtime", "claude-code"], paths: [byRef, "/api/context-packs/library/by-ref/profile?ref=packs%2Ffixture&situation=fresh&runtime=claude"] },
    { name: "sync", args: ["sync"], paths: ["/api/context-packs/library/sync"] },
    { name: "remove", args: ["rm", "packs/fixture"], paths: [byRef] },
  ];
  it.each([...resolverRows, ...directRows].flatMap(row => [false, true].map(json => ({ ...row, json }))))(
    "$name retains guidance (json=$json)", async ({ args, paths, json, ...row }) => {
      const requests: string[] = [];
      const reply = (path: string) => {
        requests.push(path);
        if (requests.length < paths.length) return Promise.resolve("fallback" in row && row.fallback ? { status: 404, data: {} } : { status: 200, data: pack });
        return Promise.resolve({ status: code, data: { error: "refused", what_to_do: "Connect before using context." } });
      };
      const deps = {
        lifecycleDeps: asLifecycleDeps({
          exists: (path: string) => path === STATE_FILE,
          readFile: (path: string) => path === STATE_FILE ? JSON.stringify({ pid: 123, port: 7777, db: "test.sqlite", startedAt: "2026-05-04T00:00:00Z" }) : null,
          fetch: () => Promise.resolve({ ok: true }), isProcessAlive: () => true,
        }),
        clientFactory: () => asDaemonClient({ baseUrl: "http://127.0.0.1:7777", get: reply, post: reply, delete: reply }),
      };
      const stdout: string[] = [], stderr: string[] = [];
      const log = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => { stdout.push(args.map(String).join(" ")); });
      const error = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => { stderr.push(args.map(String).join(" ")); });
      const previousExit = process.exitCode; process.exitCode = undefined;
      try {
        const program = new Command(); program.addCommand(contextCommand(deps));
        await program.parseAsync(["node", "rig", "context", ...args, ...(json ? ["--json"] : [])]);
        expect(requests).toEqual(paths);
        expect(process.exitCode).toBe(code >= 500 ? 2 : 1);
        if (json) expect(JSON.parse(stdout.join("\n")) as unknown).toMatchObject({ ok: false, error: "refused", what_to_do: "Connect before using context." });
        else expect(stdout.join("\n")).toBe("");
        expect(stderr.join("\n")).toContain("Connect before using context.");
      } finally { log.mockRestore(); error.mockRestore(); process.exitCode = previousExit; }
    },
  );
});

describe.each([200, 403, 401, 302, 503])("context local operations retain sync refusal guidance (status=%s)", (code) => {
  it.each([
    { action: "compose", json: false },
    { action: "add", json: false }, { action: "add", json: true },
    { action: "source update", json: false }, { action: "source update", json: true },
  ])("$action retains guidance (json=$json)", async ({ action, json }) => {
    const home = mkdtempSync(join(tmpdir(), "openrig-context-refusal-"));
    const source = join(home, "source"), root = join(home, "library");
    mkdirSync(source);
    writeFileSync(join(source, "manifest.yaml"), "name: fixture\nversion: 1.0.0\ntaxonomy: world\nfiles: []\n");
    const oldRoot = process.env["OPENRIG_CONTEXT_ROOT"]; process.env["OPENRIG_CONTEXT_ROOT"] = root;
    if (action === "source update") {
      const git = (...args: string[]) => execFileSync("git", ["-C", source, ...args], { stdio: "pipe", env: hermeticGitEnv() });
      git("init", "-b", "main"); git("add", ".");
      git("-c", "user.name=Context Test", "-c", "user.email=context@example.invalid", "commit", "-m", "fixture");
      addGitContext(source, {}, root);
    }
    const requests: string[] = [];
    const deps = {
      lifecycleDeps: asLifecycleDeps({
        exists: (path: string) => path === STATE_FILE,
        readFile: (path: string) => path === STATE_FILE ? JSON.stringify({ pid: 123, port: 7777, db: "test.sqlite", startedAt: "2026-05-04T00:00:00Z" }) : null,
        fetch: () => Promise.resolve({ ok: true }), isProcessAlive: () => true,
      }),
      clientFactory: () => asDaemonClient({
        baseUrl: "http://127.0.0.1:7777",
        get: (path: string) => { requests.push(path); return Promise.resolve({ status: 200, data: [{ name: "fixture", relativePath: "fixture", sourcePath: join(root, "fixture"), sourceType: "user_file" }] }); },
        post: (path: string) => { requests.push(path); return Promise.resolve({ status: code, data: { error: "refused", what_to_do: "Connect before syncing context." } }); },
      }),
    };
    const stdout: string[] = [], stderr: string[] = [];
    const log = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => { stdout.push(args.map(String).join(" ")); });
    const error = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => { stderr.push(args.map(String).join(" ")); });
    const previousExit = process.exitCode; process.exitCode = undefined;
    try {
      const args = action === "compose" ? ["compose", "--out", "fixture", "--from", join(source, "manifest.yaml")]
        : action === "add" ? ["add", source] : ["source", "update", "fixture"];
      const program = new Command(); program.addCommand(contextCommand(deps));
      await program.parseAsync(["node", "rig", "context", ...args, ...(json ? ["--json"] : [])]);
      const endpoint = action === "compose" ? "/api/context-packs/library/compose" : "/api/context-packs/library/sync";
      expect(requests.at(-1)).toBe(endpoint);
      expect(process.exitCode).toBe(code >= 500 ? 2 : 1);
      if (action === "add") {
        if (json) {
          const parsed = JSON.parse(stdout.join("\n")) as Record<string, unknown>;
          expect(parsed).toMatchObject({ ok: false, error: "refused", what_to_do: "Connect before syncing context." });
          expect(typeof parsed["installedAt"]).toBe("string");
        } else {
          expect(stdout.join("\n")).toContain("Installed at");
        }
      } else if (json) {
        expect(JSON.parse(stdout.join("\n")) as unknown).toMatchObject({ ok: false, error: "refused", what_to_do: "Connect before syncing context." });
      }
      expect(stderr.join("\n").match(/Connect before syncing context\./g)).toHaveLength(1);
    } finally {
      log.mockRestore(); error.mockRestore(); process.exitCode = previousExit;
      if (oldRoot === undefined) delete process.env["OPENRIG_CONTEXT_ROOT"]; else process.env["OPENRIG_CONTEXT_ROOT"] = oldRoot;
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("context non-refusal failures", () => {
  it.each([false, true].flatMap(json => [false, true].map(guided => ({ json, guided }))))("keeps 503 list handling unchanged (json=%s)", async ({ json, guided }) => {
    const deps = {
      lifecycleDeps: asLifecycleDeps({
        exists: (path: string) => path === STATE_FILE,
        readFile: (path: string) => path === STATE_FILE ? JSON.stringify({ pid: 123, port: 7777, db: "test.sqlite", startedAt: "2026-05-04T00:00:00Z" }) : null,
        fetch: () => Promise.resolve({ ok: true }), isProcessAlive: () => true,
      }),
      clientFactory: () => asDaemonClient({ get: () => Promise.resolve({ status: 503, data: guided ? { what_to_do: "not a refusal hint" } : { error: "unavailable" } }) }),
    };
    const error = vi.spyOn(console, "error").mockImplementation(() => { /* noop */ });
    const previousExit = process.exitCode; process.exitCode = undefined;
    try {
      const program = new Command(); program.addCommand(contextCommand(deps));
      await program.parseAsync(["node", "rig", "context", "list", ...(json ? ["--json"] : [])]);
      const output = error.mock.calls.flat().join("\n");
      if (guided) {
        expect(output).toContain("what to do: not a refusal hint");
        expect(process.exitCode).toBe(2);
      } else {
        expect(output).toBe("Daemon returned HTTP 503");
        expect(process.exitCode).toBe(1);
      }
    } finally { error.mockRestore(); process.exitCode = previousExit; }
  });
});

it("reports a cross-origin redirect withholding on a non-403 error as a JSON refusal document", async () => {
  const body = { error: "refused", withheld_reason: "cross-origin-redirect" };
  const deps = {
    lifecycleDeps: asLifecycleDeps({
      exists: (path: string) => path === STATE_FILE,
      readFile: (path: string) => path === STATE_FILE ? JSON.stringify({ pid: 123, port: 7777, db: "test.sqlite", startedAt: "2026-05-04T00:00:00Z" }) : null,
      fetch: () => Promise.resolve({ ok: true }), isProcessAlive: () => true,
    }),
    clientFactory: () => asDaemonClient({ get: () => Promise.resolve({ status: 401, data: body }) }),
  };
  const stdout: string[] = [], stderr: string[] = [];
  const log = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => { stdout.push(args.map(String).join(" ")); });
  const error = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => { stderr.push(args.map(String).join(" ")); });
  const previousExit = process.exitCode; process.exitCode = undefined;
  try {
    const program = new Command(); program.addCommand(contextCommand(deps));
    await program.parseAsync(["node", "rig", "context", "list", "--json"]);
    expect(JSON.parse(stdout.join("\n")) as unknown).toMatchObject({ ok: false, ...body });
    expect(process.exitCode).toBe(1);
    expect(stderr.join("\n")).toContain("The credential was not sent after a redirect to a different origin.");
  } finally { log.mockRestore(); error.mockRestore(); process.exitCode = previousExit; }
});

it.each([302, 200])("refuses body guidance even on successful HTTP status (status=%s)", async (code) => {
  const hint = "Connect before listing context packs.";
  const data = code === 200 ? Object.assign([], { what_to_do: hint }) : { error: "redirect", what_to_do: hint };
  const deps = {
    lifecycleDeps: asLifecycleDeps({
      exists: (path: string) => path === STATE_FILE,
      readFile: (path: string) => path === STATE_FILE ? JSON.stringify({ pid: 123, port: 7777, db: "test.sqlite", startedAt: "2026-05-04T00:00:00Z" }) : null,
      fetch: () => Promise.resolve({ ok: true }), isProcessAlive: () => true,
    }),
    clientFactory: () => asDaemonClient({ get: () => Promise.resolve({ status: code, data }) }),
  };
  const stdout: string[] = [], stderr: string[] = [];
  const log = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => { stdout.push(args.map(String).join(" ")); });
  const error = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => { stderr.push(args.map(String).join(" ")); });
  const previousExit = process.exitCode; process.exitCode = undefined;
  try {
    const program = new Command(); program.addCommand(contextCommand(deps));
    await program.parseAsync(["node", "rig", "context", "list", "--json"]);
    expect(stderr.join("\n").match(/Connect before listing context packs\./g)).toHaveLength(1);
    if (code === 302) expect(JSON.parse(stdout.join("\n")) as unknown).toMatchObject({ ok: false, error: "redirect", what_to_do: hint });
    else expect(stdout).toEqual([]);
    expect(process.exitCode).toBe(1);
  } finally { log.mockRestore(); error.mockRestore(); process.exitCode = previousExit; }
});
