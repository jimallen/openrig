// workspaces-q0ygw.1.5 (EDG U5): tests for EdgJevSelector and `rig graph run|resume --allow-jev --jev-config <file>`.
// Uses injected fetch (zero network egress) and real U3 local adapters in temp directories.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { GraphId, SelectorContext, StepId } from "@openrig/daemon/edg";
import {
  EDG_JEV_ABSTAIN_CHOICE,
  EdgJevSelector,
  formatSelectorSummary,
} from "../src/adapters/edg-jev-selector.js";
import type { GraphDeps } from "../src/commands/graph.js";
import { JEV_ENDPOINT, JEV_MODEL, setExperiment } from "../src/commands/project-jev.js";
import { createProgram } from "../src/index.js";
import { must } from "./helpers/must.js";

interface CliCapture {
  exitCode: number | undefined;
  stdout: string;
  stderr: string;
}

async function runGraphCli(
  args: readonly string[],
  opts: {
    openRigHome: string;
    cwd: string;
    stdinText?: string;
    deps?: Partial<GraphDeps>;
  },
): Promise<CliCapture> {
  let stdout = "";
  let stderr = "";
  let exitCode: number | undefined;
  const graphDeps: GraphDeps = {
    reporter: null,
    openRigHome: () => opts.openRigHome,
    cwd: () => opts.cwd,
    stdout: (text) => { stdout += text; },
    stderr: (text) => { stderr += text; },
    setExitCode: (code) => { exitCode = code; },
    ...(opts.stdinText !== undefined ? (() => { const text = opts.stdinText; return { readStdin: () => Promise.resolve(text) }; })() : {}),
    ...opts.deps,
  };
  const program = createProgram({ graphDeps });
  await program.parseAsync(["node", "rig", "graph", ...args]);
  return { exitCode, stdout, stderr };
}

function jevChoiceResponse(
  choice: string,
  options: readonly string[],
  overrides: Record<string, unknown> = {},
): Response {
  const probabilities: Record<string, number> = {};
  for (const k of options) {
    probabilities[k] = k === choice ? 1 : 0;
  }
  return Response.json({
    model: JEV_MODEL,
    provider: "TypeSafe",
    answers: {
      next_step: {
        type: "choice",
        choice,
        confidence: 1,
        probabilities,
      },
    },
    ...overrides,
  });
}

function ambiguousGraphSpec(opts: {
  graphId: string;
  orderLogPath: string;
  buildOut?: string;
  buildExit?: number;
}): string {
  const rec = (name: string): string =>
    `require('node:fs').appendFileSync(${JSON.stringify(opts.orderLogPath)}, ${JSON.stringify(`${name}\n`)});`;
  const buildScript = `process.stdout.write(${JSON.stringify(opts.buildOut ?? "built-ok\\n")}); process.exit(${String(opts.buildExit ?? 0)});`;
  return JSON.stringify({
    version: 1,
    graph_id: opts.graphId,
    conflict_policy: "jev",
    nodes: [
      { id: "build", kind: "exec", argv: [process.execPath, "-e", buildScript] },
      {
        id: "alpha",
        kind: "exec",
        depends_on: ["build"],
        guard: { op: "always" },
        parallel_safe: false,
        argv: [process.execPath, "-e", rec("alpha")],
      },
      {
        id: "beta",
        kind: "exec",
        depends_on: ["build"],
        guard: { op: "always" },
        parallel_safe: false,
        argv: [process.execPath, "-e", rec("beta")],
      },
    ],
  });
}

function rootAmbiguousGraphSpec(graphId: string, orderLogPath: string): string {
  const rec = (name: string): string =>
    `require('node:fs').appendFileSync(${JSON.stringify(orderLogPath)}, ${JSON.stringify(`${name}\n`)});`;
  return JSON.stringify({
    version: 1,
    graph_id: graphId,
    conflict_policy: "jev",
    nodes: [
      { id: "alpha", kind: "exec", parallel_safe: false, argv: [process.execPath, "-e", rec("alpha")] },
      { id: "beta", kind: "exec", parallel_safe: false, argv: [process.execPath, "-e", rec("beta")] },
    ],
  });
}

describe("workspaces-q0ygw.1.5: EDG U5 opt-in Jev selector (--allow-jev)", () => {
  it("dispatches the valid Jev-chosen step, records jev/unmeasured certificate, and sends only step ids + receipt summaries (never env, argv, spill paths, or full output)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "openrig-u5-happy-"));
    const prevCanary = process.env["OPENRIG_EDG_JEV_CANARY"];
    const envCanary = ["sk", "edg-u5-env-secret-must-never-egress-4411"].join("-");
    const apiKey = ["sk", "or-u5-synthetic-api-key-9922"].join("-");
    const fullOutputCanary = "SECRET_FULL_STDOUT_LINE_8833";
    process.env["OPENRIG_EDG_JEV_CANARY"] = envCanary;
    try {
      const home = join(dir, "home");
      const work = join(dir, "work");
      mkdirSync(work, { recursive: true });
      const configPath = join(dir, "jev-config.json");
      setExperiment(configPath, true, { maxRequests: 3, timeoutMs: 2000 });
      const orderLog = join(work, "order.txt");

      const capturedBodies: string[] = [];
      const capturedUrls: string[] = [];
      const capturedRedirects: (RequestRedirect | undefined)[] = [];
      const fakeFetch: typeof fetch = vi.fn((url: Parameters<typeof fetch>[0], init?: RequestInit) => {
        capturedUrls.push(typeof url === "string" ? url : url instanceof URL ? url.href : url.url);
        capturedRedirects.push(init?.redirect);
        const body = typeof init?.body === "string" ? init.body : "";
        capturedBodies.push(body);
        return Promise.resolve(jevChoiceResponse("beta", ["alpha", "beta", EDG_JEV_ABSTAIN_CHOICE]));
      });

      const spec = ambiguousGraphSpec({
        graphId: "u5-happy",
        orderLogPath: orderLog,
        // Exit 1 so receiptPacket includes spill paths + stdout tail; EdgJevSelector MUST strip them before egress.
        buildOut: `${fullOutputCanary}\n`,
        buildExit: 1,
      });

      const res = await runGraphCli(
        ["run", "--stdin", "--allow-jev", "--jev-config", configPath, "--json"],
        {
          openRigHome: home,
          cwd: work,
          stdinText: spec,
          deps: {
            jevEnv: { OPENROUTER_API_KEY: apiKey, OPENRIG_EDG_JEV_CANARY: envCanary },
            jevFetch: fakeFetch,
          },
        },
      );

      expect(res.exitCode, res.stderr).toBe(0);
      expect(fakeFetch).toHaveBeenCalledTimes(1);
      expect(capturedUrls).toEqual([JEV_ENDPOINT]);
      expect(capturedRedirects).toEqual(["error"]);

      // Verify order: beta was chosen first by Jev, then alpha ran deterministically as the remaining eligible step.
      expect(readFileSync(orderLog, "utf8").trim().split("\n")).toEqual(["beta", "alpha"]);

      // Verify certificate recorded selectorKind: "jev" and selectorTokens: "unmeasured".
      const parsed = JSON.parse(res.stdout) as {
        ok: boolean;
        status: string;
        certificates: { stepId: string; selectorKind: string; selectorTokens: number | string }[];
      };
      expect(parsed.ok).toBe(true);
      expect(parsed.status).toBe("complete");
      expect(parsed.certificates.find((c) => c.stepId === "beta")).toMatchObject({
        selectorKind: "jev",
        selectorTokens: "unmeasured",
      });

      // Threat-line check on outbound Jev request body: step ids + capped receipt summary ONLY.
      const bodyText = must(capturedBodies[0], "captured Jev request body");
      expect(bodyText).not.toContain(apiKey);
      expect(bodyText).not.toContain(envCanary);
      expect(bodyText).not.toContain(fullOutputCanary);
      expect(bodyText).not.toContain("argv ");
      expect(bodyText).not.toContain("spill ");
      expect(bodyText).not.toContain("appendFileSync");
      expect(bodyText).not.toContain(work);
      expect(bodyText).not.toContain(home);

      const payload = JSON.parse(bodyText) as {
        model: string;
        state: { eligible_steps: string[]; receipt_summary: string };
        questions: { next_step: { type: string; criteria: Record<string, string> } };
      };
      expect(payload.model).toBe(JEV_MODEL);
      expect(payload.state.eligible_steps).toEqual(["alpha", "beta"]);
      expect(payload.state.receipt_summary).toContain("graph u5-happy attempt 1:");
      expect(payload.state.receipt_summary).toContain("  build: exit 1");
      expect(Object.keys(payload.questions.next_step.criteria).sort()).toEqual(["abstain", "alpha", "beta"]);
    } finally {
      if (prevCanary === undefined) delete process.env["OPENRIG_EDG_JEV_CANARY"];
      else process.env["OPENRIG_EDG_JEV_CANARY"] = prevCanary;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("halts fail-closed with a named reason and runs no step on abstain, malformed answer, HTTP error, timeout, disabled config, missing OPENROUTER_API_KEY, and request limit reached", async () => {
    const dir = mkdtempSync(join(tmpdir(), "openrig-u5-failclosed-"));
    try {
      const home = join(dir, "home");
      const work = join(dir, "work");
      mkdirSync(work, { recursive: true });
      const enabledConfig = join(dir, "enabled.json");
      setExperiment(enabledConfig, true, { maxRequests: 2, timeoutMs: 1000 });
      const disabledConfig = join(dir, "disabled.json");
      setExperiment(disabledConfig, false, { maxRequests: 2, timeoutMs: 1000 });
      const missingConfig = join(dir, "does-not-exist.json");

      const cases: {
        name: string;
        configFile: string;
        env: NodeJS.ProcessEnv;
        fetchImpl: typeof fetch;
        expectedCalls: number;
        expectedDetailSubstring: string;
      }[] = [
        {
          name: "abstain",
          configFile: enabledConfig,
          env: { OPENROUTER_API_KEY: "synthetic" },
          fetchImpl: vi.fn(() => Promise.resolve(jevChoiceResponse("abstain", ["alpha", "beta", "abstain"]))),
          expectedCalls: 1,
          expectedDetailSubstring: "jev abstained",
        },
        {
          name: "malformed non-json answer",
          configFile: enabledConfig,
          env: { OPENROUTER_API_KEY: "synthetic" },
          fetchImpl: vi.fn(() => Promise.resolve(new Response("{not-json", { status: 200 }))),
          expectedCalls: 1,
          expectedDetailSubstring: "invalid response",
        },
        {
          name: "malformed non-eligible choice",
          configFile: enabledConfig,
          env: { OPENROUTER_API_KEY: "synthetic" },
          fetchImpl: vi.fn(() => Promise.resolve(jevChoiceResponse("invented", ["alpha", "beta", "abstain"]))),
          expectedCalls: 1,
          expectedDetailSubstring: "invalid response",
        },
        {
          name: "http 503 error",
          configFile: enabledConfig,
          env: { OPENROUTER_API_KEY: "synthetic" },
          fetchImpl: vi.fn(() => Promise.resolve(new Response("down", { status: 503 }))),
          expectedCalls: 1,
          expectedDetailSubstring: "provider unavailable",
        },
        {
          name: "timeout",
          configFile: enabledConfig,
          env: { OPENROUTER_API_KEY: "synthetic" },
          fetchImpl: vi.fn((_url: Parameters<typeof fetch>[0], init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => { reject(new Error("aborted")); }, { once: true });
          })),
          expectedCalls: 1,
          expectedDetailSubstring: "canceled",
        },
        {
          name: "disabled config",
          configFile: disabledConfig,
          env: new Proxy({}, { get: () => { throw new Error("env must not be read when disabled"); } }),
          fetchImpl: vi.fn(() => { throw new Error("fetch forbidden when disabled"); }),
          expectedCalls: 0,
          expectedDetailSubstring: "experiment is disabled",
        },
        {
          name: "missing config file (defaults disabled)",
          configFile: missingConfig,
          env: new Proxy({}, { get: () => { throw new Error("env must not be read when config missing"); } }),
          fetchImpl: vi.fn(() => { throw new Error("fetch forbidden when config missing"); }),
          expectedCalls: 0,
          expectedDetailSubstring: "experiment is disabled",
        },
        {
          name: "missing OPENROUTER_API_KEY",
          configFile: enabledConfig,
          env: {},
          fetchImpl: vi.fn(() => { throw new Error("fetch forbidden without api key"); }),
          expectedCalls: 0,
          expectedDetailSubstring: "OPENROUTER_API_KEY is unavailable",
        },
      ];

      for (const [i, tc] of cases.entries()) {
        const orderLog = join(work, `order-${String(i)}.txt`);
        const res = await runGraphCli(
          ["run", "--stdin", "--allow-jev", "--jev-config", tc.configFile, "--json"],
          {
            openRigHome: home,
            cwd: work,
            stdinText: rootAmbiguousGraphSpec(`u5-fc-${String(i)}`, orderLog),
            deps: { jevEnv: tc.env, jevFetch: tc.fetchImpl },
          },
        );
        expect(res.exitCode, tc.name).toBe(2);
        const parsed = JSON.parse(res.stdout) as {
          ok: boolean;
          status: string;
          halt: { kind: string; detail: string } | null;
          steps: { state: string }[];
        };
        expect(parsed.ok, tc.name).toBe(false);
        expect(parsed.status, tc.name).toBe("halted");
        expect(parsed.halt?.kind, tc.name).toBe("ambiguous");
        expect(parsed.halt?.detail, tc.name).toContain(tc.expectedDetailSubstring);
        expect(parsed.steps.every((s) => s.state === "pending"), tc.name).toBe(true);
        expect(existsSync(orderLog), tc.name).toBe(false);
        expect(tc.fetchImpl, tc.name).toHaveBeenCalledTimes(tc.expectedCalls);
      }

      // Request limit reached across two ambiguous batches in a single run (maxRequests: 1).
      const limitConfig = join(dir, "limit1.json");
      setExperiment(limitConfig, true, { maxRequests: 1, timeoutMs: 1000 });
      const limitLog = join(work, "limit-order.txt");
      const rec = (name: string): string =>
        `require('node:fs').appendFileSync(${JSON.stringify(limitLog)}, ${JSON.stringify(`${name}\n`)});`;
      const threeWaySpec = JSON.stringify({
        version: 1,
        graph_id: "u5-limit",
        conflict_policy: "jev",
        nodes: [
          { id: "s1", kind: "exec", parallel_safe: false, argv: [process.execPath, "-e", rec("s1")] },
          { id: "s2", kind: "exec", parallel_safe: false, argv: [process.execPath, "-e", rec("s2")] },
          { id: "s3", kind: "exec", parallel_safe: false, argv: [process.execPath, "-e", rec("s3")] },
        ],
      });
      const limitFetch: typeof fetch = vi.fn(() => Promise.resolve(jevChoiceResponse("s1", ["s1", "s2", "s3", "abstain"])));
      const limitRes = await runGraphCli(
        ["run", "--stdin", "--allow-jev", "--jev-config", limitConfig, "--json"],
        {
          openRigHome: home,
          cwd: work,
          stdinText: threeWaySpec,
          deps: { jevEnv: { OPENROUTER_API_KEY: "synthetic" }, jevFetch: limitFetch },
        },
      );
      expect(limitRes.exitCode).toBe(2);
      const limitParsed = JSON.parse(limitRes.stdout) as { status: string; halt: { kind: string; detail: string } | null };
      expect(limitParsed.status).toBe("halted");
      expect(limitParsed.halt?.kind).toBe("ambiguous");
      expect(limitParsed.halt?.detail).toContain("limit reached");
      expect(limitFetch).toHaveBeenCalledTimes(1);
      expect(readFileSync(limitLog, "utf8").trim().split("\n")).toEqual(["s1"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);

  it("enforces two-flag opt-in on run and resume, never contacts Jev for deterministic graphs, and supports resume --allow-jev", async () => {
    const dir = mkdtempSync(join(tmpdir(), "openrig-u5-flags-"));
    try {
      const home = join(dir, "home");
      const work = join(dir, "work");
      mkdirSync(work, { recursive: true });
      const configPath = join(dir, "jev-config.json");
      setExperiment(configPath, true, { maxRequests: 3, timeoutMs: 2000 });
      const forbidEnv: NodeJS.ProcessEnv = new Proxy({}, { get: () => { throw new Error("env read forbidden"); } });
      const forbidFetch: typeof fetch = vi.fn(() => { throw new Error("fetch forbidden"); });

      // --allow-jev without --jev-config -> exit 3, store untouched.
      const onlyFlag = await runGraphCli(["run", "--stdin", "--allow-jev", "--json"], {
        openRigHome: home,
        cwd: work,
        stdinText: rootAmbiguousGraphSpec("u5-f1", join(work, "x.txt")),
        deps: { jevEnv: forbidEnv, jevFetch: forbidFetch },
      });
      expect(onlyFlag.exitCode).toBe(3);
      expect(JSON.parse(onlyFlag.stdout)).toMatchObject({ ok: false, code: "invalid_input" });
      expect(existsSync(join(home, "graphs"))).toBe(false);

      // --jev-config without --allow-jev -> exit 3, store untouched.
      const onlyConfig = await runGraphCli(["run", "--stdin", "--jev-config", configPath, "--json"], {
        openRigHome: home,
        cwd: work,
        stdinText: rootAmbiguousGraphSpec("u5-f2", join(work, "x.txt")),
        deps: { jevEnv: forbidEnv, jevFetch: forbidFetch },
      });
      expect(onlyConfig.exitCode).toBe(3);
      expect(JSON.parse(onlyConfig.stdout)).toMatchObject({ ok: false, code: "invalid_input" });
      expect(existsSync(join(home, "graphs"))).toBe(false);

      // Same two-flag check on resume (both directions).
      const resumeOnlyFlag = await runGraphCli(["resume", "u5-f1", "--from", "alpha", "--allow-jev", "--json"], {
        openRigHome: home,
        cwd: work,
        deps: { jevEnv: forbidEnv, jevFetch: forbidFetch },
      });
      expect(resumeOnlyFlag.exitCode).toBe(3);
      expect(JSON.parse(resumeOnlyFlag.stdout)).toMatchObject({ ok: false, code: "invalid_input" });

      const resumeOnlyConfig = await runGraphCli(["resume", "u5-f1", "--from", "alpha", "--jev-config", configPath, "--json"], {
        openRigHome: home,
        cwd: work,
        deps: { jevEnv: forbidEnv, jevFetch: forbidFetch },
      });
      expect(resumeOnlyConfig.exitCode).toBe(3);
      expect(JSON.parse(resumeOnlyConfig.stdout)).toMatchObject({ ok: false, code: "invalid_input" });

      // Deterministic graph with both flags -> completes exit 0 without touching env or fetch.
      const detSpec = JSON.stringify({
        version: 1,
        graph_id: "u5-det",
        nodes: [{ id: "only", kind: "exec", argv: [process.execPath, "-e", "process.exit(0)"] }],
      });
      const detRes = await runGraphCli(["run", "--stdin", "--allow-jev", "--jev-config", configPath, "--json"], {
        openRigHome: home,
        cwd: work,
        stdinText: detSpec,
        deps: { jevEnv: forbidEnv, jevFetch: forbidFetch },
      });
      expect(detRes.exitCode, detRes.stderr).toBe(0);
      expect(forbidFetch).not.toHaveBeenCalled();

      // Run ambiguous graph WITHOUT --allow-jev -> halts (exit 2), then resume WITH --allow-jev --jev-config -> completes (exit 0).
      const resumeLog = join(work, "resume-order.txt");
      const halted = await runGraphCli(["run", "--stdin", "--json"], {
        openRigHome: home,
        cwd: work,
        stdinText: rootAmbiguousGraphSpec("u5-resume", resumeLog),
        deps: { jevEnv: forbidEnv, jevFetch: forbidFetch },
      });
      expect(halted.exitCode).toBe(2);
      expect(existsSync(resumeLog)).toBe(false);

      const resumeFetch: typeof fetch = vi.fn(() => Promise.resolve(jevChoiceResponse("alpha", ["alpha", "beta", "abstain"])));
      const resumed = await runGraphCli(
        ["resume", "u5-resume", "--from", "alpha", "--allow-jev", "--jev-config", configPath, "--json"],
        {
          openRigHome: home,
          cwd: work,
          deps: { jevEnv: { OPENROUTER_API_KEY: "synthetic" }, jevFetch: resumeFetch },
        },
      );
      expect(resumed.exitCode, resumed.stderr).toBe(0);
      expect(resumeFetch).toHaveBeenCalledTimes(1);
      expect(readFileSync(resumeLog, "utf8").trim().split("\n")).toEqual(["alpha", "beta"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces EdgJevSelector pre-flight guards, typed formatSelectorSummary, and never leaks argv[0] from a real missing-program spawn_failed step", async () => {
    const dir = mkdtempSync(join(tmpdir(), "openrig-u5-unit-"));
    try {
      const configPath = join(dir, "jev-config.json");
      setExperiment(configPath, true, { maxRequests: 3, timeoutMs: 1000 });
      const neverFetch: typeof fetch = vi.fn(() => { throw new Error("fetch forbidden"); });
      const selector = new EdgJevSelector({
        configFile: configPath,
        env: { OPENROUTER_API_KEY: "synthetic" },
        fetch: neverFetch,
      });
      const sampleCtx: SelectorContext = {
        graphId: "g1" as GraphId,
        attempt: 1,
        status: "running",
        steps: [
          { stepId: "alpha" as StepId, state: "pending" },
          { stepId: "beta" as StepId, state: "pending" },
        ],
      };

      expect(await selector.choose(["only" as StepId], sampleCtx)).toMatchObject({
        kind: "abstained",
        reason: "selector requires at least two eligible steps",
      });
      const abstainCollision = await selector.choose(["alpha" as StepId, "abstain" as StepId], sampleCtx);
      expect(abstainCollision.kind).toBe("abstained");
      if (abstainCollision.kind === "abstained") {
        expect(abstainCollision.reason).toContain("abstain");
      }
      expect(await selector.choose(["alpha" as StepId, "alpha" as StepId], sampleCtx)).toMatchObject({
        kind: "abstained",
        reason: 'duplicate eligible step id "alpha"',
      });
      expect(await selector.choose(["alpha" as StepId, "BAD_ID" as StepId], sampleCtx)).toMatchObject({
        kind: "abstained",
        reason: 'invalid eligible step id "BAD_ID"',
      });
      selector.stop();
      expect(await selector.choose(["alpha" as StepId, "beta" as StepId], sampleCtx)).toEqual({
        kind: "abstained",
        reason: "canceled",
      });
      expect(neverFetch).not.toHaveBeenCalled();

      // Init error is latched (no automatic retry / re-read after initial failure).
      let readCalls = 0;
      const latched = new EdgJevSelector({
        configFile: configPath,
        env: {},
        fetch: neverFetch,
        readFile: (p) => {
          readCalls += 1;
          return readFileSync(p, "utf8");
        },
      });
      expect(await latched.choose(["alpha" as StepId, "beta" as StepId], sampleCtx)).toMatchObject({
        kind: "abstained",
      });
      expect(await latched.choose(["alpha" as StepId, "beta" as StepId], sampleCtx)).toMatchObject({
        kind: "abstained",
      });
      expect(readCalls).toBe(1);

      // formatSelectorSummary builds strictly from typed receipt outcome fields (fixed tokens for spawn_failed/timed_out/unknown signal) and caps UTF-8 bytes.
      const typedSummary = formatSelectorSummary({
        graphId: "g1" as GraphId,
        attempt: 1,
        status: "running",
        steps: [
          { stepId: "build" as StepId, state: "ran", outcome: { kind: "spawn_failed" }, durationMs: 120 },
          { stepId: "lint" as StepId, state: "ran", outcome: { kind: "exited", code: 1 }, durationMs: 300 },
          { stepId: "sig" as StepId, state: "ran", outcome: { kind: "signaled", signal: "not a signal /secret/path" } },
          { stepId: "hang" as StepId, state: "ran", outcome: { kind: "timed_out" } },
          { stepId: "alpha" as StepId, state: "pending" },
        ],
      });
      expect(typedSummary).toBe([
        "graph g1 attempt 1: running",
        "  build: spawn_failed 0.1s",
        "  lint: exit 1 0.3s",
        "  sig: signal UNKNOWN",
        "  hang: timed_out",
        "  alpha: pending",
      ].join("\n"));
      expect(typedSummary).not.toContain("/secret/path");
      expect(Buffer.byteLength(formatSelectorSummary(sampleCtx, 20), "utf8")).toBeLessThanOrEqual(20);

      // verify-sec F1 end-to-end pin: real spawn of a missing program (Node ENOENT carries argv[0] in spawn_failed.reason),
      // followed by two ambiguous eligible steps (conflict_policy: jev) — outbound Jev request MUST contain fixed `spawn_failed`
      // token and MUST NOT contain the missing program path/name.
      const home = join(dir, "home-spawn-fail");
      const work = join(dir, "work-spawn-fail");
      mkdirSync(work, { recursive: true });
      const missingProgram = ["u5-review", "argv-canary-1948"].join("-");
      const orderLog = join(work, "order.txt");
      const specAfterMissingSpawn = JSON.stringify({
        version: 1,
        graph_id: "u5-spawn-failed-egress",
        conflict_policy: "jev",
        nodes: [
          { id: "build", kind: "exec", argv: [missingProgram, "--secret-flag"] },
          {
            id: "alpha",
            kind: "exec",
            depends_on: ["build"],
            guard: { op: "always" },
            argv: [process.execPath, "-e", `require("node:fs").appendFileSync(${JSON.stringify(orderLog)}, "alpha\\n")`],
          },
          {
            id: "beta",
            kind: "exec",
            depends_on: ["build"],
            guard: { op: "always" },
            argv: [process.execPath, "-e", `require("node:fs").appendFileSync(${JSON.stringify(orderLog)}, "beta\\n")`],
          },
        ],
      });
      const capturedBodies: string[] = [];
      const egressFetch: typeof fetch = vi.fn((_url: Parameters<typeof fetch>[0], init?: RequestInit) => {
        capturedBodies.push(typeof init?.body === "string" ? init.body : "");
        return Promise.resolve(jevChoiceResponse("alpha", ["alpha", "beta", "abstain"]));
      });
      const spawnRes = await runGraphCli(
        ["run", "--stdin", "--allow-jev", "--jev-config", configPath, "--json"],
        {
          openRigHome: home,
          cwd: work,
          stdinText: specAfterMissingSpawn,
          deps: { jevEnv: { OPENROUTER_API_KEY: "synthetic" }, jevFetch: egressFetch },
        },
      );
      expect(spawnRes.exitCode, spawnRes.stderr).toBe(0);
      expect(capturedBodies).toHaveLength(1);
      expect(capturedBodies[0]).toContain("build: spawn_failed");
      expect(capturedBodies[0]).not.toContain(missingProgram);
      expect(capturedBodies[0]).not.toContain("--secret-flag");
      expect(readFileSync(orderLog, "utf8").trim().split("\n")).toEqual(["alpha", "beta"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
