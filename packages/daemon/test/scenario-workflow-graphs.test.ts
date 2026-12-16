// workspaces-q0ygw.3.6 (EDG P3f Part 1): unit & contract tests for additive 51-02 scenario runner
// workflow/queue_handoff/queue_update action verbs and workflow/graphs expect surfaces.
import { createServer, type Server } from "node:http";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import {
  ACTION_VERBS,
  EXPECT_SURFACES,
  RESERVED_SURFACES,
  validateScenario,
} from "./helpers/scenario-schema.js";
import { readSurface } from "./helpers/scenario-surfaces.js";
import { runValidatedScenario } from "./helpers/scenario-runner.js";
import { buildRealDeps } from "./helpers/scenario-real-deps.js";
import type { ScenarioDaemon } from "./helpers/scenario-daemon.js";
import { must } from "./helpers/must.js";

const servers: Server[] = [];

afterEach(async () => {
  for (const s of servers.splice(0)) {
    await new Promise<void>((resolve) => s.close(() => { resolve(); }));
  }
});

async function startStubHttp(handler: (url: string) => { status: number; body: unknown }): Promise<string> {
  const srv = createServer((req, res) => {
    const out = handler(req.url ?? "/");
    res.statusCode = out.status;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(out.body));
  });
  servers.push(srv);
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => { resolve(); }));
  const addr = srv.address();
  if (!addr || typeof addr === "string") throw new Error("expected tcp address");
  return `http://127.0.0.1:${String(addr.port)}`;
}

describe("EDG P3f Part 1 — 51-02 scenario runner workflow & graphs extension (workspaces-q0ygw.3.6)", () => {
  it("registers workflow, queue_handoff, queue_update verbs and workflow, graphs surfaces additively without touching RESERVED_SURFACES", () => {
    expect(ACTION_VERBS).toContain("workflow");
    expect(ACTION_VERBS).toContain("queue_handoff");
    expect(ACTION_VERBS).toContain("queue_update");
    expect(EXPECT_SURFACES).toContain("workflow");
    expect(EXPECT_SURFACES).toContain("graphs");
    expect(RESERVED_SURFACES).toEqual(["proof"]);
  });

  it("validates well-formed workflow, queue_handoff, queue_update, and workflow/graphs expect steps", () => {
    const res = validateScenario({
      scenario: "edg-part1-valid",
      topology: "edg-layer2-stub.yaml",
      steps: [
        { up: {} },
        {
          workflow: {
            op: "instantiate",
            spec: "scripts/bounce.yaml",
            root_objective: "run bounce",
            created_by: "cos@openrig",
            rig: "openrig",
            as: "wf1",
          },
        },
        {
          workflow: {
            op: "project",
            instance: "$wf1.instanceId",
            current_packet: "$wf1.packetId",
            exit: "handoff",
            actor_session: "impl@openrig",
            result_note: "ready for gate",
          },
        },
        {
          expect: {
            surface: "workflow",
            view: "show",
            instance: "$wf1.instanceId",
            within: "10s",
            match: { status: "active" },
          },
        },
        {
          expect: {
            surface: "graphs",
            view: "summary",
            within: "10s",
            match: { certificates: 1 },
          },
        },
        {
          queue_handoff: {
            qitem: "qitem-root",
            from: "cos@openrig",
            to: "impl@openrig",
            on_receipt: "scripts/cont.yaml",
            body: "implement",
            as: "h1",
          },
        },
        {
          queue_update: {
            qitem: "$h1.qitemId",
            actor: "impl@openrig",
            state: "done",
            closure_reason: "no-follow-on",
          },
        },
        {
          expect: {
            surface: "graphs",
            view: "inspect",
            graph_id: "$h1.graphId",
            within: "10s",
            match: { graph: { status: "completed" } },
          },
        },
        { down: {} },
      ],
    });
    expect(res.ok).toBe(true);
  });

  it("rejects malformed workflow, queue_handoff, queue_update, and expect query shapes with distinct ValidationErrorCodes", () => {
    const bad = validateScenario({
      scenario: "edg-part1-invalid",
      topology: "solo-stub.yaml",
      steps: [
        { workflow: { op: "bogus" } },
        { workflow: { op: "instantiate", spec: "" } },
        { workflow: { op: "project", instance: "wf-1", exit: "not-a-valid-exit" } },
        { queue_handoff: { qitem: "", from: "cos@rig" } },
        { queue_update: { qitem: "q-1", actor: "", state: "done" } },
        { expect: { surface: "workflow", view: "show", match: {} } },
        { expect: { surface: "graphs", view: "inspect", match: {} } },
        { expect: { surface: "graphs", view: "unknown_view", match: {} } },
        { queue_handoff: { qitem: "q-1", from: "cos@rig", to: "impl@rig", host: "" } },
      ],
    });
    expect(bad.ok).toBe(false);
    if (bad.ok) return;
    const codes = bad.errors.map((e) => e.code);
    const paths = bad.errors.map((e) => e.path);
    expect(codes).toContain("WORKFLOW_ACTION_INVALID");
    expect(codes).toContain("QUEUE_HANDOFF_INVALID");
    expect(codes).toContain("QUEUE_UPDATE_INVALID");
    expect(codes).toContain("EXPECT_QUERY_INVALID");
    expect(paths).toContain("steps[0].workflow.op");
    expect(paths).toContain("steps[3].queue_handoff.qitem");
    expect(paths).toContain("steps[4].queue_update.actor");
    expect(paths).toContain("steps[5].expect.instance");
    expect(paths).toContain("steps[6].expect.graph_id");
    expect(paths).toContain("steps[7].expect.view");
    expect(paths).toContain("steps[8].queue_handoff.host");
  });

  it("reads graphs surface from daemon HTTP /api/graphs/summary and /api/graphs/:id (with honest 404 retry shape)", async () => {
    const baseUrl = await startStubHttp((url) => {
      if (url === "/api/graphs/summary") {
        return {
          status: 200,
          body: { graphs: 2, executions: 2, certificates: 2, fallbackGraphs: 0, bypassesByBoundary: { daemon_workflow_step: 2 } },
        };
      }
      if (url === "/api/graphs/wf-abc123") {
        return {
          status: 200,
          body: { graph: { graphId: "wf-abc123", status: "completed" }, executions: [], certificates: [{ bypassedBoundary: "daemon_workflow_step" }] },
        };
      }
      return { status: 404, body: { code: "graph_not_found", error: "not found" } };
    });

    const ctx = { rigBin: "/nonexistent/rig", readEnv: {}, baseUrl };
    const summary = await readSurface("graphs", ctx, { view: "summary" });
    expect(summary).toMatchObject({ graphs: 2, certificates: 2, bypassesByBoundary: { daemon_workflow_step: 2 } });

    const inspected = await readSurface("graphs", ctx, { view: "inspect", graphId: "wf-abc123" });
    expect(inspected).toMatchObject({ graph: { graphId: "wf-abc123", status: "completed" } });

    const missing = await readSurface("graphs", ctx, { view: "inspect", graphId: "wf-missing" });
    expect(missing).toMatchObject({ status: 404, code: "graph_not_found" });
  });

  it("captures workflow and queue_handoff IDs into aliases and resolves them across actions and expect queries", async () => {
    const calls: { args: string[]; session?: string | undefined }[] = [];
    const baseUrl = await startStubHttp((url) => {
      if (url === "/api/graphs/edg-cont-99") {
        return { status: 200, body: { graph: { graphId: "edg-cont-99", status: "completed" }, executions: [], certificates: [] } };
      }
      return { status: 200, body: { graphs: 1, executions: 1, certificates: 1, fallbackGraphs: 0, bypassesByBoundary: { seat_wakeup: 1 } } };
    });

    const fakeDaemon: ScenarioDaemon = {
      baseUrl,
      readEnv: {},
      port: 0,
      sigterm: () => Promise.resolve(),
      restart: () => Promise.resolve(),
      stop: () => Promise.resolve(),
    };

    const deps = buildRealDeps({
      daemon: fakeDaemon,
      rigBin: "/fake/rig",
      topologyPath: "/fake/topo.yaml",
      assetDir: "/tmp/scenarios",
      runRig: (args, env) => {
        calls.push({ args, session: env["OPENRIG_SESSION_NAME"] });
        if (args[0] === "workflow" && args[1] === "instantiate") {
          return Promise.resolve({ code: 0, stdout: JSON.stringify({ instance: { instanceId: "wf-inst-42" }, entryQitemId: "qitem-entry-1" }), stderr: "" });
        }
        if (args[0] === "workflow" && args[1] === "project") {
          return Promise.resolve({ code: 0, stdout: JSON.stringify({ nextQitemId: "qitem-next-2", instance: { instanceId: "wf-inst-42", status: "active" } }), stderr: "" });
        }
        if (args[0] === "queue" && args[1] === "handoff") {
          return Promise.resolve({ code: 0, stdout: JSON.stringify({ created: { qitemId: "qitem-child-7" }, continuation: { graphId: "edg-cont-99" } }), stderr: "" });
        }
        if (args[0] === "queue" && args[1] === "update") {
          return Promise.resolve({ code: 0, stdout: JSON.stringify({ ok: true }), stderr: "" });
        }
        return Promise.resolve({ code: 0, stdout: "{}", stderr: "" });
      },
    });

    const validated = validateScenario({
      scenario: "capture-roundtrip",
      topology: "solo-stub.yaml",
      steps: [
        {
          workflow: {
            op: "instantiate",
            spec: "scripts/bounce.yaml",
            root_objective: "obj",
            created_by: "cos@openrig",
            rig: "openrig",
            as: "w1",
          },
        },
        {
          workflow: {
            op: "project",
            instance: "$w1.instanceId",
            current_packet: "$w1.packetId",
            exit: "handoff",
            actor_session: "impl@openrig",
          },
        },
        {
          queue_handoff: {
            qitem: "$last_packet",
            from: "cos@openrig",
            to: "impl@openrig",
            host: "far-host",
            on_receipt: "scripts/cont.yaml",
            as: "h1",
          },
        },
        {
          queue_update: {
            qitem: "$h1.qitemId",
            actor: "impl@openrig",
            state: "done",
            closure_reason: "no-follow-on",
          },
        },
        {
          expect: {
            surface: "graphs",
            view: "inspect",
            graph_id: "$h1.graphId",
            within: "2s",
            match: { graph: { graphId: "edg-cont-99", status: "completed" } },
          },
        },
      ],
    });
    expect(validated.ok).toBe(true);
    if (!validated.ok) return;

    const result = await runValidatedScenario(validated.scenario, deps);
    expect(result.verdict).toBe("PASS");
    expect(must(calls[0]).args).toEqual([
      "workflow", "instantiate", "/tmp/scenarios/scripts/bounce.yaml",
      "--root-objective", "obj", "--created-by", "cos@openrig", "--rig", "openrig", "--json",
    ]);
    expect(must(calls[0]).session).toBe("cos@openrig");
    expect(must(calls[1]).args).toEqual([
      "workflow", "project", "--instance", "wf-inst-42", "--current-packet", "qitem-entry-1",
      "--exit", "handoff", "--actor-session", "impl@openrig", "--json",
    ]);
    expect(must(calls[1]).session).toBe("impl@openrig");
    expect(must(calls[2]).args).toEqual([
      "queue", "handoff", "qitem-next-2", "--to", "impl@openrig",
      "--host", "far-host", "--on-receipt", "/tmp/scenarios/scripts/cont.yaml", "--json",
    ]);
    expect(must(calls[2]).session).toBe("cos@openrig");
    expect(must(calls[3]).args).toEqual([
      "queue", "update", "qitem-child-7", "--state", "done", "--closure-reason", "no-follow-on", "--json",
    ]);
    expect(must(calls[3]).session).toBe("impl@openrig");
  });

  it("maps workflow route and resume ops to exact shipped CLI flags (<instanceId>, --to, --actor-session, --packet, --occurrence)", async () => {
    const calls: { args: string[]; session?: string | undefined }[] = [];
    const fakeDaemon: ScenarioDaemon = {
      baseUrl: "http://127.0.0.1:1",
      readEnv: {},
      port: 1,
      sigterm: () => Promise.resolve(),
      restart: () => Promise.resolve(),
      stop: () => Promise.resolve(),
    };
    const deps = buildRealDeps({
      daemon: fakeDaemon,
      rigBin: "/fake/rig",
      topologyPath: "/fake/topo.yaml",
      assetDir: "/tmp/scenarios",
      runRig: (args, env) => {
        calls.push({ args, session: env["OPENRIG_SESSION_NAME"] });
        if (args[1] === "instantiate") {
          return Promise.resolve({ code: 0, stdout: JSON.stringify({ instance: { instanceId: "wf-r1" }, entryQitemId: "q-p1" }), stderr: "" });
        }
        return Promise.resolve({ code: 0, stdout: JSON.stringify({ newPacketId: "q-p2" }), stderr: "" });
      },
    });
    const doc = validateScenario({
      scenario: "route-resume-flags",
      topology: "solo-stub.yaml",
      steps: [
        { workflow: { op: "instantiate", spec: "scripts/edg-bounce-workflow.yaml", root_objective: "o", created_by: "cos@openrig", as: "w" } },
        { workflow: { op: "route", instance: "$w.instanceId", to: "impl2@openrig", actor_session: "cos@openrig", packet: "$w.packetId", reason: "dead seat" } },
        { workflow: { op: "resume", instance: "$w.instanceId", actor_session: "cos@openrig", occurrence: "$last_packet", decision: "retry" } },
      ],
    });
    expect(doc.ok).toBe(true);
    if (!doc.ok) return;
    const res = await runValidatedScenario(doc.scenario, deps);
    expect(res.verdict).toBe("PASS");
    expect(calls[1]).toEqual({
      args: ["workflow", "route", "wf-r1", "--to", "impl2@openrig", "--actor-session", "cos@openrig", "--packet", "q-p1", "--reason", "dead seat", "--json"],
      session: "cos@openrig",
    });
    expect(calls[2]).toEqual({
      args: ["workflow", "resume", "wf-r1", "--actor-session", "cos@openrig", "--decision", "retry", "--occurrence", "q-p2", "--json"],
      session: "cos@openrig",
    });
  });

  it("enforces expect_fail on workflow and queue_handoff actions (passes on matching failure, fails on exit 0 or wrong text)", async () => {
    const fakeDaemon: ScenarioDaemon = {
      baseUrl: "http://127.0.0.1:1",
      readEnv: {},
      port: 1,
      sigterm: () => Promise.resolve(),
      restart: () => Promise.resolve(),
      stop: () => Promise.resolve(),
    };
    const mkDeps = (code: number, stderr: string) =>
      buildRealDeps({
        daemon: fakeDaemon,
        rigBin: "/fake/rig",
        topologyPath: "/fake/topo.yaml",
        runRig: () => Promise.resolve({ code, stdout: "", stderr }),
      });

    const doc = validateScenario({
      scenario: "expect-fail-pin",
      topology: "solo-stub.yaml",
      steps: [
        {
          queue_handoff: {
            qitem: "q-1",
            from: "cos@openrig",
            to: "impl@openrig",
            on_receipt: "scripts/bad.yaml",
            expect_fail: { contains: "exec steps are forbidden" },
          },
        },
      ],
    });
    expect(doc.ok).toBe(true);
    if (!doc.ok) return;

    const passRes = await runValidatedScenario(doc.scenario, mkDeps(1, "Error: exec steps are forbidden in --on-receipt"));
    expect(passRes.verdict).toBe("PASS");

    // Kills M4: even when output contains the expected substring, exit code 0 MUST fail expect_fail!
    const zeroExitRes = await runValidatedScenario(doc.scenario, mkDeps(0, "Error: exec steps are forbidden in --on-receipt"));
    expect(zeroExitRes.verdict).toBe("FAIL");
    expect(zeroExitRes.diff).toContain("exited 0");

    const wrongTextRes = await runValidatedScenario(doc.scenario, mkDeps(1, "Error: unrelated network error"));
    expect(wrongTextRes.verdict).toBe("FAIL");
  });

  it("validates env.guarded_exec, daemon.restart wait_sentinel, and queue view=count", () => {
    const validGe = validateScenario({
      scenario: "ge-valid",
      topology: "solo-stub.yaml",
      env: {
        guarded_exec: {
          rig: "openrig",
          specs: ["scripts/wf.yaml"],
          scripts: { gate: "scripts/gate.sh" },
          allowed_commands: [["$SCRIPT:gate"]],
          expect_sentinel: { file: ".runs", lines: 1 },
        },
      },
      steps: [
        { daemon: { op: "restart", wait_sentinel: ".runs" } },
        { expect: { surface: "queue", view: "count", seat: "cos@openrig", match: { count: 0 } } },
      ],
    });
    expect(validGe.ok).toBe(true);

    const badTraversal = validateScenario({
      scenario: "ge-bad-sentinel",
      topology: "solo-stub.yaml",
      env: {
        guarded_exec: {
          rig: "openrig",
          allowed_commands: [["/bin/true"]],
          expect_sentinel: { file: "../escape", lines: 1 },
        },
      },
      steps: [{ daemon: { op: "restart", wait_sentinel: "../escape" } }],
    });
    expect(badTraversal.ok).toBe(false);
    if (!badTraversal.ok) {
      expect(badTraversal.errors.filter((e) => e.code === "GUARDED_EXEC_ENV_INVALID").length).toBeGreaterThanOrEqual(2);
    }

    const badQueueView = validateScenario({
      scenario: "bad-q-view",
      topology: "solo-stub.yaml",
      steps: [{ expect: { surface: "queue", view: "bogus", match: {} } }],
    });
    expect(badQueueView.ok).toBe(false);
    if (!badQueueView.ok) {
      expect(badQueueView.errors.some((e) => e.code === "EXPECT_QUERY_INVALID")).toBe(true);
    }
  });

  it("keeps every existing 51-02 scenario YAML under packages/test-system/scenarios/ passing validateScenario", () => {
    const scenariosDir = path.resolve(import.meta.dirname, "../../test-system/scenarios");
    const files = readdirSync(scenariosDir)
      .filter((f) => f.endsWith(".yaml") && !f.endsWith("-stub.yaml"))
      .sort();
    expect(files.length).toBeGreaterThanOrEqual(20);
    for (const file of files) {
      const parsed = parseYaml(readFileSync(path.join(scenariosDir, file), "utf8")) as unknown;
      const res = validateScenario(parsed);
      expect(res, `scenario ${file} must remain valid`).toMatchObject({ ok: true });
    }
  });
});
