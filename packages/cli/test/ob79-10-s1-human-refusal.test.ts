import { execFileSync } from "node:child_process";
import { hermeticGitEnv } from "./helpers/hermetic-git-env.js";
import { mkdir, readdir, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { GUIDED_REFUSAL, guidedRefusalDaemon, OWN_PROCESSES_ONLY } from "./helpers/guided-refusal-daemon.js";

interface Answer { status: number; body: unknown; headers?: Record<string, string> }

const GUIDED_OK = { ok: true, ...GUIDED_REFUSAL } as const;
const RIG_SUMMARY = { status: 200, body: [{ id: "rig-1", name: "ob79", nodeCount: 1 }] };
const WORKER_SOURCES_URL = "GET /api/projects/worker-sources?project=ob79";
const WORKER_SOURCES_OK = {
  status: 200,
  body: {
    occupant: { session: "cls@ob79", nodeId: "node-1", generation: "gen-1", rigId: "rig-1" },
    version: "v1",
    observedAt: "2026-12-08T00:00:00Z",
    unavailable: [],
    sources: { project: { id: "ob79" }, scopes: [], roster: [], recent: [] },
  },
};

function expectHumanRefusal(
  result: { stdout: string; stderr: string; exit: number | null },
  label: string,
  expectedExit: number | "nonzero" = "nonzero",
  allowStdout = false,
): void {
  if (expectedExit === "nonzero") {
    expect(result.exit, `${label}: non-zero exit`).not.toBe(0);
    expect(result.exit, `${label}: exit code present`).not.toBeNull();
  } else {
    expect(result.exit, `${label}: exit code`).toBe(expectedExit);
  }
  expect(result.stderr, `${label}: stderr hint`).toContain(`what to do: ${GUIDED_REFUSAL.what_to_do}`);
  expect(result.stdout, `${label}: no JSON refusal ok:false on stdout`).not.toContain('"ok":false');
  expect(result.stdout, `${label}: no pretty JSON refusal ok: false on stdout`).not.toContain('"ok": false');
  if (!allowStdout) {
    expect(result.stdout.trim(), `${label}: empty stdout on human refusal`).toBe("");
  }
}

async function writeProjectTaxonomy(home: string): Promise<string> {
  const path = join(home, "tax.yaml");
  await writeFile(
    path,
    [
      "version: v1",
      "fields:",
      "  kind:",
      "    question: Kind?",
      "    values: { bug: Bug }",
      "  urgency:",
      "    question: Urgency?",
      "    values: { high: High }",
      "  maturity:",
      "    question: Maturity?",
      "    values: { concept: Concept }",
      "  area:",
      "    question: Area?",
      "    values: { cli: CLI }",
    ].join("\n"),
  );
  return path;
}

async function writeHeartbeatFixture(home: string): Promise<string> {
  const sharedDocs = join(home, "shared-docs");
  const queueDir = join(sharedDocs, "rigs", "demo", "state", "dev");
  await mkdir(queueDir, { recursive: true });
  await writeFile(
    join(queueDir, "impl.queue.md"),
    [
      "---",
      "id: task-1",
      "state: in-progress",
      "---",
      "### First stalled item",
      "2026-01-01T00:00:00Z — in-progress",
      "",
      "---",
      "id: task-2",
      "state: in-progress",
      "---",
      "### Second stalled item",
      "2026-01-01T00:00:00Z — in-progress",
    ].join("\n"),
  );
  return sharedDocs;
}

async function writeRosterFixture(home: string): Promise<string> {
  const folder = join(home, "rosters");
  await mkdir(folder, { recursive: true });
  await writeFile(
    join(folder, "team.json"),
    JSON.stringify({
      version: 1,
      id: "team",
      name: "Team Roster",
      purpose: "Test specialists",
      curator: { seat: "exec-cos@ob79", host: "h1" },
      updated_at: "2026-12-08T00:00:00Z",
      members: [
        {
          seat: "dev-impl@ob79",
          host: "h1",
          capabilities: ["typescript"],
          engagement: ["queue"],
          use_when: "Code edits",
          why: "Primary builder",
        },
      ],
    }),
  );
  return folder;
}

async function initGitRepoWithWorktree(root: string): Promise<string> {
  const repo = join(root, "repo");
  const wt = join(repo, ".rig-worktrees", "wt-1");
  await mkdir(repo, { recursive: true });
  const git = (args: string[], cwd = repo) =>
    execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
      cwd,
      encoding: "utf8",
      env: {
        ...hermeticGitEnv(),
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_AUTHOR_DATE: "2020-01-01T00:00:00Z",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.com",
        GIT_COMMITTER_DATE: "2020-01-01T00:00:00Z",
      },
    }).trim();
  git(["init", "-b", "main"]);
  await writeFile(join(repo, "README.md"), "hello\n");
  git(["add", "README.md"]);
  git(["commit", "-m", "init"]);
  expect(git(["log", "-1", "--format=%an|%ae|%at|%cn|%ce|%ct"])).toBe("Test|test@example.com|1577836800|Test|test@example.com|1577836800");
  git(["worktree", "add", "-b", "feat/wt-1", wt]);
  const wtGitDir = git(["rev-parse", "--path-format=absolute", "--git-dir"], wt);
  await writeFile(join(wtGitDir, "openrig-owner"), "session=build-impl@demo\nnode=\n");
  const old = new Date("2020-01-01T00:00:00Z");
  const ageDir = async (dir: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const p = join(dir, entry.name);
      if (entry.isDirectory()) await ageDir(p);
      await utimes(p, old, old);
    }
    await utimes(dir, old, old);
  };
  await ageDir(wtGitDir);
  await ageDir(wt);
  return repo;
}

describe("workspaces-ob79.10 Slice 1: queue human-mode API refusal parity", () => {
  const queueRows: {
    name: string;
    args: string[];
    target: string;
    env?: Record<string, string> | undefined;
    forbidAfter?: string[];
  }[] = [
    { name: "queue create", args: ["queue", "create", "--id", "q-h1", "--destination", "a@ob79", "--body", "hi"], target: "POST /api/queue/create" },
    {
      name: "queue create --verify stops before poll",
      args: ["queue", "create", "--id", "q-h2", "--destination", "a@ob79", "--body", "hi", "--verify"],
      target: "POST /api/queue/create",
      forbidAfter: ["GET /api/queue/q-h2"],
    },
    {
      name: "queue create compact stops before /healthz",
      args: ["queue", "create", "--id", "q-h3", "--destination", "a@ob79", "--body", "hi", "--host", "peer-1"],
      target: "POST /api/queue/create",
      env: { OPENRIG_OUTPUT_COMPACT: "1" },
      forbidAfter: ["GET /healthz"],
    },
    { name: "queue claim", args: ["queue", "claim", "q-1"], target: "POST /api/queue/q-1/claim" },
    { name: "queue list", args: ["queue", "list", "-A"], target: "GET /api/queue/list?activeOnly=1&compact=1&limit=100" },
    { name: "queue show", args: ["queue", "show", "q-1"], target: "GET /api/queue/q-1" },
    { name: "queue transitions", args: ["queue", "transitions", "q-1"], target: "GET /api/queue/q-1/transitions" },
    { name: "queue inbox-drop", args: ["queue", "inbox-drop", "a@ob79", "--body", "hi"], target: "POST /api/queue/inbox/drop" },
    { name: "queue outbox-list", args: ["queue", "outbox-list", "ob79@stub"], target: "GET /api/queue/outbox/list?senderSession=ob79%40stub&limit=100" },
  ];

  it.each(queueRows)("$name refuses guided 200/307/403/503 in human mode", async ({ name, args, target, env, forbidAfter }) => {
    for (const status of [200, 307, 403, 503] as const) {
      const body = status === 200
        ? { ...GUIDED_OK, qitemId: "q-h2", body: "refusal body text", state: "pending", destinationSession: "a@ob79" }
        : GUIDED_REFUSAL;
      const daemon = await guidedRefusalDaemon({
        responses: {
          [target]: {
            status,
            body,
            ...(status === 307 ? { headers: { location: "/redirected-q" } } : {}),
          },
          "GET /redirected-q": { status: 200, body: {} },
          "GET /api/queue/q-h2": { status: 200, body: { qitemId: "q-h2", state: "pending" } },
        },
      });
      try {
        const result = await daemon.run(args, undefined, { json: false, env });
        const targetIdx = daemon.requests.indexOf(target);
        expect(targetIdx, `${name} HTTP ${String(status)} reached target`).toBeGreaterThanOrEqual(0);
        for (const forbidden of forbidAfter ?? []) {
          expect(daemon.requests.slice(targetIdx + 1), `${name} HTTP ${String(status)} no ${forbidden}`).not.toContain(forbidden);
        }
        expectHumanRefusal(result, `${name} HTTP ${String(status)}`, status >= 500 ? 2 : 1);
      } finally {
        await daemon.close();
      }
    }
  }, 30_000);
});

describe("workspaces-ob79.10 Slice 1: stream & terminal human-mode API refusal parity", () => {
  const rows: { name: string; args: string[]; target: string }[] = [
    { name: "stream emit", args: ["stream", "emit", "--source", "ob79@stub", "--body", "hi"], target: "POST /api/stream/emit" },
    { name: "stream list", args: ["stream", "list"], target: "GET /api/stream/list?limit=100" },
    { name: "stream show", args: ["stream", "show", "s-1"], target: "GET /api/stream/s-1" },
    { name: "stream archive", args: ["stream", "archive", "s-1"], target: "POST /api/stream/s-1/archive" },
    { name: "stream watch", args: ["stream", "watch"], target: "GET /api/stream/sse" },
    { name: "terminal open", args: ["terminal", "open", "ob79"], target: "POST /api/terminal/open" },
    { name: "terminal views", args: ["terminal", "views"], target: "GET /api/terminal/views" },
    { name: "terminal status", args: ["terminal", "status"], target: "GET /api/terminal/status" },
  ];

  it.each(rows)("$name refuses guided 200/307/403/503 in human mode", async ({ name, args, target }) => {
    for (const status of [200, 307, 403, 503] as const) {
      const body = status === 200
        ? (name === "terminal open"
            ? { ...GUIDED_OK, provider: "herdr", opened: ["a@ob79"], absent: [], degraded: [], pages: 1 }
            : GUIDED_OK)
        : GUIDED_REFUSAL;
      const daemon = await guidedRefusalDaemon({
        responses: {
          [target]: {
            status,
            body,
            ...(status === 307 ? { headers: { location: "/redirected-st" } } : {}),
          },
          "GET /redirected-st": { status: 200, body: {} },
        },
      });
      try {
        const result = await daemon.run(args, undefined, { json: false });
        expect(daemon.requests, `${name} HTTP ${String(status)} no redirect follow`).not.toContain("GET /redirected-st");
        expectHumanRefusal(result, `${name} HTTP ${String(status)}`, status >= 500 ? 2 : 1);
      } finally {
        await daemon.close();
      }
    }
  }, 30_000);
});

describe("workspaces-ob79.10 Slice 1: project & project-worker human-mode API refusal parity", () => {
  it.each([200, 307, 403, 503])("project lease-show refuses guided HTTP %s in human mode", async (status) => {
    const daemon = await guidedRefusalDaemon({
      responses: {
        "GET /api/projects/lease": {
          status,
          body: status === 200 ? GUIDED_OK : GUIDED_REFUSAL,
          ...(status === 307 ? { headers: { location: "/redirected-proj" } } : {}),
        },
      },
    });
    try {
      const result = await daemon.run(["project", "lease-show"], undefined, { json: false });
      expectHumanRefusal(result, `project lease-show ${String(status)}`, status >= 500 ? 2 : 1);
    } finally {
      await daemon.close();
    }
  }, 20_000);

  it.each([200, 307, 403, 503])("project candidates worker-sources refuses guided HTTP %s in human mode without calling eligible", async (status) => {
    const daemon = await guidedRefusalDaemon({
      responses: {
        [WORKER_SOURCES_URL]: {
          status,
          body: status === 200 ? { ...WORKER_SOURCES_OK.body, ...GUIDED_OK } : GUIDED_REFUSAL,
          ...(status === 307 ? { headers: { location: "/redirected-ws" } } : {}),
        },
      },
    });
    try {
      const tax = await writeProjectTaxonomy(daemon.home);
      const result = await daemon.run(
        ["project", "candidates", "--project", "ob79", "--taxonomy", tax, "--classifier-version", "v1", "--evidence-epoch", "e1"],
        undefined,
        { json: false },
      );
      expect(daemon.requests.some((r) => r.startsWith("GET /api/projects/eligible"))).toBe(false);
      expectHumanRefusal(result, `project candidates ${String(status)}`, status >= 500 ? 2 : 1);
    } finally {
      await daemon.close();
    }
  }, 20_000);

  it.each([200, 403])("project wake lease-acquire refuses guided HTTP %s in human mode without proceeding", async (status) => {
    const daemon = await guidedRefusalDaemon({
      responses: {
        [WORKER_SOURCES_URL]: WORKER_SOURCES_OK,
        "GET /api/projects/eligible?classifierVersion=v1&taxonomyVersion=v1&evidenceEpoch=e1&limit=20&expectedOccupant=gen-1": {
          status: 200,
          body: { items: [], nextAfterSortKey: null },
        },
        "POST /api/projects/lease/acquire?expectedOccupant=gen-1": {
          status,
          body: status === 200 ? { leaseId: "l-1", ...GUIDED_OK } : GUIDED_REFUSAL,
        },
      },
    });
    try {
      const tax = await writeProjectTaxonomy(daemon.home);
      const prep = await daemon.run(
        ["project", "candidates", "--project", "ob79", "--taxonomy", tax, "--classifier-version", "v1", "--evidence-epoch", "e1"],
        undefined,
        { json: true },
      );
      const parsed: unknown = JSON.parse(prep.stdout);
      const candidateSetVersion = typeof parsed === "object" && parsed !== null && "candidates" in parsed
        && typeof parsed.candidates === "object" && parsed.candidates !== null && "version" in parsed.candidates
        && typeof parsed.candidates.version === "string"
        ? parsed.candidates.version
        : "";
      const decisionsPath = join(daemon.home, "decisions.json");
      await writeFile(decisionsPath, JSON.stringify({ candidateSetVersion, decisions: [] }));

      const reqStart = daemon.requests.length;
      const result = await daemon.run(
        [
          "project",
          "wake",
          "--project",
          "ob79",
          "--taxonomy",
          tax,
          "--classifier-version",
          "v1",
          "--evidence-epoch",
          "e1",
          "--decisions",
          decisionsPath,
        ],
        undefined,
        { json: false },
      );
      const wakeReqs = daemon.requests.slice(reqStart);
      expect(wakeReqs).toContain("POST /api/projects/lease/acquire?expectedOccupant=gen-1");
      expect(wakeReqs.some((r) => r.includes("/api/projects/attempts/"))).toBe(false);
      expectHumanRefusal(result, `project wake lease ${String(status)}`, 1);
    } finally {
      await daemon.close();
    }
  }, 25_000);
});

describe("workspaces-ob79.10 Slice 1: rig-mode, chatroom, and slack human-mode API refusal parity", () => {
  const modeDefaultsOk = {
    status: 200,
    body: {
      recommendedDefaultScope: { focus: "rig" },
      recommendedModeDefaults: {
        focus: {
          autonomy_scope: "single_unit",
          heartbeat_cadence: "15m",
          inspection_depth: "standard",
          update_detail: "concise",
          escalation_threshold: "blocker",
          concurrency_limit: 2,
          permission_prompt_posture: "confirm",
        },
      },
      defaultStaleRule: "24h",
    },
  };

  const modeRows: { name: string; args: string[]; target: string; prereqs?: Record<string, Answer>; forbidAfter?: string[] }[] = [
    { name: "mode set defaults", args: ["mode", "set", "focus", "--scope", "rig", "--qualifier", "ob79", "--confirm"], target: "GET /api/rig-mode/defaults", forbidAfter: ["PUT /api/rig-mode/bindings/rig/ob79"] },
    { name: "mode set put", args: ["mode", "set", "focus", "--scope", "rig", "--qualifier", "ob79", "--confirm"], target: "PUT /api/rig-mode/bindings/rig/ob79", prereqs: { "GET /api/rig-mode/defaults": modeDefaultsOk } },
    { name: "mode show", args: ["mode", "show"], target: "GET /api/rig-mode/bindings" },
    { name: "mode effective", args: ["mode", "effective"], target: "GET /api/rig-mode/effective" },
    { name: "mode cite", args: ["mode", "cite"], target: "GET /api/rig-mode/effective" },
    { name: "mode unset", args: ["mode", "unset", "rig", "ob79"], target: "DELETE /api/rig-mode/bindings/rig/ob79" },
    { name: "mode defaults", args: ["mode", "defaults"], target: "GET /api/rig-mode/defaults" },
  ];

  it.each(modeRows)("$name refuses guided 200/307/403/503 in human mode", async ({ name, args, target, prereqs, forbidAfter }) => {
    for (const status of [200, 307, 403, 503] as const) {
      const daemon = await guidedRefusalDaemon({
        responses: {
          ...prereqs,
          [target]: {
            status,
            body: status === 200 ? GUIDED_OK : GUIDED_REFUSAL,
            ...(status === 307 ? { headers: { location: "/redirected-mode" } } : {}),
          },
        },
      });
      try {
        const result = await daemon.run(args, undefined, { json: false });
        for (const forbidden of forbidAfter ?? []) {
          expect(daemon.requests, `${name} HTTP ${String(status)} no ${forbidden}`).not.toContain(forbidden);
        }
        expectHumanRefusal(result, `${name} HTTP ${String(status)}`, status >= 500 ? 2 : 1);
      } finally {
        await daemon.close();
      }
    }
  }, 30_000);

  const chatRows: { name: string; args: string[]; target: string; prereqs?: Record<string, Answer>; forbidAfter?: string[] }[] = [
    { name: "chatroom send resolveRigId", args: ["chatroom", "send", "ob79", "hello"], target: "GET /api/rigs/summary", forbidAfter: ["POST /api/rigs/rig-1/chat/send"] },
    { name: "chatroom send", args: ["chatroom", "send", "ob79", "hello"], target: "POST /api/rigs/rig-1/chat/send", prereqs: { "GET /api/rigs/summary": RIG_SUMMARY } },
    { name: "chatroom history", args: ["chatroom", "history", "ob79"], target: "GET /api/rigs/rig-1/chat/history?limit=50", prereqs: { "GET /api/rigs/summary": RIG_SUMMARY } },
    { name: "chatroom watch", args: ["chatroom", "watch", "ob79"], target: "GET /api/rigs/rig-1/chat/watch", prereqs: { "GET /api/rigs/summary": RIG_SUMMARY } },
    { name: "chatroom topic", args: ["chatroom", "topic", "ob79", "deploy"], target: "POST /api/rigs/rig-1/chat/topic", prereqs: { "GET /api/rigs/summary": RIG_SUMMARY } },
    { name: "chatroom wait", args: ["chatroom", "wait", "ob79", "--after", "01", "--timeout", "2"], target: "GET /api/rigs/rig-1/chat/history?after=01", prereqs: { "GET /api/rigs/summary": RIG_SUMMARY } },
    { name: "chatroom clear", args: ["chatroom", "clear", "ob79"], target: "POST /api/rigs/rig-1/chat/clear", prereqs: { "GET /api/rigs/summary": RIG_SUMMARY } },
  ];

  it.each(chatRows)("$name refuses guided 200/307/403/503 in human mode", async ({ name, args, target, prereqs, forbidAfter }) => {
    for (const status of [200, 307, 403, 503] as const) {
      const daemon = await guidedRefusalDaemon({
        responses: {
          ...prereqs,
          [target]: {
            status,
            body: status === 200 ? { ...GUIDED_OK, deleted: 0 } : GUIDED_REFUSAL,
            ...(status === 307 ? { headers: { location: "/redirected-chat" } } : {}),
          },
        },
      });
      try {
        const result = await daemon.run(args, undefined, { json: false });
        for (const forbidden of forbidAfter ?? []) {
          expect(daemon.requests, `${name} HTTP ${String(status)} no ${forbidden}`).not.toContain(forbidden);
        }
        expectHumanRefusal(result, `${name} HTTP ${String(status)}`, status >= 500 ? 2 : 1);
      } finally {
        await daemon.close();
      }
    }
  }, 30_000);

  it.each([
    { name: "slack enable", args: ["slack", "enable"], target: "POST /api/gateway/slack/enable" },
    { name: "slack disable", args: ["slack", "disable", "--reason", "maintenance"], target: "POST /api/gateway/slack/disable" },
    { name: "slack status", args: ["slack", "status"], target: "GET /api/gateway/slack/status" },
  ])("$name refuses guided 200/307/403/503 in human mode", async ({ name, args, target }) => {
    for (const status of [200, 307, 403, 503] as const) {
      const daemon = await guidedRefusalDaemon({
        responses: {
          [target]: {
            status,
            body: status === 200 ? { ...GUIDED_OK, seeded: 0, onlineStatus: "online", state: "online" } : GUIDED_REFUSAL,
            ...(status === 307 ? { headers: { location: "/redirected-slack" } } : {}),
          },
        },
      });
      try {
        const result = await daemon.run(args, undefined, { json: false });
        expectHumanRefusal(result, `${name} HTTP ${String(status)}`, status >= 500 ? 2 : 1, name === "slack status");
      } finally {
        await daemon.close();
      }
    }
  }, 30_000);
});

describe("workspaces-ob79.10 Slice 1: heartbeat, roster, and worktree human-mode refusal parity", () => {
  it("heartbeat --nudge in human mode stops on guided refusal, prints what to do, and exits 1", async () => {
    const daemon = await guidedRefusalDaemon({
      responses: {
        "POST /api/transport/send": { status: 403, body: GUIDED_REFUSAL },
      },
    });
    try {
      const sharedDocs = await writeHeartbeatFixture(daemon.home);
      const result = await daemon.run(["heartbeat", "--nudge"], undefined, {
        json: false,
        env: { OPENRIG_SHARED_DOCS_ROOT: sharedDocs },
      });
      expect(daemon.requests.filter((r) => r === "POST /api/transport/send")).toHaveLength(1);
      expectHumanRefusal(result, "heartbeat --nudge human 403", 1);
    } finally {
      await daemon.close();
    }
  }, 20_000);

  it.each(["show", "find"] as const)("roster %s in human mode stops on guided refusal before --all-hosts, prints what to do, and exits 1", async (verb) => {
    const daemon = await guidedRefusalDaemon({
      responses: {
        "GET /api/ps": { status: 403, body: GUIDED_REFUSAL },
      },
    });
    try {
      const folder = await writeRosterFixture(daemon.home);
      await writeFile(join(daemon.home, "hosts.yaml"), `hosts:\n  - id: ob79\n    transport: http\n    url: ${daemon.url}\n`);
      const args = verb === "show"
        ? ["roster", "show", "team", "--folder", folder]
        : ["roster", "find", "typescript", "--folder", folder];
      const result = await daemon.run(args, undefined, { json: false });
      expect(daemon.requests.filter((r) => r === "GET /api/ps")).toHaveLength(1);
      expectHumanRefusal(result, `roster ${verb} human 403`, 1);
    } finally {
      await daemon.close();
    }
  }, 20_000);

  it.each([
    { name: "worktree sweep", args: (repo: string) => ["worktree", "sweep", "--repo", repo, "--into", "main"] },
    { name: "worktree gc", args: (repo: string) => ["worktree", "gc", "--repo", repo, "--merged", "--older-than", "24h", "--into", "main", "--dry-run"] },
  ])("$name refuses guided 200/403 in human mode with what to do and exit 1", async ({ name, args }) => {
    for (const status of [200, 403] as const) {
      const daemon = await guidedRefusalDaemon({
        responses: {
          "GET /api/worktree/seat-inventory": {
            status,
            body: status === 200 ? { ...GUIDED_OK, sessions: [], nodeIds: [] } : GUIDED_REFUSAL,
          },
        },
      });
      try {
        const repo = await initGitRepoWithWorktree(daemon.home);
        const port = Number(new URL(daemon.url).port);
        await writeFile(join(daemon.home, "daemon.json"), JSON.stringify({ pid: process.pid, host: "127.0.0.1", port, db: join(daemon.home, "openrig.db") }), { mode: 0o600 });
        const result = await daemon.run(args(repo), undefined, { json: false, env: OWN_PROCESSES_ONLY });
        expect(daemon.requests, `${name} HTTP ${String(status)} reached seat-inventory`).toContain("GET /api/worktree/seat-inventory");
        expectHumanRefusal(result, `${name} human ${String(status)}`, 1, true);
      } finally {
        await daemon.close();
      }
    }
  }, 30_000);
});
