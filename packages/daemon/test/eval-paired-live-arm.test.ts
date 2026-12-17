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
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Command } from "commander";
import { describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { DaemonClient } from "../../cli/src/client.js";
import { psCommand, type PsDeps } from "../../cli/src/commands/ps.js";
import { sendCommand, type SendDeps } from "../../cli/src/commands/send.js";
import { NodeSettingsFile, STDERR_DIAGNOSTIC_SINK } from "../src/adapters/node-settings-file.js";
import { linkPiOperatorLogin } from "../src/adapters/pi-operator-login.js";
import { hcAttachCommand, tmuxAttachCommand } from "../src/adapters/tmux-server.js";
import { runFromDocument, runToDocument } from "../src/domain/edg/ports.js";
import { codexSeatHomePath } from "../src/domain/provider/ports.js";
import { validateAgentSpecFromYaml, validateRigSpecFromYaml } from "../src/domain/spec-validation-service.js";
import { parseInstant } from "../src/domain/time-values.js";
import { SettingsStore } from "../src/domain/user-settings/settings-store.js";
import { runPairedEvalCli } from "./helpers/eval-paired-cli.js";
import {
  buildPrivateArmDaemonEnv,
  applyPrivateArmCoreEnv,
  defaultStartPrivateHcCore,
  canonicalPairedSeatSessionName,
  collectEdgGraphFacts,
  createLiveIsolatedRigArmRunner,
  DynamicPrivatePiLedger,
  PairedArmLedgerRegistry,
  parseSeatActivityFromPs,
  parseSeatActivityStateFromPs,
  parseSeatSessionNameFromPs,
  resolvePiOperatorLoginConfig,
  resolvePrivateArmLedgerPaths,
  startupTurnPsArgs,
  writePrivatePiDaemonConfig,
  type LiveArmDaemonHandle,
  type LiveRigExecFn,
  type PrivateArmHcCore,
} from "./helpers/eval-paired-live-arm.js";
import { PI_SESSION_LEDGER_SOURCE, PI_SQLITE_LEDGER_SOURCE } from "./helpers/eval-ledger-pi.js";
import { resolveHcSocket } from "../src/adapters/hc-client.js";
import { HcClient } from "../src/adapters/hc-client.js";
import { HC, waitUntil } from "./helpers/hc-private-core.js";
import { runPairedEvals } from "./helpers/eval-paired-runner.js";
import { DEFAULT_ACCEPTANCE_TIMEOUT_MS, type PairedEvalCase, type PairedEvalRuntime } from "./helpers/eval-paired-schema.js";
import type { PairedEvalReport } from "./helpers/eval-paired-report.js";
import {
  buildPairedScratchAgentYaml,
  buildPairedScratchRigName,
  buildPairedScratchRigYaml,
  DEFAULT_EDG_SKILL_REF,
  MAX_PAIRED_RIG_NAME_LEN,
  RigPairedArmDriver,
} from "./helpers/eval-paired-rig-driver.js";
import { stubOf } from "./helpers/tmux-stub.js";
import type { ClaudeAuthFacts } from "../src/domain/provider/claude-auth-status-reader.js";
import { must } from "./helpers/must.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));

const CLAUDE_LOGIN: ClaudeAuthFacts = { loggedIn: true, authMethod: "claude.ai", email: null, orgId: null, orgName: null, subscriptionType: null };

/** workspaces-o0fxd: an operator HOME and an eval Claude home under `tmp`, with a login reader that answers logged in. */
function evalClaudeHomeFixture(tmp: string) {
  const operatorHome = path.join(tmp, "operator-home");
  const evalHome = path.join(tmp, "eval-claude-home");
  mkdirSync(operatorHome, { recursive: true });
  mkdirSync(evalHome, { recursive: true });
  // workspaces-keq00: the first-run state the preflight requires of a home (an operator's after one interactive run).
  writeFileSync(path.join(evalHome, "settings.json"), JSON.stringify({ theme: "dark", skipDangerousModePermissionPrompt: true }));
  writeFileSync(path.join(evalHome, ".claude.json"), JSON.stringify({ hasCompletedOnboarding: true }));
  const logins: string[] = [];
  return {
    operatorHome,
    evalHome,
    logins,
    deps: {
      evalClaudeHome: evalHome,
      parentEnv: { HOME: operatorHome, PATH: process.env["PATH"] },
      accountHome: operatorHome,
      readClaudeHomeLogin: (home: string) => {
        logins.push(home);
        return Promise.resolve({ ok: true as const, observedAt: "2026-12-15T00:00:00.000Z", auth: CLAUDE_LOGIN });
      },
    },
  };
}

/** Stands in for the daemon's bootstrap in a fake runtime: trust for the workspace in the member's claude_config_dir. */
function fakeBootstrapTrust(rigSpec: string, workspaceDir: string): void {
  const m = /^\s*claude_config_dir:\s*"([^"]+)"/m.exec(rigSpec);
  if (!m) return;
  const file = path.join(must(m[1]), ".claude.json");
  const state = (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {}) as { projects?: Record<string, unknown> };
  state.projects = { ...(state.projects ?? {}), [path.resolve(workspaceDir)]: { hasTrustDialogAccepted: true } };
  writeFileSync(file, JSON.stringify(state));
}
const U7A_FIXTURES_DIR = path.resolve(HERE, "../../test-system/evals/fixtures/usage");

/** Runs the REAL `psCommand` from `packages/cli/src/commands/ps.ts` against an in-memory rig/node list. */
async function invokeRealPsCommand(
  args: readonly string[],
  backing: {
    readonly rigs: readonly { readonly rigId: string; readonly name: string; readonly rigName: string }[];
    readonly nodesByRigId: Readonly<Record<string, readonly Record<string, unknown>[]>>;
  },
): Promise<{ code: number; stdout: string; stderr: string }> {
  const stdoutLines: string[] = [];
  const stderrLines: string[] = [];
  const prevExit = process.exitCode;
  process.exitCode = undefined;
  vi.stubEnv("OPENRIG_URL", "http://127.0.0.1:1");
  const client = new DaemonClient("http://127.0.0.1:1", {
    fetchImpl: (input) => {
      const reqUrl = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
      const reqPath = `${reqUrl.pathname}${reqUrl.search}`;
      if (reqPath === "/api/ps" || reqPath.startsWith("/api/ps?")) {
        return Promise.resolve(new Response(JSON.stringify(backing.rigs.map((r) => ({
          rigId: r.rigId,
          name: r.name,
          rigName: r.rigName,
          nodeCount: backing.nodesByRigId[r.rigId]?.length ?? 0,
          runningCount: backing.nodesByRigId[r.rigId]?.length ?? 0,
          status: "running",
          lifecycleState: "running",
          uptime: "1s",
          latestSnapshot: null,
        }))), { status: 200, headers: { "Content-Type": "application/json" } }));
      }
      const match = /^\/api\/rigs\/([^/]+)\/nodes/.exec(reqPath);
      if (match?.[1]) {
        const rid = decodeURIComponent(match[1]);
        return Promise.resolve(new Response(JSON.stringify(backing.nodesByRigId[rid] ?? []), { status: 200, headers: { "Content-Type": "application/json" } }));
      }
      return Promise.resolve(new Response(JSON.stringify({ error: `unexpected path: ${reqPath}` }), { status: 404, headers: { "Content-Type": "application/json" } }));
    },
  });
  const deps = stubOf<PsDeps>({
    clientFactory: () => client,
    hostRegistryLoader: () => ({ ok: true as const, registry: { hosts: [] } }),
    lifecycleDeps: stubOf<NonNullable<PsDeps["lifecycleDeps"]>>({
      fetch: () => Promise.resolve(stubOf<Response>({ ok: true, json: () => Promise.resolve({ status: "ok", selfHostId: "test-host" }) })),
      readFile: () => null,
      exists: () => false,
      isProcessAlive: () => false,
      spawn: () => { throw new Error("No lifecycle allowed"); },
      kill: () => { throw new Error("No lifecycle allowed"); },
    }),
  });
  const logSpy = vi.spyOn(console, "log").mockImplementation((...a) => { stdoutLines.push(a.join(" ")); });
  const errSpy = vi.spyOn(console, "error").mockImplementation((...a) => { stderrLines.push(a.join(" ")); });
  try {
    await new Command().addCommand(psCommand(deps)).parseAsync(["node", "rig", ...args]);
    return { code: typeof process.exitCode === "number" ? process.exitCode : 0, stdout: stdoutLines.join("\n"), stderr: stderrLines.join("\n") };
  } finally {
    logSpy.mockRestore();
    errSpy.mockRestore();
    vi.unstubAllEnvs();
    process.exitCode = prevExit;
  }
}

/** Runs the REAL `sendCommand` from `packages/cli/src/commands/send.ts` and returns captured POST /api/transport/send calls. */
async function invokeRealSendCommand(
  args: readonly string[],
): Promise<{ code: number; calls: { path: string; body: Record<string, unknown> }[]; stdout: string; stderr: string }> {
  const calls: { path: string; body: Record<string, unknown> }[] = [];
  const stdoutLines: string[] = [];
  const stderrLines: string[] = [];
  const prevExit = process.exitCode;
  process.exitCode = undefined;
  vi.stubEnv("OPENRIG_URL", "http://127.0.0.1:1");
  const client = new DaemonClient("http://127.0.0.1:1", {
    fetchImpl: (input, init) => {
      const reqUrl = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
      const reqPath = `${reqUrl.pathname}${reqUrl.search}`;
      const rec = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
      calls.push({ path: reqPath, body: rec });
      return Promise.resolve(new Response(JSON.stringify({ ok: true, sent: true, outcome: "sent" }), { status: 200, headers: { "Content-Type": "application/json" } }));
    },
  });
  const deps = stubOf<SendDeps>({
    clientFactory: () => client,
    hostRegistryLoader: () => ({ ok: true as const, registry: { hosts: [] } }),
    lifecycleDeps: stubOf<NonNullable<SendDeps["lifecycleDeps"]>>({
      fetch: () => Promise.resolve(stubOf<Response>({ ok: true, json: () => Promise.resolve({ selfHostId: "test-host" }) })),
      readFile: () => null,
      exists: () => false,
      isProcessAlive: () => false,
      spawn: () => { throw new Error("No lifecycle allowed"); },
      kill: () => { throw new Error("No lifecycle allowed"); },
    }),
  });
  const logSpy = vi.spyOn(console, "log").mockImplementation((...a) => { stdoutLines.push(a.join(" ")); });
  const errSpy = vi.spyOn(console, "error").mockImplementation((...a) => { stderrLines.push(a.join(" ")); });
  try {
    await new Command().addCommand(sendCommand(deps)).parseAsync(["node", "rig", ...args]);
    return {
      code: typeof process.exitCode === "number" ? process.exitCode : 0,
      calls,
      stdout: stdoutLines.join("\n"),
      stderr: stderrLines.join("\n"),
    };
  } finally {
    logSpy.mockRestore();
    errSpy.mockRestore();
    vi.unstubAllEnvs();
    process.exitCode = prevExit;
  }
}

function sampleEdgRunDocument(opts: {
  readonly graphId: string;
  readonly attempt: number;
  readonly certSteps: readonly string[];
  readonly guardMissStep?: string;
}): string {
  const hash = "a".repeat(64);
  const ts = parseInstant("2026-12-14T12:48:30.000Z", "u7f test");
  const ranStep = (stepId: string): Record<string, unknown> => ({
    stepId,
    state: "ran",
    receipt: {
      stepId,
      attempt: opts.attempt,
      outcome: { kind: "exited", code: 0 },
      stdoutTail: "",
      stderrTail: "",
      stdoutComplete: true,
      stderrComplete: true,
    },
    startedAt: ts,
    finishedAt: ts,
    spill: { stdoutPath: `/tmp/${stepId}.out`, stderrPath: `/tmp/${stepId}.err` },
    stdoutBytes: 0,
    stderrBytes: 0,
  });
  const steps = opts.guardMissStep
    ? [
        ranStep("build"),
        ...opts.certSteps.map((s) =>
          s === opts.guardMissStep
            ? { stepId: s, state: "skipped" }
            : { stepId: s, state: "pending" },
        ),
      ]
    : [ranStep("build"), ...opts.certSteps.map((s) => ranStep(s))];
  const rawDoc = JSON.stringify({
    edgRun: 1,
    graphId: opts.graphId,
    graphHash: hash,
    status: opts.guardMissStep ? "halted" : "complete",
    attempt: opts.attempt,
    attemptStartedAt: ts,
    steps,
    certificates: opts.certSteps.map((s, i) => ({
      certId: `cert-${String(i + 1)}`,
      graphId: opts.graphId,
      graphHash: hash,
      stepId: s,
      attempt: opts.attempt,
      predReceiptHashes: ["c".repeat(64)],
      exactArgsHash: "d".repeat(64),
      receiptHash: "b".repeat(64),
      bypassedBoundary: "in_seat_turn",
      selectorKind: "deterministic",
      selectorTokens: 0,
      createdAt: ts,
    })),
    ...(opts.guardMissStep
      ? {
          halt: {
            kind: "guard_miss",
            step: opts.guardMissStep,
          },
        }
      : {}),
  });
  const validated = runFromDocument(rawDoc);
  expect(validated).not.toBeNull();
  return runToDocument(must(validated));
}

describe("workspaces-w1ejh (U7f): live paired arm wiring, U6 skill ref, and v0.2 scratch rig spec", () => {
  it("waits for two fresh idle observations after a seat needs input", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "paired-needs-input-"));
    try {
      mkdirSync(path.join(root, "repo"));
      const rigName = buildPairedScratchRigName("input-reset", "edg_off", 1);
      const sessionName = canonicalPairedSeatSessionName(rigName);
      const rigId = "01ARZ3NDEKTSV4RRFFQ69G5F99";
      const states = ["running", "idle", "needs_input", "idle", "idle"];
      let sent = false;
      let turnPolls = 0;
      const runner = createLiveIsolatedRigArmRunner({
        startDaemon: (openrigHome) => Promise.resolve({
          port: 42_100, baseUrl: "http://127.0.0.1:42100",
          env: buildPrivateArmDaemonEnv(openrigHome, 42_100, { isolateUserHome: true }),
          stop: () => Promise.resolve(),
        }),
        execRig: (args) => {
          if (args[0] === "up") return Promise.resolve({ code: 0, stdout: JSON.stringify({ status: "completed", rigId }), stderr: "" });
          if (args[0] === "whoami") return Promise.resolve({ code: 0, stdout: "{}", stderr: "" });
          if (args[0] === "ps") {
            // Before the prompt: the startup turn has ended (a fresh Stop hook), the positive signal q0ygw.1.8 waits for; a bare
            // structural idle would never let the prompt go. After it: the task turn's states, which this row is about.
            const agentActivity = sent ? { state: states[Math.min(turnPolls++, states.length - 1)] } : { state: "idle", rawEvent: "Stop" };
            return Promise.resolve({ code: 0, stdout: JSON.stringify([{ rigName, canonicalSessionName: sessionName, agentActivity }]), stderr: "" });
          }
          if (args[0] === "send") sent = true;
          return Promise.resolve({ code: 0, stdout: "", stderr: "" });
        },
        sleep: () => Promise.resolve(), pollMs: 1, stableIdlePolls: 2, bootTimeoutMs: 2_000, turnTimeoutMs: 2_000,
      });
      const driver = new RigPairedArmDriver({ fixtureReposRoot: root, runIsolatedRigArm: runner });
      const out = await driver.executeArm({
        caseId: "input-reset", prompt: "work", fixtureRepo: "repo", runtime: "codex", pinnedModel: "test",
        arm: { id: "edg_off", includeEdgSkill: false }, repetition: 1, orderIndex: 0,
        acceptance: { argv: [process.execPath, "-e", "process.exit(0)"], timeoutMs: 5_000, expectExitCode: 0, expectFiles: [] },
      });
      await out.dispose?.();
      expect(out.error).toBeNull();
      expect(turnPolls).toBe(5);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it("p94rw F1: refuses a conflicting fixture setting before starting a daemon", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "p94rw-fixture-"));
    try {
      const repo = path.join(root, "repo"), managed = path.join(root, "managed");
      mkdirSync(path.join(repo, ".claude"), { recursive: true }); mkdirSync(managed);
      writeFileSync(path.join(repo, ".claude", "settings.json"), JSON.stringify({ env: { DISABLE_UPDATES: "0", SECRET_TOKEN: "private-marker" } }));
      const startDaemon = vi.fn(() => { throw new Error("must not start"); });
      const claude = evalClaudeHomeFixture(root);
      const driver = new RigPairedArmDriver({ fixtureReposRoot: root, ...claude.deps, liveArmDeps: { isolateUserHome: true, managedSettingsDir: managed, startDaemon } });
      await driver.preflight(["claude-code"]);
      const result = await driver.executeArm({
        caseId: "p94rw-settings", prompt: "hi", fixtureRepo: "repo", runtime: "claude-code", pinnedModel: "fixture-model",
        arm: { id: "edg_off", includeEdgSkill: false }, repetition: 1, orderIndex: 0,
        acceptance: { argv: [process.execPath, "-e", "process.exit(0)"], timeoutMs: 5000, expectExitCode: 0, expectFiles: [] },
      });
      try {
        expect(result.error).toContain("DISABLE_UPDATES");
        expect(result.error).not.toContain("private-marker");
        expect(startDaemon).not.toHaveBeenCalled();
      } finally { await result.dispose?.(); }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  it("p94rw: arm env disables Claude updates even when isolation was not requested", () => {
    const home = path.join(os.tmpdir(), "p94rw-arm", "openrig-home");
    const env = buildPrivateArmDaemonEnv(home, 42000, {
      isolateUserHome: false,
      parentEnv: { HOME: "/operator-home", XDG_DATA_HOME: "/operator-home/data", DISABLE_UPDATES: "0" },
    });
    expect(env["HOME"]).toBe("/operator-home");
    expect(env["DISABLE_UPDATES"]).toBe("1");
    const coreEnv: NodeJS.ProcessEnv = { DISABLE_UPDATES: "0" };
    applyPrivateArmCoreEnv(coreEnv);
    expect(coreEnv["DISABLE_UPDATES"]).toBe("1");
    const processEnv: NodeJS.ProcessEnv = { HOME: "/tmp/private-home", HC_SESSION: "p94rw", XDG_RUNTIME_DIR: "/tmp/private-runtime" };
    let atStart: string | undefined;
    const core = defaultStartPrivateHcCore(() => ({
      env: processEnv,
      start: () => { atStart = processEnv["DISABLE_UPDATES"]; },
      stop: () => { return; },
    }));
    expect(atStart).toBe("1");
    expect(core.env["DISABLE_UPDATES"]).toBe("1");
    core.cleanup();
    expect(buildPrivateArmDaemonEnv(home, 42000, { parentEnv: {}, runtime: "pi" })["DISABLE_UPDATES"]).toBeUndefined();
    const piCoreEnv: NodeJS.ProcessEnv = {};
    applyPrivateArmCoreEnv(piCoreEnv, "pi");
    expect(piCoreEnv["DISABLE_UPDATES"]).toBeUndefined();
  });
  it.skipIf(!HC)("p94rw: a private hc terminal inherits the update switch without launching an agent", async () => {
    const core = defaultStartPrivateHcCore();
    try {
      const home = core.env["HOME"];
      if (!home) throw new Error("private core has no home");
      const probe = path.join(home, "p94rw-env-probe");
      const client = new HcClient(core.socketPath);
      await client.call("terminal.run", {
        argv: [process.execPath, "-e", 'require("node:fs").writeFileSync(process.argv[1], process.env.DISABLE_UPDATES ?? "missing")', probe],
        name: "p94rw-probe", no_parent: true, no_notify: true,
      });
      await waitUntil(() => Promise.resolve(existsSync(probe)), Boolean, "private terminal environment probe", 10000);
      expect(readFileSync(probe, "utf8")).toBe("1");
    } finally { core.cleanup(); }
  }, 40000);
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
      const claude = evalClaudeHomeFixture(tmp);
      const driver = new RigPairedArmDriver({
        fixtureReposRoot: tmp,
        ...claude.deps,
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
            delivery: { mode: "after_startup_turn", signal: "turn_end_hook" },
          });
        },
      });

      const acceptance = {
        argv: [process.execPath, "-e", "process.exit(0)"],
        timeoutMs: 5_000,
        expectExitCode: 0,
        expectFiles: [],
      };
      await driver.preflight(["claude-code"]);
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

      const off = must(seen.find((s) => s.arm === "edg_off"));
      const on = must(seen.find((s) => s.arm === "edg_on"));
      expect(off.skillMdExists).toBe(false);
      expect(on.skillMdExists).toBe(true);
      // workspaces-o0fxd: both arms run in the eval Claude home.
      expect(off.rigYaml).toContain(`claude_config_dir: ${JSON.stringify(claude.evalHome)}`);
      expect(on.rigYaml).toContain(`claude_config_dir: ${JSON.stringify(claude.evalHome)}`);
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

  it("(3) buildPairedScratchRigYaml emits version 0.2 pods/members YAML validated by the real OpenRig validator, omits link_operator_models unless explicitly enabled, and buildPairedScratchRigName preserves -rN for long case IDs (N1)", () => {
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
        claudeConfigDir: "/tmp/eval-claude-home",
      });
      const verdict = validateRigSpecFromYaml(yaml);
      expect(verdict.valid, `${c.runtime}: ${verdict.errors.join("; ")}`).toBe(true);
      expect(verdict.errors).toEqual([]);
      expect(yaml).toContain('version: "0.2"');
      expect(yaml).toContain("pods:");
      expect(yaml).toContain("members:");
      expect(yaml).toContain(`model: ${JSON.stringify(c.model)}`);
      // Default omits link_operator_models so hosts without models.json (or without pi.operator_login_dir) are never refused.
      expect(yaml).not.toContain("link_operator_models");
      // workspaces-o0fxd: claude_config_dir only on the claude-code member.
      expect(yaml.includes('claude_config_dir: "/tmp/eval-claude-home"')).toBe(c.runtime === "claude-code");
    }
    // workspaces-o0fxd: a claude-code member never renders without the eval Claude home.
    expect(() => buildPairedScratchRigYaml({
      rigName: "paired-claude-no-home-r1",
      workspaceDir: "/tmp/paired-ws",
      runtime: "claude-code",
      pinnedModel: "claude-opus-5-5",
      includeEdgSkill: false,
      edgSkillRef: DEFAULT_EDG_SKILL_REF,
    })).toThrow(/requires claudeConfigDir/);

    // Opt-in linkOperatorModels: true emits pi.link_operator_models ONLY for pi (validated by real OpenRig validator).
    const piWithModels = buildPairedScratchRigYaml({
      rigName: "paired-pi-models-r1",
      workspaceDir: "/tmp/paired-ws",
      runtime: "pi",
      pinnedModel: "ollamacloud/glm-5.2",
      includeEdgSkill: true,
      edgSkillRef: DEFAULT_EDG_SKILL_REF,
      linkOperatorModels: true,
    });
    expect(validateRigSpecFromYaml(piWithModels).valid).toBe(true);
    expect(piWithModels).toContain("link_operator_models: true");

    const codexIgnoringPiFlag = buildPairedScratchRigYaml({
      rigName: "paired-codex-r1",
      workspaceDir: "/tmp/paired-ws",
      runtime: "codex",
      pinnedModel: "gpt-6.1-terra",
      includeEdgSkill: false,
      edgSkillRef: DEFAULT_EDG_SKILL_REF,
      linkOperatorModels: true,
    });
    expect(codexIgnoringPiFlag).not.toContain("link_operator_models");

    // N1 pin: long case IDs (60+ chars) never drop -${armId}-r${rep} and never collide across repetitions or shared prefixes.
    const longIdA = "edg-very-long-paired-evaluation-case-identifier-prefix-alpha-001";
    const longIdB = "edg-very-long-paired-evaluation-case-identifier-prefix-bravo-002";
    const names = [
      buildPairedScratchRigName(longIdA, "edg_off", 1),
      buildPairedScratchRigName(longIdA, "edg_off", 2),
      buildPairedScratchRigName(longIdA, "edg_on", 1),
      buildPairedScratchRigName(longIdA, "edg_off", 10),
      buildPairedScratchRigName(longIdB, "edg_off", 1),
    ];
    expect(new Set(names).size).toBe(names.length);
    for (const n of names) {
      expect(n.length).toBeLessThanOrEqual(MAX_PAIRED_RIG_NAME_LEN);
      expect(
        validateRigSpecFromYaml(
          buildPairedScratchRigYaml({
            rigName: n,
            workspaceDir: "/tmp/paired-ws",
            runtime: "codex",
            pinnedModel: "gpt-6.1-terra",
            includeEdgSkill: false,
            edgSkillRef: DEFAULT_EDG_SKILL_REF,
          }),
        ).valid,
      ).toBe(true);
    }
    expect(must(names[0]).endsWith("-edg_off-r1")).toBe(true);
    expect(must(names[1]).endsWith("-edg_off-r2")).toBe(true);
    expect(must(names[2]).endsWith("-edg_on-r1")).toBe(true);
    expect(must(names[3]).endsWith("-edg_off-r10")).toBe(true);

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
        readonly rigName: string;
        readonly sessionName: string;
        readonly runtime: string;
        readonly includeEdgSkill: boolean;
        readonly openrigHome: string;
        promptSent: boolean;
        psAfterSend: number;
      }
      const activeByHome: Map<string, ActiveRigState> = new Map();
      let rigUlidCounter = 0;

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
        expect(env["OPENRIG_URL"]).toBe(`http://127.0.0.1:${String(port)}`);
        expect(env["OPENRIG_SESSION_NAME"]).toBeUndefined();
        return Promise.resolve({
          port,
          baseUrl: `http://127.0.0.1:${String(port)}`,
          env,
          stop(): Promise<void> {
            stoppedHomes.push(openrigHome);
            return Promise.resolve();
          },
        });
      };

      const fakeExecRig = async (
        args: readonly string[],
        env: Readonly<Record<string, string | undefined>>,
        cwd: string,
      ) => {
        const home = must(env["OPENRIG_HOME"]);
        const cmd = args[0];
        if (cmd === "up") {
          const specPath = must(args[1]);
          const rawRig = readFileSync(specPath, "utf8");
          expect(validateRigSpecFromYaml(rawRig).valid).toBe(true);
          const rawAgent = readFileSync(path.join(path.dirname(specPath), "agent", "agent.yaml"), "utf8");
          expect(validateAgentSpecFromYaml(rawAgent).valid).toBe(true);

          const runtime = must(must(/runtime:\s*"([^"]+)"/.exec(rawRig))[1]);
          const rigName = must(must(/name:\s*"([^"]+)"/.exec(rawRig))[1]);
          fakeBootstrapTrust(rawRig, cwd);
          const includeEdgSkill = rawAgent.includes("skills/core/rig-graph");
          const skillMdPath = path.join(path.dirname(specPath), "agent", "skills", "core", "rig-graph", "SKILL.md");
          expect(existsSync(skillMdPath)).toBe(includeEdgSkill);

          // Real /api/up returns a ULID rigId (distinct from rigName) AND real tmuxAttachCommand / hcAttachCommand!
          rigUlidCounter += 1;
          const rigId = `01ARZ3NDEKTSV4RRFFQ69G5F${String(rigUlidCounter).padStart(2, "0")}`;
          const sessionName = canonicalPairedSeatSessionName(rigName);
          const attachCommand = rigUlidCounter % 2 === 0
            ? hcAttachCommand(sessionName)
            : tmuxAttachCommand(sessionName);
          currentKey = `${runtime}:${includeEdgSkill ? "edg_on" : "edg_off"}`;
          currentClockStep = 0;
          activeByHome.set(home, {
            rigId,
            rigName,
            sessionName,
            runtime,
            includeEdgSkill,
            openrigHome: home,
            promptSent: false,
            psAfterSend: 0,
          });
          return {
            code: 0,
            stdout: JSON.stringify({ status: "completed", rigId, attachCommand }),
            stderr: "",
          };
        }
        if (cmd === "whoami") {
          return {
            code: 0,
            stdout: JSON.stringify({ identity: { occupantGeneration: "gen-u7f-1" } }),
            stderr: "",
          };
        }
        if (cmd === "ps") {
          // Drive the REAL psCommand from packages/cli/src/commands/ps.ts!
          const st = must(activeByHome.get(home));
          // workspaces-q0ygw.1.8: before the send, the startup turn has ended (a Stop hook); after it, the task turn runs then ends.
          let activityState: "running" | "idle" = "idle";
          if (st.promptSent) {
            st.psAfterSend += 1;
            activityState = st.psAfterSend === 1 ? "running" : "idle";
          }
          const activityHook = activityState === "running" ? "UserPromptSubmit" : "Stop";
          return invokeRealPsCommand(args, {
            rigs: [{ rigId: st.rigId, name: st.rigName, rigName: st.rigName }],
            nodesByRigId: {
              [st.rigId]: [
                {
                  rigId: st.rigId,
                  rigName: st.rigName,
                  logicalId: "eval.builder",
                  podId: "eval",
                  canonicalSessionName: st.sessionName,
                  nodeKind: "agent",
                  runtime: st.runtime,
                  model: null,
                  sessionStatus: "running",
                  startupStatus: "ready",
                  restoreOutcome: "fresh",
                  lifecycleState: "running",
                  tmuxAttachCommand: tmuxAttachCommand(st.sessionName),
                  resumeCommand: null,
                  latestError: null,
                  hasAssignedWork: false,
                  assignedWorkCount: 0,
                  pendingWorkCount: 0,
                  agentActivity: { state: activityState, rawEvent: activityHook },
                },
              ],
            },
          });
        }
        if (cmd === "send") {
          // N2: must pass `--` after `--raw` before `<session> <prompt>`.
          expect(args[1]).toBe("--raw");
          expect(args[2]).toBe("--");
          const st = must(activeByHome.get(home));
          expect(args[3]).toBe(st.sessionName);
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
          return { code: 0, stdout: "", stderr: "" };
        }
        if (cmd === "down") {
          const st = must(activeByHome.get(home));
          expect(args[1]).toBe(st.rigId);
          tornDownRigs.push(must(args[1]));
          return { code: 0, stdout: "", stderr: "" };
        }
        return { code: 1, stdout: "", stderr: `unexpected rig cmd: ${cmd ?? "(missing)"}` };
      };

      const fakeNow = (): Date => {
        if (!currentKey) return new Date("2026-12-14T12:00:00.000Z");
        const entry = must(armClocks[currentKey]);
        // After `rig up` resets currentClockStep = 0, now() is called at:
        // 0 = startIso (before send), 1 = endIso (after final idle), 2 = wallClockMs.
        const seq = [entry.start, entry.end, entry.end];
        const iso = must(seq[Math.min(currentClockStep++, seq.length - 1)]);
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
          claudeHomeDeps: evalClaudeHomeFixture(tmp).deps,
          // workspaces-8z5r3: zero tokens and no host pi: the pi model preflight sees the pinned model listed.
          runPiListModels: () => Promise.resolve({ exitCode: 0, output: "provider  model\nomlx      Qwen4-35B-A3B-oQ4e-mtp\n" }),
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

      const cc = must(report.cells.find((c) => c.runtime === "claude-code"));
      expect(cc.verdict).toBe("promote_candidate");
      expect(cc.uncachedInputTokens.medianOff).toBe(8);
      expect(cc.uncachedInputTokens.medianOn).toBe(4);
      expect(cc.edgOnGraphFacts).toEqual({
        totalGraphRuns: 1,
        totalCertifiedBypasses: 2,
        totalGuardMissHalts: 1,
        totalGraphResumes: 1,
      });

      const cx = must(report.cells.find((c) => c.runtime === "codex"));
      expect(cx.verdict).toBe("promote_candidate");
      expect(cx.uncachedInputTokens.medianOff).toBe(9_304);
      expect(cx.uncachedInputTokens.medianOn).toBe(144);
      expect(cx.edgOnGraphFacts).toEqual({
        totalGraphRuns: 1,
        totalCertifiedBypasses: 2,
        totalGuardMissHalts: 1,
        totalGraphResumes: 1,
      });

      const pi = must(report.cells.find((c) => c.runtime === "pi"));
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
      expect(must(env["HOME"]).startsWith(fakeOpenRigHome + path.sep)).toBe(false);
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
      const failRigId = "01ARZ3NDEKTSV4RRFFQ69G5F99";
      const failRigName = buildPairedScratchRigName("fail-case", "edg_off", 1);
      const failSession = canonicalPairedSeatSessionName(failRigName);
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => { return; });
      try {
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
          execRig: async (args) => {
            if (args[0] === "up") {
              return {
                code: 0,
                stdout: JSON.stringify({ status: "completed", rigId: failRigId, attachCommand: hcAttachCommand(failSession) }),
                stderr: "",
              };
            }
            if (args[0] === "whoami") {
              return { code: 0, stdout: JSON.stringify({ identity: { occupantGeneration: "g1" } }), stderr: "" };
            }
            if (args[0] === "ps") {
              return invokeRealPsCommand(args, {
                rigs: [{ rigId: failRigId, name: failRigName, rigName: failRigName }],
                nodesByRigId: {
                  [failRigId]: [{
                    rigId: failRigId,
                    rigName: failRigName,
                    logicalId: "eval.builder",
                    podId: "eval",
                    canonicalSessionName: failSession,
                    nodeKind: "agent",
                    runtime: "codex",
                    model: null,
                    sessionStatus: "running",
                    startupStatus: "ready",
                    restoreOutcome: "fresh",
                    lifecycleState: "running",
                    tmuxAttachCommand: hcAttachCommand(failSession),
                    resumeCommand: null,
                    latestError: null,
                    hasAssignedWork: false,
                    assignedWorkCount: 0,
                    pendingWorkCount: 0,
                    agentActivity: { state: "idle", rawEvent: "Stop" },
                  }],
                },
              });
            }
            if (args[0] === "send") {
              expect(args.slice(0, 4)).toEqual(["send", "--raw", "--", failSession]);
              return { code: 1, stdout: "", stderr: "transport error" };
            }
            if (args[0] === "down") {
              downCalledWith = must(args[1]);
              return { code: 0, stdout: "", stderr: "" };
            }
            return { code: 1, stdout: "", stderr: "unexpected" };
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
        expect(downCalledWith).toBe(failRigId);
        expect(daemonStopped).toBe(true);
      } finally {
        errSpy.mockRestore();
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("verify-qa F1/F3/N2 real-producer pins: real psCommand (rigName filter, object agentActivity.state running/needs_input/idle), real tmuxAttachCommand & hcAttachCommand, and real sendCommand (--raw -- leading-dash prompt)", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "u7f-real-producers-"));
    try {
      const rigIdUlid = "01ARZ3NDEKTSV4RRFFQ69G5F88";
      const rigName = buildPairedScratchRigName("producer-pin", "edg_off", 1);
      const sessionName = canonicalPairedSeatSessionName(rigName);

      // F1a: real psCommand --rig filters on rigName, NEVER ULID rigId.
      const makePsBacking = (state: "running" | "needs_input" | "idle" | "unknown", rawEvent?: string) => ({
        rigs: [{ rigId: rigIdUlid, name: rigName, rigName }],
        nodesByRigId: {
          [rigIdUlid]: [{
            rigId: rigIdUlid,
            rigName,
            logicalId: "eval.builder",
            podId: "eval",
            canonicalSessionName: sessionName,
            nodeKind: "agent",
            runtime: "codex",
            model: "gpt-6.1-terra",
            sessionStatus: "running",
            startupStatus: "ready",
            restoreOutcome: "fresh",
            lifecycleState: "running",
            tmuxAttachCommand: tmuxAttachCommand(sessionName),
            resumeCommand: null,
            latestError: null,
            hasAssignedWork: false,
            assignedWorkCount: 0,
            pendingWorkCount: 0,
            agentActivity: rawEvent === undefined ? { state } : { state, rawEvent, stale: false },
          }],
        },
      });

      const byUlid = await invokeRealPsCommand(["ps", "--nodes", "--rig", rigIdUlid, "--json"], makePsBacking("idle"));
      expect(byUlid.code).toBe(0);
      expect(JSON.parse(byUlid.stdout)).toEqual([]);
      expect(parseSeatSessionNameFromPs(byUlid.stdout, rigName)).toBeNull();
      expect(parseSeatActivityStateFromPs(byUlid.stdout, sessionName)).toBeNull();

      // F1b & F1c: real psCommand returns top-level array with object agentActivity.state ("running"|"needs_input"|"idle"|"unknown").
      for (const state of ["running", "needs_input", "idle", "unknown"] as const) {
        const res = await invokeRealPsCommand(["ps", "--nodes", "--rig", rigName, "--json"], makePsBacking(state));
        expect(res.code).toBe(0);
        const rows = JSON.parse(res.stdout) as { canonicalSessionName: string; agentActivity: { state: string } }[];
        expect(rows).toHaveLength(1);
        expect(must(rows[0]).agentActivity).toEqual({ state });
        expect(parseSeatSessionNameFromPs(res.stdout, rigName)).toBe(sessionName);
        expect(parseSeatActivityStateFromPs(res.stdout, sessionName)).toBe(state);
      }

      // workspaces-q0ygw.1.8: the compact projection cuts agentActivity to {state}, so the boot poll's turn-end hook is only visible
      // through --fields. Both read through the REAL psCommand.
      expect(startupTurnPsArgs(rigName)).toEqual(["ps", "--nodes", "--rig", rigName, "--json", "--fields", "rigName,canonicalSessionName,agentActivity"]);
      const compactStop = await invokeRealPsCommand(["ps", "--nodes", "--rig", rigName, "--json"], makePsBacking("idle", "Stop"));
      expect(parseSeatActivityFromPs(compactStop.stdout, sessionName)).toEqual({ state: "idle", rawEvent: null, stale: false });
      const fieldsStop = await invokeRealPsCommand(startupTurnPsArgs(rigName), makePsBacking("idle", "Stop"));
      expect(fieldsStop.code).toBe(0);
      expect(parseSeatActivityFromPs(fieldsStop.stdout, sessionName)).toEqual({ state: "idle", rawEvent: "Stop", stale: false });

      // F3: real tmuxAttachCommand (`attach -t \=name`) AND real hcAttachCommand (`hc attach -- s-...`, no `-t`) both succeed,
      // and waitForSeatIdle waits through needs_input -> running -> idle (never settling on needs_input).
      const repoDir = path.join(tmp, "repo");
      mkdirSync(repoDir, { recursive: true });
      const dashPrompt = "--- leading dashes --help --raw";
      for (const attachKind of ["tmux", "hc"] as const) {
        const attachCmd = attachKind === "tmux" ? tmuxAttachCommand(sessionName) : hcAttachCommand(sessionName);
        if (attachKind === "tmux") expect(attachCmd).toContain("\\=");
        if (attachKind === "hc") expect(attachCmd).not.toContain("-t");

        let sent = false;
        let psPolls = 0;
        const turnStates: ("needs_input" | "running" | "idle")[] = ["needs_input", "running", "idle", "idle"];
        let turnIdx = 0;
        let capturedSendArgs: readonly string[] = [];

        const runner = createLiveIsolatedRigArmRunner({
          startDaemon: (openrigHome) => {
            mkdirSync(openrigHome, { recursive: true });
            return Promise.resolve({
              port: 42_100,
              baseUrl: "http://127.0.0.1:42100",
              env: buildPrivateArmDaemonEnv(openrigHome, 42_100, { isolateUserHome: true }),
              stop: () => Promise.resolve(),
            });
          },
          execRig: async (args) => {
            if (args[0] === "up") {
              return {
                code: 0,
                stdout: JSON.stringify({ status: "completed", rigId: rigIdUlid, attachCommand: attachCmd }),
                stderr: "",
              };
            }
            if (args[0] === "whoami") {
              return { code: 0, stdout: JSON.stringify({ identity: { occupantGeneration: "g-f3" } }), stderr: "" };
            }
            if (args[0] === "ps") {
              psPolls += 1;
              // Verify --rig receives rigName (NOT ULID rigId). Discovery and the task turn read the compact projection; the boot wait
              // (after discovery, before the send) asks for agentActivity whole (workspaces-q0ygw.1.8).
              expect(args).toEqual(!sent && psPolls > 1 ? startupTurnPsArgs(rigName) : ["ps", "--nodes", "--rig", rigName, "--json"]);
              // On hc path, simulate empty discovery ps right after `rig up` to pin canonical fallback too.
              if (attachKind === "hc" && psPolls === 1) {
                return { code: 0, stdout: "[]", stderr: "" };
              }
              if (!sent) return invokeRealPsCommand(args, makePsBacking("idle", "Stop"));
              const state = must(turnStates[Math.min(turnIdx++, turnStates.length - 1)]);
              return invokeRealPsCommand(args, makePsBacking(state));
            }
            if (args[0] === "send") {
              capturedSendArgs = [...args];
              sent = true;
              return { code: 0, stdout: "", stderr: "" };
            }
            if (args[0] === "down") {
              expect(args[1]).toBe(rigIdUlid);
              return { code: 0, stdout: "", stderr: "" };
            }
            return { code: 1, stdout: "", stderr: "unexpected" };
          },
          sleep: () => Promise.resolve(),
          pollMs: 1,
          stableIdlePolls: 2,
          bootTimeoutMs: 2_000,
          turnTimeoutMs: 2_000,
        });

        const driver = new RigPairedArmDriver({ fixtureReposRoot: tmp, runIsolatedRigArm: runner });
        const out = await driver.executeArm({
          caseId: "producer-pin",
          prompt: dashPrompt,
          fixtureRepo: "repo",
          runtime: "codex",
          pinnedModel: "gpt-6.1-terra",
          arm: { id: "edg_off", includeEdgSkill: false },
          repetition: 1,
          orderIndex: 0,
          acceptance: { argv: [process.execPath, "-e", "process.exit(0)"], timeoutMs: 5_000, expectExitCode: 0, expectFiles: [] },
        });
        await out.dispose?.();

        expect(out.error).toBeNull();
        expect(out.seat.sessionName).toBe(sessionName);
        expect(turnIdx).toBe(4); // waited past needs_input + running + 2 stable idle polls
        expect(capturedSendArgs).toEqual(["send", "--raw", "--", sessionName, dashPrompt]);
      }

      // N2: real sendCommand parses `send --raw -- <session> "--- leading dashes --help --raw"` verbatim as body text (unwrapped).
      const realSend = await invokeRealSendCommand(["send", "--raw", "--", sessionName, dashPrompt]);
      expect(realSend.code).toBe(0);
      expect(realSend.calls).toHaveLength(1);
      expect(must(realSend.calls[0]).path).toBe("/api/transport/send");
      expect(must(realSend.calls[0]).body["session"]).toBe(sessionName);
      expect(must(realSend.calls[0]).body["text"]).toBe(dashPrompt);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("verify-qa F2 real-producer pin: private Pi daemon config.json resolves pi.operator_login_dir + usage.pi_cost_facts via real SettingsStore and real linkPiOperatorLogin links symlinks across Sparky (auth-only) and stu (auth+models) layouts", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "u7f-pi-login-"));
    try {
      // Sparky layout: auth.json ONLY (0600), no models.json.
      const sparkyOpDir = path.join(tmp, "op-sparky");
      mkdirSync(sparkyOpDir, { recursive: true });
      const sparkyAuth = path.join(sparkyOpDir, "auth.json");
      writeFileSync(sparkyAuth, '{"provider":"test"}\n', "utf8");
      chmodSync(sparkyAuth, 0o600);

      // stu layout: auth.json + models.json (both 0600).
      const stuOpDir = path.join(tmp, "op-stu");
      mkdirSync(stuOpDir, { recursive: true });
      const stuAuth = path.join(stuOpDir, "auth.json");
      const stuModels = path.join(stuOpDir, "models.json");
      writeFileSync(stuAuth, '{"provider":"test"}\n', "utf8");
      writeFileSync(stuModels, '{"providers":{}}\n', "utf8");
      chmodSync(stuAuth, 0o600);
      chmodSync(stuModels, 0o600);

      // 1. Sparky layout: linkOperatorModels MUST be false; config.json resolves pi.operator_login_dir + usage.pi_cost_facts;
      //    real linkPiOperatorLogin links auth.json as a symlink and succeeds.
      const sparkyCfg = resolvePiOperatorLoginConfig({ isolateUserHome: false, explicitOperatorDir: sparkyOpDir });
      expect(sparkyCfg).toEqual({ operatorLoginDir: sparkyOpDir, linkOperatorModels: false });

      const sparkyHome = path.join(tmp, "private-sparky");
      const sparkyConfigPath = writePrivatePiDaemonConfig(sparkyHome, sparkyCfg.operatorLoginDir);
      const sparkyStore = new SettingsStore(new NodeSettingsFile(sparkyConfigPath), sparkyHome, {}, STDERR_DIAGNOSTIC_SINK);
      expect(sparkyStore.resolveOne("usage.pi_cost_facts").value).toBe(true);
      expect(sparkyStore.resolveOne("pi.operator_login_dir").value).toBe(sparkyOpDir);

      const sparkyStateRoot = path.join(sparkyHome, "state", "pi");
      const sparkyAgentDir = path.join(sparkyStateRoot, "eval-builder@paired-pi-r1", "agent");
      mkdirSync(sparkyAgentDir, { recursive: true });
      const sparkyLink = linkPiOperatorLogin({
        stateRoot: sparkyStateRoot,
        agentDir: sparkyAgentDir,
        sessionName: "eval-builder@paired-pi-r1",
        operatorDir: sparkyStore.resolveOne("pi.operator_login_dir").value as string,
        linkModels: sparkyCfg.linkOperatorModels,
      });
      expect(sparkyLink.ok, sparkyLink.ok ? "" : sparkyLink.error).toBe(true);
      expect(lstatSync(path.join(sparkyAgentDir, "auth.json")).isSymbolicLink()).toBe(true);
      expect(readlinkSync(path.join(sparkyAgentDir, "auth.json"))).toBe(sparkyAuth);
      expect(existsSync(path.join(sparkyAgentDir, "models.json"))).toBe(false);

      // 2. stu layout: linkOperatorModels MUST be true; real linkPiOperatorLogin links BOTH auth.json and models.json as symlinks.
      const stuCfg = resolvePiOperatorLoginConfig({ isolateUserHome: false, explicitOperatorDir: stuOpDir });
      expect(stuCfg).toEqual({ operatorLoginDir: stuOpDir, linkOperatorModels: true });

      const stuHome = path.join(tmp, "private-stu");
      const stuConfigPath = writePrivatePiDaemonConfig(stuHome, stuCfg.operatorLoginDir);
      const stuStore = new SettingsStore(new NodeSettingsFile(stuConfigPath), stuHome, {}, STDERR_DIAGNOSTIC_SINK);
      expect(stuStore.resolveOne("usage.pi_cost_facts").value).toBe(true);
      expect(stuStore.resolveOne("pi.operator_login_dir").value).toBe(stuOpDir);

      const stuStateRoot = path.join(stuHome, "state", "pi");
      const stuAgentDir = path.join(stuStateRoot, "eval-builder@paired-pi-r1", "agent");
      mkdirSync(stuAgentDir, { recursive: true });
      const stuLink = linkPiOperatorLogin({
        stateRoot: stuStateRoot,
        agentDir: stuAgentDir,
        sessionName: "eval-builder@paired-pi-r1",
        operatorDir: stuStore.resolveOne("pi.operator_login_dir").value as string,
        linkModels: stuCfg.linkOperatorModels,
      });
      expect(stuLink.ok, stuLink.ok ? "" : stuLink.error).toBe(true);
      expect(lstatSync(path.join(stuAgentDir, "auth.json")).isSymbolicLink()).toBe(true);
      expect(readlinkSync(path.join(stuAgentDir, "auth.json"))).toBe(stuAuth);
      expect(lstatSync(path.join(stuAgentDir, "models.json")).isSymbolicLink()).toBe(true);
      expect(readlinkSync(path.join(stuAgentDir, "models.json"))).toBe(stuModels);

      // 3. Negative control (exact F2 refusal): linkModels=true without operator_login_dir refuses launch loudly.
      const refused = linkPiOperatorLogin({
        stateRoot: stuStateRoot,
        agentDir: stuAgentDir,
        sessionName: "eval-builder@paired-pi-r1",
        operatorDir: undefined,
        linkModels: true,
      });
      expect(refused.ok).toBe(false);
      if (!refused.ok) expect(refused.error).toContain("pi.operator_login_dir");

      // 4. End-to-end RigPairedArmDriver propagation: rigYaml link_operator_models matches resolved piOperatorLoginDir.
      const repoDir = path.join(tmp, "repo");
      mkdirSync(repoDir, { recursive: true });
      for (const layout of [
        { dir: sparkyOpDir, expectLinkModels: false },
        { dir: stuOpDir, expectLinkModels: true },
      ]) {
        let seenRigYaml = "";
        let seenOpDir: string | undefined;
        const driver = new RigPairedArmDriver({
          fixtureReposRoot: tmp,
          liveArmDeps: { piOperatorLoginDir: layout.dir },
          runIsolatedRigArm(ctx) {
            seenRigYaml = ctx.rigYaml;
            seenOpDir = ctx.piOperatorLoginDir;
            return Promise.resolve({
              seat: { runtime: "pi", sessionName: canonicalPairedSeatSessionName(ctx.rigName) },
              window: { startIso: "2026-12-14T12:00:00.000Z", endIso: "2026-12-14T12:00:05.000Z" },
              wallClockMs: 5_000,
              graphFacts: null,
              error: null,
              delivery: { mode: "after_startup_turn", signal: "turn_end_hook" },
            });
          },
        });
        const out = await driver.executeArm({
          caseId: "pi-login-prop",
          prompt: "verify",
          fixtureRepo: "repo",
          runtime: "pi",
          pinnedModel: "ollamacloud/glm-5.2",
          arm: { id: "edg_off", includeEdgSkill: false },
          repetition: 1,
          orderIndex: 0,
          acceptance: { argv: [process.execPath, "-e", "process.exit(0)"], timeoutMs: 5_000, expectExitCode: 0, expectFiles: [] },
        });
        await out.dispose?.();
        expect(seenOpDir).toBe(layout.dir);
        expect(seenRigYaml.includes("link_operator_models: true")).toBe(layout.expectLinkModels);
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("(8) workspaces-crixw: --provider rig --runtimes claude-code,pi launches zero codex daemons, creates zero codex-seats dirs or auth.json symlinks, and reports codex NOT RUN", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "u7g-rig-exclude-codex-"));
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
          "  id: u7g-rig-exclusion",
          "  name: Rig exclusion of codex arm",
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

      const startedRuntimes: string[] = [];
      const startedHomes: string[] = [];
      const observedCodexSeatDirs: string[] = [];
      const rigUpSpecs: string[] = [];
      const armClocks: Record<string, { boot: string; start: string; end: string }> = {
        "claude-code:edg_off": { boot: "2026-12-14T12:47:59.000Z", start: "2026-12-14T12:48:00.000Z", end: "2026-12-14T12:49:00.000Z" },
        "claude-code:edg_on": { boot: "2026-12-14T12:48:29.000Z", start: "2026-12-14T12:48:30.000Z", end: "2026-12-14T12:49:00.000Z" },
        "pi:edg_off": { boot: "2026-12-14T12:42:59.000Z", start: "2026-12-14T12:43:00.000Z", end: "2026-12-14T12:46:00.000Z" },
        "pi:edg_on": { boot: "2026-12-14T12:44:59.000Z", start: "2026-12-14T12:45:00.000Z", end: "2026-12-14T12:46:00.000Z" },
      };

      let nextPort = 41_800;
      let currentKey = "";
      let currentClockStep = 0;
      const activeByHome: Map<string, { rigName: string; sessionName: string; runtime: PairedEvalRuntime; workspaceDir: string; sent: boolean; pollsAfterSend: number }> = new Map();

      const fakeExecRig: LiveRigExecFn = (args, env) => {
        const home = must(env["OPENRIG_HOME"]);
        const cmd = args[0];
        if (cmd === "up") {
          const rigSpec = readFileSync(must(args[1]), "utf8");
          rigUpSpecs.push(rigSpec);
          const rigName = must(must(/^name:\s*"([^"]+)"/m.exec(rigSpec))[1]);
          const runtime = must(must(/^\s*runtime:\s*"([^"]+)"/m.exec(rigSpec))[1]) as PairedEvalRuntime;
          const workspaceDir = must(must(/^\s*cwd:\s*"([^"]+)"/m.exec(rigSpec))[1]);
          fakeBootstrapTrust(rigSpec, workspaceDir);
          const armId = rigName.includes("-edg_on-") ? "edg_on" : "edg_off";
          const sessionName = canonicalPairedSeatSessionName(rigName);
          currentKey = `${runtime}:${armId}`;
          currentClockStep = 0;
          activeByHome.set(home, { rigName, sessionName, runtime, workspaceDir, sent: false, pollsAfterSend: 0 });
          return Promise.resolve({
            code: 0,
            stdout: JSON.stringify({ status: "completed", rigId: `rig-${rigName}` }),
            stderr: "",
          });
        }
        if (cmd === "whoami") {
          return Promise.resolve({ code: 0, stdout: JSON.stringify({ occupantGeneration: "gen-u7g" }), stderr: "" });
        }
        if (cmd === "ps") {
          const st = must(activeByHome.get(home));
          if (!st.sent) {
            return Promise.resolve({
              code: 0,
              stdout: JSON.stringify([{ rigName: st.rigName, canonicalSessionName: st.sessionName, agentActivity: { state: "idle", rawEvent: "Stop" } }]),
              stderr: "",
            });
          }
          st.pollsAfterSend++;
          const state = st.pollsAfterSend === 1 ? "running" : "idle";
          return Promise.resolve({
            code: 0,
            stdout: JSON.stringify([{ rigName: st.rigName, canonicalSessionName: st.sessionName, agentActivity: { state } }]),
            stderr: "",
          });
        }
        if (cmd === "send") {
          const st = must(activeByHome.get(home));
          st.sent = true;
          mkdirSync(path.join(st.workspaceDir, "artifacts"), { recursive: true });
          writeFileSync(path.join(st.workspaceDir, "artifacts", "done.txt"), "ok\n", "utf8");
          if (st.runtime === "pi") {
            const piDir = path.join(home, "state", "pi", st.sessionName, "sessions");
            mkdirSync(piDir, { recursive: true });
            writeFileSync(
              path.join(piDir, "session-1.jsonl"),
              readFileSync(path.join(U7A_FIXTURES_DIR, "pi-session.jsonl"), "utf8"),
              "utf8",
            );
          }
          // Verify no codex-seats directory exists inside this arm's private OPENRIG_HOME.
          if (existsSync(path.join(home, "codex-seats"))) {
            observedCodexSeatDirs.push(path.join(home, "codex-seats"));
          }
          return Promise.resolve({ code: 0, stdout: "ok", stderr: "" });
        }
        if (cmd === "down") {
          return Promise.resolve({ code: 0, stdout: "down", stderr: "" });
        }
        return Promise.resolve({ code: 1, stdout: "", stderr: `unexpected cmd ${cmd ?? "(missing)"}` });
      };

      const ledgerRegistry = new PairedArmLedgerRegistry();
      const res = await runPairedEvalCli(
        [
          "--paired",
          "--provider", "rig",
          "--runtimes", "claude-code,pi",
          "--cases-dir", casesDir,
          "--fixture-repos-root", reposRoot,
          // Deliberately omit codex from --models: excluded codex must NOT require a model pin.
          "--models", JSON.stringify({
            "claude-code": "claude-opus-5-5",
            pi: "omlx/Qwen4-35B-A3B-oQ4e-mtp",
          }),
          "--ceiling-claude", "60000000",
          "--ceiling-pi", "60000000",
        ],
        {
          defaultCasesDir: casesDir,
          defaultFixtureReposRoot: reposRoot,
          claudeHomeDeps: evalClaudeHomeFixture(tmp).deps,
          // workspaces-8z5r3: zero tokens and no host pi: the pi model preflight sees the pinned model listed.
          runPiListModels: () => Promise.resolve({ exitCode: 0, output: "provider  model\nomlx      Qwen4-35B-A3B-oQ4e-mtp\n" }),
          liveArmDeps: {
            ledgerLocator: ledgerRegistry,
            execRig: fakeExecRig,
            pollMs: 1,
            stableIdlePolls: 1,
            bootTimeoutMs: 2_000,
            turnTimeoutMs: 2_000,
            sleep: () => Promise.resolve(),
            now: () => {
              if (!currentKey) return new Date("2026-12-14T12:00:00.000Z");
              const clk = must(armClocks[currentKey]);
              const seq = [clk.start, clk.end, clk.end];
              const iso = must(seq[Math.min(currentClockStep++, seq.length - 1)]);
              return new Date(iso);
            },
            startDaemon(openrigHome, opts) {
              startedRuntimes.push(opts.runtime);
              startedHomes.push(openrigHome);
              mkdirSync(openrigHome, { recursive: true });
              const port = nextPort++;
              return Promise.resolve({
                openrigHome,
                port,
                baseUrl: `http://127.0.0.1:${String(port)}`,
                env: buildPrivateArmDaemonEnv(openrigHome, port, { isolateUserHome: true }),
                stop: () => Promise.resolve(),
              });
            },
            resolveLedgerPaths(openrigHome, sessionName, runtime) {
              const base = resolvePrivateArmLedgerPaths(openrigHome, sessionName, runtime);
              if (runtime === "claude-code") {
                return { ...base, claudeTranscriptPath: path.join(U7A_FIXTURES_DIR, "claude-code-transcript.jsonl") };
              }
              return base;
            },
          },
        },
      );

      expect(res.exitCode, res.message).toBe(0);
      // Zero codex daemons started, zero codex rig specs generated, zero codex-seats dirs or auth.json symlinks created.
      expect(startedRuntimes).toEqual(["claude-code", "claude-code", "pi", "pi"]);
      expect(startedHomes).toHaveLength(4);
      expect(rigUpSpecs.every((y) => !y.includes('runtime: "codex"'))).toBe(true);
      expect(observedCodexSeatDirs).toEqual([]);

      const report = must(res.report);
      expect(report.excludedRuntimes).toEqual(["codex"]);
      expect(report.pairs).toHaveLength(2); // 1 claude-code pair + 1 pi pair; 0 codex pairs
      const codexCell = must(report.cells.find((c) => c.runtime === "codex"));
      expect(codexCell.excluded).toBe(true);
      expect(codexCell.verdict).toBe("not_run");
      expect(codexCell.validPairs).toBe(0);
      expect(codexCell.passRateOff).toBeNull();
      expect(codexCell.passRateOn).toBeNull();
      const codexBudget = must(report.budgets.find((b) => b.runtime === "codex"));
      expect(codexBudget.excluded).toBe(true);
      expect(codexBudget.measuredPhysicalTokens).toBeNull();
      expect(res.markdown).toContain("NOT RUN (excluded)");
      expect(res.message).toContain("not_run u7g-rig-exclusion[codex] NOT RUN (excluded)");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("workspaces-90d91 (U7h): private hc core env verification, failed-start cleanup, and Pi never-run unmeasured halt", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "u7h-90d91-"));
    try {
      // 1. buildPrivateArmDaemonEnv wires private hc core routing (HC_SESSION + XDG_RUNTIME_DIR + XDG_STATE_HOME,
      // no dead HC_SOCKET) and verifies resolveHcSocket matches hcCore.socketPath under BOTH isolateUserHome modes.
      const hcRuntimeDir = path.join(tmp, "hcs", "r");
      const hcStateDir = path.join(tmp, "hcs", "s");
      const hcSocketPath = path.join(hcRuntimeDir, "herdr-core", "s90d91.sock");
      const fakeCore: PrivateArmHcCore = {
        session: "s90d91",
        socketPath: hcSocketPath,
        env: {
          HC_SESSION: "s90d91",
          DISABLE_UPDATES: "1",
          XDG_RUNTIME_DIR: hcRuntimeDir,
          XDG_STATE_HOME: hcStateDir,
        },
        cleanup: () => { return; },
      };
      for (const isolateUserHome of [false, true]) {
        const openrigHome = path.join(tmp, `oh-${String(isolateUserHome)}`);
        const env = buildPrivateArmDaemonEnv(openrigHome, 42_100, {
          isolateUserHome,
          hcCore: fakeCore,
          parentEnv: { PATH: process.env["PATH"], HOME: "/home/operator", HC_SOCKET: "/run/user/1000/herdr-core/default.sock" },
        });
        expect(env["HC_SESSION"]).toBe("s90d91");
        expect(env["XDG_RUNTIME_DIR"]).toBe(hcRuntimeDir);
        expect(env["XDG_STATE_HOME"]).toBe(hcStateDir);
        expect(env["HC_SOCKET"]).toBeUndefined();
        expect(env["OPENRIG_HC_NO_START_CORE"]).toBe("1");
        expect(resolveHcSocket(env, env["HOME"])).toBe(hcSocketPath);
      }

      // 1b. Fail-closed refusals on unsafe private core configs ("default" session, missing XDG dirs, mismatched socketPath).
      expect(() =>
        buildPrivateArmDaemonEnv(path.join(tmp, "oh-bad1"), 42_101, {
          hcCore: { ...fakeCore, session: "default", env: { ...fakeCore.env, HC_SESSION: "default" } },
        }),
      ).toThrow(/never "default"/);
      expect(() =>
        buildPrivateArmDaemonEnv(path.join(tmp, "oh-bad2"), 42_102, {
          hcCore: { ...fakeCore, env: { HC_SESSION: "s90d91" } },
        }),
      ).toThrow(/XDG_RUNTIME_DIR and XDG_STATE_HOME/);
      expect(() =>
        buildPrivateArmDaemonEnv(path.join(tmp, "oh-bad3"), 42_103, {
          hcCore: { ...fakeCore, socketPath: "/tmp/other/herdr-core/wrong.sock" },
        }),
      ).toThrow(/does not match private core socket/);

      // 1c. defaultStartPrivateDaemon starts the private hc core, passes its routing env to `rig daemon start`,
      // and calls hcCore.cleanup() immediately when `rig daemon start` fails (zero leaked private cores).
      let coreCleanedOnFail = 0;
      let startCmdEnv: Readonly<Record<string, string | undefined>> | undefined;
      const fakeRigBin = path.join(tmp, "fake-rig.js");
      writeFileSync(fakeRigBin, "// placeholder built rig bin\n", "utf8");
      const repoDir = path.join(tmp, "repos", "mini");
      mkdirSync(repoDir, { recursive: true });
      const failDriver = new RigPairedArmDriver({
        fixtureReposRoot: path.join(tmp, "repos"),
        liveArmDeps: {
          rigBin: fakeRigBin,
          isolateUserHome: true,
          startHcCore: () => ({
            ...fakeCore,
            cleanup: () => {
              coreCleanedOnFail += 1;
            },
          }),
          execRig: (args, env) => {
            if (args[0] === "daemon" && args[1] === "start") {
              startCmdEnv = env;
              return Promise.resolve({ code: 1, stdout: "", stderr: "boom" });
            }
            return Promise.resolve({ code: 0, stdout: "", stderr: "" });
          },
        },
      });
      const failOut = await failDriver.executeArm({
        caseId: "u7h-fail-start",
        prompt: "hi",
        fixtureRepo: "mini",
        runtime: "pi",
        pinnedModel: "ollamacloud/glm-5.2",
        arm: { id: "edg_off", includeEdgSkill: false },
        repetition: 1,
        orderIndex: 0,
        acceptance: { argv: [process.execPath, "-e", "process.exit(0)"], timeoutMs: 5_000, expectExitCode: 0, expectFiles: [] },
      });
      await failOut.dispose?.();
      expect(failOut.error).toContain("private daemon failed to start");
      expect(coreCleanedOnFail).toBe(1);
      expect(startCmdEnv?.["HC_SESSION"]).toBe("s90d91");
      expect(startCmdEnv?.["XDG_RUNTIME_DIR"]).toBe(hcRuntimeDir);
      expect(startCmdEnv?.["XDG_STATE_HOME"]).toBe(hcStateDir);
      expect(startCmdEnv?.["HC_SOCKET"]).toBeUndefined();

      let unsafeCoreCleaned = 0;
      const unsafeDriver = new RigPairedArmDriver({
        fixtureReposRoot: path.join(tmp, "repos"),
        ...evalClaudeHomeFixture(tmp).deps,
        liveArmDeps: {
          rigBin: fakeRigBin,
          startHcCore: () => ({ ...fakeCore, env: { ...fakeCore.env, DISABLE_UPDATES: undefined }, cleanup: () => { unsafeCoreCleaned++; } }),
          execRig: () => { throw new Error("must refuse before starting the daemon"); },
        },
      });
      await unsafeDriver.preflight(["claude-code"]);
      const unsafeOut = await unsafeDriver.executeArm({
        caseId: "p94rw-unsafe-core", prompt: "hi", fixtureRepo: "mini", runtime: "claude-code", pinnedModel: "test-model",
        arm: { id: "edg_off", includeEdgSkill: false }, repetition: 1, orderIndex: 0,
        acceptance: { argv: [process.execPath, "-e", "process.exit(0)"], timeoutMs: 5_000, expectExitCode: 0, expectFiles: [] },
      });
      await unsafeOut.dispose?.();
      expect(unsafeOut.error).toContain("private hc core must disable Claude updates");
      expect(unsafeCoreCleaned).toBe(1);

      // 1d (N2 pin): normal arm completion tears down the private daemon and invokes hcCore.cleanup() exactly once.
      let coreCleanedOnNormalStop = 0;
      const normalStopExec: LiveRigExecFn = (args) => {
        if (args[0] === "daemon" && args[1] === "start") return Promise.resolve({ code: 0, stdout: "", stderr: "" });
        if (args[0] === "up") return Promise.resolve({ code: 0, stdout: JSON.stringify({ status: "completed", rigId: "rig-normal-stop" }), stderr: "" });
        if (args[0] === "ps") {
          const rigIdx = args.indexOf("--rig");
          const rigName = rigIdx >= 0 ? args[rigIdx + 1] : "paired-u7h-normal-stop-edg_off-r1";
          if (rigName === undefined) throw new Error("missing --rig operand");
          return Promise.resolve({
            code: 0,
            stdout: JSON.stringify({
              entries: [{ rigName, canonicalSessionName: `eval-builder@${rigName}`, agentActivity: { state: "idle", rawEvent: "Stop" } }],
            }),
            stderr: "",
          });
        }
        if (args[0] === "whoami") return Promise.resolve({ code: 0, stdout: JSON.stringify({ identity: { occupantGeneration: "gen-n2" } }), stderr: "" });
        return Promise.resolve({ code: 0, stdout: "", stderr: "" });
      };
      expect(() => normalStopExec(["ps", "--rig"], {}, tmp)).toThrow("missing --rig operand");
      const normalStopDriver = new RigPairedArmDriver({
        fixtureReposRoot: path.join(tmp, "repos"),
        liveArmDeps: {
          rigBin: fakeRigBin,
          isolateUserHome: true,
          pollMs: 1,
          stableIdlePolls: 1,
          bootTimeoutMs: 5_000,
          turnTimeoutMs: 5_000,
          sleep: () => Promise.resolve(),
          startHcCore: () => ({
            ...fakeCore,
            cleanup: () => {
              coreCleanedOnNormalStop += 1;
            },
          }),
          execRig: normalStopExec,
        },
      });
      const normalOut = await normalStopDriver.executeArm({
        caseId: "u7h-normal-stop",
        prompt: "hi",
        fixtureRepo: "mini",
        runtime: "pi",
        pinnedModel: "ollamacloud/glm-5.2",
        arm: { id: "edg_off", includeEdgSkill: false },
        repetition: 1,
        orderIndex: 0,
        acceptance: { argv: [process.execPath, "-e", "process.exit(0)"], timeoutMs: 5_000, expectExitCode: 0, expectFiles: [] },
      });
      await normalOut.dispose?.();
      expect(normalOut.error).toBeNull();
      expect(coreCleanedOnNormalStop).toBe(1);

      // 1e (N1 pin): if daemon.stop() / hcCore.cleanup() throws, armError records the cleanup failure (never swallowed).
      const cleanupThrowDriver = new RigPairedArmDriver({
        fixtureReposRoot: path.join(tmp, "repos"),
        liveArmDeps: {
          rigBin: fakeRigBin,
          isolateUserHome: true,
          pollMs: 1,
          stableIdlePolls: 1,
          bootTimeoutMs: 5_000,
          turnTimeoutMs: 5_000,
          sleep: () => Promise.resolve(),
          startHcCore: () => ({
            ...fakeCore,
            cleanup: () => {
              throw new Error("private core cleanup refused");
            },
          }),
          execRig: normalStopExec,
        },
      });
      const cleanupThrowOut = await cleanupThrowDriver.executeArm({
        caseId: "u7h-cleanup-throw",
        prompt: "hi",
        fixtureRepo: "mini",
        runtime: "pi",
        pinnedModel: "ollamacloud/glm-5.2",
        arm: { id: "edg_off", includeEdgSkill: false },
        repetition: 1,
        orderIndex: 0,
        acceptance: { argv: [process.execPath, "-e", "process.exit(0)"], timeoutMs: 5_000, expectExitCode: 0, expectFiles: [] },
      });
      await cleanupThrowOut.dispose?.();
      expect(cleanupThrowOut.error).toContain("daemon stop/cleanup failed");
      expect(cleanupThrowOut.error).toContain("private core cleanup refused");

      // 1f (N1 pin): when BOTH an arm error and daemon.stop() failure happen, both are preserved on armError.
      const bothFailDriver = new RigPairedArmDriver({
        fixtureReposRoot: path.join(tmp, "repos"),
        liveArmDeps: {
          rigBin: fakeRigBin,
          isolateUserHome: true,
          pollMs: 1,
          stableIdlePolls: 1,
          bootTimeoutMs: 5_000,
          turnTimeoutMs: 5_000,
          sleep: () => Promise.resolve(),
          startHcCore: () => ({
            ...fakeCore,
            cleanup: () => {
              throw new Error("teardown also failed");
            },
          }),
          execRig: (args) => {
            if (args[0] === "daemon" && args[1] === "start") return Promise.resolve({ code: 0, stdout: "", stderr: "" });
            if (args[0] === "up") return Promise.resolve({ code: 2, stdout: "", stderr: "rig up exploded" });
            return Promise.resolve({ code: 0, stdout: "", stderr: "" });
          },
        },
      });
      const bothFailOut = await bothFailDriver.executeArm({
        caseId: "u7h-both-fail",
        prompt: "hi",
        fixtureRepo: "mini",
        runtime: "pi",
        pinnedModel: "ollamacloud/glm-5.2",
        arm: { id: "edg_off", includeEdgSkill: false },
        repetition: 1,
        orderIndex: 0,
        acceptance: { argv: [process.execPath, "-e", "process.exit(0)"], timeoutMs: 5_000, expectExitCode: 0, expectFiles: [] },
      });
      await bothFailOut.dispose?.();
      expect(bothFailOut.error).toContain("rig up exploded");
      expect(bothFailOut.error).toContain("teardown also failed");

      // 1g (workspaces-keq00): r2's arm 2 reported `rig up failed (code=1): {..."reason":"` and stopped; the arm error keeps
      // rig up's whole output, so the reason past the 400th character reaches the report.
      const longReason = `${JSON.stringify({ ok: false, code: "instantiate_error", detail: "x".repeat(420) }).slice(0, -1)},"reason":"KEQ00_REASON_TAIL blocked on a dialog"}`;
      const longUpDriver = new RigPairedArmDriver({
        fixtureReposRoot: path.join(tmp, "repos"),
        liveArmDeps: {
          rigBin: fakeRigBin,
          isolateUserHome: true,
          pollMs: 1,
          stableIdlePolls: 1,
          bootTimeoutMs: 5_000,
          turnTimeoutMs: 5_000,
          sleep: () => Promise.resolve(),
          startHcCore: () => fakeCore,
          execRig: (args) => {
            if (args[0] === "daemon" && args[1] === "start") return Promise.resolve({ code: 0, stdout: "", stderr: "" });
            if (args[0] === "up") return Promise.resolve({ code: 1, stdout: longReason, stderr: "" });
            return Promise.resolve({ code: 0, stdout: "", stderr: "" });
          },
        },
      });
      const longUpOut = await longUpDriver.executeArm({
        caseId: "keq00-long-up-reason",
        prompt: "hi",
        fixtureRepo: "mini",
        runtime: "pi",
        pinnedModel: "ollamacloud/glm-5.2",
        arm: { id: "edg_off", includeEdgSkill: false },
        repetition: 1,
        orderIndex: 0,
        acceptance: { argv: [process.execPath, "-e", "process.exit(0)"], timeoutMs: 5_000, expectExitCode: 0, expectFiles: [] },
      });
      await longUpOut.dispose?.();
      expect(longReason.length).toBeGreaterThan(400);
      expect(longUpOut.error).toContain("KEQ00_REASON_TAIL blocked on a dialog");

      // 2. DynamicPrivatePiLedger reports NEVER-RUN Pi arms (empty openrig.sqlite, no JSONL OR empty JSONL)
      // as all-4-columns "unmeasured" — NEVER "measured 0".
      const piHome = path.join(tmp, "pi-empty-home");
      mkdirSync(piHome, { recursive: true });
      const piDbPath = path.join(piHome, "openrig.sqlite");
      const db = new Database(piDbPath);
      db.exec(`CREATE TABLE pi_usage_entries (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        pi_session_id TEXT, entry_id TEXT, entry_timestamp TEXT, kind TEXT,
        provider TEXT, model TEXT, input_tokens INTEGER, output_tokens INTEGER,
        cache_read_tokens INTEGER, cache_write_tokens INTEGER, cost_total REAL,
        origin TEXT, seat_session TEXT, occupant_generation TEXT
      )`);
      db.close();

      const reg = new PairedArmLedgerRegistry();
      reg.register("eval-builder@paired-pi-empty-db-r1", {
        openrigHome: piHome,
        claudeTranscriptPath: null,
        codexRolloutPath: null,
        piDbPath,
        piSessionJsonlPath: null,
      });
      const emptyJsonl = path.join(piHome, "empty.jsonl");
      writeFileSync(emptyJsonl, "", "utf8");
      reg.register("eval-builder@paired-pi-empty-jsonl-r1", {
        openrigHome: piHome,
        claudeTranscriptPath: null,
        codexRolloutPath: null,
        piDbPath,
        piSessionJsonlPath: emptyJsonl,
      });

      const piLedger = new DynamicPrivatePiLedger(reg);
      const win = { startIso: "2026-12-15T00:00:00.000Z", endIso: "2026-12-15T00:01:00.000Z" };

      const emptyDbRes = await piLedger.measure({ runtime: "pi", sessionName: "eval-builder@paired-pi-empty-db-r1" }, win);
      expect(emptyDbRes.source).toBe(PI_SQLITE_LEDGER_SOURCE);
      expect(emptyDbRes.uncachedInputTokens).toBe("unmeasured");
      expect(emptyDbRes.outputTokensIncludingReasoning).toBe("unmeasured");
      expect(emptyDbRes.cacheReadTokens).toBe("unmeasured");
      expect(emptyDbRes.cacheWriteTokens).toBe("unmeasured");
      expect(emptyDbRes.warnings).toContain("pi_no_usage_recorded");

      const emptyJsonlRes = await piLedger.measure({ runtime: "pi", sessionName: "eval-builder@paired-pi-empty-jsonl-r1" }, win);
      expect(emptyJsonlRes.source).toBe(PI_SESSION_LEDGER_SOURCE);
      expect(emptyJsonlRes.uncachedInputTokens).toBe("unmeasured");
      expect(emptyJsonlRes.outputTokensIncludingReasoning).toBe("unmeasured");
      expect(emptyJsonlRes.cacheReadTokens).toBe("unmeasured");
      expect(emptyJsonlRes.cacheWriteTokens).toBe("unmeasured");
      expect(emptyJsonlRes.warnings).toContain("pi_no_usage_recorded");

      // 2b. End-to-end runner halt: with empty private openrig.sqlite on failing Pi arms under a 60M ceiling,
      // runPairedEvals halts immediately after arm 1 (NEVER looping through all 30 failing arms!).
      let piArmAttempts = 0;
      const piCase: PairedEvalCase = {
        kind: "paired",
        id: "u7h-pi-halt",
        name: "Pi never-run unmeasured halt",
        prompt: "verify",
        fixtureRepo: "mini",
        runtimes: ["pi"],
        repetitions: 3,
        arms: [
          { id: "edg_off", includeEdgSkill: false },
          { id: "edg_on", includeEdgSkill: true },
        ],
        acceptance: { argv: [process.execPath, "-e", "process.exit(0)"], timeoutMs: DEFAULT_ACCEPTANCE_TIMEOUT_MS, expectExitCode: 0, expectFiles: [] },
      };
      const haltReport = await runPairedEvals({
        cases: [piCase],
        driver: {
          name: "failing-pi-driver",
          executeArm() {
            piArmAttempts += 1;
            return Promise.resolve({
              seat: { runtime: "pi", sessionName: "eval-builder@paired-pi-empty-db-r1" },
              window: win,
              wallClockMs: 50,
              acceptance: { pass: false, exitCode: null, summary: "skipped" },
              graphFacts: null,
              error: "rig up failed: hc core unavailable",
            });
          },
        },
        ledger: piLedger,
        pinnedModels: { pi: "ollamacloud/glm-5.2" },
        budget: { ceilingTokensByRuntime: { pi: 60_000_000 } },
      });
      expect(piArmAttempts).toBe(1);
      expect(haltReport.pairs).toHaveLength(0);
      expect(must(haltReport.budgets[0]).stoppedByBudget).toBe(true);
      expect(must(haltReport.budgets[0]).unmeasuredColumnsEncountered).toBe(4);
      expect(haltReport.warnings).toContain("budget_unmeasured_halt:pi:ceiling=60000000");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
