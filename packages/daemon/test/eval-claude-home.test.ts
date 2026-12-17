/**
 * workspaces-o0fxd: a live paired eval's claude-code arms run in the eval's own Claude home, never the operator's.
 *
 * - the setting resolves fail closed (unset, default home or HOME, a link to either, missing, linked state file);
 * - the driver's preflight refuses the whole run on an unresolved or logged-out home before any arm starts;
 * - the scratch spec carries the home as `claude_config_dir`;
 * - the isolation receipt fails an arm whose trust entry is missing from the eval home or present in the operator's.
 * No real login: the login reader is a fake, and every HOME is a temp folder.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ClaudeAuthAnswer, ClaudeAuthFacts } from "../src/domain/provider/claude-auth-status-reader.js";
import type { UsageReadOutcome } from "../src/domain/provider/usage-windows.js";
import { claudeIsolationReceipt, EVAL_CLAUDE_HOME_ENV, resolveEvalClaudeHome, type EvalClaudeHomeResolution } from "./helpers/eval-claude-home.js";
import { runPairedEvalCli } from "./helpers/eval-paired-cli.js";
import { CLAUDE_AUTH, CLAUDE_LOGGED_OUT, makeFakeClaude } from "./helpers/fake-claude-usage.js";
import { osAccountHome } from "./helpers/trusted-scaffold.js";
import {
  buildPrivateArmDaemonEnv,
  canonicalPairedSeatSessionName,
  createLiveIsolatedRigArmRunner,
  type LiveRigExecFn,
} from "./helpers/eval-paired-live-arm.js";
import { buildPairedScratchRigName, RigPairedArmDriver, type LiveArmRunContext } from "./helpers/eval-paired-rig-driver.js";
import { runPairedEvals, type PairedArmDriver, type PairedArmExecutionRequest } from "./helpers/eval-paired-runner.js";
import type { PairedEvalCase, PairedEvalRuntime } from "./helpers/eval-paired-schema.js";
import { must } from "./helpers/must.js";

const LOGIN: ClaudeAuthFacts = { loggedIn: true, authMethod: "claude.ai", email: null, orgId: null, orgName: null, subscriptionType: null };
const loggedIn = (): Promise<UsageReadOutcome<ClaudeAuthAnswer>> => Promise.resolve({ ok: true, observedAt: "2026-12-15T00:00:00.000Z", auth: LOGIN });
const loggedOut = (): Promise<UsageReadOutcome<ClaudeAuthAnswer>> =>
  Promise.resolve({ ok: false, at: "2026-12-15T00:00:00.000Z", reason: "not_logged_in", detail: "claude auth status reports no login (exit 1)" });

let tmp: string;
let operatorHome: string;
let accountHome: string;
let evalHome: string;
beforeEach(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), "o0fxd-"));
  operatorHome = path.join(tmp, "operator-home");
  accountHome = path.join(tmp, "account-home");
  mkdirSync(path.join(accountHome, ".claude"), { recursive: true });
  evalHome = path.join(tmp, "eval-claude-home");
  mkdirSync(path.join(operatorHome, ".claude"), { recursive: true });
  mkdirSync(evalHome, { recursive: true });
});
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

const env = (extra: Record<string, string | undefined> = {}) => ({ HOME: operatorHome, ...extra });

/** workspaces-keq00: the first-run state an operator's own home has after one interactive run, merged into a test home. */
const READY_SETTINGS = { theme: "dark", skipDangerousModePermissionPrompt: true };
const READY_STATE = { hasCompletedOnboarding: true };
function mergeJson(file: string, keys: Record<string, unknown>): void {
  const current = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>) : {};
  writeFileSync(file, JSON.stringify({ ...current, ...keys }));
}
function seedReadyHome(home: string, settings: Record<string, unknown> = READY_SETTINGS, state: Record<string, unknown> = READY_STATE): void {
  mergeJson(path.join(home, "settings.json"), settings);
  mergeJson(path.join(home, ".claude.json"), state);
}

function expectRefused(r: EvalClaudeHomeResolution, reason: RegExp): void {
  expect(r.ok).toBe(false);
  if (!r.ok) expect(r.reason).toMatch(reason);
}

describe("workspaces-o0fxd: resolveEvalClaudeHome fails closed", () => {
  it("refuses an unset, empty or null setting, and never falls back to the default home", () => {
    for (const r of [
      resolveEvalClaudeHome({ accountHome, env: env() }),
      resolveEvalClaudeHome({ accountHome, env: env({ [EVAL_CLAUDE_HOME_ENV]: "  " }) }),
      resolveEvalClaudeHome({ accountHome, explicit: null, env: env({ [EVAL_CLAUDE_HOME_ENV]: evalHome }) }),
      resolveEvalClaudeHome({ accountHome, explicit: "", env: env({ [EVAL_CLAUDE_HOME_ENV]: evalHome }) }),
    ]) {
      expectRefused(r, /^eval_claude_home_unset: set OPENRIG_EVAL_CLAUDE_HOME /);
    }
  });

  it("reads OPENRIG_EVAL_CLAUDE_HOME and returns the canonical spelling", () => {
    expect(resolveEvalClaudeHome({ accountHome, env: env({ [EVAL_CLAUDE_HOME_ENV]: `${evalHome}/` }) })).toEqual({ ok: true, home: evalHome, operatorHome, accountHome });
    const underHome = path.join(operatorHome, ".claude-eval");
    mkdirSync(underHome);
    expect(resolveEvalClaudeHome({ accountHome, env: env({ [EVAL_CLAUDE_HOME_ENV]: "~/.claude-eval" }) })).toEqual({ ok: true, home: underHome, operatorHome, accountHome });
  });

  it("refuses the default home, HOME itself and a relative path by their spelling", () => {
    expectRefused(resolveEvalClaudeHome({ accountHome, explicit: "~/.claude", env: env() }), /^eval_claude_home_refused: .* is the default Claude home/);
    expectRefused(resolveEvalClaudeHome({ accountHome, explicit: path.join(operatorHome, ".claude"), env: env() }), /is the default Claude home/);
    expectRefused(resolveEvalClaudeHome({ accountHome, explicit: operatorHome, env: env() }), /must not be the home directory itself/);
    expectRefused(resolveEvalClaudeHome({ accountHome, explicit: "eval-home", env: env() }), /^eval_claude_home_refused: .*absolute path/);
  });

  it("refuses a home that resolves through a link to the default home or to HOME", () => {
    const toDefault = path.join(tmp, "link-to-default");
    symlinkSync(path.join(operatorHome, ".claude"), toDefault);
    expect(resolveEvalClaudeHome({ accountHome, explicit: toDefault, env: env() })).toEqual({
      ok: false,
      reason: `eval_claude_home_is_default: ${toDefault} resolves to ${path.join(operatorHome, ".claude")}, the operator's own Claude state`,
    });
    const toHome = path.join(tmp, "link-to-home");
    symlinkSync(operatorHome, toHome);
    expect(resolveEvalClaudeHome({ accountHome, explicit: toHome, env: env() })).toEqual({
      ok: false,
      reason: `eval_claude_home_is_default: ${toHome} resolves to ${operatorHome}, the operator's own Claude state`,
    });
  });

  it("refuses a home inside either home's .claude, by spelling or through a link (N1)", () => {
    for (const userHome of [() => operatorHome, () => accountHome]) {
      const inside = path.join(userHome(), ".claude", "projects");
      mkdirSync(inside, { recursive: true });
      expect(resolveEvalClaudeHome({ accountHome, explicit: inside, env: env() })).toEqual({
        ok: false,
        reason: `eval_claude_home_is_default: ${inside} is or resolves under ${path.join(userHome(), ".claude")}, the operator's own Claude state`,
      });
      const link = path.join(tmp, `link-inside-${path.basename(userHome())}`);
      symlinkSync(inside, link);
      expectRefused(resolveEvalClaudeHome({ accountHome, explicit: link, env: env() }), /^eval_claude_home_is_default: .* is or resolves under .*\/\.claude, /);
    }
  });

  it("checks the account home from the OS user record as well as env HOME (N2)", () => {
    expect(resolveEvalClaudeHome({ accountHome, explicit: path.join(accountHome, ".claude"), env: env() })).toEqual({
      ok: false,
      reason: `eval_claude_home_is_default: ${path.join(accountHome, ".claude")} resolves to ${path.join(accountHome, ".claude")}, the operator's own Claude state`,
    });
    expectRefused(resolveEvalClaudeHome({ accountHome, explicit: accountHome, env: env() }), /^eval_claude_home_is_default: .* resolves to .*account-home, /);
    mkdirSync(path.join(accountHome, ".claude.json"));
    expectRefused(resolveEvalClaudeHome({ accountHome, explicit: path.join(accountHome, ".claude.json"), env: env() }), /is or resolves under .*account-home\/\.claude\.json, /);
    expectRefused(resolveEvalClaudeHome({ accountHome: null, explicit: evalHome, env: env() }), /^eval_claude_home_refused: the account home from the OS user record is not an absolute path/);
    expectRefused(resolveEvalClaudeHome({ accountHome: "relative", explicit: evalHome, env: env() }), /^eval_claude_home_refused: the account home/);
  });

  it("defaults the account home to the OS user record, not env HOME", () => {
    const real = osAccountHome();
    const r = resolveEvalClaudeHome({ explicit: evalHome, env: env() });
    expect(r).toEqual({ ok: true, home: evalHome, operatorHome, accountHome: real });
  });

  it("refuses a missing home and a home that is a file", () => {
    const missing = path.join(tmp, "nope");
    expectRefused(resolveEvalClaudeHome({ accountHome, explicit: missing, env: env() }), /^eval_claude_home_missing: /);
    const file = path.join(tmp, "a-file");
    writeFileSync(file, "x");
    expectRefused(resolveEvalClaudeHome({ accountHome, explicit: file, env: env() }), /^eval_claude_home_missing: /);
  });

  it("refuses an eval home whose .claude.json is a symbolic link (e.g. to the operator's)", () => {
    writeFileSync(path.join(operatorHome, ".claude.json"), "{}");
    symlinkSync(path.join(operatorHome, ".claude.json"), path.join(evalHome, ".claude.json"));
    expectRefused(resolveEvalClaudeHome({ accountHome, explicit: evalHome, env: env() }), /^eval_claude_home_state_link: /);
  });

  it("refuses when HOME is not absolute, so the default home cannot be ruled out", () => {
    expectRefused(resolveEvalClaudeHome({ accountHome, explicit: evalHome, env: { HOME: "relative" } }), /^eval_claude_home_refused: HOME is not an absolute path/);
    expectRefused(resolveEvalClaudeHome({ accountHome, explicit: evalHome, env: {} }), /^eval_claude_home_refused: HOME/);
  });
});

describe("workspaces-o0fxd: claudeIsolationReceipt", () => {
  const trust = (home: string, ...keys: string[]) => { writeFileSync(path.join(home, ".claude.json"), JSON.stringify({ numStartups: 3, projects: Object.fromEntries(keys.map((k) => [k, { hasTrustDialogAccepted: true }])) })); };
  let ws: string;
  beforeEach(() => {
    ws = path.join(tmp, "workspace");
    mkdirSync(ws);
  });

  it("holds when the arm workspace is trusted in the eval home and absent from the operator's", () => {
    trust(evalHome, ws);
    trust(operatorHome, "/somewhere/else");
    expect(claudeIsolationReceipt({ evalHome, operatorHomes: [operatorHome], workspaceDir: ws })).toBeNull();
  });

  it("holds when the operator has no .claude.json at all", () => {
    trust(evalHome, ws);
    expect(claudeIsolationReceipt({ evalHome, operatorHomes: [operatorHome], workspaceDir: ws })).toBeNull();
  });

  it("fails when the eval home has no trust entry for the arm workspace (or no state file)", () => {
    expect(claudeIsolationReceipt({ evalHome, operatorHomes: [operatorHome], workspaceDir: ws })).toMatch(/has no trust entry for the arm workspace/);
    trust(evalHome, "/other");
    expect(claudeIsolationReceipt({ evalHome, operatorHomes: [operatorHome], workspaceDir: ws })).toBe(
      `claude_isolation_receipt: ${path.join(evalHome, ".claude.json")} has no trust entry for the arm workspace ${ws}, so the arm did not run in the eval Claude home`,
    );
  });

  it("fails when the arm workspace reached the operator's .claude.json, in any of the operator homes", () => {
    trust(evalHome, ws);
    trust(operatorHome, ws);
    expect(claudeIsolationReceipt({ evalHome, operatorHomes: [operatorHome], workspaceDir: ws })).toBe(
      `claude_isolation_receipt: the arm workspace ${ws} has a trust entry in ${path.join(operatorHome, ".claude.json")}, so the arm wrote the operator's Claude state`,
    );
    const daemonHome = path.join(tmp, "daemon-home");
    mkdirSync(daemonHome);
    trust(operatorHome, "/elsewhere");
    trust(daemonHome, ws);
    expect(claudeIsolationReceipt({ evalHome, operatorHomes: [operatorHome, daemonHome], workspaceDir: ws })).toMatch(/daemon-home\/\.claude\.json, so the arm wrote/);
  });

  it("matches the workspace by its real path too (the bootstrap writes both keys)", () => {
    const linkWs = path.join(tmp, "ws-link");
    symlinkSync(ws, linkWs);
    trust(evalHome, ws);
    expect(claudeIsolationReceipt({ evalHome, operatorHomes: [operatorHome], workspaceDir: linkWs })).toBeNull();
    trust(operatorHome, ws);
    expect(claudeIsolationReceipt({ evalHome, operatorHomes: [operatorHome], workspaceDir: linkWs })).toMatch(/so the arm wrote the operator's Claude state/);
  });

  it("fails on an unreadable operator state file instead of passing", () => {
    trust(evalHome, ws);
    writeFileSync(path.join(operatorHome, ".claude.json"), "{ torn");
    expect(claudeIsolationReceipt({ evalHome, operatorHomes: [operatorHome], workspaceDir: ws })).toBe(
      `claude_isolation_receipt: ${path.join(operatorHome, ".claude.json")} is not JSON`,
    );
  });
});

function claudeRequest(armId: "edg_off" | "edg_on" = "edg_off"): PairedArmExecutionRequest {
  return {
    caseId: "o0fxd-case",
    prompt: "go",
    fixtureRepo: "repo",
    runtime: "claude-code",
    pinnedModel: "claude-opus-5-5",
    arm: { id: armId, includeEdgSkill: armId === "edg_on" },
    repetition: 1,
    orderIndex: 0,
    acceptance: { argv: [process.execPath, "-e", "process.exit(0)"], timeoutMs: 5_000, expectExitCode: 0, expectFiles: [] },
  };
}

describe("workspaces-o0fxd: RigPairedArmDriver preflight and the claude arm", () => {
  function driverWith(over: { evalClaudeHome?: string | null; readClaudeHomeLogin?: (home: string) => Promise<UsageReadOutcome<ClaudeAuthAnswer>>; parentEnv?: Record<string, string | undefined>; seedHome?: boolean } = {}) {
    mkdirSync(path.join(tmp, "repo"), { recursive: true });
    const contexts: LiveArmRunContext[] = [];
    const logins: string[] = [];
    const read = over.readClaudeHomeLogin ?? loggedIn;
    if (over.seedHome !== false) seedReadyHome(evalHome);
    const driver = new RigPairedArmDriver({
      fixtureReposRoot: tmp,
      parentEnv: over.parentEnv ?? env(),
      accountHome,
      ...(over.evalClaudeHome !== undefined ? { evalClaudeHome: over.evalClaudeHome } : { evalClaudeHome: evalHome }),
      readClaudeHomeLogin: (home) => {
        logins.push(home);
        return read(home);
      },
      // workspaces-8z5r3: pi is among some runs' runtimes; its model preflight lists the pinned model (no real pi).
      liveArmDeps: { piOperatorLoginDir: null },
      runPiListModels: () => Promise.resolve({ exitCode: 0, output: "provider  model\nfake      m\n" }),
      runIsolatedRigArm(ctx) {
        contexts.push(ctx);
        return Promise.resolve({
          seat: { runtime: ctx.request.runtime, sessionName: "s" },
          window: { startIso: "2026-12-15T00:00:00.000Z", endIso: "2026-12-15T00:00:01.000Z" },
          wallClockMs: 1,
          graphFacts: null,
          error: null,
          delivery: { mode: "after_startup_turn", signal: "turn_end_hook" },
        });
      },
    });
    return { driver, contexts, logins };
  }

  it("confirms a logged-in eval home once and runs the arm with claude_config_dir and the receipt's homes", async () => {
    const { driver, contexts, logins } = driverWith();
    await driver.preflight(["claude-code", "pi"], { "claude-code": "claude-opus-5-5", pi: "fake/m" });
    expect(logins).toEqual([evalHome]);
    const out = await driver.executeArm(claudeRequest());
    await out.dispose?.();
    expect(contexts).toHaveLength(1);
    expect(must(contexts[0]).claudeHome).toEqual({ evalHome, operatorHome, accountHome });
    expect(must(contexts[0]).rigYaml).toContain(`        claude_config_dir: ${JSON.stringify(evalHome)}\n`);
  });

  it("reads OPENRIG_EVAL_CLAUDE_HOME from the runner's environment when no explicit home is given", async () => {
    mkdirSync(path.join(tmp, "repo"), { recursive: true });
    const logins: string[] = [];
    seedReadyHome(evalHome);
    const driver = new RigPairedArmDriver({
      fixtureReposRoot: tmp,
      parentEnv: env({ [EVAL_CLAUDE_HOME_ENV]: evalHome }),
      accountHome,
      readClaudeHomeLogin: (home) => {
        logins.push(home);
        return loggedIn();
      },
    });
    await driver.preflight(["claude-code"]);
    expect(logins).toEqual([evalHome]);
  });

  it("refuses the run on an unset home before reading any login, and the claude arm stays refused", async () => {
    const { driver, contexts, logins } = driverWith({ evalClaudeHome: null });
    await expect(driver.preflight(["claude-code"])).rejects.toThrow(/^RigPairedArmDriver: claude-code arms refused: eval_claude_home_unset: /);
    expect(logins).toEqual([]);
    await expect(driver.executeArm(claudeRequest())).rejects.toThrow(/claude-code arm refused: no preflight confirmed a logged-in eval Claude home/);
    expect(contexts).toEqual([]);
  });

  it("refuses the run when the eval home is not logged in, naming the reader's reason", async () => {
    const { driver, contexts } = driverWith({ readClaudeHomeLogin: loggedOut });
    await expect(driver.preflight(["claude-code"])).rejects.toThrow(
      `RigPairedArmDriver: claude-code arms refused: eval_claude_home_not_logged_in: ${evalHome} (not_logged_in: claude auth status reports no login (exit 1)); log in to it with CLAUDE_CONFIG_DIR=${evalHome} claude`,
    );
    await expect(driver.executeArm(claudeRequest())).rejects.toThrow(/no preflight confirmed/);
    expect(contexts).toEqual([]);
  });

  it("a later failed preflight withdraws an earlier confirmation", async () => {
    let ok = true;
    const { driver, contexts } = driverWith({ readClaudeHomeLogin: () => (ok ? loggedIn() : loggedOut()) });
    await driver.preflight(["claude-code"]);
    ok = false;
    await expect(driver.preflight(["claude-code"])).rejects.toThrow(/eval_claude_home_not_logged_in/);
    await expect(driver.executeArm(claudeRequest())).rejects.toThrow(/no preflight confirmed/);
    expect(contexts).toEqual([]);
  });

  it("asks nothing of the Claude home when claude-code is not an active runtime, and still refuses a claude arm", async () => {
    const { driver, logins } = driverWith({ evalClaudeHome: null });
    await driver.preflight(["codex", "pi"], { pi: "fake/m" });
    expect(logins).toEqual([]);
    await expect(driver.executeArm(claudeRequest())).rejects.toThrow(/no preflight confirmed/);
  });

  it("by default asks the real reader, with the eval home as CLAUDE_CONFIG_DIR (fake claude on PATH)", async () => {
    const fake = makeFakeClaude();
    seedReadyHome(fake.configDir);
    const driver = new RigPairedArmDriver({
      fixtureReposRoot: tmp,
      evalClaudeHome: fake.configDir,
      parentEnv: env({ PATH: `${fake.binDir}:${process.env["PATH"] ?? ""}` }),
      accountHome,
    });
    fake.setPlan({ auth: [CLAUDE_AUTH] });
    await driver.preflight(["claude-code"]);
    expect(fake.authCalls()).toBe(1);
    expect(fake.authStarts()[0]).toMatchObject({ argv: ["auth", "status", "--json"] });
    fake.setPlan({ auth: [CLAUDE_LOGGED_OUT] });
    await expect(driver.preflight(["claude-code"])).rejects.toThrow(
      `eval_claude_home_not_logged_in: ${fake.configDir} (not_logged_in: claude auth status reports no login (exit 1))`,
    );
    expect(fake.otherStarts()).toEqual([]);
  });

  // workspaces-keq00: r2's claude arm stopped at a first-run dialog the operator's own home had long since answered. A home logged in
  // without the interactive first run lacks that state, so the preflight refuses it, naming each file and key, before the login read.
  it("refuses a home with none of the first-run state, naming every file and key, before reading the login", async () => {
    const { driver, contexts, logins } = driverWith({ seedHome: false });
    const settings = path.join(evalHome, "settings.json");
    const state = path.join(evalHome, ".claude.json");
    const refusal = driver.preflight(["claude-code"]);
    await expect(refusal).rejects.toThrow(`RigPairedArmDriver: claude-code arms refused: eval_claude_home_first_run_incomplete: ${evalHome}: `);
    await expect(refusal).rejects.toThrow(`${settings} does not set theme`);
    await expect(refusal).rejects.toThrow(`${settings} does not set skipDangerousModePermissionPrompt`);
    await expect(refusal).rejects.toThrow(`${state} does not set hasCompletedOnboarding`);
    expect(logins).toEqual([]);
    await expect(driver.executeArm(claudeRequest())).rejects.toThrow(/no preflight confirmed/);
    expect(contexts).toEqual([]);
  });

  it.each([
    ["theme", { skipDangerousModePermissionPrompt: true }, READY_STATE],
    ["theme", { theme: "", skipDangerousModePermissionPrompt: true }, READY_STATE],
    ["skipDangerousModePermissionPrompt", { theme: "dark" }, READY_STATE],
    ["skipDangerousModePermissionPrompt", { theme: "dark", skipDangerousModePermissionPrompt: "true" }, READY_STATE],
    ["hasCompletedOnboarding", READY_SETTINGS, {}],
    ["hasCompletedOnboarding", READY_SETTINGS, { hasCompletedOnboarding: false }],
  ] as const)("refuses a home missing only %s, and names only that key", async (key, settings, state) => {
    seedReadyHome(evalHome, settings, state);
    const { driver, logins } = driverWith({ seedHome: false });
    const error = await driver.preflight(["claude-code"]).then(() => null, (e: unknown) => (e instanceof Error ? e.message : String(e)));
    expect(error).toMatch(/eval_claude_home_first_run_incomplete/);
    const named = ["theme", "skipDangerousModePermissionPrompt", "hasCompletedOnboarding"].filter((k) => must(error).includes(`does not set ${k}`));
    expect(named).toEqual([key]);
    expect(logins).toEqual([]);
  });

  it("refuses a home whose settings.json is not JSON, naming it", async () => {
    writeFileSync(path.join(evalHome, "settings.json"), "{ not json");
    mergeJson(path.join(evalHome, ".claude.json"), READY_STATE);
    const { driver } = driverWith({ seedHome: false });
    await expect(driver.preflight(["claude-code"])).rejects.toThrow(`${path.join(evalHome, "settings.json")} does not set theme`);
  });

  it("refuses a claude arm when no preflight ran at all", async () => {
    const { driver, contexts } = driverWith();
    await expect(driver.executeArm(claudeRequest())).rejects.toThrow(/no preflight confirmed/);
    expect(contexts).toEqual([]);
  });
});

describe("workspaces-o0fxd: runPairedEvals runs the driver preflight before any arm", () => {
  const testCase: PairedEvalCase = {
    kind: "paired",
    id: "o0fxd-pre",
    name: "preflight ordering",
    prompt: "go",
    fixtureRepo: "repo",
    runtimes: ["claude-code", "codex"],
    repetitions: 1,
    arms: [
      { id: "edg_off", includeEdgSkill: false },
      { id: "edg_on", includeEdgSkill: true },
    ],
    acceptance: { argv: ["node", "-e", "process.exit(0)"], timeoutMs: 5_000, expectExitCode: 0, expectFiles: [] },
  };

  it("passes only the active runtimes and starts no arm when the preflight refuses", async () => {
    const seen: (readonly PairedEvalRuntime[])[] = [];
    const executeArm = vi.fn<PairedArmDriver["executeArm"]>();
    const driver: PairedArmDriver = {
      name: "spy",
      executeArm,
      preflight(runtimes) {
        seen.push(runtimes);
        return Promise.reject(new Error("eval_claude_home_unset: refused"));
      },
    };
    await expect(runPairedEvals({
      cases: [testCase],
      driver,
      ledger: { measure: vi.fn() },
      pinnedModels: { "claude-code": "claude-opus-5-5" },
      includedRuntimes: ["claude-code"],
    })).rejects.toThrow("eval_claude_home_unset: refused");
    expect(seen).toEqual([["claude-code"]]);
    expect(executeArm).not.toHaveBeenCalled();
  });
});

describe("workspaces-o0fxd: --paired --provider rig refuses claude-code without an eval home", () => {
  it("returns [REFUSED] eval_claude_home_unset and starts no private daemon", async () => {
    const casesDir = path.join(tmp, "cases");
    mkdirSync(casesDir, { recursive: true });
    mkdirSync(path.join(tmp, "repo"), { recursive: true });
    writeFileSync(path.join(casesDir, "paired.yaml"), [
      "- kind: paired",
      "  id: o0fxd-cli",
      "  name: cli refusal",
      '  prompt: "go"',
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
    ].join("\n"), "utf8");
    const started: string[] = [];
    const res = await runPairedEvalCli(
      ["--paired", "--provider", "rig", "--cases-dir", casesDir, "--models", JSON.stringify({ "claude-code": "claude-opus-5-5" }), "--ceiling-claude", "60000000"],
      {
        defaultCasesDir: casesDir,
        defaultFixtureReposRoot: tmp,
        claudeHomeDeps: { parentEnv: env(), accountHome, readClaudeHomeLogin: loggedIn },
        liveArmDeps: {
          startDaemon: (home) => {
            started.push(home);
            return Promise.reject(new Error("no daemon may start"));
          },
        },
      },
    );
    expect(res.exitCode).toBe(2);
    expect(res.message).toMatch(/^\[REFUSED\] RigPairedArmDriver: claude-code arms refused: eval_claude_home_unset: /);
    expect(started).toEqual([]);
  });
});

describe("workspaces-o0fxd: the live arm runner checks the isolation receipt", () => {
  const rigName = buildPairedScratchRigName("o0fxd-run", "edg_off", 1);
  const session = canonicalPairedSeatSessionName(rigName);

  /** A fake private daemon and rig; `trustInto` is where the fake bootstrap writes the workspace trust entry. */
  async function runArm(opts: { trustInto: "eval-home" | "operator-home" | "account-home" | "daemon-home" | null; claudeHome: LiveArmRunContext["claudeHome"] | undefined }) {
    const ws = path.join(tmp, "arm-workspace");
    mkdirSync(ws, { recursive: true });
    const openrigHome = path.join(tmp, "arm-openrig-home");
    let downCalled = 0;
    let daemonStarts = 0;
    let daemonHome: string | null = null;
    const managedSettingsDir = path.join(tmp, "managed-settings");
    mkdirSync(managedSettingsDir, { recursive: true });
    const execRig: LiveRigExecFn = (args) => {
      const ok = (stdout: string) => Promise.resolve({ code: 0, stdout, stderr: "" });
      if (args[0] === "up") {
        const into = opts.trustInto === "daemon-home" ? daemonHome : opts.trustInto === "eval-home" ? evalHome : opts.trustInto === "operator-home" ? operatorHome : opts.trustInto === "account-home" ? accountHome : null;
        if (into) {
          if (opts.trustInto === "daemon-home" || opts.trustInto === "account-home") writeFileSync(path.join(evalHome, ".claude.json"), JSON.stringify({ projects: { [ws]: {} } }));
          writeFileSync(path.join(into, ".claude.json"), JSON.stringify({ projects: { [ws]: { hasTrustDialogAccepted: true } } }));
        }
        return ok(JSON.stringify({ status: "completed", rigId: "rig-o0fxd" }));
      }
      if (args[0] === "ps") return ok(JSON.stringify([{ canonicalSessionName: session, rigName, agentActivity: { state: "idle", rawEvent: "Stop" } }]));
      if (args[0] === "whoami") return ok(JSON.stringify({ occupantGeneration: "g1" }));
      if (args[0] === "send") return ok("");
      if (args[0] === "down") {
        downCalled += 1;
        return ok("");
      }
      return Promise.resolve({ code: 1, stdout: "", stderr: `unexpected ${args[0] ?? ""}` });
    };
    const runner = createLiveIsolatedRigArmRunner({
      managedSettingsDir,
      startDaemon: (home) => {
        daemonStarts += 1;
        mkdirSync(home, { recursive: true });
        const daemonEnv = buildPrivateArmDaemonEnv(home, 42_900, { isolateUserHome: true });
        daemonHome = daemonEnv["HOME"] ?? null;
        if (daemonHome) mkdirSync(daemonHome, { recursive: true });
        return Promise.resolve({ port: 42_900, baseUrl: "http://127.0.0.1:42900", env: daemonEnv, stop: () => Promise.resolve() });
      },
      execRig,
      sleep: () => Promise.resolve(),
      pollMs: 1,
      stableIdlePolls: 1,
      bootTimeoutMs: 2_000,
      turnTimeoutMs: 2_000,
    });
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => { return; });
    try {
      const out = await runner({
        request: claudeRequest(),
        rigName,
        workspaceDir: ws,
        rigYaml: "",
        rigSpecPath: path.join(tmp, "rig.yaml"),
        agentYaml: "",
        openrigHome,
        ...(opts.claudeHome ? { claudeHome: opts.claudeHome } : {}),
      });
      return { out, downCalled, daemonStarts };
    } finally {
      errSpy.mockRestore();
    }
  }

  it("passes when the arm's trust entry is in the eval home only", async () => {
    const { out, downCalled } = await runArm({ trustInto: "eval-home", claudeHome: { evalHome, operatorHome, accountHome } });
    expect(out.error).toBeNull();
    expect(downCalled).toBe(1);
  });

  it("fails the arm when its trust entry went to the operator's .claude.json, and still tears down", async () => {
    writeFileSync(path.join(evalHome, ".claude.json"), JSON.stringify({ projects: { [path.join(tmp, "arm-workspace")]: {} } }));
    const { out, downCalled } = await runArm({ trustInto: "operator-home", claudeHome: { evalHome, operatorHome, accountHome } });
    expect(out.error).toMatch(/^claude_isolation_receipt: the arm workspace .* has a trust entry in .*operator-home\/\.claude\.json/);
    expect(downCalled).toBe(1);
  });

  it("fails the arm when its trust entry went to the private daemon's HOME .claude.json", async () => {
    const { out } = await runArm({ trustInto: "daemon-home", claudeHome: { evalHome, operatorHome, accountHome } });
    expect(out.error).toMatch(/^claude_isolation_receipt: the arm workspace .* has a trust entry in .*\/\.claude\.json, so the arm wrote the operator's Claude state$/);
    expect(out.error).not.toContain("operator-home");
  });

  it("fails the arm when its trust entry went to the account home's .claude.json (env HOME differs)", async () => {
    const { out } = await runArm({ trustInto: "account-home", claudeHome: { evalHome, operatorHome, accountHome } });
    expect(out.error).toMatch(/^claude_isolation_receipt: the arm workspace .* has a trust entry in .*account-home\/\.claude\.json, so the arm wrote/);
  });

  it("fails the arm when nothing reached the eval home", async () => {
    const { out } = await runArm({ trustInto: null, claudeHome: { evalHome, operatorHome, accountHome } });
    expect(out.error).toMatch(/^claude_isolation_receipt: .*eval-claude-home\/\.claude\.json has no trust entry/);
  });

  it("refuses a claude-code arm that carries no eval home before its daemon starts", async () => {
    const { out, daemonStarts } = await runArm({ trustInto: "eval-home", claudeHome: undefined });
    expect(out.error).toBe("Claude update preflight refused: a claude-code arm has no eval Claude home");
    expect(daemonStarts).toBe(0);
    expect(existsSync(path.join(operatorHome, ".claude.json"))).toBe(false);
  });

  it("refuses the arm before its daemon starts when the eval home's settings.json re-enables updates", async () => {
    const settings = path.join(evalHome, "settings.json");
    writeFileSync(settings, JSON.stringify({ env: { DISABLE_UPDATES: "0" } }));
    const { out, daemonStarts, downCalled } = await runArm({ trustInto: "eval-home", claudeHome: { evalHome, operatorHome, accountHome } });
    expect(out.error).toBe(`Claude update preflight refused conflicting DISABLE_UPDATES setting: ${settings}`);
    expect(daemonStarts).toBe(0);
    expect(downCalled).toBe(0);
  });
});
