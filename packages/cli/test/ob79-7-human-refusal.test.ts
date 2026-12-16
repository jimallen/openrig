import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { Command } from "commander";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeOwnedTemp, removeOwnedTemp } from "@openrig/daemon/owned-temp";
import { DaemonClient } from "../src/client.js";
import { ConfigStore } from "../src/config-store.js";
import { destroyCommand } from "../src/commands/destroy.js";
import { realDeps } from "../src/commands/daemon.js";
import { uiCommand, UI_DISABLED_GUIDANCE, type UiDeps } from "../src/commands/ui.js";
import { GuidedHealthRefusalError } from "../src/daemon-refusal.js";
import { DESTROY_CONFIRM_TOKEN, type DestroyDeps } from "../src/destroy-helpers.js";
import { importGitHubBundle, localBundleClient, type PreparedBundleSource } from "../src/lib/bundle-source.js";
import { GUIDED_REFUSAL, guidedRefusalDaemon } from "./helpers/guided-refusal-daemon.js";

const GUIDED_STATUSES = [200, 201, 307, 403, 404, 503] as const;
const HINT_LINE = `what to do: ${GUIDED_REFUSAL.what_to_do}`;
const REDIRECT_HEADERS = { location: "/redirect-target" } as const;

interface Answer { status: number; body: unknown; headers?: Record<string, string> | undefined }
type AnswerSpec = Answer | Answer[];

interface SubprocessRow {
  name: string;
  args: (home: string) => string[];
  target: string;
  statuses?: readonly number[];
  configure?: (responses: Record<string, AnswerSpec>, status: number, body: unknown, headers?: Record<string, string>) => void;
  forbiddenAfter?: readonly string[];
  checkNoSideEffect?: (home: string) => void;
  forbiddenStderr?: readonly string[];
}

function guidedBodyFor(status: number, extra?: Record<string, unknown>): Record<string, unknown> {
  return status === 200 || status === 201
    ? { ok: true, ...(extra ?? {}), ...GUIDED_REFUSAL }
    : { ...(extra ?? {}), ...GUIDED_REFUSAL };
}

function headersFor(status: number): Record<string, string> | undefined {
  return status === 307 ? { ...REDIRECT_HEADERS } : undefined;
}

const originalExitCode = process.exitCode;
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  process.exitCode = originalExitCode;
});

function seedHumanFixtures(home: string): void {
  writeFileSync(
    join(home, "rig.yaml"),
    'version: "0.2"\nname: ob79-rig\npods:\n  - id: dev\n    label: Dev\n    members: []\n',
    "utf8",
  );
  mkdirSync(join(home, "pkg"), { recursive: true });
  writeFileSync(join(home, "pkg", "package.yaml"), "name: demo\nversion: 0.1.0\n", "utf8");
}

const HUMAN_CLI_ROWS: readonly SubprocessRow[] = [
  // 1. export.ts (1 site)
  {
    name: "export",
    args: (home) => ["export", "ob79", "-o", join(home, "exported.yaml")],
    target: "GET /api/rigs/ob79/spec",
    checkNoSideEffect: (home) => {
      expect(existsSync(join(home, "exported.yaml"))).toBe(false);
    },
    forbiddenStderr: ["not found", "Exported to"],
  },

  // 2. import.ts (5 sites)
  {
    name: "import --workspace-only",
    args: (home) => ["import", join(home, "rig.yaml"), "--workspace-only", "--target-rig", "ob79"],
    target: "POST /api/rigs/import/workspace",
  },
  {
    name: "import --preflight",
    args: (home) => ["import", join(home, "rig.yaml"), "--preflight"],
    target: "POST /api/rigs/import/preflight",
  },
  {
    name: "import --materialize-only",
    args: (home) => ["import", join(home, "rig.yaml"), "--materialize-only"],
    target: "POST /api/rigs/import/materialize",
    statuses: [200, 201, 307, 400, 403, 404, 409, 503],
  },
  {
    name: "import --instantiate",
    args: (home) => ["import", join(home, "rig.yaml"), "--instantiate"],
    target: "POST /api/rigs/import",
    statuses: [200, 201, 307, 400, 403, 404, 409, 503],
  },
  {
    name: "import (default validate)",
    args: (home) => ["import", join(home, "rig.yaml")],
    target: "POST /api/rigs/import/validate",
  },

  // 3. package.ts (5 sites)
  {
    name: "package validate",
    args: (home) => ["package", "validate", join(home, "pkg")],
    target: "POST /api/packages/validate",
  },
  {
    name: "package plan",
    args: (home) => ["package", "plan", join(home, "pkg")],
    target: "POST /api/packages/plan",
  },
  {
    name: "package install",
    args: (home) => ["package", "install", join(home, "pkg")],
    target: "POST /api/packages/install",
  },
  {
    name: "package rollback",
    args: () => ["package", "rollback", "inst-1"],
    target: "POST /api/packages/inst-1/rollback",
  },
  {
    name: "package list",
    args: () => ["package", "list"],
    target: "GET /api/packages",
  },

  // 4. snapshot.ts (2 sites)
  {
    name: "snapshot create",
    args: () => ["snapshot", "ob79"],
    target: "POST /api/rigs/ob79/snapshots",
    forbiddenStderr: ["not found", "Snapshot created:"],
  },
  {
    name: "snapshot list",
    args: () => ["snapshot", "list", "ob79"],
    target: "GET /api/rigs/ob79/snapshots",
  },

  // 5. status.ts (4 sites: getDaemonStatus + summary + kernel + client /healthz)
  {
    name: "status (summary refusal stops before kernel and healthz)",
    args: () => ["status"],
    target: "GET /api/rigs/summary",
    forbiddenAfter: ["GET /api/kernel/status", "GET /redirect-target"],
  },
  {
    name: "status (kernel refusal stops before second healthz)",
    args: () => ["status"],
    target: "GET /api/kernel/status",
    configure: (responses, status, body, headers) => {
      responses["GET /api/rigs/summary"] = { status: 200, body: [] };
      responses["GET /api/kernel/status"] = { status, body, headers };
    },
    forbiddenAfter: ["GET /redirect-target"],
    forbiddenStderr: ["Kernel: unknown"],
  },
  {
    name: "status (client /healthz refusal after summary and kernel)",
    args: () => ["status"],
    target: "GET /healthz",
    configure: (responses, status, body, headers) => {
      responses["GET /healthz"] = [
        { status: 200, body: { ok: true } },
        { status, body, headers },
      ];
      responses["GET /api/rigs/summary"] = { status: 200, body: [] };
      responses["GET /api/kernel/status"] = { status: 200, body: { kernel_state: "ready" } };
    },
    forbiddenAfter: ["GET /redirect-target"],
  },
];

async function withLoopbackServer(handler: (req: IncomingMessage, res: ServerResponse) => void) {
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(`${req.method ?? "GET"} ${req.url ?? "/"}`);
    handler(req, res);
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected loopback server");
  return {
    port: address.port,
    url: `http://127.0.0.1:${String(address.port)}`,
    requests,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close((err) => { if (err) reject(err); else resolve(); }));
    },
  };
}

describe("workspaces-ob79.7: human-mode CLI commands refuse guided daemon answers across all statuses", () => {
  describe("process-level CLI commands (export, import, package, snapshot, status)", () => {
    const cases = HUMAN_CLI_ROWS.flatMap((row) =>
      (row.statuses ?? GUIDED_STATUSES).map((status) => ({ row, status })),
    );

    it.concurrent.each(cases)(
      "$row.name refuses guided HTTP $status with exit 1, stderr hint, and no redirect follow",
      async ({ row, status }) => {
        const body = guidedBodyFor(status, { valid: true });
        const headers = headersFor(status);
        const responses: Record<string, AnswerSpec> = {
          "GET /redirect-target": { status: 200, body: { ok: true } },
          "POST /redirect-target": { status: 200, body: { ok: true } },
        };
        if (row.configure) {
          row.configure(responses, status, body, headers);
        } else {
          responses[row.target] = { status, body, headers };
        }

        const daemon = await guidedRefusalDaemon({ responses });
        try {
          seedHumanFixtures(daemon.home);
          const result = await daemon.run(row.args(daemon.home), undefined, { json: false });
          expect(result.exit).toBe(1);
          expect(result.stdout).toBe("");
          expect(result.stderr).toContain(HINT_LINE);
          expect(daemon.requests).toContain(row.target);
          expect(daemon.requests).not.toContain("GET /redirect-target");
          expect(daemon.requests).not.toContain("POST /redirect-target");
          for (const forbidden of row.forbiddenAfter ?? []) {
            expect(daemon.requests).not.toContain(forbidden);
          }
          for (const phrase of row.forbiddenStderr ?? []) {
            expect(result.stderr).not.toContain(phrase);
          }
          row.checkNoSideEffect?.(daemon.home);
          if (row.name === "status (kernel refusal stops before second healthz)") {
            expect(daemon.requests).toEqual(["GET /healthz", "GET /api/rigs/summary", "GET /api/kernel/status"]);
          }
        } finally {
          await daemon.close();
        }
      },
      20_000,
    );

    it.each([200, 403, 503] as const)(
      "status refuses guided /healthz from getDaemonStatus (HTTP %s) with exit 1, stderr hint, and no follow-up calls",
      async (status) => {
        const daemon = await guidedRefusalDaemon({
          responses: {
            "GET /healthz": { status, body: guidedBodyFor(status) },
          },
        });
        try {
          const result = await daemon.run(["status"], undefined, { json: false });
          expect(daemon.requests).toEqual(["GET /healthz"]);
          expect(result.exit).toBe(1);
          expect(result.stdout).toBe("");
          expect(result.stderr).toContain(HINT_LINE);
          expect(result.stderr).not.toContain("unhealthy — healthz failed");
        } finally {
          await daemon.close();
        }
      },
      20_000,
    );
  });

  describe("destroy.ts: raw /healthz listener inspection and subprocess refusal", () => {
    it.each(GUIDED_STATUSES)(
      "subprocess rig destroy refuses guided HTTP %s /healthz (incl. 307+Location and 200 status:ok) without touching state or following redirect",
      async (status) => {
        const daemon = await guidedRefusalDaemon({
          responses: {
            "GET /healthz": {
              status,
              body: guidedBodyFor(status, status === 200 ? { status: "ok" } : undefined),
              headers: headersFor(status),
            },
            "GET /redirect-target": { status: 200, body: { status: "ok" } },
          },
        });
        try {
          const stateRoot = join(daemon.home, ".openrig");
          mkdirSync(stateRoot, { recursive: true });
          const sentinel = join(stateRoot, "keep-me.txt");
          writeFileSync(sentinel, "untouched\n", "utf8");
          const port = new URL(daemon.url).port;
          const result = await daemon.run(
            ["destroy", "--state", "--yes", "--confirm", DESTROY_CONFIRM_TOKEN],
            undefined,
            {
              json: false,
              env: {
                OPENRIG_HOME: stateRoot,
                OPENRIG_SESSION_NAME: "",
                OPENRIG_URL: "",
                OPENRIG_HOST: "127.0.0.1",
                OPENRIG_PORT: port,
              },
            },
          );
          expect(result.exit).toBe(1);
          expect(result.stderr).toContain(HINT_LINE);
          expect(result.stderr).not.toContain("non-OpenRig HTTP listener");
          expect(daemon.requests).toEqual(["GET /healthz"]);
          expect(existsSync(sentinel)).toBe(true);
        } finally {
          await daemon.close();
        }
      },
      20_000,
    );

    it.each([200, 307, 403, 503] as const)(
      "subprocess rig destroy with live daemon.json PID refuses guided HTTP %s /healthz without sending SIGTERM or probing twice",
      async (status) => {
        const daemon = await guidedRefusalDaemon({
          responses: {
            "GET /healthz": {
              status,
              body: guidedBodyFor(status, status === 200 ? { status: "ok" } : undefined),
              headers: headersFor(status),
            },
            "GET /redirect-target": { status: 200, body: { status: "ok" } },
          },
        });
        const sleeper = spawn(
          process.execPath,
          ["-e", "process.on('SIGTERM', () => process.exit(42)); setInterval(() => {}, 1000);"],
          { stdio: "ignore" },
        );
        try {
          if (sleeper.pid === undefined) throw new Error("expected sleeper PID");
          const sleeperPid = sleeper.pid;
          const stateRoot = join(daemon.home, ".openrig");
          mkdirSync(stateRoot, { recursive: true });
          const sentinel = join(stateRoot, "keep-me.txt");
          writeFileSync(sentinel, "untouched\n", "utf8");
          const daemonJsonPath = join(stateRoot, "daemon.json");
          const port = Number(new URL(daemon.url).port);
          writeFileSync(
            daemonJsonPath,
            JSON.stringify({ pid: sleeper.pid, port, host: "127.0.0.1", startedAt: new Date().toISOString() }),
            { encoding: "utf8", mode: 0o600 },
          );
          const result = await daemon.run(
            ["destroy", "--state", "--yes", "--confirm", DESTROY_CONFIRM_TOKEN],
            undefined,
            {
              json: false,
              env: {
                OPENRIG_HOME: stateRoot,
                OPENRIG_SESSION_NAME: "",
                OPENRIG_URL: "",
                OPENRIG_HOST: "",
                OPENRIG_PORT: "",
              },
            },
          );
          expect(sleeper.exitCode).toBeNull();
          expect(sleeper.signalCode).toBeNull();
          expect(() => process.kill(sleeperPid, 0)).not.toThrow();
          expect(daemon.requests).toEqual(["GET /healthz"]);
          expect(result.exit).toBe(1);
          expect(result.stderr).toContain(HINT_LINE);
          expect(existsSync(sentinel)).toBe(true);
          expect(existsSync(daemonJsonPath)).toBe(true);
        } finally {
          sleeper.kill("SIGKILL");
          await new Promise<void>((resolve) => {
            if (sleeper.exitCode !== null || sleeper.signalCode !== null) resolve();
            else sleeper.once("close", () => { resolve(); });
          });
          await daemon.close();
        }
      },
      20_000,
    );

    it.each(GUIDED_STATUSES)(
      "destroyCommand with real inspectListener (stopDaemon no-op) refuses guided HTTP %s without killing pid, retrying, or removing state",
      async (status) => {
        const srv = await withLoopbackServer((req, res) => {
          if (req.url === "/healthz") {
            res.writeHead(status, { "content-type": "application/json", ...(headersFor(status) ?? {}) });
            res.end(JSON.stringify(guidedBodyFor(status, status === 200 ? { status: "ok" } : undefined)));
            return;
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ status: "ok" }));
        });
        const stateRoot = mkdtempSync(join(tmpdir(), "ob79-destroy-unit-"));
        try {
          vi.stubEnv("OPENRIG_HOME", stateRoot);
          vi.stubEnv("OPENRIG_URL", "");
          vi.stubEnv("OPENRIG_HOST", "127.0.0.1");
          vi.stubEnv("OPENRIG_PORT", String(srv.port));
          vi.stubEnv("OPENRIG_SESSION_NAME", "");
          const stderr: string[] = [];
          vi.spyOn(console, "log").mockImplementation(() => { /* noop */ });
          vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
            stderr.push(args.map(String).join(" "));
          });
          const findListeningPid = vi.fn(() => 99999);
          const killProcess = vi.fn();
          const removePath = vi.fn();
          const { inspectDestroyListener } = await import("../src/commands/destroy.js");
          const destroyDeps: DestroyDeps = {
            stopDaemon: vi.fn(() => Promise.resolve()),
            inspectListener: inspectDestroyListener,
            findListeningPid,
            killProcess,
            exists: () => false,
            renamePath: vi.fn(),
            removePath,
            mkdirp: vi.fn(),
            listManagedTmuxSessions: () => [],
            listManagedHcSeats: () => [],
            killHcSeat: () => Promise.resolve("missing"),
            sleep: () => Promise.resolve(),
            now: () => new Date("2026-12-07T00:00:00Z"),
            claimDatabase: (dbPath: string) => ({ kind: "owned", lockPath: `${dbPath}.owner`, release: () => { /* noop */ } }),
            findOpenFileHolders: () => ({ kind: "found", pids: [] }),
          };
          process.exitCode = undefined;
          const program = new Command().addCommand(destroyCommand({
            configStore: new ConfigStore(),
            destroyDeps,
          }));
          await program.parseAsync(["node", "rig", "destroy", "--state", "--yes", "--confirm", DESTROY_CONFIRM_TOKEN]);

          expect(process.exitCode).toBe(1);
          expect(stderr.join("\n")).toContain(HINT_LINE);
          expect(srv.requests).toEqual(["GET /healthz"]);
          expect(findListeningPid).not.toHaveBeenCalled();
          expect(killProcess).not.toHaveBeenCalled();
          expect(removePath).not.toHaveBeenCalled();
        } finally {
          await srv.close();
          rmSync(stateRoot, { recursive: true, force: true });
        }
      },
    );
  });

  describe("ui.ts: raw UI probe refuses guided daemon answers without opening browser or following redirect", () => {
    it.each(GUIDED_STATUSES)(
      "ui open refuses guided HTTP %s (incl. 307+Location) with exit 1, stderr hint, and never invokes exec(open)",
      async (status) => {
        const srv = await withLoopbackServer((req, res) => {
          if (req.url === "/healthz") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: true }));
            return;
          }
          if (req.url === "/") {
            res.writeHead(status, { "content-type": "application/json", ...(headersFor(status) ?? {}) });
            res.end(JSON.stringify(guidedBodyFor(status)));
            return;
          }
          res.writeHead(200, { "content-type": "text/html" });
          res.end("<html><body>redirected</body></html>");
        });
        const home = mkdtempSync(join(tmpdir(), "ob79-ui-"));
        try {
          vi.stubEnv("OPENRIG_HOME", home);
          vi.stubEnv("OPENRIG_URL", srv.url);
          vi.stubEnv("OPENRIG_UI_URL", "");
          vi.stubEnv("RIGGED_UI_URL", "");
          const stdout: string[] = [];
          const stderr: string[] = [];
          vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => { stdout.push(args.map(String).join(" ")); });
          vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => { stderr.push(args.map(String).join(" ")); });
          const exec = vi.fn(async () => { /* noop */ });
          const deps: UiDeps = {
            lifecycleDeps: realDeps(),
            exec,
          };
          process.exitCode = undefined;
          const program = new Command().addCommand(uiCommand(deps));
          await program.parseAsync(["node", "rig", "ui", "open"]);

          expect(process.exitCode).toBe(1);
          expect(stdout).toEqual([]);
          expect(stderr.join("\n")).toContain(HINT_LINE);
          expect(stderr.join("\n")).not.toContain(UI_DISABLED_GUIDANCE);
          expect(exec).not.toHaveBeenCalled();
          expect(srv.requests).toEqual(["GET /healthz", "GET /"]);
        } finally {
          await srv.close();
          rmSync(home, { recursive: true, force: true });
        }
      },
    );

    it("ui open still opens the browser on normal HTML 200 and still reports UI_DISABLED_GUIDANCE on unguided 404", async () => {
      const srv = await withLoopbackServer((req, res) => {
        if (req.url === "/healthz") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        res.writeHead(404, { "content-type": "text/plain", "x-openrig-web-ui": "off" });
        res.end("disabled");
      });
      const home = mkdtempSync(join(tmpdir(), "ob79-ui-off-"));
      try {
        vi.stubEnv("OPENRIG_HOME", home);
        vi.stubEnv("OPENRIG_URL", srv.url);
        vi.stubEnv("OPENRIG_UI_URL", "");
        const stderr: string[] = [];
        vi.spyOn(console, "log").mockImplementation(() => { /* noop */ });
        vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => { stderr.push(args.map(String).join(" ")); });
        const exec = vi.fn(async () => { /* noop */ });
        process.exitCode = undefined;
        await new Command().addCommand(uiCommand({ lifecycleDeps: realDeps(), exec })).parseAsync(["node", "rig", "ui", "open"]);
        expect(process.exitCode).toBe(1);
        expect(stderr.join("\n")).toContain(UI_DISABLED_GUIDANCE);
        expect(exec).not.toHaveBeenCalled();
      } finally {
        await srv.close();
        rmSync(home, { recursive: true, force: true });
      }
    });
  });

  describe("lib/bundle-source.ts: importGitHubBundle + localBundleClient + bundle/up callers", () => {
    const LINK = "https://github.com/example/team/tree/main/rigs/dev";
    const COMMIT = "a".repeat(40);

    function seedLocalOrigin(home: string, hostId: string): void {
      const dbPath = join(home, "openrig.sqlite");
      const db = new Database(dbPath);
      db.exec(`
        CREATE TABLE IF NOT EXISTS self_host_identity (
          singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
          host_id TEXT NOT NULL,
          minted_at TEXT NOT NULL,
          reconciled_at TEXT NOT NULL
        );
      `);
      db.prepare(
        "INSERT OR REPLACE INTO self_host_identity (singleton, host_id, minted_at, reconciled_at) VALUES (1, ?, ?, ?)",
      ).run(hostId, "2026-12-07T00:00:00.000Z", "2026-12-07T00:00:00.000Z");
      db.close();
    }

    function seedFakeGit(home: string): string {
      const binDir = join(home, "fake-bin");
      mkdirSync(binDir, { recursive: true });
      const gitPath = join(binDir, "git");
      writeFileSync(
        gitPath,
        [
          "#!/bin/sh",
          'while [ "$1" = "-c" ]; do shift 2; done',
          'case "$1" in',
          `  ls-remote) printf "${COMMIT}\\tHEAD\\n${COMMIT}\\trefs/heads/main\\n" ;;`,
          `  rev-parse) printf "${COMMIT}\\n" ;;`,
          '  checkout) mkdir -p rigs/dev && printf "name: demo\\n" > rigs/dev/rig.yaml ;;',
          '  init|fetch) ;;',
          '  *) exit 1 ;;',
          'esac',
          "",
        ].join("\n"),
        "utf8",
      );
      chmodSync(gitPath, 0o755);
      return binDir;
    }

    function makePreparedFixture(): { root: string; prepared: PreparedBundleSource; buildJsonPath: string } {
      const root = makeOwnedTemp(join(tmpdir(), "ob79-bundle-src-"));
      const checkoutDir = join(root, "source");
      const folder = join(checkoutDir, "rigs", "dev");
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, "rig.yaml"), "name: demo\n", "utf8");
      const receiptPath = join(root, "source.json");
      const source = {
        repository: "https://github.com/example/team",
        folder: "rigs/dev",
        requestedRef: "main",
        resolvedCommit: COMMIT,
        canonicalUrl: `https://github.com/example/team/tree/${COMMIT}/rigs/dev`,
      };
      writeFileSync(receiptPath, JSON.stringify(source), "utf8");
      return {
        root,
        prepared: {
          source,
          folder,
          checkoutDir,
          archivePath: join(root, "bundle.rigbundle"),
          receiptPath,
        },
        buildJsonPath: join(root, "build.json"),
      };
    }

    it.each(GUIDED_STATUSES)(
      "importGitHubBundle returns guided HTTP %s refusal without throwing missing-evidence error, writing build.json, or following redirect",
      async (status) => {
        const srv = await withLoopbackServer((req, res) => {
          if (req.url === "/healthz") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: true, selfHostId: "ob79-local-host" }));
            return;
          }
          if (req.method === "POST" && req.url === "/api/bundles/create") {
            res.writeHead(status, { "content-type": "application/json", ...(headersFor(status) ?? {}) });
            res.end(JSON.stringify(guidedBodyFor(status)));
            return;
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
        });
        const home = mkdtempSync(join(tmpdir(), "ob79-bundle-home-"));
        const fixture = makePreparedFixture();
        try {
          seedLocalOrigin(home, "ob79-local-host");
          vi.stubEnv("OPENRIG_HOME", home);
          vi.stubEnv("OPENRIG_DB", join(home, "openrig.sqlite"));
          vi.stubEnv("OPENRIG_URL", srv.url);
          const deps = {
            lifecycleDeps: realDeps(),
            clientFactory: (url: string) => new DaemonClient(url),
          };
          const imported = await importGitHubBundle(LINK, deps, {}, () => Promise.resolve(fixture.prepared));
          expect(imported.res.status).toBe(status);
          expect(imported.res.data).toMatchObject(GUIDED_REFUSAL);
          expect(existsSync(fixture.buildJsonPath)).toBe(false);
          expect(srv.requests.at(-1)).toBe("POST /api/bundles/create");
          expect(srv.requests.filter((r) => r !== "GET /healthz")).toEqual(["POST /api/bundles/create"]);
        } finally {
          await srv.close();
          rmSync(home, { recursive: true, force: true });
          if (existsSync(fixture.root)) removeOwnedTemp(fixture.root);
        }
      },
    );

    it.each(
      ([
        { label: "bundle create", args: (home: string) => ["bundle", "create", LINK, "-o", join(home, "out.rigbundle")] },
        { label: "bundle inspect", args: () => ["bundle", "inspect", LINK] },
        { label: "bundle install", args: () => ["bundle", "install", LINK] },
        { label: "up", args: () => ["up", LINK] },
      ] as const).flatMap((verb) => ([200, 201, 307] as const).map((status) => ({ ...verb, status }))),
    )(
      "subprocess $label refuses guided HTTP $status from importGitHubBundle with exit 1, stderr hint, and no /inspect or /install request",
      async ({ args, status }) => {
        const daemon = await guidedRefusalDaemon({
          responses: {
            "GET /healthz": { status: 200, body: { ok: true, selfHostId: "ob79-local-host" } },
            "POST /api/bundles/create": {
              status,
              body: guidedBodyFor(status),
              headers: headersFor(status),
            },
            "GET /redirect-target": { status: 200, body: { ok: true } },
            "POST /redirect-target": { status: 200, body: { ok: true } },
          },
        });
        try {
          seedLocalOrigin(daemon.home, "ob79-local-host");
          const fakeBin = seedFakeGit(daemon.home);
          const result = await daemon.run(args(daemon.home), undefined, {
            json: false,
            env: {
              PATH: `${fakeBin}:${process.env["PATH"] ?? ""}`,
            },
          });
          expect(result.exit).toBe(1);
          expect(result.stdout).toBe("");
          expect(result.stderr).toContain(HINT_LINE);
          expect(result.stderr).not.toContain("Update the local daemon");
          expect(daemon.requests.at(-1)).toBe("POST /api/bundles/create");
          expect(daemon.requests.filter((r) => r !== "GET /healthz")).toEqual(["POST /api/bundles/create"]);
        } finally {
          await daemon.close();
        }
      },
      20_000,
    );

    it.each(GUIDED_STATUSES)(
      "localBundleClient propagates guided HTTP %s from client /healthz as GuidedHealthRefusalError without following redirect",
      async (status) => {
        let healthCalls = 0;
        const srv = await withLoopbackServer((req, res) => {
          if (req.url === "/healthz") {
            healthCalls += 1;
            if (healthCalls === 1) {
              res.writeHead(200, { "content-type": "application/json" });
              res.end(JSON.stringify({ ok: true }));
              return;
            }
            res.writeHead(status, { "content-type": "application/json", ...(headersFor(status) ?? {}) });
            res.end(JSON.stringify(guidedBodyFor(status, { selfHostId: "ob79-local-host" })));
            return;
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true, selfHostId: "ob79-local-host" }));
        });
        const home = mkdtempSync(join(tmpdir(), "ob79-local-client-"));
        try {
          seedLocalOrigin(home, "ob79-local-host");
          vi.stubEnv("OPENRIG_HOME", home);
          vi.stubEnv("OPENRIG_DB", join(home, "openrig.sqlite"));
          vi.stubEnv("OPENRIG_URL", srv.url);
          const deps = {
            lifecycleDeps: realDeps(),
            clientFactory: (url: string) => new DaemonClient(url),
          };
          let caught: unknown;
          try {
            await localBundleClient(deps);
          } catch (err) {
            caught = err;
          }
          expect(caught).toBeInstanceOf(GuidedHealthRefusalError);
          if (caught instanceof GuidedHealthRefusalError) {
            expect(caught.refusal).toMatchObject(GUIDED_REFUSAL);
          }
          expect(srv.requests).toEqual(["GET /healthz", "GET /healthz"]);
        } finally {
          await srv.close();
          rmSync(home, { recursive: true, force: true });
        }
      },
    );

    it.each(
      ([
        { label: "bundle create", args: (home: string) => ["bundle", "create", LINK, "-o", join(home, "out.rigbundle")] },
        { label: "up", args: () => ["up", LINK] },
      ] as const).flatMap((verb) =>
        ([200, 307, 403, 503] as const).flatMap((status) => [
          { ...verb, status, stage: "1st /healthz" as const },
          { ...verb, status, stage: "2nd /healthz" as const },
        ]),
      ),
    )(
      "subprocess human-mode $label refuses guided HTTP $status on $stage with exit 1, stderr hint, and no locality fallback",
      async ({ args, status, stage }) => {
        const guidedAnswer: Answer = {
          status,
          body: guidedBodyFor(status, { selfHostId: "ob79-local-host" }),
          headers: headersFor(status),
        };
        const daemon = await guidedRefusalDaemon({
          responses: {
            "GET /healthz": stage === "1st /healthz"
              ? guidedAnswer
              : [{ status: 200, body: { ok: true, selfHostId: "ob79-local-host" } }, guidedAnswer],
            "GET /redirect-target": { status: 200, body: { ok: true, selfHostId: "ob79-local-host" } },
          },
        });
        try {
          seedLocalOrigin(daemon.home, "ob79-local-host");
          const result = await daemon.run(args(daemon.home), undefined, {
            json: false,
            env: { OPENRIG_SESSION_NAME: "" },
          });
          expect(result.exit).toBe(1);
          expect(result.stdout).toBe("");
          expect(result.stderr).toContain(HINT_LINE);
          expect(result.stderr).not.toContain("verified local daemon");
          if (stage === "1st /healthz" && status !== 307) {
            expect(daemon.requests).toEqual(["GET /healthz"]);
          } else if (stage === "2nd /healthz") {
            expect(daemon.requests).toEqual(["GET /healthz", "GET /healthz"]);
          } else {
            expect(daemon.requests).not.toContain("POST /api/bundles/create");
          }
        } finally {
          await daemon.close();
        }
      },
      20_000,
    );
  });
});
