import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { GUIDED_REFUSAL, guidedRefusalDaemon } from "./helpers/guided-refusal-daemon.js";

type Answer = { status: number; body: unknown };
type Row = { name: string; args: string[]; target: string; responses?: Record<string, Answer | Answer[]>; host?: boolean };

const agentLibrary = "GET /api/specs/library?kind=agent";
const agentLibraryBody = {
  status: 200,
  body: [{ kind: "agent", name: "orchestrator", sourceType: "builtin", sourcePath: "/opt/openrig/specs/agents/orchestration/orchestrator/agent.yaml" }],
};
const modeDefaults = "GET /api/rig-mode/defaults";
const modeDefaultsBody = {
  status: 200,
  body: {
    recommendedModeDefaults: {
      focus: {
        autonomy_scope: "narrow",
        heartbeat_cadence: "15m",
        inspection_depth: "standard",
        update_detail: "compact",
        escalation_threshold: "blockers",
        concurrency_limit: "2",
        permission_prompt_posture: "normal",
      },
    },
    recommendedDefaultScope: { focus: "global_host" },
    defaultStaleRule: "24h",
  },
};

export const sliceDRows: Row[] = [
  { name: "create", args: ["create", "ob79"], target: "POST /api/rigs/import", responses: { [agentLibrary]: agentLibraryBody } },
  { name: "remove", args: ["remove", "ob79", "main.worker"], target: "DELETE /api/rigs/ob79/nodes/main.worker" },
  { name: "restore status", args: ["restore", "status", "1", "--rig", "ob79"], target: "GET /api/rigs/ob79/restore/status/1" },
  { name: "mode set defaults", args: ["mode", "set", "focus", "--scope", "global_host", "--confirm"], target: modeDefaults },
  { name: "mode set put", args: ["mode", "set", "focus", "--scope", "global_host", "--confirm"], target: "PUT /api/rig-mode/bindings/global_host", responses: { [modeDefaults]: modeDefaultsBody } },
  { name: "mode show", args: ["mode", "show"], target: "GET /api/rig-mode/bindings" },
  { name: "mode effective", args: ["mode", "effective"], target: "GET /api/rig-mode/effective" },
  { name: "mode unset", args: ["mode", "unset", "global_host"], target: "DELETE /api/rig-mode/bindings/global_host" },
  { name: "mode defaults", args: ["mode", "defaults"], target: modeDefaults },
  { name: "spec show", args: ["spec", "show", "ob79"], target: "GET /api/rigs/ob79/spec.json" },
  { name: "spec show as-template", args: ["spec", "show", "ob79", "--as-template"], target: "GET /api/rigs/ob79/spec" },
  { name: "spec preflight", args: ["spec", "preflight", "$HOME/ob79.yaml"], target: "POST /api/rigs/import/preflight" },
  { name: "shrink", args: ["shrink", "ob79", "main"], target: "DELETE /api/rigs/ob79/pods/main" },
  { name: "stream emit", args: ["stream", "emit", "--source", "a@ob79", "--body", "hi"], target: "POST /api/stream/emit" },
  { name: "stream list", args: ["stream", "list"], target: "GET /api/stream/list?limit=100" },
  { name: "stream watch", args: ["stream", "watch"], target: "GET /api/stream/sse" },
  { name: "stream show", args: ["stream", "show", "s1"], target: "GET /api/stream/s1" },
  { name: "stream archive", args: ["stream", "archive", "s1"], target: "POST /api/stream/s1/archive" },
  { name: "terminal open", args: ["terminal", "open", "ob79"], target: "POST /api/terminal/open" },
  { name: "terminal views", args: ["terminal", "views"], target: "GET /api/terminal/views" },
  { name: "terminal status", args: ["terminal", "status"], target: "GET /api/terminal/status" },
  { name: "transcript local", args: ["transcript", "main.worker@ob79"], target: "GET /api/transcripts/main.worker%40ob79/tail?lines=50" },
  { name: "transcript remote", args: ["transcript", "main.worker@ob79", "--host", "ob79"], target: "GET /api/transcripts/main.worker%40ob79/tail?lines=50", host: true },
  { name: "unarchive", args: ["unarchive", "ob79"], target: "POST /api/rigs/ob79/unarchive" },
];

const rows = sliceDRows;

it.each(rows.flatMap((row) => [302, 403, 503].map((status) => ({ ...row, status }))))("$name emits one guided refusal document for HTTP $status", async ({ args, target, responses, host, status }) => {
  const configured = responses?.[target];
  const replaceRefusalStatus = (answer: Answer): Answer => answer.status === 403 ? { ...answer, status } : answer;
  const targetResponse = Array.isArray(configured) ? configured.map(replaceRefusalStatus)
    : configured ? replaceRefusalStatus(configured) : { status, body: GUIDED_REFUSAL };
  const daemon = await guidedRefusalDaemon({ responses: { ...responses, [target]: targetResponse } });
  try {
    await writeFile(join(daemon.home, "ob79.yaml"), "version: \"0.2\"\nname: ob79\npods: []\n");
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

it.each(rows.filter((row) => row.host === true))("$name emits one guided refusal document for guided HTTP 201 per ob79.4", async ({ args, target, responses }) => {
  const guidedSuccess = { ok: true, ...GUIDED_REFUSAL };
  const daemon = await guidedRefusalDaemon({ responses: { ...responses, [target]: { status: 201, body: guidedSuccess } } });
  try {
    await writeFile(join(daemon.home, "hosts.yaml"), `hosts:\n  - id: ob79\n    transport: http\n    url: ${daemon.url}\n`);
    const result = await daemon.run(args.map((arg) => arg.replaceAll("$HOME", daemon.home)));
    expect(daemon.requests).toContain(target);
    expect(daemon.requests.at(-1)).toBe(target);
    expect(result.exit).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, ...GUIDED_REFUSAL });
    expect(result.stderr).toContain(`what to do: ${GUIDED_REFUSAL.what_to_do}`);
  } finally { await daemon.close(); }
}, 20_000);

it.each(rows.filter((row) => row.host !== true))("$name keeps guided 201 output and requests byte-identical to base", async ({ name, args, target, responses }) => {
  const saved = JSON.parse(await readFile(new URL("./fixtures/ob79-d-201-baseline.json", import.meta.url), "utf8")) as {
    base: string;
    rows: Array<{ name: string; exit: number | null; stdout: string; stderr: string; requests: string[] }>;
  };
  expect(saved.base).toBe("955476d12206236c353f8904f05b9c1a5ac9a57e");
  const expected = saved.rows.find((row) => row.name === name);
  expect(expected).toBeDefined();
  const guidedSuccess = { ok: true, ...GUIDED_REFUSAL };
  const daemon = await guidedRefusalDaemon({ responses: { ...responses, [target]: { status: 201, body: guidedSuccess } } });
  try {
    await writeFile(join(daemon.home, "ob79.yaml"), "version: \"0.2\"\nname: ob79\npods: []\n");
    const result = await daemon.run(args.map((arg) => arg.replaceAll("$HOME", daemon.home)));
    expect({ name, ...result, requests: daemon.requests }).toEqual(expected);
  } finally { await daemon.close(); }
}, 20_000);
