import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { GUIDED_REFUSAL, guidedRefusalDaemon } from "./helpers/guided-refusal-daemon.js";

type Answer = { status: number; body: unknown; headers?: Record<string, string> };

const GUIDED_OK = { ok: true, ...GUIDED_REFUSAL } as const;
const SUMMARY_ARCHIVED = "GET /api/rigs/summary?includeArchived=true";
const RIG_LIST = { status: 200, body: [{ id: "ob79", name: "ob79" }] };
const NODE_LIST = { status: 200, body: [{ rigName: "ob79", podNamespace: "main" }] };
const AGENT_LIBRARY = "GET /api/specs/library?kind=agent";
const AGENT_LIBRARY_BODY = {
  status: 200,
  body: [{ kind: "agent", name: "orchestrator", sourceType: "builtin", sourcePath: "/opt/openrig/specs/agents/orchestration/orchestrator/agent.yaml" }],
};

function expectHumanRefusal(
  result: { stdout: string; stderr: string; exit: number | null },
  label: string,
  allowStdout = false,
): void {
  expect(result.exit, `${label}: non-zero exit`).not.toBe(0);
  expect(result.exit, `${label}: exit present`).not.toBeNull();
  expect(result.stderr, `${label}: stderr hint`).toContain(`what to do: ${GUIDED_REFUSAL.what_to_do}`);
  expect(result.stdout, `${label}: no JSON refusal ok:false`).not.toContain('"ok":false');
  expect(result.stdout, `${label}: no pretty JSON refusal ok: false`).not.toContain('"ok": false');
  if (!allowStdout) {
    expect(result.stdout.trim(), `${label}: empty stdout`).toBe("");
  }
}

describe("workspaces-ob79.10 Slice 2: early-wave human-mode guided-2xx refusal parity (22 files)", () => {
  type Row = {
    name: string;
    args: string[];
    target: string;
    status?: number;
    body?: unknown;
    responses?: Record<string, Answer | Answer[]>;
    fileContent?: string;
    allowStdout?: boolean;
    forbidAfter?: string[];
  };

  const rows: Row[] = [
    {
      name: "add post member guided 200",
      args: ["add", "ob79", "pod", "$HOME/ob79.yaml"],
      target: "POST /api/rigs/ob79/pods/pod/members",
      body: { ...GUIDED_OK, result: { node: { logicalId: "pod.a", status: "launched" } } },
      responses: { [SUMMARY_ARCHIVED]: RIG_LIST },
      fileContent: "name: ob79\nruntime: codex\npod:\n  namespace: ob79\n",
    },
    {
      name: "archive guided 200",
      args: ["archive", "ob79"],
      target: "POST /api/rigs/ob79/archive",
      body: GUIDED_OK,
    },
    {
      name: "ask guided 200",
      args: ["ask", "ob79", "question"],
      target: "POST /api/ask",
      body: { ...GUIDED_OK, answer: "ok" },
    },
    {
      name: "ask --wake guided 200",
      args: ["ask", "ob79", "question", "--wake", "ob79@stub"],
      target: "POST /api/wake-resolve",
      body: { ...GUIDED_OK, resolved: true, token: "t1", runtime: "codex" },
      forbidAfter: ["POST /api/ask"],
    },
    {
      name: "ask --wake guided 403",
      args: ["ask", "ob79", "question", "--wake", "ob79@stub"],
      target: "POST /api/wake-resolve",
      status: 403,
      body: GUIDED_REFUSAL,
      forbidAfter: ["POST /api/ask"],
    },
    {
      name: "create guided 200 with launched node",
      args: ["create", "ob79"],
      target: "POST /api/rigs/import",
      body: { ...GUIDED_OK, rigId: "ob79", nodes: [{ logicalId: "main.lead", status: "launched" }] },
      responses: { [AGENT_LIBRARY]: AGENT_LIBRARY_BODY },
    },
    {
      name: "edge add guided 200",
      args: ["edge", "add", "ob79", "main.a", "main.b", "--kind", "can_observe"],
      target: "POST /api/rigs/ob79/edges",
      body: GUIDED_OK,
      responses: { [SUMMARY_ARCHIVED]: RIG_LIST },
    },
    {
      name: "edge list guided 200",
      args: ["edge", "list", "ob79"],
      target: "GET /api/rigs/ob79/edges",
      body: { ...GUIDED_OK, edges: [] },
      responses: { [SUMMARY_ARCHIVED]: RIG_LIST },
    },
    {
      name: "expand guided 200",
      args: ["expand", "ob79", "$HOME/ob79.yaml"],
      target: "POST /api/rigs/ob79/expand",
      body: { ...GUIDED_OK, status: "ok", nodes: [] },
      fileContent: "pod:\n  id: main\n  members: []\n",
    },
    {
      name: "fork guided 200",
      args: ["fork", "main.a@ob79", "--rig", "ob79", "--pod", "main", "--member", "forked"],
      target: "POST /api/agent-images/fork",
      body: { ...GUIDED_OK, result: { node: { logicalId: "main.forked", status: "launched" } } },
    },
    {
      name: "grow nodes guided 200",
      args: ["grow", "ob79", "worker", "--pod", "main", "--agent-ref", "path:/agents/reviewer"],
      target: "GET /api/rigs/ob79/nodes",
      body: GUIDED_OK,
      forbidAfter: ["POST /api/rigs/ob79/pods/main/members"],
    },
    {
      name: "grow member guided 200 with launched node",
      args: ["grow", "ob79", "worker", "--pod", "main", "--agent-ref", "path:/agents/reviewer"],
      target: "POST /api/rigs/ob79/pods/main/members",
      body: { ...GUIDED_OK, result: { node: { logicalId: "main.worker", status: "launched" } } },
      responses: { "GET /api/rigs/ob79/nodes": NODE_LIST },
    },
    {
      name: "host select guided 200 without error field",
      args: ["host", "select", "local"],
      target: "POST /api/config/host.selected",
      body: { ok: true, what_to_do: GUIDED_REFUSAL.what_to_do },
    },
    {
      name: "host rename guided 200 without error field",
      args: ["host", "rename", "Renamed"],
      target: "POST /api/config/host.name",
      body: { ok: true, what_to_do: GUIDED_REFUSAL.what_to_do },
    },
    {
      name: "launch subset guided 200",
      args: ["launch", "ob79", "--seats", "main.worker"],
      target: "POST /api/rigs/ob79/nodes/launch-subset",
      body: { ...GUIDED_OK, launched: [{ logicalId: "main.worker", status: "running" }] },
    },
    {
      name: "launch single guided 200",
      args: ["launch", "ob79", "main.worker"],
      target: "POST /api/rigs/ob79/nodes/main.worker/launch",
      body: { ...GUIDED_OK, node: { logicalId: "main.worker", status: "launched" } },
    },
    {
      name: "parked guided 200",
      args: ["parked", "main.worker@ob79"],
      target: "GET /api/activity/parked?seat=main.worker%40ob79",
      body: { ...GUIDED_OK, seat: { session: "main.worker@ob79", parked: false, reason: "active", signals: [] } },
    },
    {
      name: "ps local guided 200",
      args: ["ps"],
      target: "GET /api/ps?includeArchived=true",
      body: GUIDED_OK,
    },
    {
      name: "ps --nodes rig list guided 200",
      args: ["ps", "--nodes", "-A"],
      target: "GET /api/ps",
      body: GUIDED_OK,
    },
    {
      name: "ps --resources guided 200",
      args: ["ps", "--resources"],
      target: "GET /api/ps/resources",
      body: { ...GUIDED_OK, cpuCount: 4, runningSeats: 1 },
    },
    {
      name: "reconcile-session guided 200",
      args: ["reconcile-session", "main.worker@ob79"],
      target: "POST /api/sessions/main.worker%40ob79/reconcile",
      body: { ...GUIDED_OK, action: "none" },
    },
    {
      name: "release guided 200",
      args: ["release", "ob79"],
      target: "POST /api/rigs/ob79/release",
      body: { ...GUIDED_OK, released: true },
    },
    {
      name: "remove guided 200",
      args: ["remove", "ob79", "main.worker"],
      target: "DELETE /api/rigs/ob79/nodes/main.worker",
      body: GUIDED_OK,
    },
    {
      name: "restore guided 200",
      args: ["restore", "snap-1", "--rig", "ob79"],
      target: "POST /api/rigs/ob79/restore/snap-1",
      body: { ...GUIDED_OK, attemptId: 1, status: "started" },
    },
    {
      name: "restore status guided 200",
      args: ["restore", "status", "1", "--rig", "ob79"],
      target: "GET /api/rigs/ob79/restore/status/1",
      body: { ...GUIDED_OK, attemptId: 1 },
    },
    {
      name: "spec show guided 200",
      args: ["spec", "show", "ob79"],
      target: "GET /api/rigs/ob79/spec",
      body: GUIDED_OK,
    },
    {
      name: "spec preflight guided 200",
      args: ["spec", "preflight", "$HOME/ob79.yaml"],
      target: "POST /api/rigs/import/preflight",
      body: { ...GUIDED_OK, ready: true, checks: [] },
      fileContent: "name: ob79\npods: []\n",
    },
    {
      name: "seat status guided 200",
      args: ["seat", "status", "dev@ob79"],
      target: "GET /api/seat/status/dev%40ob79",
      body: GUIDED_OK,
    },
    {
      name: "seat queued guided 200",
      args: ["seat", "queued", "dev@ob79"],
      target: "GET /api/seat/queued/dev%40ob79?limit=100",
      body: { ...GUIDED_OK, items: [] },
    },
    {
      name: "seat revoke-credential guided 200",
      args: ["seat", "revoke-credential", "dev@ob79"],
      target: "POST /api/seat/dev%40ob79/credential/revoke",
      body: GUIDED_OK,
    },
    {
      name: "seat revoke-credential guided 403 prints stderr hint",
      args: ["seat", "revoke-credential", "dev@ob79"],
      target: "POST /api/seat/dev%40ob79/credential/revoke",
      status: 403,
      body: GUIDED_REFUSAL,
      allowStdout: true,
    },
    {
      name: "handover guided 200",
      args: ["handover", "dev@ob79", "--reason", "context-wall", "--dry-run"],
      target: "POST /api/seat/handover/dev%40ob79",
      body: GUIDED_OK,
    },
    {
      name: "shrink guided 200",
      args: ["shrink", "ob79", "main"],
      target: "DELETE /api/rigs/ob79/pods/main",
      body: { ...GUIDED_OK, status: "ok", removed: [] },
    },
    {
      name: "startup-proof submit guided 200",
      args: ["startup-proof", "submit", "--challenge-id", "c1", "--answer", "a1"],
      target: "POST /api/activity/hooks",
      body: { ...GUIDED_OK, oriented: "verified", nodeId: "n1", challengeId: "c1" },
    },
    {
      name: "startup-proof submit guided 403",
      args: ["startup-proof", "submit", "--challenge-id", "c1", "--answer", "a1"],
      target: "POST /api/activity/hooks",
      status: 403,
      body: GUIDED_REFUSAL,
    },
    {
      name: "transcript local guided 200",
      args: ["transcript", "main.worker@ob79"],
      target: "GET /api/transcripts/main.worker%40ob79/tail?lines=50",
      body: { ...GUIDED_OK, lines: [] },
    },
    {
      name: "unarchive guided 200",
      args: ["unarchive", "ob79"],
      target: "POST /api/rigs/ob79/unarchive",
      body: GUIDED_OK,
    },
  ];

  it.each(rows)("$name refuses in human mode with what to do and non-zero exit", async ({ name, args, target, status = 200, body = GUIDED_OK, responses, fileContent, allowStdout, forbidAfter }) => {
    const daemon = await guidedRefusalDaemon({
      responses: {
        ...responses,
        [target]: { status, body },
      },
    });
    try {
      if (fileContent) await writeFile(join(daemon.home, "ob79.yaml"), fileContent);
      const result = await daemon.run(args.map((arg) => arg.replaceAll("$HOME", daemon.home)), undefined, { json: false });
      expect(daemon.requests, `${name} reached target`).toContain(target);
      const idx = daemon.requests.indexOf(target);
      for (const forbidden of forbidAfter ?? []) {
        expect(daemon.requests.slice(idx + 1), `${name} must not call ${forbidden}`).not.toContain(forbidden);
      }
      expectHumanRefusal(result, name, Boolean(allowStdout));
    } finally {
      await daemon.close();
    }
  }, 20_000);

  it("host doctor in human mode stops on guided HTTP 200 /healthz, prints what to do, and exits 1", async () => {
    const daemon = await guidedRefusalDaemon({
      responses: {
        "GET /healthz": { status: 200, body: { status: "ok", hostId: "h1", ...GUIDED_REFUSAL } },
        "GET /api/ps": { status: 200, body: [] },
      },
    });
    try {
      await writeFile(join(daemon.home, "hosts.yaml"), `hosts:\n  - id: ob79\n    transport: http\n    url: ${daemon.url}\n`);
      const result = await daemon.run(["host", "doctor", "ob79"], undefined, { json: false });
      expect(daemon.requests).toEqual(["GET /healthz"]);
      expectHumanRefusal(result, "host doctor human guided 200", true);
    } finally {
      await daemon.close();
    }
  }, 20_000);
});
