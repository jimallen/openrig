import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { guidedRefusalDaemon, GUIDED_REFUSAL } from "./helpers/guided-refusal-daemon.js";

const FULL_GUIDED_REFUSAL = {
  error: "outside_tailnet",
  message: "peer trust check failed",
  what_failed: "the request did not come from this host or a tailnet peer",
  what_to_do: "Connect to the trusted tailnet.",
} as const;

const WORKER_TAXONOMY = `version: fixture-v1
fields:
  kind:
    question: "Which kind?"
    values: { chosen: meaning }
  urgency:
    question: "Which urgency?"
    values: { chosen: meaning }
  maturity:
    question: "Which maturity?"
    values: { chosen: meaning }
  area:
    question: "Which area?"
    values: { chosen: meaning }
`;

const WORKER_SNAPSHOT = {
  occupant: { session: "ob79@stub", nodeId: "node-1", generation: "g1", rigId: "rig-1" },
  version: "src-v1",
  observedAt: "2026-12-06T00:00:00.000Z",
  unavailable: [],
  sources: {
    project: { id: "FIX", files: [] },
    scopes: [{ id: "FIX.1", source: "SPEC.md", hash: "sha256:scope" }],
    roster: [{ session: "ob79@stub", nodeId: "node-1", generation: "g1" }],
    recent: [],
  },
};

function workerCandidateVersion(): string {
  const sha = (text: string) => `sha256:${createHash("sha256").update(text).digest("hex")}`;
  const values = {
    classificationType: ["chosen"],
    classificationUrgency: ["chosen"],
    classificationMaturity: ["chosen"],
    classificationConfidence: [],
    classificationDestination: ["ob79@stub", "pool"],
    area: ["chosen"],
    scopeRef: ["FIX.1"],
  };
  return sha(JSON.stringify({ sourceVersion: WORKER_SNAPSHOT.version, taxonomyHash: sha(WORKER_TAXONOMY), values }));
}

// One row per daemon-response printer site; shadow verbs share one site but use distinct routes.
const rows: Array<{ name: string; args: string[]; target: string; alwaysJson?: boolean; opened?: boolean }> = [
  { name: "project shadow status", args: ["project", "shadow-status"], target: "GET /api/projects/shadow", alwaysJson: true },
  { name: "project shadow drain", args: ["project", "shadow-drain"], target: "POST /api/projects/shadow/drain", alwaysJson: true },
  { name: "project shadow stop", args: ["project", "shadow-stop"], target: "POST /api/projects/shadow/stop", alwaysJson: true },
  { name: "project lease acquire", args: ["project", "lease-acquire", "--session", "ob79@stub"], target: "POST /api/projects/lease/acquire" },
  { name: "project lease heartbeat", args: ["project", "lease-heartbeat", "--session", "ob79@stub", "--lease-id", "lease"], target: "POST /api/projects/lease/heartbeat" },
  { name: "project lease show", args: ["project", "lease-show"], target: "GET /api/projects/lease" },
  { name: "project reclaim", args: ["project", "reclaim-classifier", "--session", "ob79@stub"], target: "POST /api/projects/reclaim-classifier" },
  { name: "project classify", args: ["project", "classify", "item", "--session", "ob79@stub", "--lease-id", "lease"], target: "POST /api/projects/project" },
  { name: "project list", args: ["project", "list"], target: "GET /api/projects/list?limit=100" },
  { name: "project show", args: ["project", "show", "p"], target: "GET /api/projects/p" },
  { name: "view list", args: ["view", "list"], target: "GET /api/views/list" },
  { name: "view show", args: ["view", "show", "founder"], target: "GET /api/views/founder?limit=100" },
  { name: "view register", args: ["view", "register", "--name", "demo", "--definition", "select 1", "--session", "ob79@stub"], target: "POST /api/views/custom/register" },
  { name: "terminal open unshaped", args: ["terminal", "open", "demo"], target: "POST /api/terminal/open" },
  { name: "terminal open shaped", args: ["terminal", "open", "demo"], target: "POST /api/terminal/open", opened: true },
  { name: "terminal views", args: ["terminal", "views"], target: "GET /api/terminal/views" },
  { name: "terminal status", args: ["terminal", "status"], target: "GET /api/terminal/status" },
];

it.each(rows.flatMap((row) => (row.alwaysJson ? [false] : [false, true]).map((json) => ({ ...row, json }))))("$name reports a guided redirect (json=$json)", async ({ args, target, json, alwaysJson, opened }) => {
  const body = opened ? { ...FULL_GUIDED_REFUSAL, opened: ["demo"], absent: [], degraded: [], provider: "stub", pages: 1 } : FULL_GUIDED_REFUSAL;
  const daemon = await guidedRefusalDaemon({ responses: {
    [target]: { status: 302, body, headers: { location: "/redirect-target" } },
    "GET /redirect-target": { status: 200, body: { ok: true } },
  } });
  try {
    const result = await daemon.run(args, undefined, { json });
    expect(daemon.requests).toEqual(["GET /healthz", target]);
    expect(result.exit).not.toBeNull();
    expect(result.exit).not.toBe(0);
    expect(result.stderr).toContain(FULL_GUIDED_REFUSAL.what_to_do);
    if (json || alwaysJson) {
      expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, ...FULL_GUIDED_REFUSAL });
    } else {
      expect(result.stderr).toContain(FULL_GUIDED_REFUSAL.what_failed);
      expect(result.stderr).toContain(FULL_GUIDED_REFUSAL.error);
    }
  } finally { await daemon.close(); }
}, 20_000);

it.each([
  { verb: "candidates", target: "GET /api/projects/worker-sources?project=FIX", prefix: [] as string[] },
  { verb: "wake", target: "GET /api/projects/worker-sources?project=FIX", prefix: [] as string[] },
  { verb: "candidates", target: "GET /api/projects/eligible?classifierVersion=fixture-v1&taxonomyVersion=fixture-v1&evidenceEpoch=owner-epoch&limit=1&expectedOccupant=g1", prefix: ["GET /api/projects/worker-sources?project=FIX"] },
  { verb: "wake", target: "POST /api/projects/lease/acquire?expectedOccupant=g1", prefix: ["GET /api/projects/worker-sources?project=FIX", "GET /api/projects/eligible?classifierVersion=fixture-v1&taxonomyVersion=fixture-v1&evidenceEpoch=owner-epoch&limit=1&expectedOccupant=g1"] },
].flatMap((row) => [false, true].map((json) => ({ ...row, json }))))("project $verb stops on guided redirect at $target (json=$json)", async ({ verb, target, prefix, json }) => {
  const eligibleTarget = "GET /api/projects/eligible?classifierVersion=fixture-v1&taxonomyVersion=fixture-v1&evidenceEpoch=owner-epoch&limit=1&expectedOccupant=g1";
  const daemon = await guidedRefusalDaemon({ responses: {
    "GET /api/projects/worker-sources?project=FIX": { status: 200, body: WORKER_SNAPSHOT },
    [eligibleTarget]: { status: 200, body: { items: [], nextAfterSortKey: null } },
    [target]: { status: 302, body: FULL_GUIDED_REFUSAL, headers: { location: "/redirect-target" } },
    "GET /redirect-target": { status: 200, body: WORKER_SNAPSHOT },
    "POST /redirect-target": { status: 200, body: { ok: true } },
  } });
  try {
    const taxonomyPath = join(daemon.home, "taxonomy.yaml");
    const decisionsPath = join(daemon.home, "decisions.json");
    await writeFile(taxonomyPath, WORKER_TAXONOMY);
    await writeFile(decisionsPath, JSON.stringify({ candidateSetVersion: workerCandidateVersion(), decisions: [] }));
    const args = ["project", verb, "--project", "FIX", "--taxonomy", taxonomyPath, "--classifier-version", "fixture-v1", "--evidence-epoch", "owner-epoch", "--limit", "1", ...(verb === "wake" ? ["--decisions", decisionsPath] : [])];
    const result = await daemon.run(args, undefined, { json });
    expect(daemon.requests).toEqual(["GET /healthz", ...prefix, target]);
    expect(result.exit).not.toBeNull();
    expect(result.exit).not.toBe(0);
    expect(result.stderr).toContain(FULL_GUIDED_REFUSAL.what_to_do);
    if (json) {
      expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, ...FULL_GUIDED_REFUSAL });
    } else {
      expect(result.stderr).toContain(FULL_GUIDED_REFUSAL.what_failed);
      expect(result.stderr).toContain(FULL_GUIDED_REFUSAL.error);
    }
  } finally { await daemon.close(); }
}, 20_000);

it.each([301, 303, 307, 308])("project wake stops on guided HTTP %s redirect", async (status) => {
  const target = "GET /api/projects/worker-sources?project=FIX";
  const daemon = await guidedRefusalDaemon({ responses: {
    [target]: { status, body: FULL_GUIDED_REFUSAL, headers: { location: "/redirect-target" } },
    "GET /redirect-target": { status: 200, body: WORKER_SNAPSHOT },
  } });
  try {
    const taxonomyPath = join(daemon.home, "taxonomy.yaml");
    await writeFile(taxonomyPath, WORKER_TAXONOMY);
    const result = await daemon.run(["project", "wake", "--project", "FIX", "--taxonomy", taxonomyPath, "--classifier-version", "fixture-v1", "--evidence-epoch", "owner-epoch", "--limit", "1"]);
    expect(daemon.requests).toEqual(["GET /healthz", target]);
    expect(result.exit).not.toBeNull();
    expect(result.exit).not.toBe(0);
    expect(result.stderr).toContain(FULL_GUIDED_REFUSAL.what_to_do);
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, ...FULL_GUIDED_REFUSAL });
  } finally { await daemon.close(); }
}, 20_000);

it("project candidates still follows an unguided redirect on worker-sources", async () => {
  const target = "GET /api/projects/worker-sources?project=FIX";
  const eligibleTarget = "GET /api/projects/eligible?classifierVersion=fixture-v1&taxonomyVersion=fixture-v1&evidenceEpoch=owner-epoch&limit=1&expectedOccupant=g1";
  const daemon = await guidedRefusalDaemon({ responses: {
    [target]: { status: 302, body: { error: "redirect" }, headers: { location: "/redirect-target" } },
    "GET /redirect-target": { status: 200, body: WORKER_SNAPSHOT },
    [eligibleTarget]: { status: 200, body: { items: [], nextAfterSortKey: null } },
  } });
  try {
    const taxonomyPath = join(daemon.home, "taxonomy.yaml");
    await writeFile(taxonomyPath, WORKER_TAXONOMY);
    const result = await daemon.run(["project", "candidates", "--project", "FIX", "--taxonomy", taxonomyPath, "--classifier-version", "fixture-v1", "--evidence-epoch", "owner-epoch", "--limit", "1"]);
    expect(daemon.requests).toEqual(["GET /healthz", target, "GET /redirect-target", eligibleTarget]);
    expect(result.exit).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ snapshot: WORKER_SNAPSHOT });
  } finally { await daemon.close(); }
}, 20_000);

it.each([
  { name: "project", args: ["project", "lease-show"], target: "GET /api/projects/lease", body: { ok: true, holder: "seat" } },
  { name: "view", args: ["view", "list"], target: "GET /api/views/list", body: { ok: true, views: [] } },
  { name: "terminal", args: ["terminal", "status"], target: "GET /api/terminal/status", body: { ok: true, providers: [] } },
].flatMap((row) => [false, true].map((json) => ({ ...row, json }))))("$name still follows an unguided redirect (json=$json)", async ({ args, target, body, json }) => {
  const daemon = await guidedRefusalDaemon({ responses: {
    [target]: { status: 302, body: { error: "redirect" }, headers: { location: "/redirect-target" } },
    "GET /redirect-target": { status: 200, body },
  } });
  try {
    const result = await daemon.run(args, undefined, { json });
    expect(daemon.requests).toEqual(["GET /healthz", target, "GET /redirect-target"]);
    expect(result.exit).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(body);
  } finally { await daemon.close(); }
}, 20_000);

it.each([
  { name: "project", args: ["project", "lease-show"], target: "GET /api/projects/lease" },
  { name: "view", args: ["view", "list"], target: "GET /api/views/list" },
  { name: "terminal", args: ["terminal", "status"], target: "GET /api/terminal/status" },
].flatMap((row) => [301, 303, 307, 308].map((status) => ({ ...row, status }))))("$name reports a guided HTTP $status redirect", async ({ args, target, status }) => {
  const daemon = await guidedRefusalDaemon({ responses: {
    [target]: { status, body: GUIDED_REFUSAL, headers: { location: "/redirect-target" } },
    "GET /redirect-target": { status: 200, body: { ok: true } },
  } });
  try {
    const result = await daemon.run(args);
    expect(daemon.requests).toEqual(["GET /healthz", target]);
    expect(result.exit).not.toBeNull();
    expect(result.exit).not.toBe(0);
    expect(result.stderr).toContain(GUIDED_REFUSAL.what_to_do);
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, ...GUIDED_REFUSAL });
  } finally { await daemon.close(); }
}, 20_000);

it.each([
  { name: "project", args: ["project", "lease-show"], target: "GET /api/projects/lease", refuses2xx: false },
  { name: "view", args: ["view", "list"], target: "GET /api/views/list", refuses2xx: false },
  { name: "terminal", args: ["terminal", "status"], target: "GET /api/terminal/status", refuses2xx: true },
])("$name handles guided 201 output per contract", async ({ args, target, refuses2xx }) => {
  const daemon = await guidedRefusalDaemon({ responses: { [target]: { status: 201, body: GUIDED_REFUSAL } } });
  try {
    const result = await daemon.run(args);
    expect(daemon.requests).toEqual(["GET /healthz", target]);
    if (refuses2xx) {
      expect(result.exit).toBe(1);
      expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, ...GUIDED_REFUSAL });
      expect(result.stderr).toContain(`what to do: ${GUIDED_REFUSAL.what_to_do}`);
    } else {
      expect(result.exit).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual(GUIDED_REFUSAL);
      expect(result.stderr).not.toContain(GUIDED_REFUSAL.what_to_do);
    }
  } finally { await daemon.close(); }
}, 20_000);
