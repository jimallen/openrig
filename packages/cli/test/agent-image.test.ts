// PL-016 hardening v0+1 — `rig agent-image create` --image-version flag
// regression test.
//
// Pins:
//   - --image-version <v> propagates as body.version on the snapshot POST
//   - --version on the per-command surface no longer shadows Commander's
//     global --version (creating a separate per-command name resolves
//     the collision; absence of `--version` as a per-command option is
//     the contract this test enforces)

import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Hono } from "hono";
import type {} from "../../daemon/src/routes/app-context.js";
import { AgentImageLibraryService } from "../../daemon/src/domain/agent-images/agent-image-library-service.js";
import { systemClock } from "../../daemon/src/adapters/system-clock.js";
import { agentImagesRoutes } from "../../daemon/src/routes/agent-images.js";
import { nodeImageShelf, nodeSpecLibrary } from "../../daemon/test/helpers/agent-image-shelves.js";
import http from "node:http";
import { Command } from "commander";
import { agentImageCommand } from "../src/commands/agent-image.js";
import { DaemonClient } from "../src/client.js";
import { STATE_FILE, type LifecycleDeps, type DaemonState } from "../src/daemon-lifecycle.js";
import { asDaemonClient } from "./helpers/mock-daemon-client.js";
import { must } from "./helpers/must.js";
import { stubChildProcess } from "./helpers/stub-child-process.js";

function mockLifecycleDeps(overrides?: Partial<LifecycleDeps>): LifecycleDeps {
  return { fetchListenerHealth: () => Promise.reject(new Error("unexpected listener health probe")),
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

function runningState(port: number): DaemonState {
  return { pid: 123, port, db: "test.sqlite", startedAt: "2026-05-04T00:00:00Z" };
}

function runningLifecycleDeps(port: number): LifecycleDeps {
  return mockLifecycleDeps({
    exists: vi.fn((p: string) => p === STATE_FILE),
    readFile: vi.fn((p: string) => {
      if (p === STATE_FILE) return JSON.stringify(runningState(port));
      return null;
    }),
    fetch: vi.fn(() => Promise.resolve({ ok: true })),
  });
}

interface CapturedCall {
  method: string;
  url: string;
  body: string;
}

function createMockDaemon(captured: CapturedCall[]) {
  const server = http.createServer((req, res) => {
    const url = new URL(must(req.url, "req.url"), "http://localhost");
    if (url.pathname === "/healthz") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "ok" }));
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/agent-images/snapshot") {
      let body = "";
      req.on("data", (c: Buffer) => { body += c.toString(); });
      req.on("end", () => {
        captured.push({ method: "POST", url: url.pathname, body });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          imageId: "agent-image:test:2",
          imagePath: "/tmp/agent-images/test",
          manifest: { name: "test", version: "2", runtime: "claude-code" },
        }));
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  return {
    server,
    close: () => new Promise<void>((r) => server.close(() => { r(); })),
    listen: () => new Promise<number>((r) => {
      server.listen(0, "127.0.0.1", () => {
        const addr = server.address();
        r(typeof addr === "object" && addr ? addr.port : 0);
      });
    }),
  };
}

describe("rig agent-image create — --image-version flag", () => {
  const captured: CapturedCall[] = [];
  let srv: ReturnType<typeof createMockDaemon>;
  let port: number;

  beforeAll(async () => {
    srv = createMockDaemon(captured);
    port = await srv.listen();
  });
  afterAll(async () => { await srv.close(); });

  it("--image-version <v> propagates as body.version on the snapshot POST", async () => {
    captured.length = 0;
    const program = new Command();
    program.exitOverride();
    program.addCommand(agentImageCommand({
      lifecycleDeps: runningLifecycleDeps(port),
      clientFactory: (url) => new DaemonClient(url),
    }));

    // Suppress console output for the test.
    const origLog = console.log;
    console.log = () => { /* noop */ };
    try {
      await program.parseAsync([
        "node", "rig", "agent-image", "create", "alice@rigA",
        "--name", "test",
        "--image-version", "2",
      ]);
    } finally {
      console.log = origLog;
    }

    expect(captured).toHaveLength(1);
    const body = JSON.parse(must(captured[0], "captured[0]").body) as { version: string; name: string; sourceSession: string };
    expect(body.version).toBe("2");
    expect(body.name).toBe("test");
    expect(body.sourceSession).toBe("alice@rigA");
  });

  it("the per-command create command does NOT register --version (avoids Commander.js global collision)", () => {
    const cmd = agentImageCommand();
    const createCmd = must(cmd.commands.find((c) => c.name() === "create"), "create command");
    const optionNames = createCmd.options.map((o) => o.long);
    // Must include --image-version (the rename target); must NOT include
    // --version (which Commander.js intercepts as the global version flag).
    expect(optionNames).toContain("--image-version");
    expect(optionNames).not.toContain("--version");
  });
});

// workspaces-p646: the daemon refuses to pin or unpin an id two library roots share (409 image_ambiguous). The CLI says why,
// in the daemon's words, instead of a bare status.
describe("rig agent-image pin/unpin — a refused id prints the daemon's reason", () => {
  const SHARED = "agent-image:shared:1";
  const REASON = "agent image 'agent-image:shared:1' is held by 2 library roots (/u/shared, /w/shared); nothing was changed.";
  let server: http.Server;
  let port: number;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const url = new URL(must(req.url, "req.url"), "http://localhost");
      const json = (status: number, body: unknown) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(body));
      };
      if (url.pathname === "/healthz") { json(200, { status: "ok" }); return; }
      if (req.method === "GET" && url.pathname === `/api/agent-images/library/${encodeURIComponent(SHARED)}`) {
        json(200, { id: SHARED, name: "shared", version: "1" }); return;
      }
      if (req.method === "POST" && (url.pathname.endsWith("/pin") || url.pathname.endsWith("/unpin"))) {
        json(409, { error: "image_ambiguous", message: REASON }); return;
      }
      res.writeHead(404);
      res.end();
    });
    port = await new Promise<number>((r) => {
      server.listen(0, "127.0.0.1", () => {
        const addr = server.address();
        r(typeof addr === "object" && addr ? addr.port : 0);
      });
    });
  });
  afterAll(async () => { await new Promise<void>((r) => server.close(() => { r(); })); });

  for (const verb of ["pin", "unpin"]) {
    it(`${verb} prints the refusal message and exits 1`, async () => {
      const program = new Command();
      program.exitOverride();
      program.addCommand(agentImageCommand({
        lifecycleDeps: runningLifecycleDeps(port),
        clientFactory: (url) => new DaemonClient(url),
      }));
      const errors: string[] = [];
      const origError = console.error;
      const origExit = process.exitCode;
      console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };
      try {
        await program.parseAsync(["node", "rig", "agent-image", verb, SHARED]);
        expect(process.exitCode).toBe(1);
      } finally {
        console.error = origError;
        process.exitCode = origExit;
      }
      expect(errors).toEqual([REASON]);
    });
  }
});

// workspaces-p646 review F1: a name or id two library roots hold names neither image. The CLI refuses it, naming the roots, unless
// --root names one; that root then reaches every request the verb makes.
describe("rig agent-image — an id two library roots hold (workspaces-p646)", () => {
  const SHARED = "agent-image:shared:1";
  const copy = (libraryRoot: string) => ({ id: SHARED, name: "shared", version: "1", runtime: "claude-code", libraryRoot, sourcePath: `${libraryRoot}/shared`,
    stats: { forkCount: 0, lastUsedAt: null, estimatedSizeBytes: 0, lineage: [] }, lineage: [], files: [], pinned: false, derivedEstimatedTokens: 0,
    manifestEstimatedTokens: null, sourceSeat: "x@y", createdAt: "2026-12-01T00:00:00.000Z", sourceType: "user_file" });
  const requests: string[] = [];
  let server: http.Server;
  let port: number;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const url = new URL(must(req.url, "req.url"), "http://localhost");
      const json = (status: number, body: unknown) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(body));
      };
      if (url.pathname === "/healthz") { json(200, { status: "ok" }); return; }
      requests.push(`${req.method ?? ""} ${url.pathname}${url.search}`);
      if (req.method === "GET" && url.pathname === "/api/agent-images/library") { json(200, [copy("/u"), copy("/w")]); return; }
      if (req.method === "POST" && url.pathname === "/api/agent-images/prune") { json(200, { dryRun: false, forced: true, deleted: [], protected: [],
        errors: [{ imageId: SHARED, error: "image_ambiguous", message: `agent image '${SHARED}' is held by 2 library roots (/u, /w); nothing was changed.`, details: { roots: ["/u", "/w"] } }] }); return; }
      const root = url.searchParams.get("root");
      if (root === null) { json(409, { error: "image_ambiguous", message: `agent image '${SHARED}' is held by 2 library roots (/u, /w); nothing was changed.` }); return; }
      if (url.pathname.endsWith("/preview")) { json(200, { ...copy(root), starterSnippet: "snippet" }); return; }
      if (req.method === "GET") { json(200, copy(root)); return; }
      json(200, { ok: true, id: SHARED });
    });
    port = await new Promise<number>((r) => {
      server.listen(0, "127.0.0.1", () => {
        const addr = server.address();
        r(typeof addr === "object" && addr ? addr.port : 0);
      });
    });
  });
  afterAll(async () => { await new Promise<void>((r) => server.close(() => { r(); })); });

  async function run(args: string[]): Promise<{ exitCode: typeof process.exitCode; errors: string[]; logs: string[] }> {
    requests.length = 0;
    const program = new Command();
    program.exitOverride();
    program.addCommand(agentImageCommand({ lifecycleDeps: runningLifecycleDeps(port), clientFactory: (url) => new DaemonClient(url) }));
    const errors: string[] = [];
    const origError = console.error;
    const origLog = console.log;
    const origExit = process.exitCode;
    console.error = (...a: unknown[]) => { errors.push(a.map(String).join(" ")); };
    const logs: string[] = [];
    console.log = (...a: unknown[]) => { logs.push(a.map(String).join(" ")); };
    try {
      await program.parseAsync(["node", "rig", "agent-image", ...args]);
      return { exitCode: process.exitCode, errors, logs };
    } finally {
      console.error = origError;
      console.log = origLog;
      process.exitCode = origExit;
    }
  }

  for (const verb of ["show", "preview", "pin", "unpin", "delete"]) {
    it(`${verb} by name refuses the shared id, names both roots and sends no request for either image`, async () => {
      const { exitCode, errors } = await run([verb, "shared"]);
      expect(exitCode).toBe(1);
      expect(errors).toEqual([`Agent image '${SHARED}' is held by 2 library roots (/u, /w). Pass --root <library root> to name one.`]);
      expect(requests).toEqual(["GET /api/agent-images/library"]);
    });
  }

  it("a forced prune prints the daemon's refusal of the shared id, naming both roots", async () => {
    const { logs } = await run(["prune", "--force"]);
    expect(logs).toContain(`  error: ${SHARED}: agent image '${SHARED}' is held by 2 library roots (/u, /w); nothing was changed.`);
  });

  it("show by id prints the daemon's refusal", async () => {
    const { exitCode, errors } = await run(["show", SHARED]);
    expect(exitCode).toBe(1);
    expect(errors).toEqual([`agent image '${SHARED}' is held by 2 library roots (/u, /w); nothing was changed. Pass --root <library root> to name one.`]);
  });

  it("--root reaches every request: preview, pin, unpin and a forced delete act on that root's copy only", async () => {
    const id = encodeURIComponent(SHARED);
    expect((await run(["preview", "shared", "--root", "/w"])).errors).toEqual([]);
    expect(requests).toEqual(["GET /api/agent-images/library", `GET /api/agent-images/library/${id}/preview?root=%2Fw`]);
    expect((await run(["pin", SHARED, "--root", "/u"])).errors).toEqual([]);
    expect(requests).toEqual([`GET /api/agent-images/library/${id}?root=%2Fu`, `POST /api/agent-images/library/${id}/pin?root=%2Fu`]);
    expect((await run(["unpin", "shared", "--root", "/u"])).errors).toEqual([]);
    expect(requests.at(-1)).toBe(`POST /api/agent-images/library/${id}/unpin?root=%2Fu`);
    expect((await run(["delete", "shared", "--root", "/w", "--force"])).errors).toEqual([]);
    expect(requests.at(-1)).toBe(`DELETE /api/agent-images/library/${id}?force=true&root=%2Fw`);
  });
});

// workspaces-jxz7: an id that becomes shared between the preview's lookup and its preview request. The real route over a real
// library on two temporary roots: the lookup finds one copy, a second root then gains the same id and the library rescans, and the
// preview request is refused. The CLI prints the daemon's refusal, which names both roots, not only the status.
describe("rig agent-image preview — an id that becomes shared after the lookup (workspaces-jxz7)", () => {
  it("prints the daemon's refusal naming both roots, and exits 1", async () => {
    const dir = mkdtempSync(join(tmpdir(), "jxz7-preview-race-"));
    const origError = console.error;
    const origExit = process.exitCode;
    try {
      const [a, b, spec] = [join(dir, "a"), join(dir, "b"), join(dir, "spec")];
      for (const d of [a, b, spec]) mkdirSync(d);
      const write = (root: string) => {
        mkdirSync(join(root, "race"));
        writeFileSync(join(root, "race", "manifest.yaml"),
          "name: race\nversion: 1\nruntime: claude-code\nsource_seat: seat@rig\nsource_session_id: id\nsource_resume_token: token\nfiles: []\n");
      };
      write(a);
      const library = new AgentImageLibraryService({ shelf: nodeImageShelf, roots: [{ path: a, sourceType: "user_file" }, { path: b, sourceType: "workspace" }], clock: systemClock });
      library.scan();
      const app = new Hono();
      app.use("*", async (c, next) => { c.set("agentImageLibrary", library); await next(); });
      app.route("/api/agent-images", agentImagesRoutes({ specLibrary: nodeSpecLibrary, specRoots: () => [spec] }));
      const statuses: number[] = [];
      const client = {
        get: async (path: string) => {
          const res = await app.request(path);
          statuses.push(res.status);
          const data: unknown = await res.json();
          if (statuses.length === 1) { write(b); library.scan(); }
          return { status: res.status, data };
        },
      };
      const errors: string[] = [];
      console.error = (...x: unknown[]) => { errors.push(x.map(String).join(" ")); };
      process.exitCode = 0;
      const program = new Command();
      program.exitOverride();
      program.addCommand(agentImageCommand({ lifecycleDeps: runningLifecycleDeps(0), clientFactory: () => asDaemonClient(client) }));
      await program.parseAsync(["node", "rig", "agent-image", "preview", "agent-image:race:1"]);
      expect(statuses).toEqual([200, 409]);
      expect(process.exitCode).toBe(1);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain(a);
      expect(errors[0]).toContain(b);
      expect(errors[0]).not.toMatch(/HTTP 409/);
    } finally {
      console.error = origError;
      process.exitCode = origExit;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("agent-image list coerces numeric version from daemon JSON without crashing (R49)", async () => {
    const logs: string[] = [];
    const errors: string[] = [];
    const origLog = console.log;
    const origError = console.error;
    const origExit = process.exitCode;
    console.log = (...x: unknown[]) => { logs.push(x.map(String).join(" ")); };
    console.error = (...x: unknown[]) => { errors.push(x.map(String).join(" ")); };
    process.exitCode = 0;
    try {
      const client = {
        get: () => Promise.resolve({
          status: 200,
          data: [{
            id: "img-1",
            kind: "agent-image",
            name: "starter",
            version: 2,
            runtime: "codex",
            sourceSeat: "dev@r",
            sourceSessionId: "s1",
            notes: null,
            createdAt: "2026-05-04T00:00:00Z",
            sourceType: "builtin",
            sourcePath: "/tmp/img",
            libraryRoot: "/tmp",
            relativePath: "starter",
            updatedAt: "2026-05-04T00:00:00Z",
            manifestEstimatedTokens: null,
            derivedEstimatedTokens: 100,
            files: [],
            pinned: false,
            stats: { forkCount: 1 },
          }],
        }),
      };
      const program = new Command();
      program.exitOverride();
      program.addCommand(agentImageCommand({ lifecycleDeps: runningLifecycleDeps(0), clientFactory: () => asDaemonClient(client) }));
      await program.parseAsync(["node", "rig", "agent-image", "list"]);
      expect(process.exitCode).toBe(0);
      expect(errors).toEqual([]);
      expect(logs.join("\n")).toContain("v2");
    } finally {
      console.log = origLog;
      console.error = origError;
      process.exitCode = origExit;
    }
  });
});
