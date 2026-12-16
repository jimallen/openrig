import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { GUIDED_REFUSAL, guidedRefusalDaemon } from "./helpers/guided-refusal-daemon.js";
import { must } from "./helpers/must.js";

const HINT_LINE = `what to do: ${GUIDED_REFUSAL.what_to_do}`;
const SENTINEL_SEAT_CREDENTIAL = "ob79-9-sentinel-seat-credential-do-not-leak";
const SENTINEL_TOKEN = "ob79-9-sentinel-bearer-token-do-not-leak";
const FORBIDDEN_CREDENTIAL_HEADERS = [
  "authorization",
  "x-openrig-seat-credential",
  "x-openrig-token",
  "cookie",
] as const;

interface HumanHealthzRow {
  label: string;
  args: (ctx: { home: string; instanceHome: string; piecePath: string; workspaceDir: string; packetTarget: string }) => string[];
  env?: (daemonUrl: string, ctx: { instanceHome: string }) => Record<string, string>;
  forbiddenStderr?: readonly string[];
  forbiddenStdout?: readonly string[];
}

// All 12 disjoint Section 1B command files (excluding the 4 files overlapping 1A / ob79.8: compact.ts, context.ts, send.ts, start.ts).
const HUMAN_1B_ROWS: readonly HumanHealthzRow[] = [
  { label: "agent-image list", args: () => ["agent-image", "list"] },
  { label: "compact-plan", args: () => ["compact-plan"], forbiddenStderr: ["Daemon is not running"] },
  { label: "db prune --dry-run", args: () => ["db", "prune", "--dry-run"] },
  { label: "health", args: () => ["health"] },
  { label: "plugin list", args: () => ["plugin", "list"] },
  { label: "plugin show", args: () => ["plugin", "show", "openrig-core"] },
  { label: "plugin used-by", args: () => ["plugin", "used-by", "openrig-core"] },
  {
    label: "preflight",
    args: () => ["preflight"],
    env: (daemonUrl, ctx) => ({
      OPENRIG_HOME: ctx.instanceHome,
      OPENRIG_TEST_LISTENER: "loopback",
      OPENRIG_PORT: String(new URL(daemonUrl).port),
    }),
    forbiddenStdout: ["All checks passed"],
  },
  { label: "restore-check", args: () => ["restore-check"], forbiddenStdout: ["not_restorable", "Daemon is not running"] },
  {
    label: "restore-packet write --source-session",
    args: ({ packetTarget }) => ["restore-packet", "write", "--source-session", "seat@ob79", "--target", packetTarget],
    forbiddenStderr: ["daemon not running"],
  },
  {
    label: "scope slice approve",
    args: ({ workspaceDir }) => ["scope", "--workspace", workspaceDir, "slice", "approve", "01-test", "--mission", "m1"],
    forbiddenStderr: ["Start it with: rig daemon start"],
  },
  { label: "specs ls", args: () => ["specs", "ls"] },
  { label: "specs show", args: () => ["specs", "show", "demo"] },
  { label: "specs sync", args: () => ["specs", "sync"] },
  { label: "walk (--through file)", args: ({ piecePath }) => ["walk", "seat@ob79", "--through", piecePath] },
  { label: "walk (--through-profile)", args: () => ["walk", "seat@ob79", "--through-profile", "packs/ob79", "--situation", "fresh"] },
  { label: "whoami", args: () => ["whoami"], forbiddenStdout: ["daemon unreachable"] },
];

function seedFixtures(home: string) {
  const instanceHome = path.join(home, ".openrig-instance");
  mkdirSync(instanceHome, { recursive: true, mode: 0o700 });
  const piecePath = path.join(home, "piece.md");
  writeFileSync(piecePath, "name: ob79-piece\n", "utf8");
  const workspaceDir = path.join(home, "ws");
  const sliceDir = path.join(workspaceDir, "missions", "m1", "slices", "01-test");
  mkdirSync(sliceDir, { recursive: true });
  writeFileSync(path.join(workspaceDir, "missions", "m1", "SPEC.md"), "---\nstatus: active\n---\n# Mission 1\n", "utf8");
  writeFileSync(path.join(sliceDir, "SPEC.md"), "---\nstatus: active\n---\n# Slice 1\n", "utf8");
  const packetTarget = path.join(home, "packet-out");
  return { home, instanceHome, piecePath, workspaceDir, packetTarget };
}

describe("workspaces-ob79.9: human-mode /healthz refusal parity across all 12 disjoint 1B command files", () => {
  it.each(
    HUMAN_1B_ROWS.flatMap((row) =>
      ([403, 200] as const).map((status) => ({ ...row, status })),
    ),
  )(
    "$label in human mode prints guided HTTP $status /healthz refusal + what-to-do on stderr, exits 1, and stops at GET /healthz",
    async ({ args, env, status, forbiddenStderr, forbiddenStdout }) => {
      const daemon = await guidedRefusalDaemon({
        responses: {
          "GET /healthz": {
            status,
            body: status === 200 ? { ok: true, ...GUIDED_REFUSAL } : GUIDED_REFUSAL,
          },
        },
      });
      try {
        const ctx = seedFixtures(daemon.home);
        const result = await daemon.run(args(ctx), undefined, {
          json: false,
          env: {
            OPENRIG_SEAT_CREDENTIAL: SENTINEL_SEAT_CREDENTIAL,
            OPENRIG_TOKEN: SENTINEL_TOKEN,
            ...(env ? env(daemon.url, ctx) : {}),
          },
        });
        expect(daemon.requests).toEqual(["GET /healthz"]);
        expect(result.exit).toBe(1);
        expect(result.stdout).toBe("");
        expect(result.stderr).toContain(`healthz refused: ${GUIDED_REFUSAL.error}`);
        expect(result.stderr).toContain(HINT_LINE);
        expect(result.stdout).not.toContain(SENTINEL_SEAT_CREDENTIAL);
        expect(result.stderr).not.toContain(SENTINEL_SEAT_CREDENTIAL);
        expect(result.stdout).not.toContain(SENTINEL_TOKEN);
        expect(result.stderr).not.toContain(SENTINEL_TOKEN);
        for (const text of forbiddenStderr ?? []) {
          expect(result.stderr).not.toContain(text);
        }
        for (const text of forbiddenStdout ?? []) {
          expect(result.stdout).not.toContain(text);
        }
      } finally {
        await daemon.close();
      }
    },
    20_000,
  );

  it("preserves --json guided /healthz refusal output and unguided human 503 behavior", async () => {
    const guided = await guidedRefusalDaemon({
      responses: { "GET /healthz": { status: 403, body: GUIDED_REFUSAL } },
    });
    try {
      const jsonRes = await guided.run(["whoami"]);
      expect(guided.requests).toEqual(["GET /healthz"]);
      expect(jsonRes.exit).toBe(1);
      expect(JSON.parse(jsonRes.stdout)).toEqual({ ok: false, ...GUIDED_REFUSAL });
      expect(jsonRes.stderr).toContain(HINT_LINE);
    } finally {
      await guided.close();
    }

    const unguided = await guidedRefusalDaemon({
      responses: { "GET /healthz": { status: 503, body: { error: "overloaded" } } },
    });
    try {
      const humanWhoami = await unguided.run(["whoami"], undefined, { json: false });
      expect(unguided.requests).toEqual(["GET /healthz"]);
      expect(humanWhoami.exit).toBe(0);
      expect(humanWhoami.stdout).toContain("daemon unreachable");
      expect(humanWhoami.stderr).not.toContain("what to do:");
    } finally {
      await unguided.close();
    }
  }, 20_000);

  it("does not send credentials or tokens to /healthz and never leaks them in printed guidance", async () => {
    const observed: { method: string; url: string; headers: IncomingHttpHeaders }[] = [];
    const server = createServer((req, res) => {
      observed.push({ method: req.method ?? "GET", url: req.url ?? "/", headers: { ...req.headers } });
      res.writeHead(403, { "content-type": "application/json" });
      res.end(JSON.stringify(GUIDED_REFUSAL));
    });
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected loopback listener");
    const url = `http://127.0.0.1:${String(address.port)}`;
    const home = await mkdtemp(path.join(tmpdir(), "openrig-ob79-9-cred-"));
    const cli = fileURLToPath(new URL("../dist/bin-wrapper.js", import.meta.url));
    try {
      const ctx = seedFixtures(home);
      const checks: { args: string[]; extraEnv?: Record<string, string> }[] = [
        {
          args: ["preflight"],
          extraEnv: {
            OPENRIG_HOME: ctx.instanceHome,
            OPENRIG_TEST_LISTENER: "loopback",
            OPENRIG_PORT: String(address.port),
          },
        },
        { args: ["specs", "sync"] },
        { args: ["whoami"] },
        { args: ["health"] },
        { args: ["restore-packet", "write", "--source-session", "seat@ob79", "--target", ctx.packetTarget] },
      ];
      for (const check of checks) {
        observed.length = 0;
        const baseEnv = Object.fromEntries(
          Object.entries(process.env).filter(([k]) => !/^(OPENRIG_|RIGGED_|RIG_|AWS_|SSH_|TMUX|CLAUDE_|CODEX_)/.test(k)),
        );
        const child = spawn(process.execPath, [cli, ...check.args], {
          cwd: home,
          env: {
            ...baseEnv,
            HOME: home,
            OPENRIG_HOME: home,
            OPENRIG_URL: url,
            OPENRIG_SESSION_NAME: "ob79@stub",
            OPENRIG_SEAT_CREDENTIAL: SENTINEL_SEAT_CREDENTIAL,
            OPENRIG_TOKEN: SENTINEL_TOKEN,
            XDG_CONFIG_HOME: path.join(home, "config"),
            XDG_CACHE_HOME: path.join(home, "cache"),
            XDG_STATE_HOME: path.join(home, "state"),
            ...check.extraEnv,
          },
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
        child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
        const exit = await new Promise<number | null>((resolve, reject) => {
          const timer = setTimeout(() => child.kill(), 15_000);
          child.once("error", (err) => { clearTimeout(timer); reject(err); });
          child.once("close", (code) => { clearTimeout(timer); resolve(code); });
        });
        expect(observed.map((r) => `${r.method} ${r.url}`)).toEqual(["GET /healthz"]);
        const healthReq = must(observed[0], "observed /healthz request");
        for (const headerName of FORBIDDEN_CREDENTIAL_HEADERS) {
          expect(healthReq.headers[headerName]).toBeUndefined();
        }
        const serializedHeaders = JSON.stringify(healthReq.headers);
        expect(serializedHeaders).not.toContain(SENTINEL_SEAT_CREDENTIAL);
        expect(serializedHeaders).not.toContain(SENTINEL_TOKEN);
        expect(healthReq.url).not.toContain(SENTINEL_SEAT_CREDENTIAL);
        expect(healthReq.url).not.toContain(SENTINEL_TOKEN);
        expect(exit).toBe(1);
        expect(stdout).toBe("");
        expect(stderr).toContain(`healthz refused: ${GUIDED_REFUSAL.error}`);
        expect(stderr).toContain(HINT_LINE);
        expect(stdout).not.toContain(SENTINEL_SEAT_CREDENTIAL);
        expect(stderr).not.toContain(SENTINEL_SEAT_CREDENTIAL);
        expect(stdout).not.toContain(SENTINEL_TOKEN);
        expect(stderr).not.toContain(SENTINEL_TOKEN);
      }
    } finally {
      await new Promise<void>((resolve, reject) => server.close((err) => { if (err) reject(err); else resolve(); }));
      await rm(home, { recursive: true, force: true });
    }
  }, 20_000);
});
