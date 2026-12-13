import { execFileSync, spawn } from "node:child_process";
import { mkdir, readdir, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseSubprocessGuidedRefusal } from "../src/daemon-refusal.js";
import { GUIDED_REFUSAL, guidedRefusalDaemon } from "./helpers/guided-refusal-daemon.js";

interface Answer { status: number; body: unknown }
interface Row {
  name: string;
  args: string[];
  target: string;
  statuses?: readonly number[];
  responses?: Record<string, Answer | Answer[]>;
  host?: boolean;
  localDaemonJson?: boolean;
  omitOpenrigUrl?: boolean;
  setup?: (home: string, daemonUrl: string) => Promise<void>;
  forbidAfterTarget?: (requests: string[]) => void;
}

const PROOF_VIEW_OK: Answer = {
  status: 200,
  body: {
    scope: "01-slice",
    items: [
      { id: "item-1", text: "first", index: 1, revision: "rev-1", judgment: null },
    ],
    project: { root: "/tmp/ob79-c-project" },
  },
};

function stubPort(url: string): number {
  return Number(new URL(url).port);
}

async function setupHeartbeatFixture(home: string): Promise<void> {
  const queueDir = join(home, "shared-docs", "rigs", "demo", "state", "dev");
  await mkdir(queueDir, { recursive: true });
  const makeEntry = (id: string) => [
    "---",
    `id: ${id}`,
    "ts-created: 2020-01-01T00:00:00Z",
    "ts-updated: 2020-01-01T00:00:00Z",
    "state: in-progress",
    "blocked-on: null",
    "handed-off-to: null",
    "---",
    "",
    `### ${id}`,
    "",
    "stalled item",
    "",
  ].join("\n");
  const doc = ["---", "doc: test queue", "---", "", "# queue", "", makeEntry("qitem-1"), makeEntry("qitem-2")].join("\n");
  await writeFile(join(queueDir, "impl.queue.md"), doc);
  await writeFile(join(queueDir, "qa.queue.md"), doc);
}

async function setupRosterFixture(home: string): Promise<void> {
  const rosterDir = join(home, "rosters");
  await mkdir(rosterDir, { recursive: true });
  await writeFile(
    join(rosterDir, "team.json"),
    JSON.stringify({
      version: 1,
      id: "team",
      name: "Team",
      purpose: "Review",
      curator: { seat: "cos@demo", host: "host-1" },
      updated_at: "2026-09-01",
      members: [
        {
          seat: "dev-impl@demo",
          host: "host-1",
          capabilities: ["review"],
          engagement: ["send"],
          use_when: "always",
          why: "fixture",
        },
      ],
    }),
  );
}

async function setupWorktreeRepo(home: string): Promise<void> {
  const repoDir = join(home, "repo");
  const wtDir = join(repoDir, ".rig-worktrees", "seat-tree");
  await mkdir(repoDir, { recursive: true });
  const git = (args: string[], cwd = repoDir) =>
    execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
      cwd,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_AUTHOR_DATE: "2020-01-01T00:00:00Z",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.com",
        GIT_COMMITTER_DATE: "2020-01-01T00:00:00Z",
      },
      encoding: "utf8",
      stdio: "pipe",
    }).trim();
  git(["init", "-b", "main"]);
  await writeFile(join(repoDir, "README.md"), "hello\n");
  git(["add", "README.md"]);
  git(["commit", "-m", "init"]);
  git(["worktree", "add", "-b", "seat-branch", wtDir]);
  const wtGitDir = git(["rev-parse", "--path-format=absolute", "--git-dir"], wtDir);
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
  await ageDir(wtDir);
}

async function runCliProcess(
  home: string,
  url: string,
  args: string[],
  opts: { omitOpenrigUrl?: boolean | undefined; extraEnv?: Record<string, string>; json?: boolean } = {},
) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !/^(OPENRIG_|RIGGED_|RIG_|AWS_|SSH_|TMUX|CLAUDE_|CODEX_)/.test(key),
    ),
  );
  Object.assign(env, {
    HOME: home,
    OPENRIG_HOME: home,
    OPENRIG_SESSION_NAME: "ob79@stub",
    XDG_CONFIG_HOME: join(home, "config"),
    XDG_CACHE_HOME: join(home, "cache"),
    XDG_STATE_HOME: join(home, "state"),
    AWS_CONFIG_FILE: "/dev/null",
    AWS_SHARED_CREDENTIALS_FILE: "/dev/null",
    ...(opts.omitOpenrigUrl ? {} : { OPENRIG_URL: url }),
    ...(opts.extraEnv ?? {}),
  });
  const cli = fileURLToPath(new URL("../dist/bin-wrapper.js", import.meta.url));
  const argv = opts.json === false ? [cli, ...args] : [cli, ...args, "--json"];
  const child = spawn(process.execPath, argv, {
    cwd: home,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (part: string) => { stdout += part; });
  child.stderr.setEncoding("utf8").on("data", (part: string) => { stderr += part; });
  const exit = await new Promise<number | null>((resolve, reject) => {
    const timer = setTimeout(() => child.kill(), 15_000);
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    child.once("close", (code) => { clearTimeout(timer); resolve(code); });
  });
  return { stdout, stderr, exit };
}

const rows: Row[] = [
  {
    name: "heartbeat nudge",
    args: ["heartbeat", "--nudge"],
    target: "POST /api/transport/send",
    setup: async (home) => setupHeartbeatFixture(home),
    forbidAfterTarget: (requests) => {
      // Two stalled items in the fixture: must stop after the first guided refusal.
      expect(requests.filter((r) => r === "POST /api/transport/send")).toHaveLength(1);
    },
  },
  {
    name: "host select",
    args: ["host", "select", "local"],
    target: "POST /api/config/host.selected",
  },
  {
    name: "host rename",
    args: ["host", "rename", "RenamedHost"],
    target: "POST /api/config/host.name",
  },
  {
    name: "host doctor",
    args: ["host", "doctor", "ob79"],
    target: "GET /healthz",
    host: true,
    forbidAfterTarget: (requests) => {
      expect(requests).toEqual(["GET /healthz"]);
    },
  },
  {
    name: "host doctor /api/ps",
    args: ["host", "doctor", "ob79"],
    target: "GET /api/ps",
    statuses: [200, 201, 302, 403, 503],
    host: true,
    responses: { "GET /healthz": { status: 200, body: { status: "ok", hostId: "h1" } } },
  },
  {
    name: "preflight",
    args: ["preflight"],
    target: "GET /healthz",
    localDaemonJson: true,
    omitOpenrigUrl: true,
  },
  {
    name: "proof show",
    args: ["proof", "show"],
    target: "GET /api/proof",
  },
  {
    name: "proof judge read",
    args: ["proof", "judge", "01-slice#1", "--verdict", "accept", "--reason", "verified"],
    target: "GET /api/proof?scope=01-slice",
    forbidAfterTarget: (requests) => {
      expect(requests).not.toContain("POST /api/proof/judge");
    },
  },
  {
    name: "proof judge post",
    args: ["proof", "judge", "01-slice#1", "--verdict", "accept", "--reason", "verified"],
    target: "POST /api/proof/judge",
    responses: { "GET /api/proof?scope=01-slice": PROOF_VIEW_OK },
  },
  {
    name: "roster show",
    args: ["roster", "show", "team", "--folder", "$HOME/rosters"],
    target: "GET /api/ps",
    // Subprocess `rig ps` (ps.ts) is excluded in ob79.5 5b and does not yet emit guided 2xx refusals;
    // roster.ts handles guided 2xx automatically once ps.ts emits the JSON refusal document.
    statuses: [302, 403, 503],
    setup: async (home) => setupRosterFixture(home),
    forbidAfterTarget: (requests) => {
      expect(requests.filter((r) => r === "GET /api/ps")).toHaveLength(1);
    },
  },
  {
    name: "roster find",
    args: ["roster", "find", "review", "--folder", "$HOME/rosters"],
    target: "GET /api/ps",
    statuses: [302, 403, 503],
    setup: async (home) => setupRosterFixture(home),
    forbidAfterTarget: (requests) => {
      expect(requests.filter((r) => r === "GET /api/ps")).toHaveLength(1);
    },
  },
  {
    name: "send single",
    args: ["send", "worker@ob79", "hello"],
    target: "POST /api/transport/send",
  },
  {
    name: "send fanout",
    args: ["send", "--to", "a@ob79,b@ob79", "hello"],
    target: "POST /api/transport/broadcast",
  },
  {
    name: "send far",
    args: ["send", "worker@ob79", "hello", "--host", "ob79"],
    target: "POST /api/messages/send-far",
    host: true,
    forbidAfterTarget: (requests) => {
      expect(requests).not.toContain("POST /api/transport/send");
    },
  },
  {
    name: "send local health refusal",
    args: ["send", "worker@ob79", "hello"],
    target: "GET /healthz",
    localDaemonJson: true,
    omitOpenrigUrl: true,
    forbidAfterTarget: (requests) => {
      expect(requests).not.toContain("POST /api/transport/send");
    },
  },
  {
    name: "slack status",
    args: ["slack", "status"],
    target: "GET /api/gateway/slack/status",
  },
  {
    name: "startup-proof submit",
    args: ["startup-proof", "submit", "--challenge-id", "ch-1", "--answer", "ans-1"],
    target: "POST /api/activity/hooks",
  },
  {
    name: "worktree sweep",
    args: ["worktree", "sweep", "--repo", "$HOME/repo", "--into", "main", "--older-than", "0s"],
    target: "GET /api/worktree/seat-inventory",
    localDaemonJson: true,
    setup: async (home) => setupWorktreeRepo(home),
  },
  {
    name: "worktree gc",
    args: ["worktree", "gc", "--repo", "$HOME/repo", "--into", "main", "--merged", "--older-than", "24h", "--dry-run"],
    target: "GET /api/worktree/seat-inventory",
    localDaemonJson: true,
    setup: async (home) => setupWorktreeRepo(home),
  },
];

describe("workspaces-ob79.2 Slice C: --json guided refusal document across core 9 command files", () => {
  it.each(
    rows.flatMap((row) => (row.statuses ?? [302, 403, 503, 200, 201]).map((status) => ({ ...row, status }))),
  )(
    "$name emits one guided refusal document for HTTP $status",
    async ({ args, target, responses, host, localDaemonJson, omitOpenrigUrl, setup, forbidAfterTarget, status }) => {
      const refusalBody = status >= 200 && status < 300 ? { ok: true, ...GUIDED_REFUSAL } : GUIDED_REFUSAL;
      const daemon = await guidedRefusalDaemon({
        responses: {
          ...responses,
          [target]: { status, body: refusalBody },
        },
      });
      try {
        if (host) {
          await writeFile(
            join(daemon.home, "hosts.yaml"),
            `hosts:\n  - id: ob79\n    transport: http\n    url: ${daemon.url}\n`,
          );
        }
        const openrigHome = localDaemonJson ? join(daemon.home, "openrig") : daemon.home;
        if (localDaemonJson) {
          const port = stubPort(daemon.url);
          await mkdir(openrigHome, { recursive: true, mode: 0o700 });
          await writeFile(
            join(openrigHome, "daemon.json"),
            JSON.stringify({ pid: process.pid, port, host: "127.0.0.1" }),
            { mode: 0o600 },
          );
          await writeFile(
            join(openrigHome, "config.json"),
            JSON.stringify({ daemon: { port } }),
          );
        }
        if (setup) await setup(daemon.home, daemon.url);
        const resolvedArgs = args.map((arg) => arg.replaceAll("$HOME", daemon.home));
        const extraEnv: Record<string, string> = {
          ...(localDaemonJson ? { OPENRIG_HOME: openrigHome } : {}),
          ...(args[0] === "heartbeat" ? { OPENRIG_SHARED_DOCS_ROOT: join(daemon.home, "shared-docs") } : {}),
          ...(args[0] === "preflight" ? { OPENRIG_TEST_LISTENER: "loopback" } : {}),
        };
        const result = await runCliProcess(daemon.home, daemon.url, resolvedArgs, { omitOpenrigUrl, extraEnv });
        expect(daemon.requests).toContain(target);
        forbidAfterTarget?.(daemon.requests);
        expect(typeof result.exit).toBe("number");
        expect(result.exit).not.toBe(0);
        const parsed: unknown = JSON.parse(result.stdout);
        expect(parsed).toMatchObject({ ok: false, ...GUIDED_REFUSAL });
        expect(result.stderr).toContain(`what to do: ${GUIDED_REFUSAL.what_to_do}`);
      } finally {
        await daemon.close();
      }
    },
    20_000,
  );
});

describe("workspaces-ob79.2 Slice C fixes: F1 retained/api-ps, F2 human-mode & non-refusal, F3 shared parser", () => {
  it.each([200, 201, 403])(
    "F1: send --json emits guided refusal even when body carries outcome:'retained' (HTTP %i)",
    async (status) => {
      const body = { outcome: "retained", messageId: "m-ret-1", warning: "queued", ...GUIDED_REFUSAL };
      const daemon = await guidedRefusalDaemon({ responses: { "POST /api/transport/send": { status, body } } });
      try {
        const result = await runCliProcess(daemon.home, daemon.url, ["send", "worker@ob79", "hello"]);
        expect(daemon.requests).toContain("POST /api/transport/send");
        expect(result.exit).toBe(1);
        const parsed: unknown = JSON.parse(result.stdout);
        expect(parsed).toMatchObject({ ok: false, ...GUIDED_REFUSAL });
        expect(result.stderr).toContain(`what to do: ${GUIDED_REFUSAL.what_to_do}`);
      } finally {
        await daemon.close();
      }
    },
    20_000,
  );

  it("F2 (kills M4): proof show in human mode does NOT emit a JSON refusal document on stdout", async () => {
    const daemon = await guidedRefusalDaemon({
      responses: { "GET /api/proof": { status: 403, body: GUIDED_REFUSAL } },
    });
    try {
      const result = await runCliProcess(daemon.home, daemon.url, ["proof", "show"], { json: false });
      expect(daemon.requests).toContain("GET /api/proof");
      expect(result.exit).toBe(1);
      expect(result.stdout.trim()).toBe("");
      expect(result.stderr).toContain(GUIDED_REFUSAL.error);
      expect(result.stderr).toContain(`what to do: ${GUIDED_REFUSAL.what_to_do}`);
    } finally {
      await daemon.close();
    }
  }, 20_000);

  it("F2: startup-proof submit in human mode refuses guided HTTP 403 and HTTP 200 with what to do on stderr", async () => {
    const daemon403 = await guidedRefusalDaemon({
      responses: { "POST /api/activity/hooks": { status: 403, body: GUIDED_REFUSAL } },
    });
    try {
      const r403 = await runCliProcess(
        daemon403.home,
        daemon403.url,
        ["startup-proof", "submit", "--challenge-id", "ch-1", "--answer", "ans-1"],
        { json: false },
      );
      expect(r403.exit).toBe(1);
      expect(r403.stdout.trim()).toBe("");
      expect(r403.stderr).toContain("startup_proof rejected: 403");
      expect(r403.stderr).toContain(`what to do: ${GUIDED_REFUSAL.what_to_do}`);
    } finally {
      await daemon403.close();
    }

    const daemon200 = await guidedRefusalDaemon({
      responses: {
        "POST /api/activity/hooks": {
          status: 200,
          body: { oriented: true, nodeId: "n1", challengeId: "ch-1", ...GUIDED_REFUSAL },
        },
      },
    });
    try {
      const r200 = await runCliProcess(
        daemon200.home,
        daemon200.url,
        ["startup-proof", "submit", "--challenge-id", "ch-1", "--answer", "ans-1"],
        { json: false },
      );
      expect(r200.exit).toBe(1);
      expect(r200.stdout.trim()).toBe("");
      expect(r200.stderr).toContain(`what to do: ${GUIDED_REFUSAL.what_to_do}`);
    } finally {
      await daemon200.close();
    }
  }, 20_000);

  it("F2: heartbeat --nudge in human mode stops on guided refusal and does not force --json on child send", async () => {
    const daemonFail = await guidedRefusalDaemon({
      responses: { "POST /api/transport/send": { status: 403, body: GUIDED_REFUSAL } },
    });
    try {
      await setupHeartbeatFixture(daemonFail.home);
      const rFail = await runCliProcess(daemonFail.home, daemonFail.url, ["heartbeat", "--nudge"], {
        json: false,
        extraEnv: { OPENRIG_SHARED_DOCS_ROOT: join(daemonFail.home, "shared-docs") },
      });
      // ob79.10: human mode stops after the first guided refusal and reports what to do on stderr.
      expect(daemonFail.requests.filter((r) => r === "POST /api/transport/send")).toHaveLength(1);
      expect(rFail.exit).toBe(1);
      expect(rFail.stderr).toContain(`what to do: ${GUIDED_REFUSAL.what_to_do}`);
      expect(() => { JSON.parse(rFail.stdout); }).toThrow();
    } finally {
      await daemonFail.close();
    }

    const daemonOk = await guidedRefusalDaemon({
      responses: {
        "POST /api/transport/send": {
          status: 200,
          body: { ok: true, outcome: "delivered", messageId: "m-ok-1", target: "dev-impl@demo" },
        },
      },
    });
    try {
      await setupHeartbeatFixture(daemonOk.home);
      const rOk = await runCliProcess(daemonOk.home, daemonOk.url, ["heartbeat", "--nudge"], {
        json: false,
        extraEnv: { OPENRIG_SHARED_DOCS_ROOT: join(daemonOk.home, "shared-docs") },
      });
      expect(rOk.exit).toBe(0);
      expect(daemonOk.requests.filter((r) => r === "POST /api/transport/send")).toHaveLength(4);
      // Human send output, not raw JSON object from `rig send --json`.
      expect(rOk.stdout).not.toContain('{"ok":true');
    } finally {
      await daemonOk.close();
    }
  }, 20_000);

  it("F2: roster show in human mode stops before --all-hosts on a guided refusal and prints what to do", async () => {
    const daemon = await guidedRefusalDaemon({
      responses: { "GET /api/ps": { status: 403, body: GUIDED_REFUSAL } },
    });
    try {
      await setupRosterFixture(daemon.home);
      await writeFile(
        join(daemon.home, "hosts.yaml"),
        `hosts:\n  - id: ob79\n    transport: http\n    url: ${daemon.url}\n`,
      );
      const res = await runCliProcess(
        daemon.home,
        daemon.url,
        ["roster", "show", "team", "--folder", join(daemon.home, "rosters")],
        { json: false },
      );
      // ob79.10: human mode stops on the first guided refusal before running --all-hosts.
      expect(daemon.requests.filter((r) => r === "GET /api/ps")).toHaveLength(1);
      expect(res.exit).toBe(1);
      expect(res.stderr).toContain(`what to do: ${GUIDED_REFUSAL.what_to_do}`);
      expect(() => { JSON.parse(res.stdout); }).toThrow();
    } finally {
      await daemon.close();
    }
  }, 20_000);

  it("F2: host doctor in human mode stops on HTTP 200 /healthz carrying what_to_do and prints what to do on stderr", async () => {
    const daemon = await guidedRefusalDaemon({
      responses: {
        "GET /healthz": { status: 200, body: { status: "ok", hostId: "h1", ...GUIDED_REFUSAL } },
        "GET /api/ps": { status: 200, body: [] },
      },
    });
    try {
      await writeFile(
        join(daemon.home, "hosts.yaml"),
        `hosts:\n  - id: ob79\n    transport: http\n    url: ${daemon.url}\n`,
      );
      const res = await runCliProcess(daemon.home, daemon.url, ["host", "doctor", "ob79"], { json: false });
      expect(daemon.requests).toEqual(["GET /healthz"]);
      expect(res.exit).toBe(1);
      expect(res.stdout).toContain("daemon reachable but refused this host");
      expect(res.stderr).toContain(`what to do: ${GUIDED_REFUSAL.what_to_do}`);
    } finally {
      await daemon.close();
    }
  }, 20_000);

  it("F2: non-refusal --json responses succeed cleanly with exit 0 and empty stderr", async () => {
    const daemon = await guidedRefusalDaemon({
      responses: {
        "GET /api/proof": PROOF_VIEW_OK,
        "GET /api/gateway/slack/status": { status: 200, body: { enabled: false, configured: false } },
      },
    });
    try {
      const proofRes = await runCliProcess(daemon.home, daemon.url, ["proof", "show"]);
      expect(proofRes.exit).toBe(0);
      expect(proofRes.stderr).not.toContain("what to do:");
      const proofParsed: unknown = JSON.parse(proofRes.stdout);
      expect(proofParsed).toMatchObject({ scope: "01-slice" });
      expect(proofParsed).not.toHaveProperty("ok", false);

      const slackRes = await runCliProcess(daemon.home, daemon.url, ["slack", "status"]);
      expect(slackRes.exit).toBe(0);
      expect(slackRes.stderr).not.toContain("what to do:");
      const slackParsed: unknown = JSON.parse(slackRes.stdout);
      expect(slackParsed).toHaveProperty("config");
      expect(slackParsed).not.toHaveProperty("ok", false);
    } finally {
      await daemon.close();
    }
  }, 20_000);

  it("F3: daemon-refusal exports one shared parseSubprocessGuidedRefusal helper (incl. 2xx JSON refusal)", () => {
    expect(parseSubprocessGuidedRefusal(JSON.stringify({ ok: true, ...GUIDED_REFUSAL }), "")).toEqual({ ok: true, ...GUIDED_REFUSAL });
    expect(parseSubprocessGuidedRefusal(JSON.stringify({ ok: false, ...GUIDED_REFUSAL }), "")).toEqual({ ok: false, ...GUIDED_REFUSAL });
    expect(parseSubprocessGuidedRefusal("not json", `blocked\nwhat to do: ${GUIDED_REFUSAL.what_to_do}\n`)).toEqual({
      error: "blocked",
      what_to_do: GUIDED_REFUSAL.what_to_do,
    });
    expect(parseSubprocessGuidedRefusal(JSON.stringify({ ok: true }), "")).toBeUndefined();
  });
});
