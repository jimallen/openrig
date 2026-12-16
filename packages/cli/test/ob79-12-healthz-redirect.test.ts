// workspaces-ob79.12: CLI health probes must refuse a guided /healthz redirect (3xx with Location + what_to_do),
// never follow Location or invoke the command's API, and never send seat/bearer credentials on /healthz (ob79.11 F1 + N1).

import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SEAT_CREDENTIAL_HEADER } from "@openrig/daemon/seat-credential";
import { GUIDED_REFUSAL } from "./helpers/guided-refusal-daemon.js";

const PLANTED_SEAT_CRED = ["ob7912", "sentinel", "seat-cred-98765"].join("-");
const PLANTED_BEARER = ["ob7912", "sentinel", "bearer-54321"].join("-");

interface RecordedRequest {
  method: string;
  url: string;
  authorization: string | undefined;
  seatCredential: string | string[] | undefined;
}

interface Answer {
  status: number;
  body: unknown;
  headers?: Record<string, string>;
}

async function startProbeDaemon(responses: Record<string, Answer>) {
  const requests: RecordedRequest[] = [];
  const home = await mkdtemp(join(tmpdir(), "ob7912-healthz-redirect-"));
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const method = req.method ?? "GET";
    const url = req.url ?? "/";
    requests.push({
      method,
      url,
      authorization: req.headers.authorization,
      seatCredential: req.headers[SEAT_CREDENTIAL_HEADER.toLowerCase()],
    });
    const key = `${method} ${url}`;
    const qIdx = url.indexOf("?");
    const pathOnlyKey = `${method} ${qIdx === -1 ? url : url.slice(0, qIdx)}`;
    const chosen = responses[key] ?? responses[pathOnlyKey] ?? { status: 200, body: { ok: true } };
    res.writeHead(chosen.status, { "content-type": "application/json", ...chosen.headers });
    res.end(JSON.stringify(chosen.body));
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected a loopback listener");
  const { port } = address;
  const url = `http://127.0.0.1:${String(port)}`;

  async function writeLocalDaemonState(): Promise<void> {
    const statePath = join(home, "daemon.json");
    await writeFile(statePath, JSON.stringify({ pid: process.pid, host: "127.0.0.1", port, db: join(home, "openrig.db") }));
    await chmod(statePath, 0o600);
  }

  async function run(args: string[], opts: { json: boolean; useDaemonJson?: boolean | undefined }) {
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !/^(OPENRIG_|RIGGED_|RIG_|AWS_|SSH_|TMUX|CLAUDE_|CODEX_)/.test(key)),
    );
    Object.assign(env, {
      HOME: home,
      OPENRIG_HOME: home,
      OPENRIG_URL: opts.useDaemonJson ? "" : url,
      OPENRIG_SESSION_NAME: "ob79@stub",
      OPENRIG_SEAT_CREDENTIAL: PLANTED_SEAT_CRED,
      OPENRIG_TERMINAL_BEARER_TOKEN: PLANTED_BEARER,
      XDG_CONFIG_HOME: join(home, "config"),
      XDG_CACHE_HOME: join(home, "cache"),
      XDG_STATE_HOME: join(home, "state"),
      AWS_CONFIG_FILE: "/dev/null",
      AWS_SHARED_CREDENTIALS_FILE: "/dev/null",
    });
    const cli = fileURLToPath(new URL("../dist/bin-wrapper.js", import.meta.url));
    const argv = opts.json ? [cli, ...args, "--json"] : [cli, ...args];
    const child = spawn(process.execPath, argv, { cwd: home, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (part: string) => { stdout += part; });
    child.stderr.setEncoding("utf8").on("data", (part: string) => { stderr += part; });
    const exit = await new Promise<number | null>((resolve, reject) => {
      const timer = setTimeout(() => child.kill(), 15_000);
      child.once("error", (err) => { clearTimeout(timer); reject(err); });
      child.once("close", (code) => { clearTimeout(timer); resolve(code); });
    });
    return { stdout, stderr, exit };
  }

  async function close() {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((err) => { if (err) reject(err); else resolve(); }));
    await rm(home, { recursive: true, force: true });
  }

  return { url, port, home, requests, writeLocalDaemonState, run, close };
}

function assertNoHealthzCredentials(requests: RecordedRequest[]): void {
  const healthRequests = requests.filter((r) => r.url === "/healthz" || r.url === "/healthz-target");
  expect(healthRequests.length).toBeGreaterThanOrEqual(1);
  for (const req of healthRequests) {
    expect(req.seatCredential, `no seat credential on ${req.url}`).toBeUndefined();
    expect(req.authorization, `no bearer auth on ${req.url}`).toBeUndefined();
  }
}

function assertSentinelNeverPrinted(result: { stdout: string; stderr: string }): void {
  expect(result.stdout).not.toContain(PLANTED_SEAT_CRED);
  expect(result.stderr).not.toContain(PLANTED_SEAT_CRED);
  expect(result.stdout).not.toContain(PLANTED_BEARER);
  expect(result.stderr).not.toContain(PLANTED_BEARER);
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

interface CommandRow {
  name: string;
  args: string[];
  useDaemonJson?: boolean;
  apiResponses: Record<string, Answer>;
  expectedApiRequest: string;
}

const COMMAND_ROWS: CommandRow[] = [
  {
    name: "compact",
    args: ["compact", "dev@ob79"],
    apiResponses: {
      "POST /api/compaction/trigger": { status: 200, body: { ok: true, stage: "triggered" } },
    },
    expectedApiRequest: "POST /api/compaction/trigger",
  },
  {
    name: "context list",
    args: ["context", "list"],
    apiResponses: {
      "GET /api/context-packs/library": { status: 200, body: [] },
    },
    expectedApiRequest: "GET /api/context-packs/library",
  },
  {
    name: "start --all",
    args: ["start", "--all"],
    apiResponses: {
      "GET /api/kernel/status": { status: 200, body: { kernel_state: "ready" } },
      "GET /api/rigs/summary": { status: 200, body: [] },
    },
    expectedApiRequest: "GET /api/kernel/status",
  },
  {
    name: "send",
    args: ["send", "dev@ob79", "hello"],
    useDaemonJson: true,
    apiResponses: {
      "POST /api/transport/send": { status: 200, body: { ok: true, outcome: "delivered" } },
    },
    expectedApiRequest: "POST /api/transport/send",
  },
  {
    name: "queue list (outside ob79.11)",
    args: ["queue", "list"],
    apiResponses: {
      "GET /api/queue/list": { status: 200, body: { items: [] } },
    },
    expectedApiRequest: "GET /api/queue/list",
  },
];

describe("workspaces-ob79.12: guided /healthz redirect with real Location is a refusal across commands (human and --json)", () => {
  for (const row of COMMAND_ROWS) {
    for (const json of [false, true]) {
      const mode = json ? "--json" : "human";
      it(`${row.name} (${mode}): refuses guided 307 + Location on /healthz without following Location or calling API`, async () => {
        const daemon = await startProbeDaemon({
          "GET /healthz": {
            status: 307,
            headers: { location: "/healthz-target" },
            body: GUIDED_REFUSAL,
          },
          "GET /healthz-target": { status: 200, body: { ok: true } },
          ...row.apiResponses,
        });
        try {
          if (row.useDaemonJson) await daemon.writeLocalDaemonState();
          const result = await daemon.run(row.args, { json, useDaemonJson: row.useDaemonJson });
          expect(result.exit, `${row.name} (${mode}): exit 1`).toBe(1);
          expect(daemon.requests.map((r) => `${r.method} ${r.url}`)).toEqual(["GET /healthz"]);
          assertNoHealthzCredentials(daemon.requests);
          assertSentinelNeverPrinted(result);
          if (json) {
            const parsed = JSON.parse(result.stdout) as Record<string, unknown>;
            expect(parsed["ok"]).toBe(false);
            expect(parsed["error"]).toBe(GUIDED_REFUSAL.error);
            expect(parsed["what_to_do"]).toBe(GUIDED_REFUSAL.what_to_do);
          } else {
            expect(result.stderr).toContain(`what to do: ${GUIDED_REFUSAL.what_to_do}`);
            expect(result.stdout.trim()).toBe("");
          }
        } finally {
          await daemon.close();
        }
      }, 20_000);

      it(`${row.name} (${mode}): follows unguided 307 + Location on /healthz without leaking credentials`, async () => {
        const daemon = await startProbeDaemon({
          "GET /healthz": {
            status: 307,
            headers: { location: "/healthz-target" },
            body: { status: "redirect" },
          },
          "GET /healthz-target": { status: 200, body: { ok: true } },
          ...row.apiResponses,
        });
        try {
          if (row.useDaemonJson) await daemon.writeLocalDaemonState();
          const result = await daemon.run(row.args, { json, useDaemonJson: row.useDaemonJson });
          const seen = daemon.requests.map((r) => {
            const qIdx = r.url.indexOf("?");
            return `${r.method} ${qIdx === -1 ? r.url : r.url.slice(0, qIdx)}`;
          });
          expect(seen[0]).toBe("GET /healthz");
          expect(seen[1]).toBe("GET /healthz-target");
          expect(seen).toContain(row.expectedApiRequest);
          assertNoHealthzCredentials(daemon.requests);
          assertSentinelNeverPrinted(result);
        } finally {
          await daemon.close();
        }
      }, 20_000);
    }
  }

  it("refuses cross-origin guided 302 + Location on /healthz without ever contacting the foreign host", async () => {
    const foreignHits: RecordedRequest[] = [];
    const foreign = createServer((req, res) => {
      foreignHits.push({
        method: req.method ?? "GET",
        url: req.url ?? "/",
        authorization: req.headers.authorization,
        seatCredential: req.headers[SEAT_CREDENTIAL_HEADER.toLowerCase()],
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"ok":true}');
    });
    await new Promise<void>((resolve, reject) => foreign.once("error", reject).listen(0, "127.0.0.1", resolve));
    const foreignAddr = foreign.address();
    if (!foreignAddr || typeof foreignAddr === "string") throw new Error("Expected tcp address");
    const foreignUrl = `http://127.0.0.1:${String(foreignAddr.port)}`;

    const daemon = await startProbeDaemon({
      "GET /healthz": {
        status: 302,
        headers: { location: `${foreignUrl}/foreign-ok` },
        body: GUIDED_REFUSAL,
      },
      "POST /api/transport/send": { status: 200, body: { ok: true, outcome: "delivered" } },
    });
    try {
      await daemon.writeLocalDaemonState();
      const result = await daemon.run(["send", "dev@ob79", "hello"], { json: false, useDaemonJson: true });
      expect(result.exit).toBe(1);
      expect(result.stderr).toContain(`what to do: ${GUIDED_REFUSAL.what_to_do}`);
      expect(daemon.requests.map((r) => `${r.method} ${r.url}`)).toEqual(["GET /healthz"]);
      expect(foreignHits).toEqual([]);
      assertNoHealthzCredentials(daemon.requests);
      assertSentinelNeverPrinted(result);
    } finally {
      foreign.closeAllConnections();
      await new Promise<void>((resolve, reject) => foreign.close((err) => { if (err) reject(err); else resolve(); }));
      await daemon.close();
    }
  }, 20_000);

  it("N1 pin: realDeps().fetch sends zero seat or bearer credentials on /healthz even when planted in env", async () => {
    vi.stubEnv("OPENRIG_SEAT_CREDENTIAL", PLANTED_SEAT_CRED);
    vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", PLANTED_BEARER);
    const seen: RecordedRequest[] = [];
    const srv = createServer((req, res) => {
      seen.push({
        method: req.method ?? "GET",
        url: req.url ?? "/",
        authorization: req.headers.authorization,
        seatCredential: req.headers[SEAT_CREDENTIAL_HEADER.toLowerCase()],
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"ok":true}');
    });
    await new Promise<void>((resolve, reject) => srv.once("error", reject).listen(0, "127.0.0.1", resolve));
    const addr = srv.address();
    if (!addr || typeof addr === "string") throw new Error("Expected tcp address");
    try {
      const { realDeps } = await import("../src/commands/daemon.js");
      const res = await realDeps().fetch(`http://127.0.0.1:${String(addr.port)}/healthz`);
      expect(res.ok).toBe(true);
      expect(seen).toEqual([{ method: "GET", url: "/healthz", authorization: undefined, seatCredential: undefined }]);
    } finally {
      srv.closeAllConnections();
      await new Promise<void>((resolve, reject) => srv.close((err) => { if (err) reject(err); else resolve(); }));
    }
  });
});
