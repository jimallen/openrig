import { expect, it } from "vitest";
import { guidedRefusalDaemon, GUIDED_REFUSAL } from "./helpers/guided-refusal-daemon.js";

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
  const body = opened ? { ...GUIDED_REFUSAL, opened: ["demo"], absent: [], degraded: [], provider: "stub", pages: 1 } : GUIDED_REFUSAL;
  const daemon = await guidedRefusalDaemon({ responses: {
    [target]: { status: 302, body, headers: { location: "/redirect-target" } },
    "GET /redirect-target": { status: 200, body: { ok: true } },
  } });
  try {
    const result = await daemon.run(args, undefined, { json });
    expect(daemon.requests).toEqual(["GET /healthz", target]);
    expect(result.exit).not.toBeNull();
    expect(result.exit).not.toBe(0);
    expect(result.stderr).toContain(GUIDED_REFUSAL.what_to_do);
    if (json || alwaysJson) expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, ...GUIDED_REFUSAL });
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
  { name: "project", args: ["project", "lease-show"], target: "GET /api/projects/lease" },
  { name: "view", args: ["view", "list"], target: "GET /api/views/list" },
  { name: "terminal", args: ["terminal", "status"], target: "GET /api/terminal/status" },
])("$name keeps guided 201 output unchanged", async ({ args, target }) => {
  const daemon = await guidedRefusalDaemon({ responses: { [target]: { status: 201, body: GUIDED_REFUSAL } } });
  try {
    const result = await daemon.run(args);
    expect(daemon.requests).toEqual(["GET /healthz", target]);
    expect(result.exit).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(GUIDED_REFUSAL);
    expect(result.stderr).not.toContain(GUIDED_REFUSAL.what_to_do);
  } finally { await daemon.close(); }
}, 20_000);
