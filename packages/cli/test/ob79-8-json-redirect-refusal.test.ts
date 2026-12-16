import Database from "better-sqlite3";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { chmod, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { Command } from "commander";
import { afterEach, describe, expect, it, vi } from "vitest";
import { reportRigHandleRefusal } from "../src/rig-handle.js";
import { buildDefaultDoctorDeps, setupCommand, type SetupDeps } from "../src/commands/setup.js";
import { HC_TESTED_VERSION } from "../src/tmux-health.js";
import { GUIDED_REFUSAL, guidedRefusalDaemon } from "./helpers/guided-refusal-daemon.js";
import { must } from "./helpers/must.js";

interface Answer { status: number; body: unknown; headers?: Record<string, string> }

const GUIDED_OK = { ok: true, ...GUIDED_REFUSAL } as const;
const SUMMARY_ARCHIVED = "GET /api/rigs/summary?includeArchived=true";
const RIG_LIST = { status: 200, body: [{ id: "ob79", name: "ob79" }] };
const NODE_LIST = { status: 200, body: [{ rigName: "ob79", podNamespace: "main" }] };

afterEach(() => {
  process.exitCode = undefined;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function expectJsonRefusal(
  result: { stdout: string; stderr: string; exit: number | null },
  label: string,
): void {
  expect(result.exit, `${label}: non-zero exit`).toBe(1);
  const parsed: unknown = JSON.parse(result.stdout);
  expect(parsed, `${label}: JSON refusal document`).toMatchObject({ ok: false, ...GUIDED_REFUSAL });
  expect(result.stderr, `${label}: stderr hint`).toContain(`what to do: ${GUIDED_REFUSAL.what_to_do}`);
}

describe("workspaces-ob79.8: 12 early-wave commands refuse guided 2xx in --json mode", () => {
  interface EarlyRow {
    name: string;
    args: string[];
    target: string;
    responses?: Record<string, Answer | Answer[]>;
    fileContent?: string;
  }
  const earlyRows: EarlyRow[] = [
    { name: "add resolveRigHandle", args: ["add", "ob79", "pod", "$HOME/ob79.yaml"], target: SUMMARY_ARCHIVED, fileContent: "name: ob79\nruntime: codex\npod:\n  namespace: ob79\n" },
    { name: "add post member", args: ["add", "ob79", "pod", "$HOME/ob79.yaml"], target: "POST /api/rigs/ob79/pods/pod/members", responses: { [SUMMARY_ARCHIVED]: RIG_LIST }, fileContent: "name: ob79\nruntime: codex\npod:\n  namespace: ob79\n" },
    { name: "archive", args: ["archive", "ob79"], target: "POST /api/rigs/ob79/archive" },
    { name: "ask", args: ["ask", "ob79", "question"], target: "POST /api/ask" },
    { name: "ask --wake", args: ["ask", "ob79", "question", "--wake", "ob79@stub"], target: "POST /api/wake-resolve" },
    { name: "compact --state", args: ["compact", "ob79@stub", "--state"], target: "GET /api/compaction/state?session=ob79%40stub" },
    { name: "compact trigger", args: ["compact", "ob79@stub"], target: "POST /api/compaction/trigger" },
    { name: "compact --cancel", args: ["compact", "ob79@stub", "--cancel"], target: "POST /api/compaction/cancel" },
    { name: "edge resolveRigHandle", args: ["edge", "list", "ob79"], target: SUMMARY_ARCHIVED },
    { name: "edge add", args: ["edge", "add", "ob79", "main.a", "main.b", "--kind", "can_observe"], target: "POST /api/rigs/ob79/edges", responses: { [SUMMARY_ARCHIVED]: RIG_LIST } },
    { name: "edge list", args: ["edge", "list", "ob79"], target: "GET /api/rigs/ob79/edges", responses: { [SUMMARY_ARCHIVED]: RIG_LIST } },
    { name: "expand", args: ["expand", "ob79", "$HOME/ob79.yaml"], target: "POST /api/rigs/ob79/expand", fileContent: "pod:\n  id: main\n  members: []\n" },
    { name: "fork", args: ["fork", "main.a@ob79", "--rig", "ob79", "--pod", "main", "--member", "forked"], target: "POST /api/agent-images/fork" },
    { name: "grow nodes", args: ["grow", "ob79", "worker", "--pod", "main", "--agent-ref", "path:/agents/reviewer"], target: "GET /api/rigs/ob79/nodes" },
    { name: "grow --new-pod", args: ["grow", "ob79", "worker", "--new-pod", "extra", "--agent-ref", "path:/agents/reviewer"], target: "POST /api/rigs/ob79/expand", responses: { "GET /api/rigs/ob79/nodes": NODE_LIST } },
    { name: "grow member", args: ["grow", "ob79", "worker", "--pod", "main", "--agent-ref", "path:/agents/reviewer"], target: "POST /api/rigs/ob79/pods/main/members", responses: { "GET /api/rigs/ob79/nodes": NODE_LIST } },
    { name: "launch --plan version", args: ["launch", "ob79", "--seats", "main.worker", "--plan"], target: "GET /api/health-summary/version" },
    { name: "launch --plan healthz", args: ["launch", "ob79", "--seats", "main.worker", "--plan"], target: "GET /healthz", responses: { "GET /healthz": [{ status: 200, body: { ok: true } }, { status: 200, body: GUIDED_OK }], "GET /api/health-summary/version": { status: 200, body: { version: "0.6.10" } } } },
    { name: "launch subset", args: ["launch", "ob79", "--seats", "main.worker"], target: "POST /api/rigs/ob79/nodes/launch-subset" },
    { name: "launch single", args: ["launch", "ob79", "main.worker"], target: "POST /api/rigs/ob79/nodes/main.worker/launch" },
    { name: "parked", args: ["parked", "main.worker@ob79"], target: "GET /api/activity/parked?seat=main.worker%40ob79" },
    { name: "reconcile-session", args: ["reconcile-session", "main.worker@ob79"], target: "POST /api/sessions/main.worker%40ob79/reconcile" },
    { name: "release", args: ["release", "ob79"], target: "POST /api/rigs/ob79/release" },
  ];

  it.each(earlyRows)("$name refuses guided HTTP 200 in --json mode", async ({ name, args, target, responses, fileContent }) => {
    const targetResponse = responses?.[target] ?? { status: 200, body: GUIDED_OK };
    const daemon = await guidedRefusalDaemon({ responses: { ...responses, [target]: targetResponse } });
    try {
      if (fileContent) await writeFile(join(daemon.home, "ob79.yaml"), fileContent);
      const result = await daemon.run(args.map((arg) => arg.replaceAll("$HOME", daemon.home)));
      expect(daemon.requests).toContain(target);
      expect(daemon.requests.at(-1)).toBe(target);
      expectJsonRefusal(result, name);
    } finally {
      await daemon.close();
    }
  }, 20_000);
});

describe("workspaces-ob79.8: rig start --json guided refusal and redirect policy", () => {
  it.each([200, 307, 403])("waitForKernelReady refuses guided HTTP %s without proceeding", async (status) => {
    const daemon = await guidedRefusalDaemon({
      responses: {
        "GET /api/kernel/status": {
          status,
          body: status === 200 ? GUIDED_OK : GUIDED_REFUSAL,
          ...(status === 307 ? { headers: { location: "/redirected-kernel" } } : {}),
        },
        "GET /redirected-kernel": { status: 200, body: { kernel_state: "ready" } },
        "GET /api/rigs/summary": { status: 200, body: [] },
      },
    });
    try {
      const result = await daemon.run(["start", "--all"]);
      expect(daemon.requests).not.toContain("GET /redirected-kernel");
      expect(daemon.requests).not.toContain("GET /api/rigs/summary");
      expectJsonRefusal(result, `start kernel ${String(status)}`);
    } finally {
      await daemon.close();
    }
  }, 20_000);

  it("UI /healthz probe does not follow HTTP 307 + Location guided refusal", async () => {
    const daemon = await guidedRefusalDaemon({
      responses: {
        "GET /healthz": [
          { status: 200, body: { ok: true } },
          { status: 307, body: GUIDED_REFUSAL, headers: { location: "/redirected-health" } },
        ],
        "GET /redirected-health": { status: 200, body: { ok: true } },
        "GET /api/kernel/status": { status: 200, body: { kernel_state: "ready" } },
        "GET /api/rigs/summary": { status: 200, body: [] },
      },
    });
    try {
      const result = await daemon.run(["start", "--all"]);
      expect(daemon.requests).not.toContain("GET /redirected-health");
      expect(daemon.requests).not.toContain("GET /api/rigs/summary");
      expectJsonRefusal(result, "start ui healthz 307");
    } finally {
      await daemon.close();
    }
  }, 20_000);

  it.each([200, 307, 403, 503])("GET /api/rigs/summary refuses guided HTTP %s in --json mode", async (status) => {
    const daemon = await guidedRefusalDaemon({
      responses: {
        "GET /api/kernel/status": { status: 200, body: { kernel_state: "ready" } },
        "GET /api/rigs/summary": {
          status,
          body: status === 200 ? GUIDED_OK : GUIDED_REFUSAL,
          ...(status === 307 ? { headers: { location: "/redirected-summary" } } : {}),
        },
        "GET /redirected-summary": { status: 200, body: [] },
      },
    });
    try {
      const result = await daemon.run(["start", "--all"]);
      expect(daemon.requests).not.toContain("GET /redirected-summary");
      expectJsonRefusal(result, `start summary ${String(status)}`);
    } finally {
      await daemon.close();
    }
  }, 20_000);

  it.each([200, 403, 503])("POST /api/rigs/:id/up apply refuses guided HTTP %s in --json mode", async (status) => {
    const planBody = {
      status: "plan",
      mode: "restore",
      rigId: "rig-1",
      rigName: "alpha",
      snapshot: { id: "snap-1", kind: "manual", createdAt: "2026-12-08T00:00:00Z" },
      wouldCaptureCurrentState: false,
      nodes: [{ logicalId: "build.impl", intendedAction: "resume-original" }],
      mutated: false,
    };
    const daemon = await guidedRefusalDaemon({
      responses: {
        "GET /api/kernel/status": { status: 200, body: { kernel_state: "ready" } },
        "GET /api/rigs/summary": [
          { status: 200, body: [{ id: "rig-1", name: "alpha", lifecycleState: "stopped", nodeCount: 1 }] },
          { status: 200, body: [{ id: "rig-1", name: "alpha", lifecycleState: "stopped", nodeCount: 1 }] },
        ],
        "GET /api/rigs/rig-1": { status: 200, body: { sessions: [] } },
        "POST /api/rigs/rig-1/up": [
          { status: 200, body: planBody },
          { status, body: status === 200 ? GUIDED_OK : GUIDED_REFUSAL },
        ],
      },
    });
    try {
      const result = await daemon.run(["start", "--all"]);
      expectJsonRefusal(result, `start restore apply ${String(status)}`);
    } finally {
      await daemon.close();
    }
  }, 20_000);

  it.each([200, 403])("rerun GET /api/rigs/summary refuses guided HTTP %s before apply POST", async (status) => {
    const planBody = {
      status: "plan",
      mode: "restore",
      rigId: "rig-1",
      rigName: "alpha",
      snapshot: { id: "snap-1", kind: "manual", createdAt: "2026-12-08T00:00:00Z" },
      wouldCaptureCurrentState: false,
      nodes: [{ logicalId: "build.impl", intendedAction: "resume-original" }],
      mutated: false,
    };
    const daemon = await guidedRefusalDaemon({
      responses: {
        "GET /api/kernel/status": { status: 200, body: { kernel_state: "ready" } },
        "GET /api/rigs/summary": [
          { status: 200, body: [{ id: "rig-1", name: "alpha", lifecycleState: "stopped", nodeCount: 1 }] },
          { status, body: status === 200 ? GUIDED_OK : GUIDED_REFUSAL },
        ],
        "GET /api/rigs/rig-1": { status: 200, body: { sessions: [] } },
        "POST /api/rigs/rig-1/up": { status: 200, body: planBody },
      },
    });
    try {
      const result = await daemon.run(["start", "--all"]);
      expect(daemon.requests.filter((r) => r === "POST /api/rigs/rig-1/up")).toHaveLength(1);
      expectJsonRefusal(result, `start rerun summary ${String(status)}`);
    } finally {
      await daemon.close();
    }
  }, 20_000);
});

describe("workspaces-ob79.8: rig up --json guided refusal across summary, archived, local /api/up, and info", () => {
  it.each([200, 307, 403, 503])("GET /api/rigs/summary refuses guided HTTP %s before POST /api/up", async (status) => {
    const daemon = await guidedRefusalDaemon({
      responses: {
        "GET /api/rigs/summary": {
          status,
          body: status === 200 ? GUIDED_OK : GUIDED_REFUSAL,
          ...(status === 307 ? { headers: { location: "/redirected-summary" } } : {}),
        },
        "GET /api/rigs/summary?archived=only": { status: 200, body: [] },
        "GET /redirected-summary": { status: 200, body: [] },
        "POST /api/up": { status: 200, body: { ok: true, status: "launched" } },
      },
    });
    try {
      const result = await daemon.run(["up", "alpha"]);
      expect(daemon.requests).not.toContain("GET /redirected-summary");
      expect(daemon.requests).not.toContain("GET /api/rigs/summary?archived=only");
      expect(daemon.requests).not.toContain("POST /api/up");
      expectJsonRefusal(result, `up summary ${String(status)}`);
    } finally {
      await daemon.close();
    }
  }, 20_000);

  it.each([200, 307, 403, 503])("GET /api/rigs/summary?archived=only refuses guided HTTP %s before POST /api/up", async (status) => {
    const daemon = await guidedRefusalDaemon({
      responses: {
        "GET /api/rigs/summary": { status: 200, body: [] },
        "GET /api/rigs/summary?archived=only": {
          status,
          body: status === 200 ? GUIDED_OK : GUIDED_REFUSAL,
          ...(status === 307 ? { headers: { location: "/redirected-archived" } } : {}),
        },
        "GET /redirected-archived": { status: 200, body: [] },
        "POST /api/up": { status: 200, body: { ok: true, status: "launched" } },
      },
    });
    try {
      const result = await daemon.run(["up", "alpha"]);
      expect(daemon.requests).not.toContain("GET /redirected-archived");
      expect(daemon.requests).not.toContain("POST /api/up");
      expectJsonRefusal(result, `up archived summary ${String(status)}`);
    } finally {
      await daemon.close();
    }
  }, 20_000);

  it.each([200, 403, 503])("local POST /api/up refuses guided HTTP %s in --json mode", async (status) => {
    const daemon = await guidedRefusalDaemon({
      responses: {
        "GET /api/info": { status: 200, body: { installRoot: "/never/matches" } },
        "POST /api/up": { status, body: status === 200 ? GUIDED_OK : GUIDED_REFUSAL },
      },
    });
    try {
      const specPath = join(daemon.home, "rig.yaml");
      await writeFile(specPath, "name: alpha\npods: []\n");
      const result = await daemon.run(["up", specPath]);
      expectJsonRefusal(result, `up local post ${String(status)}`);
    } finally {
      await daemon.close();
    }
  }, 20_000);

  it("local GET /api/info guided HTTP 200 is captured on infoRefusal", async () => {
    const daemon = await guidedRefusalDaemon({
      responses: {
        "GET /api/info": { status: 200, body: GUIDED_OK },
        "POST /api/up": { status: 200, body: { ok: true, status: "launched" } },
      },
    });
    try {
      const specPath = join(daemon.home, "rig.yaml");
      await writeFile(specPath, "name: alpha\npods: []\n");
      const result = await daemon.run(["up", specPath]);
      expect(result.exit).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({ infoRefusal: GUIDED_REFUSAL });
    } finally {
      await daemon.close();
    }
  }, 20_000);

  it("GitHub bundle create guided 403 and install guided 200/403 refuse in --json mode", async () => {
    const commit = "a".repeat(40);
    const ghUrl = "https://github.com/openrig-test/rigs/tree/main/rigs/dev";
    const seedLocalOrigin = (home: string, hostId: string): void => {
      const db = new Database(join(home, "openrig.sqlite"));
      db.exec(`
        CREATE TABLE IF NOT EXISTS self_host_identity (
          singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
          host_id TEXT NOT NULL,
          minted_at TEXT NOT NULL,
          reconciled_at TEXT NOT NULL
        );
      `);
      db.prepare("INSERT OR REPLACE INTO self_host_identity (singleton, host_id, minted_at, reconciled_at) VALUES (1, ?, ?, ?)").run(
        hostId,
        "2026-12-08T00:00:00.000Z",
        "2026-12-08T00:00:00.000Z",
      );
      db.close();
    };
    const seedFakeGit = (home: string): string => {
      const binDir = join(home, "fake-bin");
      mkdirSync(binDir, { recursive: true });
      const gitPath = join(binDir, "git");
      writeFileSync(
        gitPath,
        [
          "#!/bin/sh",
          'while [ "$1" = "-c" ]; do shift 2; done',
          'case "$1" in',
          `  ls-remote) printf "${commit}\\tHEAD\\n${commit}\\trefs/heads/main\\n" ;;`,
          `  rev-parse) printf "${commit}\\n" ;;`,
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
    };

    const createDaemon = await guidedRefusalDaemon({
      responses: {
        "GET /healthz": { status: 200, body: { ok: true, selfHostId: "host-local" } },
        "POST /api/bundles/create": { status: 403, body: GUIDED_REFUSAL },
      },
    });
    try {
      seedLocalOrigin(createDaemon.home, "host-local");
      const fakeBin = seedFakeGit(createDaemon.home);
      const result = await createDaemon.run(["up", ghUrl], undefined, {
        env: { PATH: `${fakeBin}:${process.env["PATH"] ?? ""}` },
      });
      expect(createDaemon.requests).not.toContain("POST /api/bundles/install");
      expectJsonRefusal(result, "up github bundle create 403");
    } finally {
      await createDaemon.close();
    }

    for (const status of [200, 403]) {
      const installDaemon = await guidedRefusalDaemon({
        responses: {
          "GET /healthz": { status: 200, body: { ok: true, selfHostId: "host-local" } },
          "POST /api/bundles/create": {
            status: 200,
            body: {
              bundlePath: "/tmp/demo.rigbundle",
              packageDigest: { algorithm: "sha256", value: "abc" },
              archiveHash: "sha256:def",
              source: {
                repository: "https://github.com/openrig-test/rigs",
                folder: "rigs/dev",
                requestedRef: "main",
                resolvedCommit: commit,
                canonicalUrl: `https://github.com/openrig-test/rigs/tree/${commit}/rigs/dev`,
              },
            },
          },
          "POST /api/bundles/inspect": { status: 200, body: { ok: true } },
          "POST /api/bundles/install": { status, body: status === 200 ? GUIDED_OK : GUIDED_REFUSAL },
        },
      });
      try {
        seedLocalOrigin(installDaemon.home, "host-local");
        const fakeBin = seedFakeGit(installDaemon.home);
        const result = await installDaemon.run(["up", ghUrl], undefined, {
          env: { PATH: `${fakeBin}:${process.env["PATH"] ?? ""}` },
        });
        expectJsonRefusal(result, `up github bundle install ${String(status)}`);
      } finally {
        await installDaemon.close();
      }
    }
  }, 20_000);
});

describe("workspaces-ob79.8: rig setup --json redirect policy and guided refusal", () => {
  function makePassingSetupDeps(): SetupDeps {
    return {
      readSeatProcesses: () => [],
      exec: (cmd: string) => {
        if (cmd === "herdr --version") return "herdr 0.9.3\n";
        if (cmd === "brew --version") return "Homebrew 4.0\n";
        if (cmd === "hc --version") return `hc ${HC_TESTED_VERSION}\n`;
        if (cmd === "claude --version") return "2.1.101 (Claude Code)\n";
        if (cmd === "claude auth status") return "Authenticated\n";
        if (cmd === "codex --version") return "codex-cli 0.118.0\n";
        if (cmd === "codex login status") return "Logged in\n";
        if (cmd === "jq --version") return "jq-1.7\n";
        if (cmd === "gh --version") return "gh 2.0\n";
        return "";
      },
      readFile: () => null,
      writeFile: vi.fn(),
      exists: () => false,
      platform: "darwin",
      mkdirp: vi.fn(),
    };
  }

  it("buildDefaultDoctorDeps does not follow HTTP 307 + Location guided refusal on /healthz", async () => {
    const requests: string[] = [];
    const server = createServer((req, res) => {
      requests.push(`${req.method ?? ""} ${req.url ?? ""}`);
      if (req.url === "/healthz") {
        res.writeHead(307, { "content-type": "application/json", location: "/redirected-health" });
        res.end(JSON.stringify(GUIDED_REFUSAL));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected loopback address");
    try {
      const doctorDeps = buildDefaultDoctorDeps(makePassingSetupDeps());
      const doctorFetch = must(doctorDeps.fetch, "doctorDeps.fetch");
      const res = await doctorFetch(`http://127.0.0.1:${String(address.port)}/healthz`);
      expect(res.status).toBe(307);
      expect(requests).toEqual(["GET /healthz"]);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((e) => { if (e) reject(e); else resolve(); }));
    }
  });

  it.each([200, 307, 403, 503])("setup --json emits guided refusal document on /healthz HTTP %s", async (status) => {
    const daemon = await guidedRefusalDaemon({
      responses: {
        "GET /healthz": {
          status,
          body: status === 200 ? GUIDED_OK : GUIDED_REFUSAL,
          ...(status === 307 ? { headers: { location: "/redirected-health" } } : {}),
        },
        "GET /redirected-health": { status: 200, body: { ok: true } },
        "POST /api/doctor/host": { status: 200, body: { rows: [] } },
      },
    });
    vi.stubEnv("OPENRIG_HOME", daemon.home);
    vi.stubEnv("OPENRIG_URL", daemon.url);
    const out: string[] = [];
    const err: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => out.push(a.map(String).join(" ")));
    vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => err.push(a.map(String).join(" ")));
    try {
      const program = new Command();
      program.addCommand(setupCommand(makePassingSetupDeps()));
      await program.parseAsync(["node", "rig", "setup", "--json"]);
      expect(daemon.requests).not.toContain("GET /redirected-health");
      expect(process.exitCode).toBe(1);
      expect(JSON.parse(out.join("\n"))).toMatchObject({ ok: false, ...GUIDED_REFUSAL });
      expect(err.join("\n")).toContain(`what to do: ${GUIDED_REFUSAL.what_to_do}`);
    } finally {
      await daemon.close();
    }
  });
});

describe("workspaces-ob79.8: guidedRedirectPolicy on startup-proof, stream watch, and host doctor", () => {
  it("startup-proof submit --json stops at HTTP 307 + Location guided refusal", async () => {
    const daemon = await guidedRefusalDaemon({
      responses: {
        "POST /api/activity/hooks": {
          status: 307,
          body: GUIDED_REFUSAL,
          headers: { location: "/redirected-hook" },
        },
        "POST /redirected-hook": { status: 200, body: { ok: true, oriented: "verified", nodeId: "n1", challengeId: "c1" } },
      },
    });
    try {
      const result = await daemon.run(["startup-proof", "submit", "--challenge-id", "c1", "--answer", "a1"]);
      expect(daemon.requests).toEqual(["POST /api/activity/hooks"]);
      expectJsonRefusal(result, "startup-proof 307+Location");
    } finally {
      await daemon.close();
    }
  }, 20_000);

  it("stream watch --json stops at guided HTTP 307 + Location and follows unguided HTTP 302", async () => {
    const guidedDaemon = await guidedRefusalDaemon({
      responses: {
        "GET /api/stream/sse": {
          status: 307,
          body: GUIDED_REFUSAL,
          headers: { location: "/redirected-sse" },
        },
        "GET /redirected-sse": { status: 200, body: { ok: true } },
      },
    });
    try {
      const result = await guidedDaemon.run(["stream", "watch"]);
      expect(guidedDaemon.requests).toEqual(["GET /healthz", "GET /api/stream/sse"]);
      expectJsonRefusal(result, "stream watch 307+Location");
    } finally {
      await guidedDaemon.close();
    }

    const unguidedRequests: string[] = [];
    const server = createServer((req, res) => {
      unguidedRequests.push(`${req.method ?? ""} ${req.url ?? ""}`);
      if (req.url === "/healthz") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.url === "/api/stream/sse") {
        res.writeHead(302, { location: "/real-sse" });
        res.end();
        return;
      }
      if (req.url === "/real-sse") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(`data: ${JSON.stringify({ tsEmitted: "2026-12-08T00:00:00Z", sourceSession: "a@r", body: "hi" })}\n\n`);
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected loopback address");
    const helper = await guidedRefusalDaemon();
    try {
      const result = await helper.run(["stream", "watch"], undefined, {
        env: { OPENRIG_URL: `http://127.0.0.1:${String(address.port)}` },
      });
      expect(unguidedRequests).toEqual(["GET /healthz", "GET /api/stream/sse", "GET /real-sse"]);
      expect(result.exit).toBe(0);
      expect(JSON.parse(result.stdout.trim())).toMatchObject({ sourceSession: "a@r", body: "hi" });
    } finally {
      await helper.close();
      await new Promise<void>((resolve, reject) => server.close((e) => { if (e) reject(e); else resolve(); }));
    }
  }, 20_000);

  it("host doctor --json stops at HTTP 307 + Location guided refusal on remote /healthz", async () => {
    const daemon = await guidedRefusalDaemon({
      responses: {
        "GET /healthz": {
          status: 307,
          body: GUIDED_REFUSAL,
          headers: { location: "/redirected-health" },
        },
        "GET /redirected-health": { status: 200, body: { ok: true, selfHostId: "ob79" } },
        "GET /api/ps": { status: 200, body: [] },
      },
    });
    try {
      await writeFile(join(daemon.home, "hosts.yaml"), `hosts:\n  - id: ob79\n    transport: http\n    url: ${daemon.url}\n`);
      const result = await daemon.run(["host", "doctor", "ob79"]);
      expect(daemon.requests).not.toContain("GET /redirected-health");
      expectJsonRefusal(result, "host doctor 307+Location");
    } finally {
      await daemon.close();
    }
  }, 20_000);
});

describe("workspaces-ob79.8: send fan-out /healthz, context compose /healthz, and rig-handle JSON refusal", () => {
  it.each([200, 403])("send fan-out --to --json stops on guided /healthz HTTP %s without posting broadcast", async (status) => {
    const daemon = await guidedRefusalDaemon({
      responses: {
        "GET /healthz": { status, body: status === 200 ? GUIDED_OK : GUIDED_REFUSAL },
        "POST /api/transport/broadcast": { status: 200, body: { ok: true, results: [] } },
      },
    });
    try {
      const port = Number(new URL(daemon.url).port);
      const statePath = join(daemon.home, "daemon.json");
      await writeFile(statePath, JSON.stringify({ pid: process.pid, host: "127.0.0.1", port, db: join(daemon.home, "openrig.db") }));
      await chmod(statePath, 0o600);
      const result = await daemon.run(["send", "--to", "a@r,b@r", "hello"], undefined, {
        env: { OPENRIG_URL: "" },
      });
      expect(daemon.requests).toEqual(["GET /healthz"]);
      expectJsonRefusal(result, `send fan-out healthz ${String(status)}`);
    } finally {
      await daemon.close();
    }
  }, 20_000);

  it.each([200, 403])("context compose refuses guided /healthz HTTP %s with what to do and does not post", async (status) => {
    const daemon = await guidedRefusalDaemon({
      responses: {
        "GET /healthz": { status, body: status === 200 ? GUIDED_OK : GUIDED_REFUSAL },
        "POST /api/context-packs/library/compose": { status: 201, body: { ref: "out/ref", bytes: 1, estimatedTokens: 1, files: [] } },
      },
    });
    try {
      const src = join(daemon.home, "a.md");
      await writeFile(src, "hello\n");
      const result = await daemon.run(["context", "compose", "--out", "out/ref", "--from", src], undefined, { json: false });
      expect(daemon.requests).toEqual(["GET /healthz"]);
      expect(result.exit).toBe(1);
      expect(result.stderr).toContain(`what to do: ${GUIDED_REFUSAL.what_to_do}`);
    } finally {
      await daemon.close();
    }
  }, 20_000);

  it("reportRigHandleRefusal emits printJsonRefusal document + stderr hint when json=true", () => {
    const out: string[] = [];
    const err: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => out.push(a.map(String).join(" ")));
    vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => err.push(a.map(String).join(" ")));
    reportRigHandleRefusal({ kind: "refused", status: 200, body: { ...GUIDED_REFUSAL } }, true);
    expect(process.exitCode).toBe(1);
    expect(JSON.parse(out.join("\n"))).toMatchObject({ ok: false, ...GUIDED_REFUSAL });
    expect(err.join("\n")).toContain(`what to do: ${GUIDED_REFUSAL.what_to_do}`);
  });
});
