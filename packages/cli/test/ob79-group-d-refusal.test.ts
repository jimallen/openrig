import { writeFile } from "node:fs/promises";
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
const rigNodes = "GET /api/rigs/ob79/nodes";
const rigNodesBody = {
  status: 200,
  body: [{ rigName: "ob79", podNamespace: "main", logicalId: "main.lead" }],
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
  { name: "create default-agent", args: ["create", "ob79"], target: agentLibrary },
  { name: "create", args: ["create", "ob79"], target: "POST /api/rigs/import", responses: { [agentLibrary]: agentLibraryBody } },
  { name: "grow default-agent", args: ["grow", "ob79", "worker"], target: agentLibrary, responses: { [rigNodes]: rigNodesBody } },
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

it.each(rows.flatMap((row) => [200, 201, 302, 403, 503].map((status) => ({ ...row, status }))))(
  "$name emits one guided refusal document for HTTP $status",
  async ({ args, target, responses, host, status }) => {
    const body = status === 200 || status === 201 ? { ok: true, ...GUIDED_REFUSAL } : GUIDED_REFUSAL;
    const daemon = await guidedRefusalDaemon({ responses: { ...responses, [target]: { status, body } } });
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
  },
  20_000,
);

const unguided2xxControls: Array<{ name: string; args: string[]; target: string; status: number; body: unknown; responses?: Record<string, Answer> }> = [
  { name: "remove unguided 200", args: ["remove", "ob79", "main.worker"], target: "DELETE /api/rigs/ob79/nodes/main.worker", status: 200, body: { ok: true, removed: "main.worker" } },
  { name: "restore status unguided 200", args: ["restore", "status", "1", "--rig", "ob79"], target: "GET /api/rigs/ob79/restore/status/1", status: 200, body: { ok: true, status: "running" } },
  { name: "mode show unguided 200", args: ["mode", "show"], target: "GET /api/rig-mode/bindings", status: 200, body: { bindings: [] } },
  { name: "spec show unguided 200", args: ["spec", "show", "ob79"], target: "GET /api/rigs/ob79/spec.json", status: 200, body: { name: "ob79", version: "0.2" } },
  { name: "shrink unguided 200", args: ["shrink", "ob79", "main"], target: "DELETE /api/rigs/ob79/pods/main", status: 200, body: { ok: true, status: "ok", removed: ["main.lead"] } },
  { name: "stream list unguided 200", args: ["stream", "list"], target: "GET /api/stream/list?limit=100", status: 200, body: [] },
  { name: "terminal views unguided 200", args: ["terminal", "views"], target: "GET /api/terminal/views", status: 200, body: { views: [] } },
  { name: "transcript local unguided 200", args: ["transcript", "main.worker@ob79"], target: "GET /api/transcripts/main.worker%40ob79/tail?lines=50", status: 200, body: { lines: ["hello"] } },
  { name: "unarchive unguided 200", args: ["unarchive", "ob79"], target: "POST /api/rigs/ob79/unarchive", status: 200, body: { ok: true } },
];

it.each(unguided2xxControls)(
  "$name keeps normal unguided 2xx JSON output unchanged",
  async ({ args, target, status, body, responses }) => {
    const daemon = await guidedRefusalDaemon({ responses: { ...responses, [target]: { status, body } } });
    try {
      const result = await daemon.run(args);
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
  expectEmptyStdout: boolean;
  expectStderrContains: string;
}> = [
  { name: "create default-agent human 403", args: ["create", "ob79"], target: agentLibrary, expectEmptyStdout: true, expectStderrContains: `what to do: ${GUIDED_REFUSAL.what_to_do}` },
  { name: "create import human 403", args: ["create", "ob79"], target: "POST /api/rigs/import", responses: { [agentLibrary]: agentLibraryBody }, expectEmptyStdout: true, expectStderrContains: `what to do: ${GUIDED_REFUSAL.what_to_do}` },
  { name: "grow default-agent human 403", args: ["grow", "ob79", "worker"], target: agentLibrary, responses: { [rigNodes]: rigNodesBody }, expectEmptyStdout: true, expectStderrContains: `what to do: ${GUIDED_REFUSAL.what_to_do}` },
  { name: "remove human 403", args: ["remove", "ob79", "main.worker"], target: "DELETE /api/rigs/ob79/nodes/main.worker", expectEmptyStdout: true, expectStderrContains: `what to do: ${GUIDED_REFUSAL.what_to_do}` },
  { name: "restore status human 403", args: ["restore", "status", "1", "--rig", "ob79"], target: "GET /api/rigs/ob79/restore/status/1", expectEmptyStdout: true, expectStderrContains: `what to do: ${GUIDED_REFUSAL.what_to_do}` },
  { name: "mode show human 403", args: ["mode", "show"], target: "GET /api/rig-mode/bindings", expectEmptyStdout: true, expectStderrContains: GUIDED_REFUSAL.error },
  { name: "spec show human 403", args: ["spec", "show", "ob79"], target: "GET /api/rigs/ob79/spec", expectEmptyStdout: true, expectStderrContains: `what to do: ${GUIDED_REFUSAL.what_to_do}` },
  { name: "spec show as-template human 403", args: ["spec", "show", "ob79", "--as-template"], target: "GET /api/rigs/ob79/spec", expectEmptyStdout: true, expectStderrContains: `what to do: ${GUIDED_REFUSAL.what_to_do}` },
  { name: "shrink human 403", args: ["shrink", "ob79", "main"], target: "DELETE /api/rigs/ob79/pods/main", expectEmptyStdout: true, expectStderrContains: `what to do: ${GUIDED_REFUSAL.what_to_do}` },
  { name: "stream watch human 403", args: ["stream", "watch"], target: "GET /api/stream/sse", expectEmptyStdout: true, expectStderrContains: "Watch failed (HTTP 403)" },
  { name: "stream list human 403", args: ["stream", "list"], target: "GET /api/stream/list?limit=100", expectEmptyStdout: true, expectStderrContains: `what to do: ${GUIDED_REFUSAL.what_to_do}` },
  { name: "terminal status human 403", args: ["terminal", "status"], target: "GET /api/terminal/status", expectEmptyStdout: true, expectStderrContains: `what to do: ${GUIDED_REFUSAL.what_to_do}` },
  { name: "terminal open human 403", args: ["terminal", "open", "ob79"], target: "POST /api/terminal/open", expectEmptyStdout: true, expectStderrContains: `what to do: ${GUIDED_REFUSAL.what_to_do}` },
  { name: "transcript local human 403", args: ["transcript", "main.worker@ob79"], target: "GET /api/transcripts/main.worker%40ob79/tail?lines=50", expectEmptyStdout: true, expectStderrContains: `what to do: ${GUIDED_REFUSAL.what_to_do}` },
  { name: "unarchive human 403", args: ["unarchive", "ob79"], target: "POST /api/rigs/ob79/unarchive", expectEmptyStdout: true, expectStderrContains: `what to do: ${GUIDED_REFUSAL.what_to_do}` },
];

it.each(humanInvarianceRows)(
  "$name keeps human-mode stdout/stderr unchanged (never emits ob79 JSON refusal doc)",
  async ({ args, target, responses, expectEmptyStdout, expectStderrContains }) => {
    const daemon = await guidedRefusalDaemon({ responses: { ...responses, [target]: { status: 403, body: GUIDED_REFUSAL } } });
    try {
      const result = await daemon.run(args, undefined, { json: false });
      expect(result.exit).not.toBe(0);
      if (expectEmptyStdout) {
        expect(result.stdout).toBe("");
      } else {
        // stream list / terminal status print pretty JSON without adding ok:false or stderr hint in human mode.
        expect(result.stdout).not.toContain('"ok":false');
        expect(result.stdout).not.toContain('"ok": false');
        expect(result.stderr).not.toContain("what to do:");
      }
      if (expectStderrContains) {
        expect(result.stderr).toContain(expectStderrContains);
      }
    } finally { await daemon.close(); }
  },
  20_000,
);
