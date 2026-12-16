// workspaces-ob79.13..16: close-out unit on top of hwzc + 3ncu stack.
// Covers:
//   - ob79.15 (FIRST): rig daemon stop / start refuse on guided /healthz refusal without killing PID or spawning.
//   - ob79.13: rig up human guided 2xx refuses (never exits 0), and rig up inspect / rig down nodes pre-flight probes stop on guided refusal before mutating POST.
//   - ob79.14: rig whoami --all-hosts and rig ps --all-hosts emit top-level JSON refusal contract + stderr hint + daemon error token while preserving healthy hosts.
//   - ob79.16: db, host, start, and host-readiness never truncate withheld_reason-only guidance via .slice("what to do: ".length).
import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Command } from "commander";
import { daemonCommand } from "../src/commands/daemon.js";
import { dbCommand } from "../src/commands/db.js";
import { downCommand } from "../src/commands/down.js";
import { doctorLegs } from "../src/commands/host.js";
import { psCommand, type PsDeps } from "../src/commands/ps.js";
import { startCommand, type StartDeps } from "../src/commands/start.js";
import { upCommand } from "../src/commands/up.js";
import { whoamiCommand } from "../src/commands/whoami.js";
import { importGitHubBundle } from "../src/lib/bundle-source.js";
import { STATE_FILE, stopDaemon, startDaemon } from "../src/daemon-lifecycle.js";
import { GuidedHealthRefusalError, WITHHELD_CROSS_ORIGIN_SENTENCE } from "../src/daemon-refusal.js";
import { fetchDaemonHostRows } from "../src/host-readiness.js";
import { asDaemonClient } from "./helpers/mock-daemon-client.js";
import { asLifecycleDeps } from "./helpers/mock-lifecycle-deps.js";

vi.mock("../src/lib/bundle-source.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/lib/bundle-source.js")>(),
  importGitHubBundle: vi.fn(),
}));

const GUIDED_HINT = "Reconnect via tailnet ob79-gap-unique-hint.";
const GUIDED_403 = {
  error: "outside_tailnet",
  what_failed: "peer trust denied",
  what_to_do: GUIDED_HINT,
} as const;
const WITHHELD_401 = {
  error: "seat_credential_required",
  withheld_reason: "cross-origin-redirect",
} as const;

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runningLifecycleDeps() {
  return asLifecycleDeps({
    exists: (p: string) => p === STATE_FILE,
    readFile: (p: string) =>
      p === STATE_FILE ? JSON.stringify({ pid: 424242, port: 7433, host: "127.0.0.1", db: "fixture.sqlite", startedAt: "2026-12-08T00:00:00Z" }) : null,
    isProcessAlive: () => true,
    fetch: () => Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve(JSON.stringify({ ok: true })) }),
  });
}

async function captureCli(fn: () => Promise<void>): Promise<{ stdout: string; stderr: string; exitCode: number | undefined }> {
  const stdoutLines: string[] = [];
  const stderrLines: string[] = [];
  const logSpy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => { stdoutLines.push(args.map(String).join(" ")); });
  const errSpy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => { stderrLines.push(args.map(String).join(" ")); });
  const prevExit = process.exitCode;
  process.exitCode = undefined;
  try {
    await fn();
    const exitCode = typeof process.exitCode === "number" ? process.exitCode : undefined;
    return { stdout: stdoutLines.join("\n"), stderr: stderrLines.join("\n"), exitCode };
  } finally {
    logSpy.mockRestore();
    errSpy.mockRestore();
    process.exitCode = prevExit;
  }
}

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let pos = 0;
  for (;;) {
    const idx = haystack.indexOf(needle, pos);
    if (idx < 0) return count;
    count++;
    pos = idx + needle.length;
  }
}

function clearSeatEnv(): void {
  for (const key of ["OPENRIG_SESSION_NAME", "RIGGED_SESSION_NAME", "OPENRIG_NODE_ID", "RIGGED_NODE_ID", "OPENRIG_SEAT_CREDENTIAL"]) {
    vi.stubEnv(key, "");
  }
  delete process.env["OPENRIG_SESSION_NAME"];
  delete process.env["RIGGED_SESSION_NAME"];
  delete process.env["OPENRIG_NODE_ID"];
  delete process.env["RIGGED_NODE_ID"];
  delete process.env["OPENRIG_SEAT_CREDENTIAL"];
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  process.exitCode = undefined;
});

describe("workspaces-ob79.15: daemon stop and start refuse on guided /healthz refusal without killing PID or spawning", () => {
  it.each([
    { label: "403 what_to_do", status: 403, body: GUIDED_403, expectedHint: `what to do: ${GUIDED_HINT}`, expectedError: "outside_tailnet" },
    { label: "307 redirect what_to_do", status: 307, body: GUIDED_403, expectedHint: `what to do: ${GUIDED_HINT}`, expectedError: "outside_tailnet" },
    { label: "401 withheld_reason", status: 401, body: WITHHELD_401, expectedHint: WITHHELD_CROSS_ORIGIN_SENTENCE, expectedError: "seat_credential_required" },
  ])("stopDaemon aborts with GuidedHealthRefusalError before SIGTERM on /healthz $label", async ({ status, body, expectedError }) => {
    clearSeatEnv();
    const kill = vi.fn();
    const removeFile = vi.fn();
    const deps = asLifecycleDeps({
      exists: (p: string) => p === STATE_FILE,
      readFile: (p: string) =>
        p === STATE_FILE ? JSON.stringify({ pid: 999999, port: 7433, host: "127.0.0.1", db: "fixture.sqlite", startedAt: "2026-12-08T00:00:00Z" }) : null,
      isProcessAlive: () => true,
      kill,
      removeFile,
      fetch: () => Promise.resolve({ ok: false, status, text: () => Promise.resolve(JSON.stringify(body)) }),
    });
    await expect(stopDaemon(deps)).rejects.toBeInstanceOf(GuidedHealthRefusalError);
    expect(kill).not.toHaveBeenCalled();
    expect(removeFile).not.toHaveBeenCalled();
    try {
      await stopDaemon(deps);
    } catch (err) {
      expect(err).toBeInstanceOf(GuidedHealthRefusalError);
      expect((err as GuidedHealthRefusalError).refusal["error"]).toBe(expectedError);
    }
  });

  it.each([
    { label: "403 what_to_do", status: 403, body: GUIDED_403, expectedHint: `what to do: ${GUIDED_HINT}`, expectedError: "outside_tailnet" },
    { label: "401 withheld_reason", status: 401, body: WITHHELD_401, expectedHint: WITHHELD_CROSS_ORIGIN_SENTENCE, expectedError: "seat_credential_required" },
  ])("rig daemon stop prints guided /healthz refusal and never sends SIGTERM ($label)", async ({ status, body, expectedHint, expectedError }) => {
    clearSeatEnv();
    const kill = vi.fn();
    const deps = asLifecycleDeps({
      exists: (p: string) => p === STATE_FILE,
      readFile: (p: string) =>
        p === STATE_FILE ? JSON.stringify({ pid: 999999, port: 7433, host: "127.0.0.1", db: "fixture.sqlite", startedAt: "2026-12-08T00:00:00Z" }) : null,
      isProcessAlive: () => true,
      kill,
      fetch: () => Promise.resolve({ ok: false, status, text: () => Promise.resolve(JSON.stringify(body)) }),
    });
    const prog = new Command().addCommand(daemonCommand(deps));
    const out = await captureCli(() => prog.parseAsync(["node", "rig", "daemon", "stop"]).then(() => { /* noop */ }));
    expect(kill).not.toHaveBeenCalled();
    expect(out.exitCode).toBe(1);
    expect(out.stderr).toContain(expectedError);
    expect(countOccurrences(out.stderr, expectedHint)).toBe(1);
  });

  it("stopDaemon aborts with GuidedHealthRefusalError even when state file is absent and port listener refuses /healthz", async () => {
    clearSeatEnv();
    vi.stubEnv("OPENRIG_PORT", "7433");
    const kill = vi.fn();
    const deps = asLifecycleDeps({
      exists: () => false,
      readFile: () => null,
      isProcessAlive: () => false,
      kill,
      fetch: () => Promise.resolve({ ok: false, status: 403, text: () => Promise.resolve(JSON.stringify(GUIDED_403)) }),
    });
    await expect(stopDaemon(deps)).rejects.toBeInstanceOf(GuidedHealthRefusalError);
    expect(kill).not.toHaveBeenCalled();
  });

  it("startDaemon aborts with GuidedHealthRefusalError instead of throwing generic Daemon already running", async () => {
    clearSeatEnv();
    const spawn = vi.fn();
    const deps = asLifecycleDeps({
      exists: (p: string) => p === STATE_FILE,
      readFile: (p: string) =>
        p === STATE_FILE ? JSON.stringify({ pid: 999999, port: 7433, host: "127.0.0.1", db: "fixture.sqlite", startedAt: "2026-12-08T00:00:00Z" }) : null,
      isProcessAlive: () => true,
      acquireStartLock: () => ({ release: () => { /* noop */ }, recordChild: () => { /* noop */ } }),
      ownDaemonEndpoint: () => ({ kind: "test", host: "127.0.0.1", port: 7433, url: "http://127.0.0.1:7433" }),
      spawn,
      fetch: () => Promise.resolve({ ok: false, status: 403, text: () => Promise.resolve(JSON.stringify(GUIDED_403)) }),
    });
    await expect(startDaemon({ port: 7433, portExplicit: true, host: "127.0.0.1", db: "fixture.sqlite" }, deps)).rejects.toBeInstanceOf(GuidedHealthRefusalError);
    expect(spawn).not.toHaveBeenCalled();

    const noStateDeps = asLifecycleDeps({
      exists: () => false,
      readFile: () => null,
      isProcessAlive: () => false,
      acquireStartLock: () => ({ release: () => { /* noop */ }, recordChild: () => { /* noop */ } }),
      ownDaemonEndpoint: () => ({ kind: "test", host: "127.0.0.1", port: 7433, url: "http://127.0.0.1:7433" }),
      spawn,
      fetch: () => Promise.resolve({ ok: false, status: 401, text: () => Promise.resolve(JSON.stringify(WITHHELD_401)) }),
    });
    await expect(startDaemon({ port: 7433, portExplicit: true, host: "127.0.0.1", db: "fixture.sqlite" }, noStateDeps)).rejects.toBeInstanceOf(GuidedHealthRefusalError);
    expect(spawn).not.toHaveBeenCalled();
  });

  it("rig daemon start prints guided /healthz refusal and never spawns", async () => {
    clearSeatEnv();
    const spawn = vi.fn();
    const deps = asLifecycleDeps({
      exists: (p: string) => p === STATE_FILE,
      readFile: (p: string) =>
        p === STATE_FILE ? JSON.stringify({ pid: 999999, port: 7433, host: "127.0.0.1", db: "fixture.sqlite", startedAt: "2026-12-08T00:00:00Z" }) : null,
      isProcessAlive: () => true,
      spawn,
      fetch: () => Promise.resolve({ ok: false, status: 401, text: () => Promise.resolve(JSON.stringify(WITHHELD_401)) }),
    });
    const prog = new Command().addCommand(daemonCommand(deps));
    const out = await captureCli(() => prog.parseAsync(["node", "rig", "daemon", "start", "--port", "7433"]).then(() => { /* noop */ }));
    expect(spawn).not.toHaveBeenCalled();
    expect(out.exitCode).toBe(1);
    expect(out.stderr).toContain("seat_credential_required");
    expect(countOccurrences(out.stderr, WITHHELD_CROSS_ORIGIN_SENTENCE)).toBe(1);
  });
});

describe("workspaces-ob79.13: rig up human guided 2xx and up/down pre-flight inspect/nodes stop on guided refusal", () => {
  it("rig up <local-file> human mode refuses guided 200 on POST /api/up (never exits 0)", async () => {
    const dir = makeTempDir("ob79-13-up-");
    const specFile = path.join(dir, "rig.yaml");
    fs.writeFileSync(specFile, "name: demo\n");
    const deps = {
      lifecycleDeps: runningLifecycleDeps(),
      clientFactory: () => asDaemonClient({
        get: () => Promise.resolve({ status: 200, data: { installRoot: "/nonexistent" } }),
        post: () => Promise.resolve({ status: 200, data: GUIDED_403 }),
      }),
    };
    const prog = new Command().addCommand(upCommand(deps));
    const out = await captureCli(() => prog.parseAsync(["node", "rig", "up", specFile]).then(() => { /* noop */ }));
    expect(out.exitCode).toBe(1);
    expect(out.stdout).not.toContain("Status:");
    expect(out.stderr).toContain("outside_tailnet");
    expect(countOccurrences(out.stderr, `what to do: ${GUIDED_HINT}`)).toBe(1);
  });

  it.each([
    { label: "403 what_to_do", status: 403, body: GUIDED_403, expectedHint: `what to do: ${GUIDED_HINT}`, expectedError: "outside_tailnet" },
    { label: "200 what_to_do", status: 200, body: GUIDED_403, expectedHint: `what to do: ${GUIDED_HINT}`, expectedError: "outside_tailnet" },
    { label: "401 withheld_reason", status: 401, body: WITHHELD_401, expectedHint: WITHHELD_CROSS_ORIGIN_SENTENCE, expectedError: "seat_credential_required" },
  ].flatMap((entry) => [false, true].map((json) => ({ ...entry, json }))))(
    "rig up <bundle> stops on /api/bundles/inspect guided refusal ($label, json=$json) before POST /api/up",
    async ({ status, body, expectedHint, expectedError, json }) => {
      const dir = makeTempDir("ob79-13-bundle-");
      const bundleDir = path.join(dir, "demo.rigbundle");
      fs.mkdirSync(bundleDir);
      const posts: string[] = [];
      const deps = {
        lifecycleDeps: runningLifecycleDeps(),
        clientFactory: () => asDaemonClient({
          get: () => Promise.resolve({ status: 200, data: [] }),
          post: (route: string) => {
            posts.push(route);
            if (route === "/api/bundles/inspect") return Promise.resolve({ status, data: body });
            return Promise.resolve({ status: 200, data: { status: "running" } });
          },
        }),
      };
      const prog = new Command().addCommand(upCommand(deps));
      const out = await captureCli(() => prog.parseAsync(["node", "rig", "up", bundleDir, ...(json ? ["--json"] : [])]).then(() => { /* noop */ }));
      expect(posts).toEqual(["/api/bundles/inspect"]);
      expect(out.exitCode).toBe(1);
      expect(countOccurrences(out.stderr, expectedHint)).toBe(1);
      const combined = `${out.stdout}\n${out.stderr}`;
      expect(combined).toContain(expectedError);
      if (json) {
        expect(JSON.parse(out.stdout) as unknown).toMatchObject({ ok: false, error: expectedError });
      }
    },
  );

  it.each([
    { label: "403 what_to_do", status: 403, body: GUIDED_403, expectedHint: `what to do: ${GUIDED_HINT}`, expectedError: "outside_tailnet" },
    { label: "200 what_to_do", status: 200, body: GUIDED_403, expectedHint: `what to do: ${GUIDED_HINT}`, expectedError: "outside_tailnet" },
    { label: "401 withheld_reason", status: 401, body: WITHHELD_401, expectedHint: WITHHELD_CROSS_ORIGIN_SENTENCE, expectedError: "seat_credential_required" },
  ])("rig down <rig> stops on /api/rigs/:id/nodes guided refusal ($label) before POST /api/down", async ({ status, body, expectedHint, expectedError }) => {
    const posts: string[] = [];
    const deps = {
      lifecycleDeps: runningLifecycleDeps(),
      clientFactory: () => asDaemonClient({
        get: (route: string) => {
          if (route.startsWith("/api/rigs/summary")) return Promise.resolve({ status: 200, data: [{ id: "rig-1", name: "my-rig" }] });
          if (route === "/api/rigs/rig-1/nodes") return Promise.resolve({ status, data: body });
          return Promise.resolve({ status: 200, data: [] });
        },
        post: (route: string) => {
          posts.push(route);
          return Promise.resolve({ status: 200, data: { rigId: "rig-1", sessionsKilled: 0, snapshotId: null, deleted: false, deleteBlocked: false, alreadyStopped: false, errors: [] } });
        },
      }),
    };
    const prog = new Command().addCommand(downCommand(deps));
    const out = await captureCli(() => prog.parseAsync(["node", "rig", "down", "my-rig"]).then(() => { /* noop */ }));
    expect(posts).toEqual([]);
    expect(out.exitCode).toBe(1);
    expect(out.stderr).toContain(expectedError);
    expect(countOccurrences(out.stderr, expectedHint)).toBe(1);
  });

  it.each([200, 201])("rig up <github-url> human mode refuses guided HTTP %s on POST /api/bundles/install (never exits 0)", async (status) => {
    const posts: string[] = [];
    const post = vi.fn((route: string) => {
      posts.push(route);
      if (route === "/api/bundles/inspect") return Promise.resolve({ status: 200, data: { manifest: {}, digestValid: true } });
      return Promise.resolve({ status, data: GUIDED_403 });
    });
    vi.mocked(importGitHubBundle).mockResolvedValue({
      client: asDaemonClient({ post }),
      bundlePath: "/retained/demo.rigbundle",
      res: { status: 201, data: { archiveHash: "abc123" } },
    });
    const prog = new Command().addCommand(upCommand({
      lifecycleDeps: runningLifecycleDeps(),
      clientFactory: () => { throw new Error("must reuse prepared client"); },
    }));
    const out = await captureCli(() => prog.parseAsync(["node", "rig", "up", "https://github.com/example/team/tree/main/rig"]).then(() => { /* noop */ }));
    expect(posts).toEqual(["/api/bundles/inspect", "/api/bundles/install"]);
    expect(out.exitCode).toBe(1);
    expect(out.stdout).not.toContain("Status:");
    expect(out.stderr).toContain(`HTTP ${String(status)}`);
    expect(out.stderr).toContain("outside_tailnet");
    expect(countOccurrences(out.stderr, `what to do: ${GUIDED_HINT}`)).toBe(1);
  });

  it.each([
    { label: "403 what_to_do", status: 403, body: GUIDED_403, expectedHint: `what to do: ${GUIDED_HINT}`, expectedError: "outside_tailnet" },
    { label: "401 withheld_reason", status: 401, body: WITHHELD_401, expectedHint: WITHHELD_CROSS_ORIGIN_SENTENCE, expectedError: "seat_credential_required" },
    { label: "307 redirect what_to_do", status: 307, body: GUIDED_403, expectedHint: `what to do: ${GUIDED_HINT}`, expectedError: "outside_tailnet" },
    { label: "200 what_to_do", status: 200, body: GUIDED_403, expectedHint: `what to do: ${GUIDED_HINT}`, expectedError: "outside_tailnet" },
  ].flatMap((entry) => [false, true].map((json) => ({ ...entry, json }))))(
    "rig up <github-url> stops on /api/bundles/inspect guided refusal ($label, json=$json) before POST /api/bundles/install",
    async ({ status, body, expectedHint, expectedError, json }) => {
      const posts: string[] = [];
      const post = vi.fn((route: string) => {
        posts.push(route);
        if (route === "/api/bundles/inspect") return Promise.resolve({ status, data: body });
        return Promise.resolve({ status: 201, data: { status: "completed" } });
      });
      vi.mocked(importGitHubBundle).mockResolvedValue({
        client: asDaemonClient({ post }),
        bundlePath: "/retained/demo.rigbundle",
        res: { status: 201, data: { archiveHash: "abc123" } },
      });
      const prog = new Command().addCommand(upCommand({
        lifecycleDeps: runningLifecycleDeps(),
        clientFactory: () => { throw new Error("must reuse prepared client"); },
      }));
      const out = await captureCli(() =>
        prog.parseAsync(["node", "rig", "up", "https://github.com/example/team/tree/main/rig", ...(json ? ["--json"] : [])]).then(() => { /* noop */ }),
      );
      expect(posts).toEqual(["/api/bundles/inspect"]);
      expect(out.exitCode).toBe(1);
      expect(countOccurrences(out.stderr, expectedHint)).toBe(1);
      if (json) {
        expect(JSON.parse(out.stdout) as unknown).toMatchObject({ ok: false, error: expectedError });
      } else {
        expect(out.stderr).toContain(`HTTP ${String(status)}`);
        expect(out.stderr).toContain(expectedError);
      }
    },
  );

  it.each([
    { label: "401 withheld_reason", status: 401, body: WITHHELD_401, expectedHint: WITHHELD_CROSS_ORIGIN_SENTENCE, expectedError: "seat_credential_required" },
    { label: "403 what_to_do", status: 403, body: GUIDED_403, expectedHint: `what to do: ${GUIDED_HINT}`, expectedError: "outside_tailnet" },
    { label: "307 redirect what_to_do", status: 307, body: GUIDED_403, expectedHint: `what to do: ${GUIDED_HINT}`, expectedError: "outside_tailnet" },
    { label: "200 what_to_do", status: 200, body: GUIDED_403, expectedHint: `what to do: ${GUIDED_HINT}`, expectedError: "outside_tailnet" },
  ].flatMap((entry) => [false, true].map((json) => ({ ...entry, json }))))(
    "rig up <bundle> --host stops on /api/bundles/inspect guided refusal with real HTTP status ($label, json=$json) before POST /api/up",
    async ({ status, body, expectedHint, expectedError, json }) => {
      const posts: string[] = [];
      const deps = {
        lifecycleDeps: runningLifecycleDeps(),
        hostRegistryLoader: () => ({
          ok: true as const,
          registry: { hosts: [{ id: "remote-h", transport: "http" as const, url: "http://remote-h.example.invalid:7433" }] },
        }),
        clientFactory: () => asDaemonClient({
          post: (route: string) => {
            posts.push(route);
            if (route === "/api/bundles/inspect") return Promise.resolve({ status, data: body });
            return Promise.resolve({ status: 200, data: { status: "running" } });
          },
        }),
      };
      const prog = new Command().addCommand(upCommand(deps));
      const out = await captureCli(() =>
        prog.parseAsync(["node", "rig", "up", "/remote/demo.rigbundle", "--host", "remote-h", ...(json ? ["--json"] : [])]).then(() => { /* noop */ }),
      );
      expect(posts).toEqual(["/api/bundles/inspect"]);
      expect(out.exitCode).toBe(1);
      expect(countOccurrences(out.stderr, expectedHint)).toBe(1);
      if (json) {
        expect(JSON.parse(out.stdout) as unknown).toMatchObject({ ok: false, error: expectedError });
      } else {
        expect(out.stderr).toContain(`HTTP ${String(status)}`);
        expect(out.stderr).not.toContain("HTTP 500");
        expect(out.stderr).toContain(expectedError);
      }
    },
  );

  it.each([
    { label: "401 withheld_reason", status: 401, body: WITHHELD_401, expectedHint: WITHHELD_CROSS_ORIGIN_SENTENCE, expectedError: "seat_credential_required" },
    { label: "403 what_to_do", status: 403, body: GUIDED_403, expectedHint: `what to do: ${GUIDED_HINT}`, expectedError: "outside_tailnet" },
    { label: "307 redirect what_to_do", status: 307, body: GUIDED_403, expectedHint: `what to do: ${GUIDED_HINT}`, expectedError: "outside_tailnet" },
    { label: "200 what_to_do", status: 200, body: GUIDED_403, expectedHint: `what to do: ${GUIDED_HINT}`, expectedError: "outside_tailnet" },
  ])("rig down <rig> --host stops on /api/rigs/:id/nodes guided refusal with real HTTP status ($label) before POST /api/down", async ({ status, body, expectedHint, expectedError }) => {
    const posts: string[] = [];
    const deps = {
      lifecycleDeps: runningLifecycleDeps(),
      hostRegistryLoader: () => ({
        ok: true as const,
        registry: { hosts: [{ id: "remote-h", transport: "http" as const, url: "http://remote-h.example.invalid:7433" }] },
      }),
      clientFactory: () => asDaemonClient({
        get: (route: string) => {
          if (route === "/api/ps?includeArchived=true") return Promise.resolve({ status: 200, data: [{ rigId: "rig-1", name: "my-rig" }] });
          if (route === "/api/rigs/rig-1/nodes") return Promise.resolve({ status, data: body });
          return Promise.resolve({ status: 200, data: [] });
        },
        post: (route: string) => {
          posts.push(route);
          return Promise.resolve({ status: 200, data: { rigId: "rig-1", sessionsKilled: 0, snapshotId: null, deleted: false, deleteBlocked: false, alreadyStopped: false, errors: [] } });
        },
      }),
    };
    const prog = new Command().addCommand(downCommand(deps));
    const out = await captureCli(() => prog.parseAsync(["node", "rig", "down", "my-rig", "--host", "remote-h"]).then(() => { /* noop */ }));
    expect(posts).toEqual([]);
    expect(out.exitCode).toBe(1);
    expect(out.stderr).toContain(`HTTP ${String(status)}`);
    expect(out.stderr).toContain(expectedError);
    expect(countOccurrences(out.stderr, expectedHint)).toBe(1);
  });
});

describe("workspaces-ob79.14: whoami --all-hosts and ps --all-hosts emit refusal contract + stderr hint + error token", () => {
  it.each([
    { label: "403 what_to_do", status: 403, body: GUIDED_403, expectedHint: `what to do: ${GUIDED_HINT}`, expectedError: "outside_tailnet" },
    { label: "401 withheld_reason", status: 401, body: WITHHELD_401, expectedHint: WITHHELD_CROSS_ORIGIN_SENTENCE, expectedError: "seat_credential_required" },
  ].flatMap((entry) => [false, true].map((json) => ({ ...entry, json }))))(
    "rig whoami --all-hosts surfaces refusal contract ($label, json=$json) while preserving healthy hosts",
    async ({ status, body, expectedHint, expectedError, json }) => {
      const home = makeTempDir("ob79-14-whoami-");
      const hostsPath = path.join(home, "hosts.yaml");
      fs.writeFileSync(
        hostsPath,
        [
          "version: 1",
          "hosts:",
          "  - id: good-host",
          "    transport: http",
          "    url: http://good.example.invalid:7433",
          "  - id: bad-host",
          "    transport: http",
          "    url: http://bad.example.invalid:7433",
          "",
        ].join("\n"),
        { mode: 0o600 },
      );
      vi.stubEnv("OPENRIG_HOME", home);
      const deps = {
        lifecycleDeps: runningLifecycleDeps(),
        clientFactory: (url: string) => asDaemonClient({
          get: (route: string) => {
            if (url.includes("bad.example.invalid")) return Promise.resolve({ status, data: body });
            if (route === "/api/info") return Promise.resolve({ status: 200, data: { installRoot: "/opt/openrig" } });
            return Promise.resolve({ status: 200, data: [] });
          },
        }),
      };
      const prog = new Command().addCommand(whoamiCommand(deps));
      const out = await captureCli(() => prog.parseAsync(["node", "rig", "whoami", "--all-hosts", ...(json ? ["--json"] : [])]).then(() => { /* noop */ }));
      expect(out.exitCode).toBe(3);
      expect(countOccurrences(out.stderr, expectedHint)).toBe(1);
      expect(`${out.stdout}\n${out.stderr}`).toContain(expectedError);
      if (json) {
        const parsed = JSON.parse(out.stdout) as { ok?: boolean; error?: string; hosts?: { host: string; ok: boolean; error?: string }[] };
        expect(parsed).toMatchObject({ ok: false, error: expectedError });
        expect(parsed.hosts?.find((h) => h.host === "good-host")?.ok).toBe(true);
        expect(parsed.hosts?.find((h) => h.host === "bad-host")?.error).toContain(expectedError);
      }
    },
  );

  it.each([
    { label: "403 what_to_do", status: 403, body: GUIDED_403, expectedHint: `what to do: ${GUIDED_HINT}`, expectedError: "outside_tailnet" },
    { label: "401 withheld_reason", status: 401, body: WITHHELD_401, expectedHint: WITHHELD_CROSS_ORIGIN_SENTENCE, expectedError: "seat_credential_required" },
  ].flatMap((entry) => [false, true].map((json) => ({ ...entry, json }))))(
    "rig ps --all-hosts surfaces refusal contract ($label, json=$json) while preserving healthy host items",
    async ({ status, body, expectedHint, expectedError, json }) => {
      const home = makeTempDir("ob79-14-ps-");
      const hostsPath = path.join(home, "hosts.yaml");
      fs.writeFileSync(
        hostsPath,
        [
          "version: 1",
          "hosts:",
          "  - id: good-host",
          "    transport: http",
          "    url: http://good.example.invalid:7433",
          "  - id: bad-host",
          "    transport: http",
          "    url: http://bad.example.invalid:7433",
          "",
        ].join("\n"),
        { mode: 0o600 },
      );
      vi.stubEnv("OPENRIG_HOME", home);
      const deps: PsDeps = {
        lifecycleDeps: runningLifecycleDeps(),
        clientFactory: (url: string) => asDaemonClient({
          get: () => {
            if (url.includes("bad.example.invalid")) return Promise.resolve({ status, data: body });
            return Promise.resolve({ status: 200, data: [{ rigId: "rig-ok", name: "alpha", status: "running", nodeCount: 1, runningCount: 1 }] });
          },
        }),
      };
      const prog = new Command().addCommand(psCommand(deps));
      const out = await captureCli(() => prog.parseAsync(["node", "rig", "ps", "--all-hosts", ...(json ? ["--json"] : [])]).then(() => { /* noop */ }));
      expect(out.exitCode).toBe(3);
      expect(countOccurrences(out.stderr, expectedHint)).toBe(1);
      expect(`${out.stdout}\n${out.stderr}`).toContain(expectedError);
      if (json) {
        const parsed = JSON.parse(out.stdout) as { ok?: boolean; error?: string; items?: unknown[]; hosts?: { hostId: string; status: string; error?: string }[] };
        expect(parsed).toMatchObject({ ok: false, error: expectedError });
        expect(parsed.items).toHaveLength(1);
        expect(parsed.hosts?.find((h) => h.hostId === "good-host")?.status).toBe("ok");
        expect(parsed.hosts?.find((h) => h.hostId === "bad-host")?.error).toContain(expectedError);
      }
    },
  );
});

describe("workspaces-ob79.16: withheld_reason-only guidance is never truncated by .slice('what to do: '.length)", () => {
  it("host.ts doctorLegs keeps full withheld_reason sentence on healthz and /api/ps 401 refusals", async () => {
    const httpHost = { id: "remote-a", transport: "http" as const, url: "http://remote.example.invalid:7433" };
    const refusedHealthRows = await doctorLegs(
      httpHost,
      {
        run: vi.fn(),
        httpGet: () => Promise.resolve({ status: 401, body: JSON.stringify(WITHHELD_401) }),
        tcpProbe: () => Promise.resolve("open"),
      },
      () => { /* noop */ },
    );
    expect(refusedHealthRows[0]?.fix).toBe(WITHHELD_CROSS_ORIGIN_SENTENCE);

    const refusedHealthNoCallback = await doctorLegs(httpHost, {
      run: vi.fn(),
      httpGet: () => Promise.resolve({ status: 401, body: JSON.stringify(WITHHELD_401) }),
      tcpProbe: () => Promise.resolve("open"),
    });
    expect(refusedHealthNoCallback[0]?.fix).toBe(WITHHELD_CROSS_ORIGIN_SENTENCE);

    const refusedPsRows = await doctorLegs(
      httpHost,
      {
        run: vi.fn(),
        httpGet: (url: string) => Promise.resolve(
          url.endsWith("/healthz")
            ? { status: 200, body: JSON.stringify({ ok: true }) }
            : { status: 401, body: JSON.stringify(WITHHELD_401) },
        ),
        tcpProbe: () => Promise.resolve("open"),
      },
      () => { /* noop */ },
    );
    expect(refusedPsRows.find((r) => r.step === "remote-identity")?.fix).toBe(WITHHELD_CROSS_ORIGIN_SENTENCE);
  });

  it("host-readiness.ts fetchDaemonHostRows keeps full withheld_reason sentence", async () => {
    const res = await fetchDaemonHostRows(
      () => Promise.resolve({ ok: false, status: 401, json: () => Promise.resolve(WITHHELD_401) }),
      "http://127.0.0.1:7433",
      {},
      { seatShell: false, runtimes: null },
    );
    expect(res?.whatToDo).toBe(WITHHELD_CROSS_ORIGIN_SENTENCE);
  });

  it("start.ts preview refusal keeps full withheld_reason sentence without 12-char truncation", async () => {
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(new Response(JSON.stringify({ ok: true, kernel_state: "ready" }), { status: 200 }))));
    const deps: StartDeps = {
      lifecycleDeps: runningLifecycleDeps(),
      clientFactory: () => asDaemonClient({
        get: () => Promise.resolve({ status: 200, data: [{ id: "rig-1", name: "alpha" }] }),
        post: () => Promise.resolve({ status: 401, data: WITHHELD_401 }),
      }),
    };
    const prog = new Command().addCommand(startCommand(deps));
    const out = await captureCli(() => prog.parseAsync(["node", "rig", "start", "--all", "--json"]).then(() => { /* noop */ }));
    expect(out.exitCode).toBe(1);
    const parsed = JSON.parse(out.stdout) as { ok?: boolean; error?: string; previewErrors?: { what_to_do?: string }[] };
    expect(parsed).toMatchObject({ ok: false, error: "seat_credential_required" });
    expect(parsed.previewErrors?.[0]?.what_to_do).toBe(WITHHELD_CROSS_ORIGIN_SENTENCE);
  });

  it("db.ts prune --dry-run keeps full withheld_reason sentence and error token (human and --json)", async () => {
    for (const json of [false, true]) {
      const stdout: string[] = [];
      const stderr: string[] = [];
      const prevExit = process.exitCode;
      process.exitCode = undefined;
      try {
        const prog = new Command().addCommand(dbCommand({
          client: asDaemonClient({ get: () => Promise.resolve({ status: 401, data: WITHHELD_401 }) }),
          write: (line) => { stdout.push(line); },
          writeErr: (line) => { stderr.push(line); },
        }));
        await prog.parseAsync(["node", "rig", "db", "prune", "--dry-run", ...(json ? ["--json"] : [])]);
        expect(process.exitCode).toBe(1);
        const combined = [...stdout, ...stderr].join("\n");
        expect(combined).toContain("seat_credential_required");
        expect(combined).toContain(WITHHELD_CROSS_ORIGIN_SENTENCE);
        expect(combined).not.toMatch(/(?:^|\n|")al was not sent/);
        if (json) {
          expect(JSON.parse(stdout.join("\n")) as unknown).toMatchObject({ ok: false, error: "seat_credential_required", withheld_reason: "cross-origin-redirect" });
        }
      } finally {
        process.exitCode = prevExit;
      }
    }
  });
});
