import http from "node:http";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Command } from "commander";
import { describe, expect, it, vi } from "vitest";
import { DaemonClient } from "../src/client.js";
import { doctorCommand, type DoctorDeps } from "../src/commands/doctor.js";
import { asPlainRecord } from "../src/daemon-refusal.js";
import { followInstance, type FollowIo } from "../src/commands/workflow-follow.js";
import { GUIDED_REFUSAL, guidedRefusalDaemon } from "./helpers/guided-refusal-daemon.js";
import { stubConfigStore } from "./helpers/stub-config-store.js";

type Answer = { status: number; body: unknown; headers?: Record<string, string> };

interface Fixtures {
  workflowSpec: string;
  missionSpec: string;
  doctorSpec: string;
  agentSpec: string;
}

interface GroupKRow {
  name: string;
  args: (fixtures: Fixtures) => string[];
  target: string;
  configure?: (responses: Record<string, Answer>, status: number, body: Record<string, unknown>, headers?: Record<string, string>) => void;
  /** Routes that must NOT be called once `target` returns a guided refusal. */
  forbiddenAfter?: string[];
  /** Extra assertions on the parsed JSON refusal document. */
  assertDoc?: (doc: Record<string, unknown>, label: string) => void;
}

const GUIDED_STATUSES = [200, 201, 307, 403, 503] as const;

function seedFixtures(home: string): Fixtures {
  const workflowSpec = join(home, "demo.workflow.md");
  writeFileSync(workflowSpec, "# demo workflow\n", "utf8");
  const missionSpec = join(home, "mission.yaml");
  writeFileSync(missionSpec, "name: demo-mission\n", "utf8");
  const doctorSpec = join(home, "doctor-rig.yaml");
  writeFileSync(
    doctorSpec,
    'version: "0.2"\nname: ob79-rig\npods:\n  - id: dev\n    members:\n      - id: impl\n',
    "utf8",
  );
  const agentSpec = join(home, "demo-agent.yaml");
  writeFileSync(agentSpec, "name: demo-agent\nversion: 1.0.0\nruntime: claude-code\n", "utf8");
  return { workflowSpec, missionSpec, doctorSpec, agentSpec };
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  const rec = asPlainRecord(value);
  expect(rec, `${label} must be JSON object`).not.toBeNull();
  return rec ?? {};
}

function assertDoctorCheckFix(doc: Record<string, unknown>, checkName: string, label: string): void {
  expect(doc["healthy"], `${label}: healthy must be false`).toBe(false);
  const rawChecks = doc["checks"];
  expect(Array.isArray(rawChecks), `${label}: checks array preserved`).toBe(true);
  const checks: unknown[] = Array.isArray(rawChecks) ? rawChecks : [];
  const row: unknown = checks.find((entry: unknown) => asPlainRecord(entry)?.["name"] === checkName);
  expect(row, `${label}: check ${checkName} preserved`).toBeDefined();
  const fix = asPlainRecord(row)?.["fix"];
  expect(typeof fix === "string" ? fix : "", `${label}: check ${checkName} carries what_to_do`).toContain(GUIDED_REFUSAL.what_to_do);
}

const GROUP_K_ROWS: GroupKRow[] = [
  // --- workflow.ts ---
  {
    name: "workflow validate",
    args: (f) => ["workflow", "validate", f.workflowSpec],
    target: "POST /api/workflow/validate",
  },
  {
    name: "workflow compile",
    args: (f) => ["workflow", "compile", f.missionSpec],
    target: "POST /api/workflow/compile",
  },
  {
    name: "workflow revise (inspect)",
    args: () => ["workflow", "revise", "WF1"],
    target: "GET /api/workflow/WF1/revision",
  },
  {
    name: "workflow revise --apply",
    args: () => [
      "workflow", "revise", "WF1",
      "--apply",
      "--expected-version", "1",
      "--expected-digest", "deadbeef",
      "--operation-key", "op-1",
      "--actor-session", "impl@ob79",
      "--reason", "sync",
    ],
    target: "POST /api/workflow/WF1/revision",
  },
  {
    name: "workflow operation",
    args: () => ["workflow", "operation", "op-1"],
    target: "GET /api/workflow/operations/op-1",
  },
  {
    name: "workflow instantiate-lifecycle",
    args: (f) => [
      "workflow", "instantiate-lifecycle", f.missionSpec,
      "--operation-key", "op-1",
      "--root-objective", "ship it",
      "--created-by", "cos@ob79",
    ],
    target: "POST /api/workflow/instantiate-lifecycle",
  },
  {
    name: "workflow instantiate",
    args: (f) => [
      "workflow", "instantiate", f.workflowSpec,
      "--root-objective", "ship it",
      "--created-by", "cos@ob79",
    ],
    target: "POST /api/workflow/instantiate",
  },
  {
    name: "workflow project --wait-for-proof stops before project POST",
    args: () => [
      "workflow", "project",
      "--instance", "WF1",
      "--current-packet", "Q1",
      "--exit", "waiting",
      "--actor-session", "impl@ob79",
      "--wait-for-proof", "slice-1",
    ],
    target: "GET /api/proof?scope=slice-1",
    forbiddenAfter: ["POST /api/workflow/project"],
    configure: (responses, status, body) => {
      responses["GET /api/proof?scope=slice-1"] = { status, body };
      responses["POST /api/workflow/project"] = { status: 200, body: { ok: true } };
    },
  },
  {
    name: "workflow project",
    args: () => [
      "workflow", "project",
      "--instance", "WF1",
      "--current-packet", "Q1",
      "--exit", "handoff",
      "--actor-session", "impl@ob79",
    ],
    target: "POST /api/workflow/project",
  },
  {
    name: "workflow list",
    args: () => ["workflow", "list"],
    target: "GET /api/workflow/list",
  },
  {
    name: "workflow specs",
    args: () => ["workflow", "specs"],
    target: "GET /api/workflow/specs",
  },
  {
    name: "workflow guidance",
    args: () => ["workflow", "guidance", "WF1"],
    target: "GET /api/workflow/WF1/guidance?",
  },
  {
    name: "workflow show",
    args: () => ["workflow", "show", "WF1"],
    target: "GET /api/workflow/WF1",
  },
  {
    name: "workflow trace",
    args: () => ["workflow", "trace", "WF1"],
    target: "GET /api/workflow/WF1/trace",
  },
  {
    name: "workflow continue",
    args: () => ["workflow", "continue", "WF1"],
    target: "POST /api/workflow/WF1/continue",
  },
  {
    name: "workflow run instantiate refusal stops before SSE/trace",
    args: (f) => [
      "workflow", "run", f.workflowSpec,
      "--root-objective", "ship it",
      "--created-by", "cos@ob79",
    ],
    target: "POST /api/workflow/instantiate",
    forbiddenAfter: ["GET /api/workflow/sse", "GET /api/workflow/WF1/trace"],
    configure: (responses, status, body) => {
      responses["POST /api/workflow/instantiate"] = {
        status,
        body: status < 300 ? { ...body, instance: { instanceId: "WF1" } } : body,
      };
      responses["GET /api/workflow/sse"] = { status: 502, body: { error: "down" } };
      responses["GET /api/workflow/WF1/trace"] = {
        status: 200,
        body: { instance: { instanceId: "WF1", status: "completed" }, trail: [] },
      };
    },
  },
  {
    name: "workflow run SSE open refusal stops before trace",
    args: (f) => [
      "workflow", "run", f.workflowSpec,
      "--root-objective", "ship it",
      "--created-by", "cos@ob79",
    ],
    target: "GET /api/workflow/sse",
    forbiddenAfter: ["GET /api/workflow/WF1/trace"],
    configure: (responses, status, body) => {
      responses["POST /api/workflow/instantiate"] = { status: 201, body: { instance: { instanceId: "WF1" } } };
      responses["GET /api/workflow/sse"] = { status, body };
      responses["GET /api/workflow/WF1/trace"] = {
        status: 200,
        body: { instance: { instanceId: "WF1", status: "completed" }, trail: [] },
      };
    },
  },
  {
    name: "workflow watch SSE open refusal stops before trace",
    args: () => ["workflow", "watch", "WF1"],
    target: "GET /api/workflow/sse",
    forbiddenAfter: ["GET /api/workflow/WF1/trace"],
    configure: (responses, status, body) => {
      responses["GET /api/workflow/sse"] = { status, body };
      responses["GET /api/workflow/WF1/trace"] = {
        status: 200,
        body: { instance: { instanceId: "WF1", status: "completed" }, trail: [] },
      };
    },
  },
  {
    name: "workflow watch snapshot trace refusal (when SSE unavailable)",
    args: () => ["workflow", "watch", "WF1"],
    target: "GET /api/workflow/WF1/trace",
    configure: (responses, status, body) => {
      responses["GET /api/workflow/sse"] = { status: 502, body: { error: "stream_unavailable" } };
      responses["GET /api/workflow/WF1/trace"] = {
        status,
        body: status < 300 ? { ...body, instance: { instanceId: "WF1", status: "completed" }, trail: [] } : body,
      };
    },
  },
  {
    name: "workflow route",
    args: () => [
      "workflow", "route", "WF1",
      "--to", "impl2@ob79",
      "--actor-session", "cos@ob79",
    ],
    target: "POST /api/workflow/WF1/route",
  },
  {
    name: "workflow resume",
    args: () => [
      "workflow", "resume", "WF1",
      "--actor-session", "cos@ob79",
    ],
    target: "POST /api/workflow/WF1/resume",
  },
  {
    name: "workflow abort",
    args: () => [
      "workflow", "abort", "WF1",
      "--reason", "stop",
      "--actor-session", "cos@ob79",
    ],
    target: "POST /api/workflow/WF1/abort",
  },
  {
    name: "workflow status",
    args: () => ["workflow", "status"],
    target: "GET /api/workflow/list",
  },

  // --- doctor.ts + host-readiness.ts ---
  {
    name: "doctor /healthz refusal",
    args: () => ["doctor", "--no-seat-shell"],
    target: "GET /healthz",
    configure: (responses, status, body, headers) => {
      responses["GET /healthz"] = { status, body, ...(headers ? { headers } : {}) };
      responses["POST /api/doctor/host"] = { status: 200, body: { rows: [{ name: "seat_shell", status: "skipped", message: "skipped" }] } };
    },
    assertDoc: (doc, label) => { assertDoctorCheckFix(doc, "port", label); },
  },
  {
    name: "doctor host check refusal",
    args: () => ["doctor", "--no-seat-shell"],
    target: "POST /api/doctor/host",
    configure: (responses, status, body, headers) => {
      responses["GET /healthz"] = { status: 200, body: { ok: true } };
      responses["POST /api/doctor/host"] = {
        status,
        body: status < 300 ? { ...body, rows: [{ name: "seat_shell", status: "pass", message: "ok" }] } : body,
        ...(headers ? { headers } : {}),
      };
    },
    assertDoc: (doc, label) => { assertDoctorCheckFix(doc, "host_daemon_checks", label); },
  },
  {
    name: "doctor --spec /api/rigs refusal stops before /nodes",
    args: (f) => ["doctor", "--no-seat-shell", "--spec", f.doctorSpec],
    target: "GET /api/rigs",
    forbiddenAfter: ["GET /api/rigs/rig-1/nodes"],
    configure: (responses, status, body, headers) => {
      responses["GET /healthz"] = { status: 200, body: { ok: true } };
      responses["POST /api/doctor/host"] = { status: 200, body: { rows: [{ name: "seat_shell", status: "skipped", message: "skipped" }] } };
      responses["GET /api/rigs"] = { status, body, ...(headers ? { headers } : {}) };
      responses["GET /api/rigs/rig-1/nodes"] = { status: 200, body: [{ logicalId: "dev.impl" }] };
    },
    assertDoc: (doc, label) => { assertDoctorCheckFix(doc, "spec_live_conformance", label); },
  },
  {
    name: "doctor --spec /api/rigs/:id/nodes refusal",
    args: (f) => ["doctor", "--no-seat-shell", "--spec", f.doctorSpec],
    target: "GET /api/rigs/rig-1/nodes",
    configure: (responses, status, body, headers) => {
      responses["GET /healthz"] = { status: 200, body: { ok: true } };
      responses["POST /api/doctor/host"] = { status: 200, body: { rows: [{ name: "seat_shell", status: "skipped", message: "skipped" }] } };
      responses["GET /api/rigs"] = { status: 200, body: [{ id: "rig-1", name: "ob79-rig" }] };
      responses["GET /api/rigs/rig-1/nodes"] = { status, body, ...(headers ? { headers } : {}) };
    },
    assertDoc: (doc, label) => { assertDoctorCheckFix(doc, "spec_live_conformance", label); },
  },

  // --- agent.ts ---
  {
    name: "agent validate",
    args: (f) => ["agent", "validate", f.agentSpec],
    target: "POST /api/agents/validate",
    configure: (responses, status, body, headers) => {
      responses["POST /api/agents/validate"] = {
        status,
        body: status < 300 ? { ...body, valid: true, errors: [] } : body,
        ...(headers ? { headers } : {}),
      };
    },
  },
];

describe("ob79.2 Wave K (Deferred Slice D Part 2 — final slice): workflow, workflow-follow, doctor, agent", () => {
  it("emits one JSON refusal document across 200/201/307/403/503 for every Wave K daemon call site", { timeout: 180_000 }, async () => {
    const responses: Record<string, Answer> = {};
    const daemon = await guidedRefusalDaemon({ responses });
    const fixtures = seedFixtures(daemon.home);
    try {
      for (const row of GROUP_K_ROWS) {
        for (const status of GUIDED_STATUSES) {
          for (const key of Object.keys(responses)) delete responses[key];
          daemon.requests.length = 0;
          const redirectHeaders = status === 307 ? { location: `${daemon.url}/redirected-ok` } : undefined;
          responses["GET /redirected-ok"] = { status: 200, body: { ok: true } };
          responses["POST /redirected-ok"] = { status: 200, body: { ok: true } };
          if (row.configure) {
            row.configure(responses, status, GUIDED_REFUSAL, redirectHeaders);
          } else {
            responses[row.target] = { status, body: GUIDED_REFUSAL, ...(redirectHeaders ? { headers: redirectHeaders } : {}) };
          }
          const label = `${row.name} [HTTP ${status}]`;
          const r = await daemon.run(row.args(fixtures));
          expect(daemon.requests, `${label} must reach ${row.target}`).toContain(row.target);
          expect(daemon.requests, `${label} must never follow guided redirect`).not.toContain("GET /redirected-ok");
          expect(daemon.requests, `${label} must never follow guided redirect`).not.toContain("POST /redirected-ok");
          for (const forbidden of row.forbiddenAfter ?? []) {
            expect(daemon.requests, `${label} must not call ${forbidden}`).not.toContain(forbidden);
          }
          expect(r.exit, `${label} exit code`).toBe(1);
          const parsed: unknown = JSON.parse(r.stdout);
          const doc = asRecord(parsed, label);
          expect(doc, `${label} refusal fields`).toMatchObject({
            ok: false,
            error: GUIDED_REFUSAL.error,
            what_to_do: GUIDED_REFUSAL.what_to_do,
          });
          expect(r.stderr, `${label} stderr hint`).toContain(`what to do: ${GUIDED_REFUSAL.what_to_do}`);
          row.assertDoc?.(doc, label);
        }
      }
    } finally {
      await daemon.close();
    }
  });

  it("handles human-mode guided refusals and unguided happy-path positive controls", { timeout: 90_000 }, async () => {
    const responses: Record<string, Answer> = {};
    const daemon = await guidedRefusalDaemon({ responses });
    const fixtures = seedFixtures(daemon.home);
    try {
      const workflowHumanChecks: Array<{ name: string; args: string[]; target: string; status: number; prereqs?: Record<string, Answer>; forbiddenAfter?: string[] }> = [
        { name: "agent validate human 200", args: ["agent", "validate", fixtures.agentSpec], target: "POST /api/agents/validate", status: 200 },
        { name: "agent validate human 403", args: ["agent", "validate", fixtures.agentSpec], target: "POST /api/agents/validate", status: 403 },
        { name: "workflow list human 200", args: ["workflow", "list"], target: "GET /api/workflow/list", status: 200 },
        { name: "workflow revise human 200", args: ["workflow", "revise", "WF1"], target: "GET /api/workflow/WF1/revision", status: 200 },
        { name: "workflow status human 403", args: ["workflow", "status"], target: "GET /api/workflow/list", status: 403 },
        {
          name: "workflow watch SSE human 403 stops before trace",
          args: ["workflow", "watch", "WF1"],
          target: "GET /api/workflow/sse",
          status: 403,
          prereqs: { "GET /api/workflow/WF1/trace": { status: 200, body: { instance: { instanceId: "WF1", status: "completed" }, trail: [] } } },
          forbiddenAfter: ["GET /api/workflow/WF1/trace"],
        },
        {
          name: "workflow project wait-for-proof human 200 stops before project",
          args: ["workflow", "project", "--instance", "WF1", "--current-packet", "Q1", "--exit", "waiting", "--actor-session", "impl@ob79", "--wait-for-proof", "slice-1"],
          target: "GET /api/proof?scope=slice-1",
          status: 200,
          prereqs: { "POST /api/workflow/project": { status: 200, body: { ok: true } } },
          forbiddenAfter: ["POST /api/workflow/project"],
        },
      ];
      for (const check of workflowHumanChecks) {
        for (const key of Object.keys(responses)) delete responses[key];
        daemon.requests.length = 0;
        if (check.prereqs) Object.assign(responses, check.prereqs);
        responses[check.target] = { status: check.status, body: GUIDED_REFUSAL };
        const r = await daemon.run(check.args, undefined, { json: false });
        for (const forbidden of check.forbiddenAfter ?? []) {
          expect(daemon.requests, `${check.name} must not call ${forbidden}`).not.toContain(forbidden);
        }
        expect(r.exit, check.name).toBe(1);
        expect(r.stdout.trim(), check.name).toBe("");
        expect(r.stderr, check.name).toContain(`what to do: ${GUIDED_REFUSAL.what_to_do}`);
      }

      // doctor human mode preserves check table on stdout AND emits what to do: hint on stderr + exit 1
      for (const key of Object.keys(responses)) delete responses[key];
      daemon.requests.length = 0;
      responses["GET /healthz"] = { status: 200, body: { ok: true } };
      responses["POST /api/doctor/host"] = { status: 200, body: GUIDED_REFUSAL };
      const docHuman = await daemon.run(["doctor", "--no-seat-shell"], undefined, { json: false });
      expect(docHuman.exit, "doctor human guided 200").toBe(1);
      expect(docHuman.stdout, "doctor human stdout keeps check table").toContain(GUIDED_REFUSAL.what_to_do);
      expect(docHuman.stderr, "doctor human stderr hint").toContain(`what to do: ${GUIDED_REFUSAL.what_to_do}`);

      // Unguided happy-path positive controls
      for (const key of Object.keys(responses)) delete responses[key];
      daemon.requests.length = 0;
      responses["GET /api/workflow/list"] = { status: 200, body: { instances: [] } };
      const wfOk = await daemon.run(["workflow", "list"]);
      expect(wfOk.exit).toBe(0);
      expect(JSON.parse(wfOk.stdout)).toEqual({ instances: [] });

      for (const key of Object.keys(responses)) delete responses[key];
      daemon.requests.length = 0;
      responses["GET /api/workflow/list"] = { status: 200, body: { instances: [] } };
      const wfStatusOk = await daemon.run(["workflow", "status"]);
      expect(wfStatusOk.exit).toBe(0);
      expect(asRecord(JSON.parse(wfStatusOk.stdout), "workflow status ok")).toMatchObject({
        counts: { total: 0 },
        attention: [],
      });

      for (const key of Object.keys(responses)) delete responses[key];
      daemon.requests.length = 0;
      responses["GET /healthz"] = { status: 200, body: { ok: true } };
      responses["POST /api/doctor/host"] = {
        status: 200,
        body: { rows: [{ name: "seat_shell", status: "skipped", message: "skipped" }] },
      };
      const docOk = await daemon.run(["doctor", "--no-seat-shell"]);
      const docOkJson = asRecord(JSON.parse(docOk.stdout), "doctor unguided ok");
      expect(docOkJson["ok"]).not.toBe(false);
      expect(docOk.stderr).not.toContain("what to do:");

      for (const key of Object.keys(responses)) delete responses[key];
      daemon.requests.length = 0;
      responses["POST /api/agents/validate"] = { status: 200, body: { valid: true, errors: [] } };
      const agentOk = await daemon.run(["agent", "validate", fixtures.agentSpec]);
      expect(agentOk.exit).toBe(0);
      expect(JSON.parse(agentOk.stdout)).toEqual({ valid: true, errors: [] });
    } finally {
      await daemon.close();
    }
  });

  it("doctor configuredPortCheck refuses guided /healthz (incl. 307 with Location) without following redirect", async () => {
    let activeStatus = 200;
    const seen: string[] = [];
    const server = http.createServer((req, res) => {
      seen.push(`${req.method ?? "GET"} ${req.url ?? "/"}`);
      if (req.url === "/redirected-health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (activeStatus === 307) headers["location"] = `http://127.0.0.1:${port}/redirected-health`;
      res.writeHead(activeStatus, headers);
      res.end(JSON.stringify(GUIDED_REFUSAL));
    });
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    const origEnv = process.env["OPENRIG_URL"];
    delete process.env["OPENRIG_URL"];
    const origExit = process.exitCode;
    try {
      for (const status of GUIDED_STATUSES) {
        activeStatus = status;
        seen.length = 0;
        const out: string[] = [];
        const err: string[] = [];
        const logSpy = vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => { out.push(a.map(String).join(" ")); });
        const errSpy = vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => { err.push(a.map(String).join(" ")); });
        process.exitCode = undefined;
        try {
          const deps: DoctorDeps = {
            readSeatProcesses: () => [],
            exists: () => true,
            baseDir: "/install/cli/dist",
            readFile: () => null,
            exec: (cmd: string) => (cmd === "hc --version" ? "hc 0.1.16\n" : ""),
            checkPort: () => Promise.resolve(false),
            recordedDaemonUrl: () => undefined,
            configStore: Object.assign(
              stubConfigStore({
                daemon: { port, host: "127.0.0.1" },
                db: { path: "/tmp/openrig/openrig.sqlite" },
                transcripts: { enabled: true, path: "/tmp/openrig/transcripts", lines: 1000, pollIntervalSeconds: 2 },
              }),
              { resolveWithSource: () => ({ value: port, source: "file" as const, defaultValue: 7433 }) },
            ),
            platform: "linux",
            mkdirp: () => {},
            checkWritable: () => {},
            readHcHello: () => Promise.resolve({ kind: "no_core", detail: "fixture: no core" }),
            localHostFacts: {
              platform: "linux",
              uid: 1000,
              readFile: () => null,
              readdir: () => null,
              readlink: () => null,
              stat: () => null,
              gitTemplateHasExclude: () => true,
              registeredHosts: () => null,
            },
            fetchHostRows: () => Promise.resolve({ status: 200, rows: [{ name: "seat_shell", status: "skipped", message: "skipped" }] }),
          };
          const program = new Command();
          program.exitOverride();
          program.addCommand(doctorCommand(deps));
          await program.parseAsync(["node", "rig", "doctor", "--no-seat-shell", "--json"]);
          const label = `configuredPortCheck [HTTP ${status}]`;
          expect(seen, `${label} must probe /healthz`).toContain("GET /healthz");
          expect(seen, `${label} must never follow guided 307 Location`).not.toContain("GET /redirected-health");
          expect(process.exitCode, `${label} exitCode`).toBe(1);
          const doc = asRecord(JSON.parse(out.join("\n")), label);
          expect(doc, `${label} refusal doc`).toMatchObject({
            ok: false,
            error: GUIDED_REFUSAL.error,
            what_to_do: GUIDED_REFUSAL.what_to_do,
          });
          assertDoctorCheckFix(doc, "port", label);
          expect(err.join("\n"), `${label} stderr hint`).toContain(`what to do: ${GUIDED_REFUSAL.what_to_do}`);
        } finally {
          logSpy.mockRestore();
          errSpy.mockRestore();
        }
      }
    } finally {
      process.exitCode = origExit;
      if (origEnv === undefined) delete process.env["OPENRIG_URL"];
      else process.env["OPENRIG_URL"] = origEnv;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("followInstance stops cleanly on guided refusals during SSE reconnect and poll fallback", async () => {
    const droppedStream = () => new ReadableStream<Uint8Array>({ start(controller) { controller.close(); } });
    const activeSnapshot = {
      status: 200,
      data: {
        instance: { instanceId: "WF1", workflowName: "demo", status: "active", currentStepId: "build", currentFrontier: ["Q1"] },
        trail: [],
      },
    };

    // 1. SSE reconnect guided refusal stops immediately without degrading to poll
    for (const status of GUIDED_STATUSES) {
      let traceCalls = 0;
      let streamCalls = 0;
      const outLines: string[] = [];
      const errLines: string[] = [];
      const client = new DaemonClient("http://127.0.0.1:7433");
      vi.spyOn(client, "get").mockImplementation(() => {
        traceCalls += 1;
        if (traceCalls > 2) throw new Error("unexpected poll loop after reconnect refusal");
        return Promise.resolve(activeSnapshot);
      });
      const stderrSpy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
        errLines.push(args.map(String).join(" "));
      });
      const io: FollowIo = {
        out: (line) => outLines.push(line),
        err: (line) => errLines.push(line),
        sleep: () => Promise.resolve(),
        fetchImpl: () => {
          streamCalls += 1;
          if (streamCalls === 1) {
            return Promise.resolve(new Response(droppedStream(), { status: 200, headers: { "content-type": "text/event-stream" } }));
          }
          return Promise.resolve(new Response(JSON.stringify(GUIDED_REFUSAL), { status, headers: { "content-type": "application/json" } }));
        },
      };
      const origExit = process.exitCode;
      try {
        const exitCode = await followInstance(client, "WF1", { json: true, io, maxReconnects: 2, pollIntervalMs: 1 });
        expect(exitCode, `reconnect HTTP ${status}`).toBe(1);
        expect(streamCalls, `reconnect HTTP ${status} must stop retrying after guided refusal`).toBe(2);
        expect(traceCalls, `reconnect HTTP ${status} must not poll /trace after guided refusal`).toBe(1);
        const lastDoc = asRecord(JSON.parse(outLines.at(-1) ?? "{}"), `reconnect HTTP ${status}`);
        expect(lastDoc).toMatchObject({ ok: false, error: GUIDED_REFUSAL.error, what_to_do: GUIDED_REFUSAL.what_to_do });
        expect(errLines.join("\n")).toContain(`what to do: ${GUIDED_REFUSAL.what_to_do}`);
      } finally {
        process.exitCode = origExit;
        stderrSpy.mockRestore();
      }
    }

    // 2. Poll fallback guided refusal emits refusal document and exits 1
    for (const status of GUIDED_STATUSES) {
      let traceCalls = 0;
      const outLines: string[] = [];
      const errLines: string[] = [];
      const client = new DaemonClient("http://127.0.0.1:7433");
      vi.spyOn(client, "get").mockImplementation(() => {
        traceCalls += 1;
        if (traceCalls === 1) return Promise.resolve(activeSnapshot);
        return Promise.resolve({
          status,
          data: status < 300 ? { ...GUIDED_REFUSAL, instance: { instanceId: "WF1", status: "completed" }, trail: [] } : GUIDED_REFUSAL,
        });
      });
      const stderrSpy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
        errLines.push(args.map(String).join(" "));
      });
      const io: FollowIo = {
        out: (line) => outLines.push(line),
        err: (line) => errLines.push(line),
        sleep: () => Promise.resolve(),
        fetchImpl: () => Promise.resolve(new Response(droppedStream(), { status: 200, headers: { "content-type": "text/event-stream" } })),
      };
      const origExit = process.exitCode;
      try {
        const exitCode = await followInstance(client, "WF1", { json: true, io, maxReconnects: 0, pollIntervalMs: 1 });
        expect(exitCode, `poll HTTP ${status}`).toBe(1);
        const lastDoc = asRecord(JSON.parse(outLines.at(-1) ?? "{}"), `poll HTTP ${status}`);
        expect(lastDoc).toMatchObject({ ok: false, error: GUIDED_REFUSAL.error, what_to_do: GUIDED_REFUSAL.what_to_do });
        expect(errLines.join("\n")).toContain(`what to do: ${GUIDED_REFUSAL.what_to_do}`);
      } finally {
        process.exitCode = origExit;
        stderrSpy.mockRestore();
      }
    }
  });
});
