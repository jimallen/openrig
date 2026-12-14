// workspaces-h07j: CLI tests for `rig context check` (daemon mode and daemon-independent --root/--local dry count).

import http from "node:http";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DaemonClient } from "../src/client.js";
import { contextCommand } from "../src/commands/context.js";
import type { StatusDeps } from "../src/commands/status.js";
import { STATE_FILE, type LifecycleDeps } from "../src/daemon-lifecycle.js";
import { stubChildProcess } from "./helpers/stub-child-process.js";

function mockLifecycleDeps(overrides?: Partial<LifecycleDeps>): LifecycleDeps {
  return {
    fetchListenerHealth: () => Promise.reject(new Error("unexpected listener health probe")),
    spawn: vi.fn(() => stubChildProcess({ pid: 1, unref: vi.fn() })),
    fetch: vi.fn(() => Promise.resolve({ ok: true })),
    kill: vi.fn(() => true),
    readFile: vi.fn(() => null),
    writeFile: vi.fn(),
    removeFile: vi.fn(),
    exists: vi.fn(() => false),
    mkdirp: vi.fn(),
    openForAppend: vi.fn(() => 3),
    isProcessAlive: vi.fn(() => true),
    ...overrides,
  };
}

function runningDeps(port: number): StatusDeps {
  return {
    lifecycleDeps: mockLifecycleDeps({
      exists: vi.fn((p: string) => p === STATE_FILE),
      readFile: vi.fn((p: string) => {
        if (p === STATE_FILE) return JSON.stringify({ pid: 123, port, db: "test.sqlite", startedAt: "2026-12-08T00:00:00Z" });
        return null;
      }),
      fetch: vi.fn(() => Promise.resolve({ ok: true })),
    }),
    clientFactory: (baseUrl) => new DaemonClient(baseUrl),
  };
}

async function captureLogs(fn: () => Promise<void>): Promise<{ logs: string[]; errLogs: string[]; exitCode: number | undefined }> {
  const logs: string[] = [];
  const errLogs: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  const origExitCode = process.exitCode;
  console.log = (...args: unknown[]) => { logs.push(args.map(String).join(" ")); };
  console.error = (...args: unknown[]) => { errLogs.push(args.map(String).join(" ")); };
  process.exitCode = undefined;
  try {
    await fn();
  } catch { /* commander.exitOverride */ }
  const exitCode = process.exitCode;
  console.log = origLog;
  console.error = origErr;
  process.exitCode = origExitCode;
  return { logs, errLogs, exitCode };
}

describe("rig context check (workspaces-h07j dry count)", () => {
  let tmp: string;
  let libRoot: string;
  let outsideSecret: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "h07j-cli-check-"));
    libRoot = join(tmp, "library");
    const outsideDir = join(tmp, "outside");
    mkdirSync(libRoot, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    outsideSecret = join(outsideDir, "secret.md");
    writeFileSync(outsideSecret, "# Secret\nOUTSIDE\n", "utf-8");
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it("scans an explicit --root directly without needing a running daemon (human + --json)", async () => {
    const cleanPack = join(libRoot, "packs", "clean");
    mkdirSync(cleanPack, { recursive: true });
    writeFileSync(join(cleanPack, "ok.md"), "# OK\n", "utf-8");
    writeFileSync(join(cleanPack, "manifest.yaml"), [
      "name: clean",
      "version: 1",
      "taxonomy: mission",
      "files:",
      "  - path: ok.md",
      "    role: notes",
      "atoms:",
      "  - id: ok-atom",
      "    address: ok.md",
      "    taxonomy: mission",
      "    situations: [fresh]",
      "    purpose: depth",
      "    order: 1",
      "    priority: core",
      "",
    ].join("\n"), "utf-8");

    const leakyPack = join(libRoot, "packs", "leaky");
    mkdirSync(leakyPack, { recursive: true });
    symlinkSync(outsideSecret, join(leakyPack, "leak.md"));
    writeFileSync(join(leakyPack, "manifest.yaml"), [
      "name: leaky",
      "version: 1",
      "taxonomy: mission",
      "files:",
      "  - path: leak.md",
      "    role: notes",
      "atoms:",
      "  - id: leak-atom",
      "    address: leak.md",
      "    taxonomy: mission",
      "    situations: [fresh]",
      "    purpose: depth",
      "    order: 1",
      "    priority: core",
      "",
    ].join("\n"), "utf-8");

    const run = async (args: string[]) => {
      const program = new Command();
      program.exitOverride();
      program.addCommand(contextCommand());
      return captureLogs(async () => {
        await program.parseAsync(["node", "rig", "context", "check", ...args]);
      });
    };

    const jsonOut = await run(["--root", libRoot, "--json"]);
    expect(jsonOut.exitCode).toBeUndefined();
    const parsed = JSON.parse(jsonOut.logs.join("\n")) as {
      scannedPacks: number;
      scannedAtoms: number;
      scannedFiles: number;
      escapingAtomCount: number;
      escapingFileCount: number;
      escapingCount: number;
      escapingAtoms: { packRef: string; atomId: string; resolvedTarget: string }[];
    };
    expect(parsed.scannedPacks).toBe(2);
    expect(parsed.scannedAtoms).toBe(2);
    expect(parsed.scannedFiles).toBe(2);
    expect(parsed.escapingAtomCount).toBe(1);
    expect(parsed.escapingFileCount).toBe(1);
    expect(parsed.escapingCount).toBe(2);
    expect(parsed.escapingAtoms[0]).toMatchObject({
      packRef: "packs/leaky",
      atomId: "leak-atom",
      resolvedTarget: realpathSync(outsideSecret),
    });

    const humanOut = await run(["--root", libRoot]);
    expect(humanOut.exitCode).toBeUndefined();
    const text = humanOut.logs.join("\n");
    expect(text).toContain("Checked 2 pack(s), 2 library atom(s), 2 declared file(s): 1 escaping atom(s), 1 escaping file(s).");
    expect(text).toContain("leak-atom");
    expect(text).toContain(realpathSync(outsideSecret));
    expect(text).toContain("Fix:");
  });

  describe("daemon mode", () => {
    let server: http.Server;
    let port: number;
    let hits: string[];

    beforeAll(async () => {
      hits = [];
      server = http.createServer((req, res) => {
        hits.push(`${req.method ?? ""} ${req.url ?? ""}`);
        if (req.url === "/api/context-packs/library/escaping-atoms" && req.method === "GET") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            roots: [{ path: "/lib", sourceType: "user_file", exists: true }],
            scannedPacks: 56,
            scannedAtoms: 103,
            scannedFiles: 120,
            escapingAtomCount: 0,
            escapingFileCount: 0,
            escapingCount: 0,
            escapingAtoms: [],
            escapingFiles: [],
            errors: [],
          }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const addr = server.address();
      if (!addr || typeof addr === "string") throw new Error("expected tcp address");
      port = addr.port;
    });

    afterAll(() => server.close());

    it("queries GET /api/context-packs/library/escaping-atoms against the running daemon", async () => {
      const program = new Command();
      program.exitOverride();
      program.addCommand(contextCommand(runningDeps(port)));
      const out = await captureLogs(async () => {
        await program.parseAsync(["node", "rig", "context", "check"]);
      });
      expect(out.exitCode).toBeUndefined();
      expect(hits).toContain("GET /api/context-packs/library/escaping-atoms");
      expect(out.logs.join("\n")).toContain("Checked 56 pack(s), 103 library atom(s), 120 declared file(s): 0 escaping atom(s), 0 escaping file(s).");
    });
  });
});
