import { expect, it } from "vitest";
import { guidedRefusalDaemon } from "./helpers/guided-refusal-daemon.js";
import { must } from "./helpers/must.js";

const FULL_GUIDED_REFUSAL = {
  error: "outside_tailnet",
  message: "peer trust check failed",
  what_failed: "the request did not come from this host or a tailnet peer",
  what_to_do: "Connect to the trusted tailnet.",
} as const;

interface CommandRow {
  name: string;
  args: string[];
  target: string;
  modes?: readonly boolean[];
  extraResponses?: Record<string, { status: number; body: unknown; headers?: Record<string, string> }>;
}

// Covers every F2 command reproduced in handoffs/workspaces-g2ss-C-review-verify-qa.md
// plus representative commands from both the 40 dual-mode and 11 human-only F2 sets.
const rows: readonly CommandRow[] = [
  // Reproduced exit=0 fake-success commands from F2:
  { name: "send", args: ["send", "ob79@stub", "hello"], target: "POST /api/transport/send" },
  { name: "archive", args: ["archive", "ob79"], target: "POST /api/rigs/ob79/archive" },
  { name: "compact", args: ["compact", "ob79@stub"], target: "POST /api/compaction/trigger" },
  { name: "release", args: ["release", "ob79@stub"], target: "POST /api/rigs/ob79%40stub/release" },
  { name: "queue list", args: ["queue", "list"], target: "GET /api/queue/list?rig=stub&activeOnly=1&compact=1&limit=100" },
  { name: "stream list", args: ["stream", "list"], target: "GET /api/stream/list?limit=100" },
  { name: "watchdog list", args: ["watchdog", "list"], target: "GET /api/watchdog/list" },
  { name: "workflow list", args: ["workflow", "list"], target: "GET /api/workflow/list" },
  { name: "whoami", args: ["whoami"], target: "GET /api/whoami?sessionName=ob79%40stub&compact=1" },
  { name: "export", args: ["export", "ob79"], target: "GET /api/rigs/ob79/spec", modes: [false] },
  { name: "snapshot", args: ["snapshot", "ob79"], target: "POST /api/rigs/ob79/snapshots", modes: [false] },
  { name: "remove", args: ["remove", "ob79", "seat1"], target: "DELETE /api/rigs/ob79/nodes/seat1" },
  { name: "shrink", args: ["shrink", "ob79", "seat1"], target: "DELETE /api/rigs/ob79/pods/seat1" },
  { name: "seat status", args: ["seat", "status", "ob79@stub"], target: "GET /api/seat/status/ob79%40stub" },
  { name: "seat held-messages", args: ["seat", "held-messages", "ob79@stub"], target: "GET /api/seat/held-messages/ob79%40stub?limit=100&offset=0" },
  // Additional F2 dual-mode and human-only command families:
  { name: "ask", args: ["ask", "ob79@stub", "ready?"], target: "POST /api/ask" },
  { name: "ps", args: ["ps"], target: "GET /api/ps?includeArchived=true" },
  { name: "env status", args: ["env", "status", "ob79"], target: "GET /api/rigs/summary" },
  { name: "chatroom history", args: ["chatroom", "history", "ob79"], target: "GET /api/rigs/summary" },
  { name: "health explain", args: ["health", "explain", "finding-1"], target: "GET /api/health/finding-1" },
  { name: "provider status", args: ["provider", "status"], target: "GET /api/provider/status" },
  { name: "spec show (human)", args: ["spec", "show", "ob79"], target: "GET /api/rigs/ob79/spec", modes: [false] },
  { name: "spec show (json)", args: ["spec", "show", "ob79"], target: "GET /api/rigs/ob79/spec.json", modes: [true] },
  { name: "skill audit", args: ["skill", "audit"], target: "GET /api/skills/audit" },
  { name: "telemetry events", args: ["telemetry", "events"], target: "GET /api/telemetry/v1/events?" },
  { name: "usage top", args: ["usage", "top"], target: "GET /api/telemetry/usage/top?window_hours=1" },
  { name: "workspace doctor", args: ["workspace", "doctor"], target: "POST /api/workspace/doctor" },
  { name: "edge list", args: ["edge", "list", "ob79"], target: "GET /api/rigs/ob79/edges", extraResponses: { "GET /api/rigs/summary?includeArchived=true": { status: 200, body: [{ id: "ob79", name: "ob79" }] } } },
  { name: "reconcile-session", args: ["reconcile-session", "ob79@stub"], target: "POST /api/sessions/ob79%40stub/reconcile" },
];

it.each(
  rows.flatMap((row) => (row.modes ?? [false, true]).map((json) => ({ ...row, json }))),
)("$name refuses a guided 302 redirect (json=$json)", async ({ args, target, json, extraResponses }) => {
  const daemon = await guidedRefusalDaemon({
    responses: {
      ...extraResponses,
      [target]: { status: 302, body: FULL_GUIDED_REFUSAL, headers: { location: "/redirect-target" } },
      "GET /redirect-target": { status: 200, body: { ok: true } },
      "POST /redirect-target": { status: 200, body: { ok: true } },
      "DELETE /redirect-target": { status: 200, body: { ok: true } },
    },
  });
  try {
    const result = await daemon.run(args, undefined, { json });
    expect(daemon.requests.some((req) => req.includes("/redirect-target"))).toBe(false);
    const targetPath = must(target.split("?")[0], "target path");
    expect(daemon.requests.some((req) => req.startsWith(targetPath))).toBe(true);
    expect(result.exit).not.toBeNull();
    expect(result.exit).not.toBe(0);
    expect(result.stderr).toContain(FULL_GUIDED_REFUSAL.what_to_do);
    if (json) {
      expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, ...FULL_GUIDED_REFUSAL });
    } else {
      expect(result.stderr).toContain(FULL_GUIDED_REFUSAL.what_failed);
      expect(result.stderr).toContain(FULL_GUIDED_REFUSAL.error);
    }
  } finally {
    await daemon.close();
  }
}, 20_000);

it.each([
  { name: "send", args: ["send", "ob79@stub", "hello"], target: "POST /api/transport/send" },
  { name: "queue list", args: ["queue", "list"], target: "GET /api/queue/list?rig=stub&activeOnly=1&compact=1&limit=100" },
  { name: "archive", args: ["archive", "ob79"], target: "POST /api/rigs/ob79/archive" },
].flatMap((row) => [301, 303, 307, 308].map((status) => ({ ...row, status }))))("$name refuses guided HTTP $status redirect", async ({ args, target, status }) => {
  const daemon = await guidedRefusalDaemon({
    responses: {
      [target]: { status, body: FULL_GUIDED_REFUSAL, headers: { location: "/redirect-target" } },
      "GET /redirect-target": { status: 200, body: { ok: true } },
      "POST /redirect-target": { status: 200, body: { ok: true } },
    },
  });
  try {
    const result = await daemon.run(args);
    expect(daemon.requests).toEqual(["GET /healthz", target]);
    expect(result.exit).not.toBeNull();
    expect(result.exit).not.toBe(0);
    expect(result.stderr).toContain(FULL_GUIDED_REFUSAL.what_to_do);
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, ...FULL_GUIDED_REFUSAL });
  } finally {
    await daemon.close();
  }
}, 20_000);

it.each([
  { name: "queue list", args: ["queue", "list"], target: "GET /api/queue/list?rig=stub&activeOnly=1&compact=1&limit=100", body: { items: [] } },
  { name: "stream list", args: ["stream", "list"], target: "GET /api/stream/list?limit=100", body: { items: [] } },
  { name: "watchdog list", args: ["watchdog", "list"], target: "GET /api/watchdog/list", body: { jobs: [] } },
])("$name still follows an unguided 302 redirect", async ({ args, target, body }) => {
  const daemon = await guidedRefusalDaemon({
    responses: {
      [target]: { status: 302, body: { error: "redirect" }, headers: { location: "/redirect-target" } },
      "GET /redirect-target": { status: 200, body },
    },
  });
  try {
    const result = await daemon.run(args);
    expect(daemon.requests).toEqual(["GET /healthz", target, "GET /redirect-target"]);
    expect(result.exit).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(body);
  } finally {
    await daemon.close();
  }
}, 20_000);
