import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { GUIDED_REFUSAL, guidedRefusalDaemon } from "./helpers/guided-refusal-daemon.js";

type Answer = { status: number; body: unknown };
type Row = { name: string; args: string[]; target: string; responses?: Record<string, Answer>; host?: boolean };
const summary = "GET /api/rigs/summary?includeArchived=true";
const rigList = { status: 200, body: [{ id: "ob79", name: "ob79" }] };
const remoteSummary = "GET /api/ps?includeArchived=true";
const remoteRigs = { status: 200, body: [{ rigId: "ob79", name: "ob79" }] };
// Eighteen production request sites, with both compact POST routes pinned
// separately. Health-probe refusals are deferred to workspaces-ob79.5. Earlier requests succeed in the
// private stub so each row reaches the refusal named in its target.
const rows: Row[] = [
  { name: "add resolves rig", args: ["add", "ob79", "pod", "$HOME/ob79.yaml"], target: summary },
  { name: "add posts member", args: ["add", "ob79", "pod", "$HOME/ob79.yaml"], target: "POST /api/rigs/ob79/pods/pod/members", responses: { [summary]: rigList } },
  { name: "archive", args: ["archive", "ob79"], target: "POST /api/rigs/ob79/archive" },
  { name: "ask", args: ["ask", "ob79", "ob79 question"], target: "POST /api/ask" },
  { name: "ask resolves wake", args: ["ask", "ob79", "ob79 question", "--wake", "ob79@stub"], target: "POST /api/wake-resolve" },
  { name: "broadcast", args: ["broadcast", "ob79 text", "--rig", "ob79"], target: "POST /api/transport/broadcast" },
  { name: "broadcast context", args: ["broadcast", "ob79 text", "--context", "packs/ob79"], target: "GET /api/context-packs/library/by-ref/pieces?ref=packs%2Fob79" },
  { name: "broadcast remote", args: ["broadcast", "ob79 text", "--rig", "ob79", "--host", "ob79"], target: "POST /api/transport/broadcast", host: true },
  { name: "capture", args: ["capture", "ob79@stub"], target: "POST /api/transport/capture" },
  { name: "capture remote", args: ["capture", "ob79@stub", "--host", "ob79"], target: "POST /api/transport/capture", host: true },
  { name: "compact state", args: ["compact", "ob79@stub", "--state"], target: "GET /api/compaction/state?session=ob79%40stub" },
  { name: "compact trigger", args: ["compact", "ob79@stub"], target: "POST /api/compaction/trigger" },
  { name: "compact cancel", args: ["compact", "ob79@stub", "--cancel"], target: "POST /api/compaction/cancel" },
  { name: "down resolves rig", args: ["down", "ob79"], target: summary },
  { name: "down posts teardown", args: ["down", "ob79"], target: "POST /api/down", responses: { [summary]: rigList } },
  { name: "down folder list", args: ["down"], target: summary },
  { name: "down folder nodes", args: ["down"], target: "GET /api/rigs/ob79/nodes", responses: { [summary]: rigList } },
  { name: "down remote resolves rig", args: ["down", "ob79", "--host", "ob79"], target: remoteSummary, host: true },
  { name: "down remote teardown", args: ["down", "ob79", "--host", "ob79"], target: "POST /api/down", responses: { [remoteSummary]: remoteRigs }, host: true },
];

it.each(rows)("$name reports a guided refusal as one failing JSON document", async ({ args, target, responses, host }) => {
  const daemon = await guidedRefusalDaemon({ responses: { ...responses, [target]: { status: 403, body: GUIDED_REFUSAL } } });
  try {
    await writeFile(join(daemon.home, "ob79.yaml"), "name: ob79\nruntime: codex\npod:\n  namespace: ob79\n");
    if (host) await writeFile(join(daemon.home, "hosts.yaml"), `hosts:\n  - id: ob79\n    transport: http\n    url: ${daemon.url}\n`);
    const result = await daemon.run(args.map((arg) => arg.replaceAll("$HOME", daemon.home)));
    expect(daemon.requests).toContain(target);
    expect(daemon.requests.at(-1)).toBe(target);
    expect(typeof result.exit).toBe("number");
    expect(result.exit).not.toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, ...GUIDED_REFUSAL });
    expect(result.stderr).toContain(`what to do: ${GUIDED_REFUSAL.what_to_do}`);
  } finally { await daemon.close(); }
}, 20_000);

it("keeps inherited rig variables out of the private child", async () => {
  vi.stubEnv("RIG_OB79_PROBE", "host-value");
  const daemon = await guidedRefusalDaemon();
  try {
    const fixture = join(daemon.home, "environment.cjs");
    await writeFile(fixture, 'console.log(JSON.stringify({ value: process.env.RIG_OB79_PROBE ?? null, home: process.env.HOME }));');
    const result = await daemon.run([], fixture);
    expect(result.exit).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ value: null, home: daemon.home });
    expect(daemon.requests).toEqual([]);
  } finally { await daemon.close(); vi.unstubAllEnvs(); }
});

const preservedRows: Array<{ name: string; target: string; responses: Record<string, Answer>; fact: string }> = [
  { name: "summary", target: summary, responses: {}, fact: "the rig list could not be read (HTTP 200)" },
  { name: "nodes", target: "GET /api/rigs/ob79/nodes", responses: { [summary]: rigList }, fact: "the seats of rig ob79 (ob79) could not be read (HTTP 200)" },
];
it("keeps a local guided 201 broadcast response unchanged for ob79.4", async () => {
  const target = "POST /api/transport/broadcast";
  const daemon = await guidedRefusalDaemon({ responses: { [target]: { status: 201, body: GUIDED_REFUSAL } } });
  try {
    const result = await daemon.run(["broadcast", "ob79 text", "--rig", "ob79"]);
    expect(daemon.requests.at(-1)).toBe(target);
    expect(result.exit).toBe(0);
    expect(result.stdout).toBe(JSON.stringify(GUIDED_REFUSAL) + "\n");
    expect(result.stderr).toBe("Origin instance unknown: local durable identity is unavailable; delivery continues with origin-unknown provenance.\n");
  } finally { await daemon.close(); }
}, 20_000);

it("keeps a guided 201 context lookup byte-identical to base", async () => {
  const target = "GET /api/context-packs/library/by-ref/pieces?ref=packs%2Fob79";
  const body = { ok: true, text: "context body", error: "qa_refusal", what_to_do: "QA connect first." };
  const daemon = await guidedRefusalDaemon({ responses: { [target]: { status: 201, body } } });
  try {
    const result = await daemon.run(["broadcast", "hello", "--context", "packs/ob79"]);
    expect(daemon.requests.at(-1)).toBe(target);
    expect(result.exit).toBe(1);
    expect(result.stdout).toBe(JSON.stringify(body) + "\n");
    expect(result.stderr).toBe("Origin instance unknown: local durable identity is unavailable; delivery continues with origin-unknown provenance.\n");
  } finally { await daemon.close(); }
}, 20_000);

it.each(preservedRows)("down folder $name leaves the existing guided-200 output byte-identical", async ({ target, responses, fact }) => {
  const daemon = await guidedRefusalDaemon({ responses: { ...responses, [target]: { status: 200, body: GUIDED_REFUSAL } } });
  try {
    const result = await daemon.run(["down"]);
    expect(daemon.requests.at(-1)).toBe(target);
    expect(result.exit).toBe(2);
    expect(result.stdout).toBe(JSON.stringify({
      error: { fact: `Could not tell which rig this folder belongs to: ${fact}.`, consequence: "Nothing was torn down.", action: "Name the rig: 'rig down <rig>' (list rigs with 'rig ps')" },
      daemon_refusal: GUIDED_REFUSAL,
    }) + "\n");
    expect(result.stderr).not.toContain(`what to do: ${GUIDED_REFUSAL.what_to_do}`);
  } finally { await daemon.close(); }
}, 20_000);
