import { expect, it } from "vitest";
import { guidedRefusalDaemon, GUIDED_REFUSAL } from "./helpers/guided-refusal-daemon.js";

const rows = [
  { name: "unarchive", args: ["unarchive", "ob79"], target: "POST /api/rigs/ob79/unarchive" },
  { name: "transcript tail", args: ["transcript", "ob79@stub"], target: "GET /api/transcripts/ob79%40stub/tail?lines=50" },
  { name: "transcript grep", args: ["transcript", "ob79@stub", "--grep", "needle"], target: "GET /api/transcripts/ob79%40stub/grep?pattern=needle" },
];

it.each(rows.flatMap((row) => [true, false].map((json) => ({ ...row, json }))))("$name reports a guided redirect (json=$json)", async ({ args, target, json }) => {
  const daemon = await guidedRefusalDaemon({ responses: {
    [target]: { status: 302, body: GUIDED_REFUSAL, headers: { location: "/redirect-target" } },
    "GET /redirect-target": { status: 200, body: { ok: true } },
  } });
  try {
    const result = await daemon.run(args, undefined, { json });
    expect(daemon.requests).toEqual(["GET /healthz", target]);
    expect(result.exit).not.toBe(0);
    expect(result.stderr).toContain(GUIDED_REFUSAL.what_to_do);
    if (json) expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, ...GUIDED_REFUSAL });
  } finally { await daemon.close(); }
}, 20_000);

it.each([
  { name: "unarchive", args: ["unarchive", "ob79"], target: "POST /api/rigs/ob79/unarchive", body: { ok: true, rigId: "ob79", unarchived: true }, human: "unarchived" },
  { name: "transcript", args: ["transcript", "ob79@stub"], target: "GET /api/transcripts/ob79%40stub/tail?lines=50", body: { content: "line one\nline two" }, human: "line one" },
].flatMap((row) => [true, false].map((json) => ({ ...row, json }))))("$name still follows an unguided redirect (json=$json)", async ({ args, target, body, human, json }) => {
  const daemon = await guidedRefusalDaemon({ responses: {
    [target]: { status: 302, body: { error: "redirect" }, headers: { location: "/redirect-target" } },
    "GET /redirect-target": { status: 200, body },
  } });
  try {
    const result = await daemon.run(args, undefined, { json });
    expect(daemon.requests).toEqual(["GET /healthz", target, "GET /redirect-target"]);
    expect(result.exit).toBe(0);
    if (json) expect(JSON.parse(result.stdout)).toEqual(body);
    else expect(result.stdout).toContain(human);
  } finally { await daemon.close(); }
}, 20_000);

it.each([
  { name: "unarchive", args: ["unarchive", "ob79"], target: "POST /api/rigs/ob79/unarchive" },
  { name: "transcript", args: ["transcript", "ob79@stub"], target: "GET /api/transcripts/ob79%40stub/tail?lines=50" },
].flatMap((row) => [301, 303, 307, 308].map((status) => ({ ...row, status }))))("$name reports a guided HTTP $status redirect", async ({ args, target, status }) => {
  const daemon = await guidedRefusalDaemon({ responses: {
    [target]: { status, body: GUIDED_REFUSAL, headers: { location: "/redirect-target" } },
    "GET /redirect-target": { status: 200, body: { ok: true } },
    "POST /redirect-target": { status: 200, body: { ok: true } },
  } });
  try {
    const result = await daemon.run(args);
    expect(daemon.requests).toEqual(["GET /healthz", target]);
    expect(result.exit).not.toBe(0);
    expect(result.stderr).toContain(GUIDED_REFUSAL.what_to_do);
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, ...GUIDED_REFUSAL });
  } finally { await daemon.close(); }
}, 20_000);
