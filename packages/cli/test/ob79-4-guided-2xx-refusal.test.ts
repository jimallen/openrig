import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { GUIDED_REFUSAL, guidedRefusalDaemon } from "./helpers/guided-refusal-daemon.js";
import { must } from "./helpers/must.js";
import { DaemonClient } from "../src/client.js";
import { ContextRefusal, reportContextResolutionError, resolveContextRef } from "../src/context-resolve.js";
import { launchAcceptedFreshSeats } from "../src/fresh-seat-accept.js";
import { resolveRemoteRigId, runRemoteHttpOp, type RemoteHostDeps } from "../src/remote-host-ops.js";
import { sharedTuiTarget } from "../src/shared-tui.js";
import { worktreeSeatInventory } from "../src/worktree-seat-inventory.js";

interface Answer { status: number; body: unknown }
const GUIDED_OK = { ok: true, ...GUIDED_REFUSAL };
const HINT_LINE = `what to do: ${GUIDED_REFUSAL.what_to_do}`;
const REMOTE_PS = "GET /api/ps?includeArchived=true";
const REMOTE_RIGS: Answer = { status: 200, body: [{ rigId: "ob79", name: "ob79" }] };
const LOCAL_SUMMARY = "GET /api/rigs/summary?includeArchived=true";
const LOCAL_RIGS: Answer = { status: 200, body: [{ id: "ob79", name: "ob79" }] };

function stubDaemonClient(responses: Record<string, Answer>): DaemonClient {
  const fetchImpl: typeof fetch = (input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
    const method = (init?.method ?? "GET").toUpperCase();
    const answer = responses[`${method} ${url.pathname}${url.search}`]
      ?? { status: 404, body: { error: "not_found" } };
    return Promise.resolve(new Response(JSON.stringify(answer.body), {
      status: answer.status,
      headers: { "content-type": "application/json" },
    }));
  };
  return new DaemonClient("http://127.0.0.1:1", { fetchImpl });
}

function mockRemoteDeps(responses: Record<string, Answer>): RemoteHostDeps {
  const client = stubDaemonClient(responses);
  return {
    clientFactory: () => client,
    hostRegistryLoader: () => ({
      ok: true,
      registry: { hosts: [{ id: "ob79", transport: "http", url: "http://127.0.0.1:1" }] },
    }),
  };
}

async function runCli(
  daemon: Awaited<ReturnType<typeof guidedRefusalDaemon>>,
  args: string[],
  opts: { json?: boolean; host?: boolean | undefined } = {},
) {
  if (opts.host) {
    await writeFile(
      join(daemon.home, "hosts.yaml"),
      `hosts:\n  - id: ob79\n    transport: http\n    url: ${daemon.url}\n`,
    );
  }
  return daemon.run(args, undefined, { json: opts.json !== false });
}

describe("workspaces-ob79.4: guided 2xx (200 and 201) refusals in shared resolvers and readers", () => {
  describe("process-level CLI commands: guided 200 and 201 refuse in --json and human modes", () => {
    interface ProcessRow {
      name: string;
      args: string[];
      target: string;
      responses?: Record<string, Answer>;
      host?: boolean;
      mustNotReach?: string;
    }

    const rows: ProcessRow[] = [
      // remote-host-ops.ts readers (all 6 command files + resolveRemoteRigId)
      {
        name: "broadcast remote",
        args: ["broadcast", "ob79 text", "--rig", "ob79", "--host", "ob79"],
        target: "POST /api/transport/broadcast",
        host: true,
      },
      {
        name: "capture remote",
        args: ["capture", "ob79@stub", "--host", "ob79"],
        target: "POST /api/transport/capture",
        host: true,
      },
      {
        name: "down remote resolveRemoteRigId",
        args: ["down", "ob79", "--host", "ob79"],
        target: REMOTE_PS,
        host: true,
        mustNotReach: "POST /api/down",
      },
      {
        name: "down remote teardown",
        args: ["down", "ob79", "--host", "ob79"],
        target: "POST /api/down",
        responses: { [REMOTE_PS]: REMOTE_RIGS },
        host: true,
      },
      {
        name: "launch remote subset",
        args: ["launch", "ob79", "--seats", "main.worker", "--host", "ob79"],
        target: "POST /api/rigs/ob79/nodes/launch-subset",
        host: true,
      },
      {
        name: "launch remote single",
        args: ["launch", "ob79", "main.worker", "--host", "ob79"],
        target: "POST /api/rigs/ob79/nodes/main.worker/launch",
        host: true,
      },
      {
        name: "launch remote plan version",
        args: ["launch", "ob79", "--seats", "main.worker", "--plan", "--host", "ob79"],
        target: "GET /api/health-summary/version",
        responses: { "GET /healthz": { status: 200, body: { ok: true } } },
        host: true,
        mustNotReach: "POST /api/rigs/ob79/nodes/launch-subset",
      },
      {
        name: "up remote",
        args: ["up", "ob79-rig", "--host", "ob79", "--yes"],
        target: "POST /api/up",
        host: true,
      },
      {
        name: "send remote direct (--force)",
        args: ["send", "ob79@stub", "hello", "--host", "ob79", "--force"],
        target: "POST /api/transport/send",
        host: true,
      },
      {
        name: "transcript remote",
        args: ["transcript", "ob79@stub", "--host", "ob79", "--tail", "5"],
        target: "GET /api/transcripts/ob79%40stub/tail?lines=5",
        host: true,
      },
      // context-resolve.ts readers (all 3 command files)
      {
        name: "broadcast --context",
        args: ["broadcast", "hello", "--context", "packs/ob79", "--rig", "ob79"],
        target: "GET /api/context-packs/library/by-ref/pieces?ref=packs%2Fob79",
        mustNotReach: "POST /api/transport/broadcast",
      },
      {
        name: "send --context",
        args: ["send", "ob79@stub", "--context", "packs/ob79"],
        target: "GET /api/context-packs/library/by-ref/pieces?ref=packs%2Fob79",
        mustNotReach: "POST /api/transport/send",
      },
      {
        name: "queue create --body-context",
        args: ["queue", "create", "--destination", "ob79@stub", "--body-context", "packs/ob79", "--summary", "s"],
        target: "GET /api/context-packs/library/by-ref/pieces?ref=packs%2Fob79",
        mustNotReach: "POST /api/queue/create",
      },
      // local broadcast, capture, down (including rig-folder and rig-handle)
      {
        name: "broadcast local",
        args: ["broadcast", "ob79 text", "--rig", "ob79"],
        target: "POST /api/transport/broadcast",
      },
      {
        name: "capture local",
        args: ["capture", "ob79@stub"],
        target: "POST /api/transport/capture",
      },
      {
        name: "down local folder summary",
        args: ["down"],
        target: LOCAL_SUMMARY,
        mustNotReach: "POST /api/down",
      },
      {
        name: "down local folder nodes",
        args: ["down"],
        target: "GET /api/rigs/ob79/nodes",
        responses: { [LOCAL_SUMMARY]: LOCAL_RIGS },
        mustNotReach: "POST /api/down",
      },
      {
        name: "down local resolveRigHandle",
        args: ["down", "ob79"],
        target: LOCAL_SUMMARY,
        mustNotReach: "POST /api/down",
      },
      {
        name: "down local teardown",
        args: ["down", "ob79"],
        target: "POST /api/down",
        responses: { [LOCAL_SUMMARY]: LOCAL_RIGS },
      },
    ];

    it.concurrent.each(rows.flatMap((row) => [200, 201].map((status) => ({ ...row, status }))))(
      "$name --json refuses guided HTTP $status with one JSON refusal document and stderr hint",
      async ({ args, target, responses, host, mustNotReach, status }) => {
        const daemon = await guidedRefusalDaemon({
          responses: { ...responses, [target]: { status, body: GUIDED_OK } },
        });
        try {
          const result = await runCli(daemon, args, { json: true, host });
          expect(daemon.requests).toContain(target);
          if (mustNotReach) expect(daemon.requests).not.toContain(mustNotReach);
          expect(result.exit).not.toBe(0);
          expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, ...GUIDED_REFUSAL });
          expect(result.stderr).toContain(HINT_LINE);
        } finally {
          await daemon.close();
        }
      },
      20_000,
    );

    const humanRows: ProcessRow[] = [
      { name: "broadcast remote", args: ["broadcast", "ob79 text", "--rig", "ob79", "--host", "ob79"], target: "POST /api/transport/broadcast", host: true },
      { name: "capture remote", args: ["capture", "ob79@stub", "--host", "ob79"], target: "POST /api/transport/capture", host: true },
      { name: "down remote resolve", args: ["down", "ob79", "--host", "ob79"], target: REMOTE_PS, host: true, mustNotReach: "POST /api/down" },
      { name: "down remote teardown", args: ["down", "ob79", "--host", "ob79"], target: "POST /api/down", responses: { [REMOTE_PS]: REMOTE_RIGS, "GET /api/rigs/ob79/nodes": { status: 200, body: [] } }, host: true },
      { name: "launch remote plan health", args: ["launch", "ob79", "--seats", "main.worker", "--plan", "--host", "ob79"], target: "GET /healthz", responses: { "GET /api/health-summary/version": { status: 200, body: { version: "0.6.10" } } }, host: true, mustNotReach: "POST /api/rigs/ob79/nodes/launch-subset" },
      { name: "broadcast local", args: ["broadcast", "ob79 text", "--rig", "ob79"], target: "POST /api/transport/broadcast" },
      { name: "capture local", args: ["capture", "ob79@stub"], target: "POST /api/transport/capture" },
      { name: "down local teardown", args: ["down", "ob79"], target: "POST /api/down", responses: { [LOCAL_SUMMARY]: LOCAL_RIGS, "GET /api/rigs/ob79/nodes": { status: 200, body: [] } } },
      { name: "broadcast --context", args: ["broadcast", "hello", "--context", "packs/ob79", "--rig", "ob79"], target: "GET /api/context-packs/library/by-ref/pieces?ref=packs%2Fob79", mustNotReach: "POST /api/transport/broadcast" },
      { name: "send --context", args: ["send", "ob79@stub", "--context", "packs/ob79"], target: "GET /api/context-packs/library/by-ref/pieces?ref=packs%2Fob79", mustNotReach: "POST /api/transport/send" },
      { name: "queue create --body-context", args: ["queue", "create", "--destination", "ob79@stub", "--body-context", "packs/ob79", "--summary", "s"], target: "GET /api/context-packs/library/by-ref/pieces?ref=packs%2Fob79", mustNotReach: "POST /api/queue/create" },
    ];

    it.concurrent.each(humanRows.flatMap((row) => [200, 201].map((status) => ({ ...row, status }))))(
      "$name human mode refuses guided HTTP $status with stderr hint and non-zero exit",
      async ({ args, target, responses, host, mustNotReach, status }) => {
        const daemon = await guidedRefusalDaemon({
          responses: { ...responses, [target]: { status, body: GUIDED_OK } },
        });
        try {
          const result = await runCli(daemon, args, { json: false, host });
          expect(daemon.requests).toContain(target);
          expect(daemon.requests.at(-1)).toBe(target);
          if (mustNotReach) expect(daemon.requests).not.toContain(mustNotReach);
          expect(result.exit).not.toBe(0);
          expect(result.stderr).toContain(HINT_LINE);
        } finally {
          await daemon.close();
        }
      },
      20_000,
    );
  });

  describe("shared resolver unit contracts for guided 200 and 201", () => {
    it.each([200, 201])("runRemoteHttpOp keeps HTTP %i status and marks guided body as failed", async (status) => {
      const deps = mockRemoteDeps({ "POST /api/transport/broadcast": { status, body: GUIDED_OK } });
      const res = await runRemoteHttpOp("ob79", "POST", "/api/transport/broadcast", { text: "hi" }, deps, {});
      expect(res.ok).toBe(false);
      expect(res.status).toBe(status);
      expect(res.failedStep).toBe("remote-command-failed");
      expect(res.error).toBe(`HTTP ${String(status)}`);
      expect(res.data).toEqual(GUIDED_OK);
    });

    it.each([200, 201])("runRemoteHttpOp keeps HTTP %i status on unguided success (negative control)", async (status) => {
      const body = { ok: true, sent: 1, total: 1, failed: 0, results: [{ sessionName: "a@r", ok: true }] };
      const deps = mockRemoteDeps({ "POST /api/transport/broadcast": { status, body } });
      const res = await runRemoteHttpOp("ob79", "POST", "/api/transport/broadcast", { text: "hi" }, deps, {});
      expect(res).toEqual({ ok: true, failedStep: "none", status, data: body });
    });

    it.each([200, 201])("resolveRemoteRigId returns refusalBody instead of crashing on rigs.find for guided HTTP %i", async (status) => {
      const deps = mockRemoteDeps({ [REMOTE_PS]: { status, body: GUIDED_OK } });
      const res = await resolveRemoteRigId("ob79", "ob79", deps);
      expect(res).toEqual({
        ok: false,
        error: `cannot resolve rig on host ob79: HTTP ${String(status)}`,
        refusalBody: GUIDED_OK,
      });
    });

    it("resolveRemoteRigId handles a non-array unguided 200 without throwing rigs.find is not a function", async () => {
      const deps = mockRemoteDeps({ [REMOTE_PS]: { status: 200, body: { unexpected: true } } });
      const res = await resolveRemoteRigId("ob79", "ob79", deps);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error).toContain("unexpected rig list response");
        expect(res.refusalBody).toBeUndefined();
      }
    });

    it.each([200, 201])("resolveContextRef throws ContextRefusal on guided HTTP %i", async (status) => {
      const client = stubDaemonClient({
        "GET /api/context-packs/library/by-ref/pieces?ref=packs%2Fob79": {
          status,
          body: { ref: "packs/ob79", text: "ignored", ...GUIDED_OK },
        },
      });
      let caught: unknown;
      try {
        await resolveContextRef(client, "packs/ob79");
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(ContextRefusal);
      if (caught instanceof ContextRefusal) {
        expect(caught.status).toBe(status);
        expect(caught.body).toMatchObject(GUIDED_REFUSAL);
      }
    });

    it("reportContextResolutionError in JSON mode prints one ob79.2 refusal document and stderr hint", () => {
      const stdout: string[] = [];
      const stderr: string[] = [];
      const origExit = process.exitCode;
      process.exitCode = undefined;
      vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => { stdout.push(a.join(" ")); });
      vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => { stderr.push(a.join(" ")); });
      try {
        reportContextResolutionError(new ContextRefusal("HTTP 200", GUIDED_OK, 200), true);
        expect(stdout).toHaveLength(1);
        expect(JSON.parse(must(stdout[0], "stdout line"))).toMatchObject({ ok: false, ...GUIDED_REFUSAL });
        expect(stderr).toEqual([HINT_LINE]);
        expect(process.exitCode).toBe(1);
      } finally {
        vi.restoreAllMocks();
        process.exitCode = origExit;
      }
    });

    it.each([200, 201])("worktreeSeatInventory refuses guided HTTP %i and preserves what_to_do", async (status) => {
      const inv = worktreeSeatInventory({
        recordedUrl: () => "http://127.0.0.1:7433",
        localAddresses: () => [],
        request: () => Promise.resolve({ status, data: { sessions: ["a@r"], nodeIds: ["n1"], ...GUIDED_OK } }),
      });
      const res = await inv.read();
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error).toContain(HINT_LINE);
    });

    it.each([
      { site: "rigs", status: 200 },
      { site: "rigs", status: 201 },
      { site: "nodes", status: 200 },
      { site: "nodes", status: 201 },
    ])("sharedTuiTarget refuses guided HTTP $status on $site instead of throwing filter/find TypeError", async ({ site, status }) => {
      const client = {
        get: <T>(path: string) => {
          if (site === "rigs" && path === "/api/ps") return Promise.resolve({ status, data: GUIDED_OK as T });
          if (site === "nodes" && path.endsWith("/nodes")) return Promise.resolve({ status, data: GUIDED_OK as T });
          return Promise.resolve({ status: 200, data: [{ rigId: "k1", rigName: "kernel" }] as T });
        },
      };
      await expect(sharedTuiTarget(client)).rejects.toThrow(HINT_LINE);
    });

    it.each([200, 201])("launchAcceptedFreshSeats refuses guided HTTP %i even when ok is true", async (status) => {
      const client = {
        post: <T>() => Promise.resolve({ status, data: GUIDED_OK as T }),
      };
      const outcomes = await launchAcceptedFreshSeats(client, ["dev.impl"], "rig", "reason", 5_000);
      expect(outcomes).toHaveLength(1);
      const outcome = must(outcomes[0], "launch outcome");
      expect(outcome.ok).toBe(false);
      expect(outcome.httpStatus).toBe(status);
      expect(outcome.refusalBody).toEqual(GUIDED_OK);
    });
  });

  describe("negative controls: unguided 2xx and advice-field 200s remain untouched", () => {
    it.each([200, 201])("remote broadcast, capture, and down succeed on unguided HTTP %i", async (status) => {
      const daemon = await guidedRefusalDaemon({
        responses: {
          "POST /api/transport/broadcast": { status, body: { sent: 1, total: 1, failed: 0, results: [{ sessionName: "ob79@stub", ok: true }] } },
          "POST /api/transport/capture": { status, body: { ok: true, sessionName: "ob79@stub", content: "pane ok\n", lines: 1 } },
          [REMOTE_PS]: { status, body: [{ rigId: "ob79", name: "ob79" }] },
          "POST /api/down": { status, body: { rigId: "ob79", sessionsKilled: 1, snapshotId: null, deleted: false, deleteBlocked: false, alreadyStopped: false, errors: [] } },
        },
      });
      try {
        const b = await runCli(daemon, ["broadcast", "hello", "--rig", "ob79", "--host", "ob79"], { json: true, host: true });
        expect(b.exit).toBe(0);
        expect(JSON.parse(b.stdout)).toMatchObject({ result: { ok: true } });

        const c = await runCli(daemon, ["capture", "ob79@stub", "--host", "ob79"], { json: true, host: true });
        expect(c.exit).toBe(0);
        expect(JSON.parse(c.stdout)).toMatchObject({ result: { ok: true } });

        const d = await runCli(daemon, ["down", "ob79", "--host", "ob79"], { json: true, host: true });
        expect(d.exit).toBe(0);
        expect(JSON.parse(d.stdout)).toMatchObject({ ok: true });
      } finally {
        await daemon.close();
      }
    }, 20_000);

    it("blank what_to_do on 200 is not treated as a refusal", async () => {
      const body = { ok: true, sent: 1, total: 1, failed: 0, results: [{ sessionName: "a@r", ok: true }], what_to_do: "   " };
      const deps = mockRemoteDeps({ "POST /api/transport/broadcast": { status: 200, body } });
      const res = await runRemoteHttpOp("ob79", "POST", "/api/transport/broadcast", { text: "hi" }, deps, {});
      expect(res).toMatchObject({ ok: true, failedStep: "none", data: body });
    });

    it("advice-field 200 answers (guidance, blockers[].guidance, diagnosis) stay successful and verbatim", async () => {
      const adviceBody = {
        ok: true,
        guidance: "Consider checking rig status for more context.",
        blockers: [{ code: "advisory", guidance: "Review before proceeding." }],
        diagnosis: { summary: "degraded", guidance: "Inspect logs." },
      };
      // Shared resolver negative control
      const deps = mockRemoteDeps({ "POST /api/transport/capture": { status: 200, body: adviceBody } });
      const remoteRes = await runRemoteHttpOp("ob79", "POST", "/api/transport/capture", { session: "a@r" }, deps, {});
      expect(remoteRes).toMatchObject({ ok: true, failedStep: "none", data: adviceBody });

      // Process-level ask (guidance) and compact --state (guidance)
      const askAnswer = {
        answer: "Found partial context.",
        guidance: "Search was degraded; refine query.",
        citations: [],
      };
      const compactAnswer = {
        session: "ob79@stub",
        state: "idle",
        guidance: "Occupant generation unavailable.",
      };
      const daemon = await guidedRefusalDaemon({
        responses: {
          "POST /api/ask": { status: 200, body: askAnswer },
          "GET /api/compaction/state?session=ob79%40stub": { status: 200, body: compactAnswer },
        },
      });
      try {
        const askRes = await runCli(daemon, ["ask", "ob79", "what happened"], { json: true });
        expect(askRes.exit).toBe(0);
        expect(JSON.parse(askRes.stdout)).toEqual(askAnswer);

        const compactRes = await runCli(daemon, ["compact", "ob79@stub", "--state"], { json: true });
        expect(compactRes.exit).toBe(0);
        expect(JSON.parse(compactRes.stdout)).toEqual(compactAnswer);
      } finally {
        await daemon.close();
      }
    }, 20_000);
  });
});
