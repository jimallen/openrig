/**
 * workspaces-w1ejh (EDG U7f): Contract tests for live private-instance paired arm wiring:
 *   1. `RigPairedArmDriver` is wired by default (`isWired === true`) and `--paired --provider rig`
 *      routes through the live private-instance runner (never refuses as "not wired yet").
 *   2. `edgSkillRef` defaults to merged U6 `skills/core/rig-graph` and bundles the shipped skill
 *      ONLY on `edg_on` (absent on `edg_off`).
 *   3. `buildPairedScratchRigYaml` emits OpenRig `version: "0.2"` `pods`/`members` YAML validated
 *      by `validateRigSpecFromYaml`, and `buildPairedScratchAgentYaml` passes `validateAgentSpecFromYaml`.
 *   4. End-to-end real wiring (`runPairedEvalCli --paired --provider rig` -> `RigPairedArmDriver` ->
 *      `createLiveIsolatedRigArmRunner` -> `CompositeTaskTokenLedger` -> `runPairedAcceptanceCheck` ->
 *      teardown) driven against a fake runtime across `claude-code`, `codex`, and `pi` with ZERO
 *      model tokens spent, plus failure-path teardown and env/symlink isolation checks.
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { runFromDocument, runToDocument, type GraphId, type GraphRun, type StepId } from "../src/domain/edg/ports.js";
import { codexSeatHomePath } from "../src/domain/provider/ports.js";
import { validateAgentSpecFromYaml, validateRigSpecFromYaml } from "../src/domain/spec-validation-service.js";
import { parseInstant } from "../src/domain/time-values.js";
import { runPairedEvalCli } from "./helpers/eval-paired-cli.js";
import {
  buildPrivateArmDaemonEnv,
  collectEdgGraphFacts,
  createLiveIsolatedRigArmRunner,
  DynamicPrivatePiLedger,
  PairedArmLedgerRegistry,
  resolvePrivateArmLedgerPaths,
  type LiveArmDaemonHandle,
} from "./helpers/eval-paired-live-arm.js";
import type { PairedEvalReport } from "./helpers/eval-paired-report.js";
import {
  buildPairedScratchAgentYaml,
  buildPairedScratchRigYaml,
  DEFAULT_EDG_SKILL_REF,
  RigPairedArmDriver,
} from "./helpers/eval-paired-rig-driver.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const U7A_FIXTURES_DIR = path.resolve(HERE, "../../test-system/evals/fixtures/usage");

function sampleEdgRunDocument(opts: {
  readonly graphId: string;
  readonly attempt: number;
  readonly certSteps: readonly string[];
  readonly guardMissStep?: string;
}): string {
  const hash = "a".repeat(64);
  const ts = parseInstant("2026-12-14T12:48:30.000Z", "u7f test");
  const run: GraphRun = {
    graphId: opts.graphId as GraphId,
    graphHash: hash,
    status: opts.guardMissStep ? "halted" : "complete",
    attempt: opts.attempt,
    attemptStartedAt: ts,
    steps: [
      { stepId: "build" as StepId, state: "pending" },
      ...opts.certSteps.map((s) => ({ stepId: s as StepId, state: "pending" as const })),
    ],
    certificates: opts.certSteps.map((s, i) => ({
      certId: `cert-${i + 1}`,
      graphId: opts.graphId as GraphId,
      graphHash: hash,
      stepId: s as StepId,
      attempt: opts.attempt,
      predReceiptHashes: ["c".repeat(64)],
      exactArgsHash: "d".repeat(64),
      receiptHash: "b".repeat(64),
      bypassedBoundary: "in_seat_turn" as const,
      selectorKind: "deterministic" as const,
      selectorTokens: 0,
      createdAt: ts,
    })),
    ...(opts.guardMissStep
      ? {
          halt: {
            kind: "guard_miss" as const,
            step: opts.guardMissStep as StepId,
          },
        }
      : {}),
  };
  const doc = runToDocument(run);
  expect(runFromDocument(doc)).not.toBeNull();
  return doc;
}

describe("workspaces-w1ejh (U7f): live paired arm wiring, U6 skill ref, and v0.2 scratch rig spec", () => {
  it("(1) RigPairedArmDriver is wired by default and --paired --provider rig is no longer refused as unwired", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "u7f-wire-"));
    try {
      const driver = new RigPairedArmDriver({ fixtureReposRoot: tmp });
      expect(driver.isWired).toBe(true);

      const casesDir = path.join(tmp, "cases");
      mkdirSync(casesDir, { recursive: true });
      writeFileSync(
        path.join(casesDir, "paired.yaml"),
        [
          "- kind: paired",
          "  id: u7f-wire-check",
          "  name: Wiring preflight check",
          '  prompt: "check"',
          "  fixtureRepo: repo",
          "  runtimes: [claude-code]",
          "  repetitions: 1",
          "  arms:",
          "    - id: edg_off",
          "      includeEdgSkill: false",
          "    - id: edg_on",
          "      includeEdgSkill: true",
          "  acceptance:",
          "    argv: [node, -e, 'process.exit(0)']",
        ].join("\n"),
        "utf8",
      );

      // Missing --models must fail on pinned model validation, NOT "not wired yet".
      const res = await runPairedEvalCli(["--paired", "--provider", "rig", "--cases-dir", casesDir], {
        defaultCasesDir: casesDir,
        defaultFixtureReposRoot: tmp,
      });
      expect(res.exitCode).toBe(2);
      expect(res.message).not.toContain("not wired yet");
      expect(res.message).toContain("missing pinned model");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("(2) RigPairedArmDriver defaults edgSkillRef to merged U6 skills/core/rig-graph and bundles it ONLY on edg_on", async () => {
    expect(DEFAULT_EDG_SKILL_REF).toBe("skills/core/rig-graph");
    const tmp = mkdtempSync(path.join(os.tmpdir(), "u7f-skill-"));
    try {
      const repoDir = path.join(tmp, "repo");
      mkdirSync(repoDir, { recursive: true });

      const seen: { arm: string; rigYaml: string; agentYaml: string; skillMdExists: boolean }[] = [];
      const driver = new RigPairedArmDriver({
        fixtureReposRoot: tmp,
        runIsolatedRigArm(ctx) {
          const skillMd = path.join(path.dirname(ctx.rigSpecPath), "agent", "skills", "core", "rig-graph", "SKILL.md");
          seen.push({
            arm: ctx.request.arm.id,
            rigYaml: ctx.rigYaml,
            agentYaml: ctx.agentYaml,
            skillMdExists: existsSync(skillMd),
          });
          return Promise.resolve({
            seat: { runtime: ctx.request.runtime, sessionName: `eval-builder@${ctx.request.arm.id}` },
            window: { startIso: "2026-12-14T12:00:00.000Z", endIso: "2026-12-14T12:00:05.000Z" },
            wallClockMs: 5_000,
            graphFacts: null,
            error: null,
          });
        },
      });

      const acceptance = {
        argv: [process.execPath, "-e", "process.exit(0)"],
        timeoutMs: 5_000,
        expectExitCode: 0,
        expectFiles: [],
      };
      for (const arm of [
        { id: "edg_off" as const, includeEdgSkill: false },
        { id: "edg_on" as const, includeEdgSkill: true },
      ]) {
        const out = await driver.executeArm({
          caseId: "u7f-skill-ref",
          prompt: "verify",
          fixtureRepo: "repo",
          runtime: "claude-code",
          pinnedModel: "claude-opus-5-5",
          arm,
          repetition: 1,
          orderIndex: arm.includeEdgSkill ? 1 : 0,
          acceptance,
        });
        await out.dispose?.();
      }

      const off = seen.find((s) => s.arm === "edg_off")!;
      const on = seen.find((s) => s.arm === "edg_on")!;
      expect(off.skillMdExists).toBe(false);
      expect(on.skillMdExists).toBe(true);
      expect(off.agentYaml).toContain("skills: []");
      expect(off.agentYaml).not.toContain("rig-graph");
      expect(on.agentYaml).toContain('"skills/core/rig-graph"');
      expect(on.agentYaml).not.toContain("skills/openrig/rig-graph");
      expect(validateAgentSpecFromYaml(off.agentYaml).valid).toBe(true);
      expect(validateAgentSpecFromYaml(on.agentYaml).valid).toBe(true);

      // Unsafe edgSkillRef must be rejected loudly.
      expect(() => new RigPairedArmDriver({ fixtureReposRoot: tmp, edgSkillRef: "../escape" })).toThrow(/unsafe edgSkillRef/);
      expect(() => buildPairedScratchAgentYaml({ includeEdgSkill: true, edgSkillRef: "../escape" })).toThrow(/unsafe edgSkillRef/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("(3) buildPairedScratchRigYaml emits version 0.2 pods/members YAML validated by the real OpenRig validator across all 3 runtimes", () => {
    const cases = [
      { runtime: "claude-code" as const, model: "claude-opus-5-5" },
      { runtime: "codex" as const, model: "gpt-6.1-terra" },
      { runtime: "pi" as const, model: "ollamacloud/glm-5.2" },
    ];
    for (const c of cases) {
      const yaml = buildPairedScratchRigYaml({
        rigName: `paired-${c.runtime}-r1`,
        workspaceDir: "/tmp/paired-ws",
        runtime: c.runtime,
        pinnedModel: c.model,
        includeEdgSkill: true,
        edgSkillRef: DEFAULT_EDG_SKILL_REF,
      });
      const verdict = validateRigSpecFromYaml(yaml);
      expect(verdict.valid, `${c.runtime}: ${verdict.errors.join("; ")}`).toBe(true);
      expect(verdict.errors).toEqual([]);
      expect(yaml).toContain('version: "0.2"');
      expect(yaml).toContain("pods:");
      expect(yaml).toContain("members:");
      expect(yaml).toContain(`model: ${JSON.stringify(c.model)}`);
      if (c.runtime === "pi") {
        expect(yaml).toContain("link_operator_models: true");
      } else {
        expect(yaml).not.toContain("link_operator_models");
      }
    }

    // Invalid model token (leading dash / whitespace) fails real validator inside buildPairedScratchRigYaml.
    expect(() =>
      buildPairedScratchRigYaml({
        rigName: "paired-bad-model",
        workspaceDir: "/tmp/paired-ws",
        runtime: "codex",
        pinnedModel: "--bad model",
        includeEdgSkill: false,
        edgSkillRef: DEFAULT_EDG_SKILL_REF,
      }),
    ).toThrow(/invalid v0\.2 rig spec/);
  });

  it("(4) drives the REAL --paired --provider rig wiring end-to-end against a fake runtime across claude-code, codex, and pi (ZERO model tokens)", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "u7f-fake-runtime-"));
    try {
      const casesDir = path.join(tmp, "cases");
      const reposRoot = path.join(tmp, "repos");
      const repoDir = path.join(reposRoot, "mini-repo");
      mkdirSync(casesDir, { recursive: true });
      mkdirSync(repoDir, { recursive: true });
      writeFileSync(path.join(repoDir, "seed.txt"), "seed\n", "utf8");

      writeFileSync(
        path.join(casesDir, "paired.yaml"),
        [
          "- kind: paired",
          "  id: u7f-live-wiring",
          "  name: Fake-runtime live wiring proof",
          '  prompt: "Create artifacts/done.txt with ok"',
          "  fixtureRepo: mini-repo",
          "  runtimes: [claude-code, codex, pi]",
          "  repetitions: 1",
          "  arms:",
          "    - id: edg_off",
          "      includeEdgSkill: false",
          "    - id: edg_on",
          "      includeEdgSkill: true",
          "  acceptance:",
          "    argv: [node, -e, 'const fs=require(\"node:fs\"); process.exit(fs.readFileSync(\"artifacts/done.txt\",\"utf8\").trim()===\"ok\"?0:1)']",
          "    expectFiles: [artifacts/done.txt]",
        ].join("\n"),
        "utf8",
      );

      // Clock aligned with U7a fixtures so each runtime's private-instance record falls strictly inside [startIso, endIso].
      const armClocks: Record<string, { boot: string; start: string; end: string }> = {
        "claude-code:edg_off": { boot: "2026-12-14T12:47:59.000Z", start: "2026-12-14T12:48:00.000Z", end: "2026-12-14T12:49:00.000Z" },
        "claude-code:edg_on": { boot: "2026-12-14T12:48:29.000Z", start: "2026-12-14T12:48:30.000Z", end: "2026-12-14T12:49:00.000Z" },
        "codex:edg_off": { boot: "2026-12-14T12:39:59.000Z", start: "2026-12-14T12:40:00.000Z", end: "2026-12-14T12:42:00.000Z" },
        "codex:edg_on": { boot: "2026-12-14T12:41:41.000Z", start: "2026-12-14T12:41:42.000Z", end: "2026-12-14T12:42:00.000Z" },
        "pi:edg_off": { boot: "2026-12-14T12:42:59.000Z", start: "2026-12-14T12:43:00.000Z", end: "2026-12-14T12:46:00.000Z" },
        "pi:edg_on": { boot: "2026-12-14T12:44:59.000Z", start: "2026-12-14T12:45:00.000Z", end: "2026-12-14T12:46:00.000Z" },
      };

      const startedHomes: string[] = [];
      const stoppedHomes: string[] = [];
      const tornDownRigs: string[] = [];
      let nextPort = 41_100;
      let currentKey = "";
      let currentClockStep = 0;

      interface ActiveRigState {
        readonly rigId: string;
        readonly sessionName: string;
        readonly runtime: string;
        readonly includeEdgSkill: boolean;
        readonly openrigHome: string;
        promptSent: boolean;
        psAfterSend: number;
      }
      const activeByHome: Map<string, ActiveRigState> = new Map();

      const fakeStartDaemon = (
        openrigHome: string,
        opts: { readonly isolateUserHome: boolean; readonly runtime: string },
      ): Promise<LiveArmDaemonHandle> => {
        mkdirSync(openrigHome, { recursive: true });
        startedHomes.push(openrigHome);
        const port = nextPort++;
        const env = buildPrivateArmDaemonEnv(openrigHome, port, {
          isolateUserHome: opts.isolateUserHome,
          parentEnv: { PATH: process.env["PATH"], OPENRIG_SESSION_NAME: "live-seat@prod", OPENRIG_URL: "http://100.76.25.39:7433" },
        });
        // Verify private loopback isolation invariants on every arm's env.
        expect(env["OPENRIG_TEST_LISTENER"]).toBe("loopback");
        expect(env["OPENRIG_BIND_HOST"]).toBe("");
        expect(env["OPENRIG_NO_KERNEL"]).toBe("1");
        expect(env["OPENRIG_HOME"]).toBe(path.resolve(openrigHome));
        expect(env["OPENRIG_DB"]).toBe(path.join(path.resolve(openrigHome), "openrig.sqlite"));
        expect(env["OPENRIG_URL"]).toBe(`http://127.0.0.1:${port}`);
        expect(env["OPENRIG_SESSION_NAME"]).toBeUndefined();
        return Promise.resolve({
          port,
          baseUrl: `http://127.0.0.1:${port}`,
          env,
          stop(): Promise<void> {
            stoppedHomes.push(openrigHome);
            return Promise.resolve();
          },
        });
      };

      const fakeExecRig = (
        args: readonly string[],
        env: Readonly<Record<string, string | undefined>>,
        cwd: string,
      ) => {
        const home = env["OPENRIG_HOME"]!;
        const cmd = args[0];
        if (cmd === "up") {
          const specPath = args[1]!;
          const rawRig = readFileSync(specPath, "utf8");
          expect(validateRigSpecFromYaml(rawRig).valid).toBe(true);
          const rawAgent = readFileSync(path.join(path.dirname(specPath), "agent", "agent.yaml"), "utf8");
          expect(validateAgentSpecFromYaml(rawAgent).valid).toBe(true);

          const runtime = /runtime:\s*"([^"]+)"/.exec(rawRig)![1]!;
          const rigName = /name:\s*"([^"]+)"/.exec(rawRig)![1]!;
          const includeEdgSkill = rawAgent.includes("skills/core/rig-graph");
          const skillMdPath = path.join(path.dirname(specPath), "agent", "skills", "core", "rig-graph", "SKILL.md");
          expect(existsSync(skillMdPath)).toBe(includeEdgSkill);

          const sessionName = `eval-builder@${rigName}`;
          currentKey = `${runtime}:${includeEdgSkill ? "edg_on" : "edg_off"}`;
          currentClockStep = 0;
          activeByHome.set(home, {
            rigId: rigName,
            sessionName,
            runtime,
            includeEdgSkill,
            openrigHome: home,
            promptSent: false,
            psAfterSend: 0,
          });
          return Promise.resolve({
            code: 0,
            stdout: JSON.stringify({ status: "completed", rigId: rigName, attachCommand: `tmux attach -t ${sessionName}` }),
            stderr: "",
          });
        }
        if (cmd === "whoami") {
          return Promise.resolve({
            code: 0,
            stdout: JSON.stringify({ identity: { occupantGeneration: "gen-u7f-1" } }),
            stderr: "",
          });
        }
        if (cmd === "ps") {
          const st = activeByHome.get(home)!;
          let activity = "idle";
          if (st.promptSent) {
            st.psAfterSend += 1;
            activity = st.psAfterSend === 1 ? "working" : "idle-at-prompt";
          }
          return Promise.resolve({
            code: 0,
            stdout: JSON.stringify({
              nodes: [{ canonicalSessionName: st.sessionName, agentActivity: activity }],
            }),
            stderr: "",
          });
        }
        if (cmd === "send") {
          expect(args[1]).toBe("--raw");
          const st = activeByHome.get(home)!;
          st.promptSent = true;
          // Fake runtime solves the task inside the arm's isolated workspace copy.
          mkdirSync(path.join(cwd, "artifacts"), { recursive: true });
          writeFileSync(path.join(cwd, "artifacts", "done.txt"), "ok\n", "utf8");

          // Fake runtime writes authoritative U7a usage records into THIS arm's private OPENRIG_HOME.
          if (st.runtime === "claude-code") {
            const transcriptPath = path.join(home, "claude-session.jsonl");
            cpSync(path.join(U7A_FIXTURES_DIR, "claude-code-transcript.jsonl"), transcriptPath);
            mkdirSync(path.join(home, "state", "context-usage"), { recursive: true });
            writeFileSync(
              path.join(home, "state", "context-usage", `${st.sessionName}.json`),
              JSON.stringify({ session_id: "u7f-claude-gen", transcript_path: transcriptPath, context_window: { used_percentage: 10 } }),
              "utf8",
            );
          } else if (st.runtime === "codex") {
            // Write rollout under Codex provider context's hashed codexSeatHomePath (>24 char sessionName).
            const sessionsDir = path.join(codexSeatHomePath(home, st.sessionName), "sessions", "2026", "12", "14");
            mkdirSync(sessionsDir, { recursive: true });
            cpSync(path.join(U7A_FIXTURES_DIR, "codex-rollout.jsonl"), path.join(sessionsDir, "rollout-u7f.jsonl"));
          } else if (st.runtime === "pi") {
            const piDir = path.join(home, "state", "pi", st.sessionName, "sessions");
            mkdirSync(piDir, { recursive: true });
            cpSync(path.join(U7A_FIXTURES_DIR, "pi-session.jsonl"), path.join(piDir, "2026-12-14_u7f.jsonl"));
          }

          // On edg_on, fake runtime writes a real EDG runToDocument run.json (2 certs, 1 resume after guard_miss).
          if (st.includeEdgSkill) {
            const graphDir = path.join(home, "graphs", "g1");
            mkdirSync(graphDir, { recursive: true });
            writeFileSync(
              path.join(graphDir, "run.json"),
              sampleEdgRunDocument({ graphId: "g1", attempt: 2, certSteps: ["test", "lint"], guardMissStep: "test" }),
              "utf8",
            );
          }
          return Promise.resolve({ code: 0, stdout: "", stderr: "" });
        }
        if (cmd === "down") {
          tornDownRigs.push(args[1]!);
          return Promise.resolve({ code: 0, stdout: "", stderr: "" });
        }
        return Promise.resolve({ code: 1, stdout: "", stderr: `unexpected rig cmd: ${cmd}` });
      };

      const fakeNow = (): Date => {
        if (!currentKey) return new Date("2026-12-14T12:00:00.000Z");
        const entry = armClocks[currentKey]!;
        // After `rig up` resets currentClockStep = 0, now() is called at:
        // 0 = startIso (before send), 1 = endIso (after final idle), 2 = wallClockMs.
        const seq = [entry.start, entry.end, entry.end];
        const iso = seq[Math.min(currentClockStep++, seq.length - 1)]!;
        return new Date(iso);
      };

      const outJson = path.join(tmp, "out", "live-wired.json");
      const outMd = path.join(tmp, "out", "live-wired.md");
      const run = await runPairedEvalCli(
        [
          "--paired",
          "--provider", "rig",
          "--cases-dir", casesDir,
          "--fixture-repos-root", reposRoot,
          "--models", JSON.stringify({
            "claude-code": "claude-opus-5-5",
            codex: "gpt-6.3-astra",
            pi: "omlx/Qwen4-35B-A3B-oQ4e-mtp",
          }),
          "--ceiling-claude", "60000000",
          "--ceiling-codex", "60000000",
          "--ceiling-pi", "60000000",
          "--out", outJson,
          "--report", outMd,
        ],
        {
          defaultCasesDir: casesDir,
          defaultFixtureReposRoot: reposRoot,
          liveArmDeps: {
            startDaemon: fakeStartDaemon,
            execRig: fakeExecRig,
            now: fakeNow,
            sleep: () => Promise.resolve(),
            pollMs: 1,
            stableIdlePolls: 2,
            bootTimeoutMs: 2_000,
            turnTimeoutMs: 2_000,
            isolateUserHome: true,
          },
        },
      );

      expect(run.exitCode, run.message).toBe(0);
      expect(startedHomes).toHaveLength(6); // 3 runtimes x 2 arms
      expect(stoppedHomes).toHaveLength(6);
      expect(tornDownRigs).toHaveLength(6);
      // Every arm's temporary openrigHome was cleaned up by dispose() AFTER ledger measurement.
      for (const h of startedHomes) {
        expect(existsSync(h)).toBe(false);
      }

      const report = JSON.parse(readFileSync(outJson, "utf8")) as PairedEvalReport;
      expect(report.pairs).toHaveLength(3);
      expect(report.cells).toHaveLength(3);

      const cc = report.cells.find((c) => c.runtime === "claude-code")!;
      expect(cc.verdict).toBe("promote_candidate");
      expect(cc.uncachedInputTokens.medianOff).toBe(8);
      expect(cc.uncachedInputTokens.medianOn).toBe(4);
      expect(cc.edgOnGraphFacts).toEqual({
        totalGraphRuns: 1,
        totalCertifiedBypasses: 2,
        totalGuardMissHalts: 1,
        totalGraphResumes: 1,
      });

      const cx = report.cells.find((c) => c.runtime === "codex")!;
      expect(cx.verdict).toBe("promote_candidate");
      expect(cx.uncachedInputTokens.medianOff).toBe(9_304);
      expect(cx.uncachedInputTokens.medianOn).toBe(144);
      expect(cx.edgOnGraphFacts).toEqual({
        totalGraphRuns: 1,
        totalCertifiedBypasses: 2,
        totalGuardMissHalts: 1,
        totalGraphResumes: 1,
      });

      const pi = report.cells.find((c) => c.runtime === "pi")!;
      expect(pi.verdict).toBe("promote_candidate");
      expect(pi.uncachedInputTokens.medianOff).toBe(6_853);
      expect(pi.uncachedInputTokens.medianOn).toBe(417);
      expect(pi.edgOnGraphFacts).toEqual({
        totalGraphRuns: 1,
        totalCertifiedBypasses: 2,
        totalGuardMissHalts: 1,
        totalGraphResumes: 1,
      });

      // Every edg_off arm records null graphFacts; every edg_on arm records collected graphFacts.
      for (const pair of report.pairs) {
        expect(pair.edgOff.graphFacts).toBeNull();
        expect(pair.edgOn.graphFacts).toEqual({ graphRuns: 1, certifiedBypasses: 2, guardMissHalts: 1, graphResumes: 1 });
      }

      // Seed fixture repo was never mutated.
      expect(existsSync(path.join(repoDir, "artifacts", "done.txt"))).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("tears down rig and private daemon on mid-arm send failure, keeps isolated HOME as a sibling, and ignores symlinked graph run.json", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "u7f-teardown-"));
    try {
      const repoDir = path.join(tmp, "repo");
      mkdirSync(repoDir, { recursive: true });

      // Isolated HOME must be a sibling of openrigHome (workspaces-o9o.36), never nested inside it.
      const fakeOpenRigHome = path.join(tmp, "arm", "openrig-home");
      const env = buildPrivateArmDaemonEnv(fakeOpenRigHome, 42_000, { isolateUserHome: true });
      expect(env["HOME"]).toBe(path.join(tmp, "arm", "isolated-user-home"));
      expect(env["HOME"]!.startsWith(fakeOpenRigHome + path.sep)).toBe(false);
      expect(env["OPENRIG_TEST_LISTENER"]).toBe("loopback");

      // Symlinked graph dir/run.json AND non-EDG JSON documents must be rejected by collectEdgGraphFacts (runFromDocument).
      const targetRun = path.join(tmp, "outside-run.json");
      writeFileSync(targetRun, sampleEdgRunDocument({ graphId: "evil", attempt: 5, certSteps: ["s1"] }), "utf8");
      const graphsDir = path.join(tmp, "fake-home", "graphs");
      mkdirSync(path.join(graphsDir, "legit"), { recursive: true });
      writeFileSync(
        path.join(graphsDir, "legit", "run.json"),
        sampleEdgRunDocument({ graphId: "legit", attempt: 1, certSteps: ["s1"] }),
        "utf8",
      );
      mkdirSync(path.join(graphsDir, "non-edg"), { recursive: true });
      writeFileSync(path.join(graphsDir, "non-edg", "run.json"), JSON.stringify({ arbitrary: true }), "utf8");
      symlinkSync(targetRun, path.join(graphsDir, "evil-link"));
      expect(collectEdgGraphFacts(path.join(tmp, "fake-home"))).toEqual({
        graphRuns: 1,
        certifiedBypasses: 1,
        guardMissHalts: 0,
        graphResumes: 0,
      });

      // F001 pin: resolvePrivateArmLedgerPaths resolves Codex rollouts through codexSeatHomePath (hashed for >24-char session names),
      // NOT the unhashed <openrigHome>/codex-seats/<sessionName> path.
      const longSession = "eval-builder@paired-edg-green-chain-edg_off-r1";
      expect(longSession.length).toBeGreaterThan(24);
      const hashedHome = path.join(tmp, "codex-hashed-home");
      const hashedSessions = path.join(codexSeatHomePath(hashedHome, longSession), "sessions");
      const unhashedSessions = path.join(hashedHome, "codex-seats", longSession, "sessions");
      expect(hashedSessions).not.toBe(unhashedSessions);
      mkdirSync(unhashedSessions, { recursive: true });
      writeFileSync(path.join(unhashedSessions, "rollout-wrong.jsonl"), "{}\n", "utf8");
      expect(resolvePrivateArmLedgerPaths(hashedHome, longSession, "codex").codexRolloutPath).toBeNull();
      mkdirSync(hashedSessions, { recursive: true });
      const expectedRollout = path.join(hashedSessions, "rollout-right.jsonl");
      writeFileSync(expectedRollout, "{}\n", "utf8");
      expect(resolvePrivateArmLedgerPaths(hashedHome, longSession, "codex").codexRolloutPath).toBe(expectedRollout);

      // F003 pin: DynamicPrivatePiLedger MUST preserve fail-closed SQLite unmeasuredResult (e.g. origin='unknown' or corrupt DB)
      // and NEVER silently fall back to a sibling Pi JSONL file.
      const piFailHome = path.join(tmp, "pi-failclosed-home");
      mkdirSync(piFailHome, { recursive: true });
      const siblingJsonl = path.join(piFailHome, "pi-session.jsonl");
      cpSync(path.join(U7A_FIXTURES_DIR, "pi-session.jsonl"), siblingJsonl);
      const badOriginDbPath = path.join(piFailHome, "openrig.sqlite");
      const badDb = new Database(badOriginDbPath);
      try {
        badDb.exec(`CREATE TABLE pi_usage_entries (
          id INTEGER PRIMARY KEY,
          pi_session_id TEXT,
          entry_id TEXT,
          entry_timestamp TEXT,
          kind TEXT,
          provider TEXT,
          model TEXT,
          input_tokens INTEGER,
          output_tokens INTEGER,
          cache_read_tokens INTEGER,
          cache_write_tokens INTEGER,
          cost_total REAL,
          origin TEXT,
          seat_session TEXT,
          occupant_generation TEXT
        )`);
        badDb.prepare(
          `INSERT INTO pi_usage_entries (pi_session_id, entry_id, entry_timestamp, kind, provider, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_total, origin, seat_session, occupant_generation)
           VALUES ('s1', 'e1', '2026-12-14T12:45:03.354Z', 'assistant', 'omlx', 'Qwen4-35B-A3B-oQ4e-mtp', 417, 56, 6428, 0, 0, 'unknown', 'p-s@u7api', 'g1')`,
        ).run();
      } finally {
        badDb.close();
      }
      const piRegistry = new PairedArmLedgerRegistry();
      piRegistry.register("p-s@u7api", {
        openrigHome: piFailHome,
        claudeTranscriptPath: null,
        codexRolloutPath: null,
        piDbPath: badOriginDbPath,
        piSessionJsonlPath: siblingJsonl,
      });
      const piLedger = new DynamicPrivatePiLedger(piRegistry);
      const failClosedRes = await piLedger.measure(
        { runtime: "pi", sessionName: "p-s@u7api", occupantGeneration: "g1" },
        { startIso: "2026-12-14T12:45:00.000Z", endIso: "2026-12-14T12:46:00.000Z" },
      );
      expect(failClosedRes.uncachedInputTokens).toBe("unmeasured");
      expect(failClosedRes.warnings.some((w) => w.includes("pi_unproven_origin"))).toBe(true);

      // Mid-arm failure after `rig up` MUST still invoke `rig down` and `daemon.stop()`.
      let downCalledWith: string | null = null;
      let daemonStopped = false;
      const runner = createLiveIsolatedRigArmRunner({
        startDaemon: (openrigHome) => {
          mkdirSync(openrigHome, { recursive: true });
          return Promise.resolve({
            port: 42_001,
            baseUrl: "http://127.0.0.1:42001",
            env: buildPrivateArmDaemonEnv(openrigHome, 42_001, { isolateUserHome: true }),
            stop() {
              daemonStopped = true;
              return Promise.resolve();
            },
          });
        },
        execRig: (args) => {
          if (args[0] === "up") {
            return Promise.resolve({
              code: 0,
              stdout: JSON.stringify({ status: "completed", rigId: "rig-fail-1", attachCommand: "tmux attach -t eval-builder@rig-fail-1" }),
              stderr: "",
            });
          }
          if (args[0] === "whoami") {
            return Promise.resolve({ code: 0, stdout: JSON.stringify({ identity: { occupantGeneration: "g1" } }), stderr: "" });
          }
          if (args[0] === "ps") {
            return Promise.resolve({
              code: 0,
              stdout: JSON.stringify({ nodes: [{ canonicalSessionName: "eval-builder@rig-fail-1", agentActivity: "idle" }] }),
              stderr: "",
            });
          }
          if (args[0] === "send") {
            return Promise.resolve({ code: 1, stdout: "", stderr: "transport error" });
          }
          if (args[0] === "down") {
            downCalledWith = args[1]!;
            return Promise.resolve({ code: 0, stdout: "", stderr: "" });
          }
          return Promise.resolve({ code: 1, stdout: "", stderr: "unexpected" });
        },
        sleep: () => Promise.resolve(),
        pollMs: 1,
        bootTimeoutMs: 2_000,
        turnTimeoutMs: 2_000,
      });

      const driver = new RigPairedArmDriver({ fixtureReposRoot: tmp, runIsolatedRigArm: runner });
      const res = await driver.executeArm({
        caseId: "fail-case",
        prompt: "do work",
        fixtureRepo: "repo",
        runtime: "codex",
        pinnedModel: "gpt-6.1-terra",
        arm: { id: "edg_off", includeEdgSkill: false },
        repetition: 1,
        orderIndex: 0,
        acceptance: { argv: [process.execPath, "-e", "process.exit(0)"], timeoutMs: 5_000, expectExitCode: 0, expectFiles: [] },
      });
      await res.dispose?.();

      expect(res.error).toContain("rig send failed");
      expect(res.acceptance.pass).toBe(false);
      expect(downCalledWith).toBe("rig-fail-1");
      expect(daemonStopped).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
