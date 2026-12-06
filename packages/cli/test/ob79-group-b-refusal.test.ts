import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { GUIDED_REFUSAL, guidedRefusalDaemon } from "./helpers/guided-refusal-daemon.js";

type Answer = { status: number; body: unknown };
type Row = { name: string; args: string[]; target: string; responses?: Record<string, Answer | Answer[]>; host?: boolean };
const summary = "GET /api/rigs/summary?includeArchived=true";
const rigList = { status: 200, body: [{ id: "ob79", name: "ob79" }] };
const nodes = "GET /api/rigs/ob79/nodes";
const nodeList = { status: 200, body: [{ rigName: "ob79", podNamespace: "main" }] };
const rows: Row[] = [
  { name: "edge resolve", args: ["edge", "list", "ob79"], target: summary },
  { name: "edge add", args: ["edge", "add", "ob79", "main.a", "main.b", "--kind", "can_observe"], target: "POST /api/rigs/ob79/edges", responses: { [summary]: rigList } },
  { name: "edge list", args: ["edge", "list", "ob79"], target: "GET /api/rigs/ob79/edges", responses: { [summary]: rigList } },
  { name: "expand", args: ["expand", "ob79", "$HOME/ob79.yaml"], target: "POST /api/rigs/ob79/expand" },
  { name: "fork", args: ["fork", "main.a@ob79", "--rig", "ob79", "--pod", "main", "--member", "forked"], target: "POST /api/agent-images/fork" },
  { name: "grow nodes", args: ["grow", "ob79", "worker", "--pod", "main", "--agent-ref", "path:/agents/reviewer"], target: nodes },
  { name: "grow new pod", args: ["grow", "ob79", "worker", "--new-pod", "new", "--agent-ref", "path:/agents/reviewer"], target: "POST /api/rigs/ob79/expand", responses: { [nodes]: nodeList } },
  { name: "grow member", args: ["grow", "ob79", "worker", "--pod", "main", "--agent-ref", "path:/agents/reviewer"], target: "POST /api/rigs/ob79/pods/main/members", responses: { [nodes]: nodeList } },
  { name: "launch subset", args: ["launch", "ob79", "--seats", "main.worker"], target: "POST /api/rigs/ob79/nodes/launch-subset" },
  { name: "launch single", args: ["launch", "ob79", "main.worker"], target: "POST /api/rigs/ob79/nodes/main.worker/launch" },
  { name: "launch remote subset", args: ["launch", "ob79", "--seats", "main.worker", "--host", "ob79"], target: "POST /api/rigs/ob79/nodes/launch-subset", host: true },
  { name: "launch remote single", args: ["launch", "ob79", "main.worker", "--host", "ob79"], target: "POST /api/rigs/ob79/nodes/main.worker/launch", host: true },
  { name: "launch local plan version", args: ["launch", "ob79", "--seats", "main.worker", "--plan"], target: "GET /api/health-summary/version" },
  { name: "launch remote plan version", args: ["launch", "ob79", "--seats", "main.worker", "--plan", "--host", "ob79"], target: "GET /api/health-summary/version", host: true },
  { name: "launch local plan health", args: ["launch", "ob79", "--seats", "main.worker", "--plan"], target: "GET /healthz", responses: { "GET /healthz": [{ status: 200, body: { ok: true } }, { status: 403, body: GUIDED_REFUSAL }], "GET /api/health-summary/version": { status: 200, body: { version: "0.6.10" } } } },
  { name: "launch remote plan health", args: ["launch", "ob79", "--seats", "main.worker", "--plan", "--host", "ob79"], target: "GET /healthz", responses: { "GET /healthz": { status: 403, body: GUIDED_REFUSAL }, "GET /api/health-summary/version": { status: 200, body: { version: "0.6.10" } } }, host: true },
  { name: "parked", args: ["parked", "main.worker@ob79"], target: "GET /api/activity/parked?seat=main.worker%40ob79" },
  { name: "reconcile", args: ["reconcile-session", "main.worker@ob79"], target: "POST /api/sessions/main.worker%40ob79/reconcile" },
  { name: "release", args: ["release", "ob79"], target: "POST /api/rigs/ob79/release" },
];

it.each(rows.flatMap((row) => [302, 403, 503].map((status) => ({ ...row, status }))))("$name emits one guided refusal document for HTTP $status", async ({ args, target, responses, host, status }) => {
  const configured = responses?.[target];
  const replaceRefusalStatus = (answer: Answer): Answer => answer.status === 403 ? { ...answer, status } : answer;
  const targetResponse = Array.isArray(configured) ? configured.map(replaceRefusalStatus)
    : configured ? replaceRefusalStatus(configured) : { status, body: GUIDED_REFUSAL };
  const daemon = await guidedRefusalDaemon({ responses: { ...responses, [target]: targetResponse } });
  try {
    await writeFile(join(daemon.home, "ob79.yaml"), "pod:\n  id: main\n  members: []\n");
    if (host) await writeFile(join(daemon.home, "hosts.yaml"), `hosts:\n  - id: ob79\n    transport: http\n    url: ${daemon.url}\n`);
    const result = await daemon.run(args.map((arg) => arg.replaceAll("$HOME", daemon.home)));
    expect(daemon.requests).toContain(target);
    expect(daemon.requests.at(-1)).toBe(target);
    if (target === "GET /healthz") {
      expect(daemon.requests.filter((entry) => entry === target).length).toBeGreaterThanOrEqual(host ? 1 : 2);
      expect(daemon.requests.some((entry) => entry.startsWith("POST /api/rigs/"))).toBe(false);
    }
    expect(typeof result.exit).toBe("number");
    expect(result.exit).not.toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, ...GUIDED_REFUSAL });
    expect(result.stderr).toContain(`what to do: ${GUIDED_REFUSAL.what_to_do}`);
  } finally { await daemon.close(); }
}, 20_000);

it.each(rows.filter((row) => row.host === true))("$name emits one guided refusal document for guided HTTP 201 per ob79.4", async ({ args, target, responses }) => {
  const guidedSuccess = { ok: true, ...GUIDED_REFUSAL };
  const asSuccess = (answer: Answer): Answer => answer.status === 403 ? { status: 201, body: guidedSuccess } : answer;
  const configured = responses?.[target];
  const targetResponse = Array.isArray(configured) ? configured.map(asSuccess)
    : configured ? asSuccess(configured) : { status: 201, body: guidedSuccess };
  const successPost: Record<string, Answer> = target === "GET /healthz" ? { "POST /api/rigs/ob79/nodes/launch-subset": { status: 200, body: { ok: true, planOnly: true } } } : {};
  const daemon = await guidedRefusalDaemon({ responses: { ...responses, ...successPost, [target]: targetResponse } });
  try {
    await writeFile(join(daemon.home, "ob79.yaml"), "pod:\n  id: main\n  members: []\n");
    await writeFile(join(daemon.home, "hosts.yaml"), `hosts:\n  - id: ob79\n    transport: http\n    url: ${daemon.url}\n`);
    const result = await daemon.run(args.map((arg) => arg.replaceAll("$HOME", daemon.home)));
    expect(daemon.requests).toContain(target);
    expect(daemon.requests.at(-1)).toBe(target);
    if (target === "GET /healthz") {
      expect(daemon.requests.some((entry) => entry.startsWith("POST /api/rigs/"))).toBe(false);
    }
    expect(result.exit).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, ...GUIDED_REFUSAL });
    expect(result.stderr).toContain(`what to do: ${GUIDED_REFUSAL.what_to_do}`);
  } finally { await daemon.close(); }
}, 20_000);

it.each(rows.filter((row) => row.host !== true))("$name keeps guided 201 output and requests byte-identical to base", async ({ name, args, target, responses, host }) => {
  const saved = JSON.parse(await readFile(new URL("./fixtures/ob79-b-201-baseline.json", import.meta.url), "utf8")) as {
    base: string;
    rows: Array<{ name: string; exit: number | null; stdout: string; stderr: string; requests: string[] }>;
  };
  expect(saved.base).toBe("e33e53321cceec17c26aee47dc24d3078046b530");
  const expected = saved.rows.find((row) => row.name === name);
  expect(expected).toBeDefined();
  const guidedSuccess = { ok: true, ...GUIDED_REFUSAL };
  const asSuccess = (answer: Answer): Answer => answer.status === 403 ? { status: 201, body: guidedSuccess } : answer;
  const configured = responses?.[target];
  const targetResponse = Array.isArray(configured) ? configured.map(asSuccess)
    : configured ? asSuccess(configured) : { status: 201, body: guidedSuccess };
  const successPost: Record<string, Answer> = target === "GET /healthz" ? { "POST /api/rigs/ob79/nodes/launch-subset": { status: 200, body: { ok: true, planOnly: true } } } : {};
  const daemon = await guidedRefusalDaemon({ responses: { ...responses, ...successPost, [target]: targetResponse } });
  try {
    await writeFile(join(daemon.home, "ob79.yaml"), "pod:\n  id: main\n  members: []\n");
    if (host) await writeFile(join(daemon.home, "hosts.yaml"), `hosts:\n  - id: ob79\n    transport: http\n    url: ${daemon.url}\n`);
    const result = await daemon.run(args.map((arg) => arg.replaceAll("$HOME", daemon.home)));
    expect({ name, ...result, requests: daemon.requests }).toEqual(expected);
  } finally { await daemon.close(); }
}, 20_000);

it.each([302, 403, 503])("grow reports both member outcomes after the first member is refused with HTTP %s", async (status) => {
  const target = "POST /api/rigs/ob79/pods/main/members";
  const accepted = { ok: true, result: { node: { logicalId: "main.second", status: "launched" } } };
  const daemon = await guidedRefusalDaemon({ responses: {
    [nodes]: nodeList,
    [target]: [{ status, body: GUIDED_REFUSAL }, { status: 201, body: accepted }],
  } });
  try {
    const result = await daemon.run(["grow", "ob79", "first", "second", "--pod", "main", "--agent-ref", "path:/agents/reviewer"]);
    expect(daemon.requests.filter((entry) => entry === target)).toHaveLength(2);
    expect(typeof result.exit).toBe("number");
    expect(result.exit).not.toBe(0);
    const document = JSON.parse(result.stdout) as { nodes?: Array<{ logicalId: string; status: string }> };
    expect(document).toMatchObject({ ok: false, ...GUIDED_REFUSAL });
    expect(document.nodes).toEqual(expect.arrayContaining([
      expect.objectContaining({ logicalId: "main.first", status: "failed" }),
      expect.objectContaining({ logicalId: "main.second", status: "launched" }),
    ]));
    expect(result.stderr).toContain(`what to do: ${GUIDED_REFUSAL.what_to_do}`);
  } finally { await daemon.close(); }
}, 20_000);
