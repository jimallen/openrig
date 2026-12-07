import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { GUIDED_REFUSAL, guidedRefusalDaemon } from "./helpers/guided-refusal-daemon.js";

type Answer = { status: number; body: unknown };
type Row = {
  name: string;
  args: string[];
  target: string;
  responses?: Record<string, Answer | Answer[]>;
  appendJson?: boolean;
};

const rigSummary = "GET /api/rigs/summary";
const rigSummaryBody = { status: 200, body: [{ id: "ob79", name: "ob79", nodeCount: 1 }] };

const TAXONOMY_YAML = [
  "version: '1'",
  "fields:",
  "  kind: { question: 'Kind?', values: { bug: 'Bug' } }",
  "  urgency: { question: 'Urgency?', values: { high: 'High' } }",
  "  maturity: { question: 'Maturity?', values: { concept: 'Concept' } }",
  "  area: { question: 'Area?', values: { cli: 'CLI' } }",
  "",
].join("\n");

const sha256 = (text: string) => `sha256:${createHash("sha256").update(text).digest("hex")}`;
const workerSourcesUrl = "GET /api/projects/worker-sources?project=ob79";
const workerSourcesBody = {
  status: 200,
  body: {
    occupant: { session: "ob79@stub", nodeId: "n1", generation: "g1", rigId: "r1" },
    version: "src-v1",
    observedAt: "2026-12-07T00:00:00Z",
    unavailable: [],
    sources: {
      project: { id: "ob79" },
      scopes: [{ id: "S1", source: "s", hash: "h" }],
      roster: [{ session: "ob79@stub", nodeId: "n1", generation: "g1" }],
      recent: [],
    },
  },
};
const eligibleUrl = "GET /api/projects/eligible?classifierVersion=v1&taxonomyVersion=1&evidenceEpoch=e1&limit=20&expectedOccupant=g1";
const eligibleBody = { status: 200, body: { items: [], nextAfterSortKey: null } };
const candidateVersion = sha256(JSON.stringify({
  sourceVersion: "src-v1",
  taxonomyHash: sha256(TAXONOMY_YAML),
  values: {
    classificationType: ["bug"],
    classificationUrgency: ["high"],
    classificationMaturity: ["concept"],
    classificationConfidence: [],
    classificationDestination: ["ob79@stub", "pool"],
    area: ["cli"],
    scopeRef: ["S1"],
  },
}));
const DECISIONS_JSON = JSON.stringify({ candidateSetVersion: candidateVersion, decisions: [] });

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const rows: Row[] = [
  // chatroom.ts (4 rows — chatroom watch is human-only SSE with no --json option)
  { name: "chatroom history resolve", args: ["chatroom", "history", "ob79"], target: rigSummary },
  { name: "chatroom history", args: ["chatroom", "history", "ob79"], target: "GET /api/rigs/ob79/chat/history?limit=50", responses: { [rigSummary]: rigSummaryBody } },
  { name: "chatroom wait resolve", args: ["chatroom", "wait", "ob79", "--after", "01", "--timeout", "2"], target: rigSummary },
  { name: "chatroom wait", args: ["chatroom", "wait", "ob79", "--after", "01", "--timeout", "2"], target: "GET /api/rigs/ob79/chat/history?after=01", responses: { [rigSummary]: rigSummaryBody } },

  // project.ts + project-worker.ts (13 rows)
  { name: "project candidates sources", args: ["project", "candidates", "--project", "ob79", "--taxonomy", "$HOME/tax.yaml", "--classifier-version", "v1", "--evidence-epoch", "e1"], target: workerSourcesUrl },
  { name: "project candidates eligible", args: ["project", "candidates", "--project", "ob79", "--taxonomy", "$HOME/tax.yaml", "--classifier-version", "v1", "--evidence-epoch", "e1"], target: eligibleUrl, responses: { [workerSourcesUrl]: workerSourcesBody } },
  { name: "project wake lease-acquire", args: ["project", "wake", "--project", "ob79", "--taxonomy", "$HOME/tax.yaml", "--classifier-version", "v1", "--evidence-epoch", "e1", "--decisions", "$HOME/decisions.json"], target: "POST /api/projects/lease/acquire?expectedOccupant=g1", responses: { [workerSourcesUrl]: workerSourcesBody, [eligibleUrl]: eligibleBody } },
  { name: "project shadow-status", args: ["project", "shadow-status"], target: "GET /api/projects/shadow", appendJson: false },
  { name: "project shadow-drain", args: ["project", "shadow-drain"], target: "POST /api/projects/shadow/drain", appendJson: false },
  { name: "project shadow-stop", args: ["project", "shadow-stop"], target: "POST /api/projects/shadow/stop", appendJson: false },
  { name: "project lease-acquire", args: ["project", "lease-acquire", "--session", "ob79@stub"], target: "POST /api/projects/lease/acquire" },
  { name: "project lease-heartbeat", args: ["project", "lease-heartbeat", "--lease-id", "l1", "--session", "ob79@stub"], target: "POST /api/projects/lease/heartbeat" },
  { name: "project lease-show", args: ["project", "lease-show"], target: "GET /api/projects/lease" },
  { name: "project reclaim-classifier", args: ["project", "reclaim-classifier", "--session", "ob79@stub"], target: "POST /api/projects/reclaim-classifier" },
  { name: "project classify", args: ["project", "classify", "s1", "--session", "ob79@stub", "--lease-id", "l1"], target: "POST /api/projects/project" },
  { name: "project list", args: ["project", "list"], target: "GET /api/projects/list?limit=100" },
  { name: "project show", args: ["project", "show", "p1"], target: "GET /api/projects/p1" },

  // queue.ts (22 rows covering every subcommand + -o json)
  { name: "queue create", args: ["queue", "create", "--id", "qitem-ob79-fixed", "--destination", "a@ob79", "--body", "hi"], target: "POST /api/queue/create" },
  { name: "queue claim", args: ["queue", "claim", "q1"], target: "POST /api/queue/q1/claim" },
  { name: "queue unclaim", args: ["queue", "unclaim", "q1"], target: "POST /api/queue/q1/unclaim" },
  { name: "queue update", args: ["queue", "update", "q1", "--note", "hi"], target: "POST /api/queue/q1/update" },
  { name: "queue block", args: ["queue", "block", "q1", "--on", "gate:ci"], target: "POST /api/queue/q1/update" },
  { name: "queue resolve", args: ["queue", "resolve", "q1", "--decision", "go"], target: "POST /api/mission-control/action" },
  { name: "queue handoff", args: ["queue", "handoff", "q1", "--to", "a@ob79", "--body", "hi"], target: "POST /api/queue/q1/handoff" },
  { name: "queue handoff-and-complete", args: ["queue", "handoff-and-complete", "q1", "--to", "a@ob79", "--body", "hi"], target: "POST /api/queue/q1/handoff-and-complete" },
  { name: "queue whoami", args: ["queue", "whoami"], target: "GET /api/queue/whoami?session=ob79%40stub&recentLimit=25" },
  { name: "queue fallback", args: ["queue", "fallback", "q1", "--destination", "a@ob79"], target: "POST /api/queue/q1/fallback" },
  { name: "queue show", args: ["queue", "show", "q1"], target: "GET /api/queue/q1" },
  { name: "queue transitions", args: ["queue", "transitions", "q1"], target: "GET /api/queue/q1/transitions" },
  { name: "queue list", args: ["queue", "list", "-A"], target: "GET /api/queue/list?activeOnly=1&compact=1&limit=100" },
  { name: "queue list -o json", args: ["queue", "list", "-A", "-o", "json"], target: "GET /api/queue/list?activeOnly=1&compact=1&limit=100", appendJson: false },
  { name: "queue overdue", args: ["queue", "overdue", "-A"], target: "GET /api/queue/overdue?compact=1&limit=50" },
  { name: "queue undelivered", args: ["queue", "undelivered", "-A"], target: "GET /api/queue/undelivered?compact=1&limit=50" },
  { name: "queue inbox-drop", args: ["queue", "inbox-drop", "a@ob79", "--body", "hi"], target: "POST /api/queue/inbox/drop" },
  { name: "queue inbox-absorb", args: ["queue", "inbox-absorb", "i1", "--receiver", "a@ob79"], target: "POST /api/queue/inbox/i1/absorb" },
  { name: "queue inbox-deny", args: ["queue", "inbox-deny", "i1", "--receiver", "a@ob79", "--reason", "nope"], target: "POST /api/queue/inbox/i1/deny" },
  { name: "queue inbox-pending", args: ["queue", "inbox-pending", "a@ob79"], target: "GET /api/queue/inbox/pending?destinationSession=a%40ob79" },
  { name: "queue outbox-record", args: ["queue", "outbox-record", "--destination", "a@ob79", "--body", "hi"], target: "POST /api/queue/outbox/record" },
  { name: "queue outbox-list", args: ["queue", "outbox-list", "ob79@stub"], target: "GET /api/queue/outbox/list?senderSession=ob79%40stub&limit=100" },
];

async function writeFixtures(home: string) {
  await writeFile(join(home, "tax.yaml"), TAXONOMY_YAML);
  await writeFile(join(home, "decisions.json"), DECISIONS_JSON);
}

it.each(rows.flatMap((row) => [200, 201, 302, 403, 503].map((status) => ({ ...row, status }))))(
  "$name emits one guided refusal document for HTTP $status",
  async ({ args, target, responses, appendJson, status }) => {
    const body = status === 200 || status === 201 ? { ok: true, ...GUIDED_REFUSAL } : GUIDED_REFUSAL;
    const daemon = await guidedRefusalDaemon({ responses: { ...responses, [target]: { status, body } } });
    try {
      await writeFixtures(daemon.home);
      const result = await daemon.run(
        args.map((arg) => arg.replaceAll("$HOME", daemon.home)),
        undefined,
        appendJson === false ? { json: false } : undefined,
      );
      expect(daemon.requests).toContain(target);
      expect(daemon.requests.at(-1)).toBe(target);
      expect(typeof result.exit).toBe("number");
      expect(result.exit).not.toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, ...GUIDED_REFUSAL });
      expect(result.stderr).toContain(`what to do: ${GUIDED_REFUSAL.what_to_do}`);
    } finally { await daemon.close(); }
  },
  20_000,
);

it("queue create preserves qitemId, recovery, INDETERMINATE warning, and ob79 refusal document on guided indeterminate 503", async () => {
  const guidedIndeterminate = {
    error: "remote_queue_write_failed",
    outcome: "indeterminate",
    what_to_do: "Reconcile the queue item by ID on the destination daemon before retrying.",
  };
  const daemon = await guidedRefusalDaemon({ responses: { "POST /api/queue/create": { status: 503, body: guidedIndeterminate } } });
  try {
    const result = await daemon.run(["queue", "create", "--id", "qitem-ob79-indet", "--destination", "a@ob79", "--body", "hi"]);
    expect(result.exit).not.toBe(0);
    const parsed: unknown = JSON.parse(result.stdout);
    expect(isRecord(parsed)).toBe(true);
    expect(parsed).toMatchObject({
      ok: false,
      error: "remote_queue_write_failed",
      outcome: "indeterminate",
      qitemId: "qitem-ob79-indet",
      what_to_do: guidedIndeterminate.what_to_do,
    });
    expect(isRecord(parsed) ? typeof parsed["recovery"] : "undefined").toBe("string");
    expect(result.stderr).toContain("INDETERMINATE");
    expect(result.stderr).toContain(`what to do: ${guidedIndeterminate.what_to_do}`);
  } finally { await daemon.close(); }
}, 20_000);

it("queue create keeps plain unguided indeterminate 503 output unchanged", async () => {
  const unguidedIndeterminate = { error: "remote_queue_write_failed", outcome: "indeterminate" };
  const daemon = await guidedRefusalDaemon({ responses: { "POST /api/queue/create": { status: 503, body: unguidedIndeterminate } } });
  try {
    const result = await daemon.run(["queue", "create", "--id", "qitem-ob79-plain", "--destination", "a@ob79", "--body", "hi"]);
    expect(result.exit).toBe(2);
    const parsed: unknown = JSON.parse(result.stdout);
    expect(isRecord(parsed)).toBe(true);
    expect(parsed).toMatchObject({
      error: "remote_queue_write_failed",
      outcome: "indeterminate",
      qitemId: "qitem-ob79-plain",
    });
    expect(isRecord(parsed) ? typeof parsed["recovery"] : "undefined").toBe("string");
    expect(result.stderr).toContain("INDETERMINATE");
    expect(result.stderr).not.toContain("what to do:");
  } finally { await daemon.close(); }
}, 20_000);

const unguided2xxControls: Array<{
  name: string;
  args: string[];
  target: string;
  status: number;
  body: unknown;
  responses?: Record<string, Answer>;
  appendJson?: boolean;
}> = [
  { name: "chatroom history unguided 200", args: ["chatroom", "history", "ob79"], target: "GET /api/rigs/ob79/chat/history?limit=50", status: 200, body: [{ sender: "a", body: "hi" }], responses: { [rigSummary]: rigSummaryBody } },
  { name: "project shadow-status unguided 200", args: ["project", "shadow-status"], target: "GET /api/projects/shadow", status: 200, body: { enabled: false }, appendJson: false },
  { name: "project lease-show unguided 200", args: ["project", "lease-show"], target: "GET /api/projects/lease", status: 200, body: { lease: null } },
  { name: "project list unguided 200", args: ["project", "list"], target: "GET /api/projects/list?limit=100", status: 200, body: { items: [] } },
  { name: "queue create unguided 201", args: ["queue", "create", "--id", "qitem-ob79-ok", "--destination", "a@ob79", "--body", "hi"], target: "POST /api/queue/create", status: 201, body: { qitemId: "qitem-ob79-ok", state: "pending" } },
  { name: "queue show unguided 200", args: ["queue", "show", "q1"], target: "GET /api/queue/q1", status: 200, body: { qitemId: "q1", state: "pending" } },
  { name: "queue list unguided 200", args: ["queue", "list", "-A"], target: "GET /api/queue/list?activeOnly=1&compact=1&limit=100", status: 200, body: { items: [] } },
  { name: "queue whoami unguided 200", args: ["queue", "whoami"], target: "GET /api/queue/whoami?session=ob79%40stub&recentLimit=25", status: 200, body: { session: "ob79@stub", openCount: 0 } },
];

it.each(unguided2xxControls)(
  "$name keeps normal unguided 2xx JSON output unchanged",
  async ({ args, target, status, body, responses, appendJson }) => {
    const daemon = await guidedRefusalDaemon({ responses: { ...responses, [target]: { status, body } } });
    try {
      const result = await daemon.run(args, undefined, appendJson === false ? { json: false } : undefined);
      expect(result.exit).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual(body);
      expect(result.stderr).not.toContain("what to do:");
    } finally { await daemon.close(); }
  },
  20_000,
);

const humanInvarianceRows: Array<{
  name: string;
  args: string[];
  target: string;
  responses?: Record<string, Answer>;
  mode: "empty-stdout" | "pretty-json-no-ok-false" | "worker-envelope";
  expectStderrContains?: string;
}> = [
  { name: "chatroom history resolve human 403", args: ["chatroom", "history", "ob79"], target: rigSummary, mode: "empty-stdout", expectStderrContains: "Failed to list rigs (HTTP 403)" },
  { name: "chatroom history human 403", args: ["chatroom", "history", "ob79"], target: "GET /api/rigs/ob79/chat/history?limit=50", responses: { [rigSummary]: rigSummaryBody }, mode: "empty-stdout", expectStderrContains: GUIDED_REFUSAL.error },
  { name: "chatroom wait human 403", args: ["chatroom", "wait", "ob79", "--after", "01", "--timeout", "2"], target: "GET /api/rigs/ob79/chat/history?after=01", responses: { [rigSummary]: rigSummaryBody }, mode: "empty-stdout", expectStderrContains: GUIDED_REFUSAL.error },
  { name: "project candidates sources human 403", args: ["project", "candidates", "--project", "ob79", "--taxonomy", "$HOME/tax.yaml", "--classifier-version", "v1", "--evidence-epoch", "e1"], target: workerSourcesUrl, mode: "worker-envelope" },
  { name: "project lease-show human 403", args: ["project", "lease-show"], target: "GET /api/projects/lease", mode: "pretty-json-no-ok-false" },
  { name: "queue create human 403", args: ["queue", "create", "--id", "qitem-ob79-h", "--destination", "a@ob79", "--body", "hi"], target: "POST /api/queue/create", mode: "pretty-json-no-ok-false" },
  { name: "queue list human 403", args: ["queue", "list", "-A"], target: "GET /api/queue/list?activeOnly=1&compact=1&limit=100", mode: "pretty-json-no-ok-false" },
  { name: "queue show human 403", args: ["queue", "show", "q1"], target: "GET /api/queue/q1", mode: "pretty-json-no-ok-false" },
  { name: "queue claim human 403", args: ["queue", "claim", "q1"], target: "POST /api/queue/q1/claim", mode: "pretty-json-no-ok-false" },
];

it.each(humanInvarianceRows)(
  "$name keeps human-mode stdout/stderr unchanged (never emits ob79 JSON refusal doc)",
  async ({ args, target, responses, mode, expectStderrContains }) => {
    const daemon = await guidedRefusalDaemon({ responses: { ...responses, [target]: { status: 403, body: GUIDED_REFUSAL } } });
    try {
      await writeFixtures(daemon.home);
      const result = await daemon.run(args.map((arg) => arg.replaceAll("$HOME", daemon.home)), undefined, { json: false });
      expect(result.exit).not.toBe(0);
      if (mode === "empty-stdout") {
        expect(result.stdout).toBe("");
        expect(result.stderr).not.toContain("what to do:");
      } else if (mode === "pretty-json-no-ok-false") {
        expect(result.stdout).not.toContain('"ok":false');
        expect(result.stdout).not.toContain('"ok": false');
        expect(result.stderr).not.toContain("what to do:");
      } else {
        const parsed: unknown = JSON.parse(result.stdout);
        expect(parsed).toMatchObject({ error: "worker_unavailable", what_to_do: GUIDED_REFUSAL.what_to_do });
        expect(result.stdout).not.toContain('"ok":false');
        expect(result.stderr).not.toContain("what to do:");
      }
      if (expectStderrContains) {
        expect(result.stderr).toContain(expectStderrContains);
      }
    } finally { await daemon.close(); }
  },
  20_000,
);

it("F1.1: queue create --json under OPENRIG_OUTPUT_COMPACT=1 refuses 2xx guided refusal without compact receipt or settleReceiptHost GET /healthz", async () => {
  const refusal = {
    ...GUIDED_REFUSAL,
    qitemId: "qitem-compact-refused",
    state: "pending",
    destinationSession: "a@ob79",
  };
  const daemon = await guidedRefusalDaemon({
    responses: { "POST /api/queue/create": { status: 201, body: refusal } },
  });
  try {
    const result = await daemon.run(
      ["queue", "create", "--id", "qitem-compact-refused", "--destination", "a@ob79", "--body", "hi", "--host", "peer-host"],
      undefined,
      { env: { OPENRIG_OUTPUT_COMPACT: "1" } },
    );
    expect(result.exit).toBe(1);
    const parsed: unknown = JSON.parse(result.stdout);
    expect(parsed).toEqual({ ...refusal, ok: false });
    expect(result.stderr).toContain(`what to do: ${GUIDED_REFUSAL.what_to_do}`);
    const postIdx = daemon.requests.indexOf("POST /api/queue/create");
    expect(postIdx).toBeGreaterThanOrEqual(0);
    expect(daemon.requests.slice(postIdx + 1)).toEqual([]);
  } finally { await daemon.close(); }
}, 20_000);

it("F1.2a: queue create --verify --json prints 2xx guided refusal unchanged without injecting qitemId, persisted, or delivery", async () => {
  const daemon = await guidedRefusalDaemon({
    responses: { "POST /api/queue/create": { status: 201, body: GUIDED_REFUSAL } },
  });
  try {
    const result = await daemon.run(
      ["queue", "create", "--id", "qitem-verify-no-id", "--destination", "a@ob79", "--body", "hi", "--verify"],
    );
    expect(result.exit).toBe(1);
    const parsed: unknown = JSON.parse(result.stdout);
    expect(parsed).toEqual({ ...GUIDED_REFUSAL, ok: false });
    expect(result.stderr).toContain(`what to do: ${GUIDED_REFUSAL.what_to_do}`);
    const postIdx = daemon.requests.indexOf("POST /api/queue/create");
    expect(postIdx).toBeGreaterThanOrEqual(0);
    expect(daemon.requests.slice(postIdx + 1)).toEqual([]);
  } finally { await daemon.close(); }
}, 20_000);

it("F1.2b: queue create --verify --json stops on 2xx guided refusal carrying qitemId without polling GET /api/queue/:id", async () => {
  const refusal = { ...GUIDED_REFUSAL, qitemId: "qitem-verify-with-id" };
  const daemon = await guidedRefusalDaemon({
    responses: {
      "POST /api/queue/create": { status: 201, body: refusal },
      "GET /api/queue/qitem-verify-with-id": { status: 200, body: { qitemId: "qitem-verify-with-id", state: "pending" } },
    },
  });
  try {
    const result = await daemon.run(
      ["queue", "create", "--id", "qitem-verify-with-id", "--destination", "a@ob79", "--body", "hi", "--verify"],
    );
    expect(result.exit).toBe(1);
    const parsed: unknown = JSON.parse(result.stdout);
    expect(parsed).toEqual({ ...refusal, ok: false });
    expect(result.stderr).toContain(`what to do: ${GUIDED_REFUSAL.what_to_do}`);
    const postIdx = daemon.requests.indexOf("POST /api/queue/create");
    expect(postIdx).toBeGreaterThanOrEqual(0);
    expect(daemon.requests.slice(postIdx + 1)).toEqual([]);
  } finally { await daemon.close(); }
}, 20_000);

it("F1.3: queue show --json prints 2xx guided refusal with string body unchanged without bodyBytes, bodyTruncated, or readView", async () => {
  const refusal = { ...GUIDED_REFUSAL, body: "refusal explanation body" };
  const daemon = await guidedRefusalDaemon({
    responses: { "GET /api/queue/q-show-refused": { status: 200, body: refusal } },
  });
  try {
    const result = await daemon.run(
      ["queue", "show", "q-show-refused"],
      undefined,
      { env: { OPENRIG_OUTPUT_COMPACT: "1" } },
    );
    expect(result.exit).toBe(1);
    const parsed: unknown = JSON.parse(result.stdout);
    expect(parsed).toEqual({ ...refusal, ok: false });
    expect(result.stderr).toContain(`what to do: ${GUIDED_REFUSAL.what_to_do}`);
  } finally { await daemon.close(); }
}, 20_000);
