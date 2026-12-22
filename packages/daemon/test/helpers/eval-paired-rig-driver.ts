/**
 * workspaces-q0ygw.1.7.3 (U7c): Live-rig `PairedArmDriver` adapter and deterministic acceptance
 * runner (`shell: false`, bounded timeout, canonical-path-confined `expectFiles`).
 *
 * Isolates every arm (`edg_off` and `edg_on`) inside a FRESH scratch rig (private `OPENRIG_HOME`,
 * private `hc` core, fresh copy of the fixture repo — NEVER touching a live daemon or live seat),
 * pinning `model:` identically on both arms and varying ONLY whether the EDG skill is present.
 *
 * Lifecycle (F005): `executeArm` returns a `dispose()` handle that removes the temporary workspace
 * and `openrigHome` AFTER `runPairedEvals` finishes calling `TaskTokenLedger.measure(seat, window)`.
 */

import { execFile, type ExecFileException } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { nodeRunClaudeAuthStatus } from "../../src/adapters/node-claude-auth-status.js";
import { nodeClaudeExecutableFiles } from "../../src/adapters/node-provider-files.js";
import { claudeAuthStatusReader, type ClaudeAuthAnswer } from "../../src/domain/provider/claude-auth-status-reader.js";
import { systemClock } from "../../src/adapters/system-clock.js";
import type { UsageReadOutcome } from "../../src/domain/provider/usage-windows.js";
import { validateAgentSpecFromYaml, validateRigSpecFromYaml } from "../../src/domain/spec-validation-service.js";
import { evalClaudeHomeFirstRunGaps, resolveEvalClaudeHome } from "./eval-claude-home.js";
import { piModelPreflight, type PiListModelsRunner } from "./eval-pi-model-preflight.js";
import type { TaskTokenSeatRef, TaskTokenWindow } from "./eval-ledger.js";
import {
  createLiveIsolatedRigArmRunner,
  resolvePiOperatorLoginConfig,
  type LiveIsolatedRigArmDeps,
  type PairedArmLedgerRegistry,
  type PiOperatorLoginConfig,
} from "./eval-paired-live-arm.js";
import type { PairedAcceptanceVerdict, PairedGraphFacts, PairedPromptDelivery } from "./eval-paired-report.js";
import { fixedHostEnvironment } from "./host-environment.js";
import type { PairedArmDriver, PairedArmExecutionRequest, PairedArmExecutionResult } from "./eval-paired-runner.js";
import { isSafeRelativePath, type PairedAcceptanceSpec, type PairedEvalRuntime } from "./eval-paired-schema.js";
import { must } from "./must.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
/** Canonical shipped shared-skills root containing U6's `skills/core/rig-graph`. */
export const DEFAULT_SHARED_SKILLS_ROOT: string = path.resolve(HERE, "../../specs/agents/shared");
/** Canonical merged U6 EDG skill ref (`packages/daemon/specs/agents/shared/skills/core/rig-graph`). */
export const DEFAULT_EDG_SKILL_REF = "skills/core/rig-graph";

export interface ExecFileOutput {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly maxBufferExceeded?: boolean;
}

export type ExecFileFn = (
  file: string,
  args: readonly string[],
  opts: { readonly cwd: string; readonly timeoutMs: number },
) => Promise<ExecFileOutput>;

/** Returns `true` iff `candidatePath` resolves strictly inside `rootDir` after symlink resolution. */
function isCanonicalPathWithin(rootDir: string, candidatePath: string): boolean {
  const realRoot = realpathSync(rootDir);
  const realCandidate = realpathSync(candidatePath);
  const rel = path.relative(realRoot, realCandidate);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function runLiteralExecFile(
  file: string,
  args: readonly string[],
  opts: { readonly cwd: string; readonly timeoutMs: number },
  cb: (err: ExecFileException | null, stdout: string, stderr: string) => void,
): boolean {
  const execOpts = { cwd: opts.cwd, timeout: opts.timeoutMs, maxBuffer: 4 * 1024 * 1024, encoding: "utf8" as const };
  if (file === "node" || file === process.execPath) {
    execFile(process.execPath, [...args], execOpts, cb);
    return true;
  }
  if (file === "npm") {
    execFile("npm", [...args], execOpts, cb);
    return true;
  }
  if (file === "npx") {
    execFile("npx", [...args], execOpts, cb);
    return true;
  }
  if (file === "git") {
    execFile("git", [...args], execOpts, cb);
    return true;
  }
  return false;
}

function defaultExecFile(
  file: string,
  args: readonly string[],
  opts: { readonly cwd: string; readonly timeoutMs: number },
): Promise<ExecFileOutput> {
  return new Promise((resolve) => {
    const started = runLiteralExecFile(file, args, opts, (err, stdout, stderr) => {
      if (!err) {
        resolve({ exitCode: 0, stdout, stderr, timedOut: false, maxBufferExceeded: false });
        return;
      }
      const maxBufferExceeded = err.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
      const timedOut = !maxBufferExceeded && Boolean(err.killed && err.signal === "SIGTERM");
      const exitCode = typeof err.code === "number" ? err.code : null;
      const execText = (value: string | null | undefined): string => value ?? "";
      resolve({ exitCode, stdout: execText(stdout), stderr: stderr || err.message, timedOut, maxBufferExceeded });
    });
    if (!started) {
      resolve({
        exitCode: null,
        stdout: "",
        stderr: `acceptance command "${file}" is not in the literal allowlist (node, npm, npx, git)`,
        timedOut: false,
        maxBufferExceeded: false,
      });
    }
  });
}

/**
 * Runs a paired case's deterministic acceptance check in `workspaceDir` (`shell: false`, bounded
 * timeout), then verifies all `expectFiles` exist canonically inside `workspaceDir` (rejecting
 * symlinks that point outside `workspaceDir`).
 */
export async function runPairedAcceptanceCheck(
  workspaceDir: string,
  spec: PairedAcceptanceSpec,
  deps: {
    readonly execFile?: ExecFileFn;
    readonly fileExists?: (absPath: string) => boolean;
    readonly isContained?: (rootDir: string, absPath: string) => boolean;
  } = {},
): Promise<PairedAcceptanceVerdict> {
  const execFn = deps.execFile ?? defaultExecFile;
  const checkExists = deps.fileExists ?? existsSync;
  const checkContained = deps.isContained ?? isCanonicalPathWithin;

  // Validate relative-path syntax up front before running any subprocess.
  for (const rel of spec.expectFiles) {
    if (!isSafeRelativePath(rel)) {
      return { pass: false, exitCode: null, summary: `unsafe expectFiles path rejected: ${rel}` };
    }
  }

  const out = await execFn(must(spec.argv[0]), spec.argv.slice(1), {
    cwd: workspaceDir,
    timeoutMs: spec.timeoutMs,
  });

  if (out.maxBufferExceeded) {
    return {
      pass: false,
      exitCode: out.exitCode,
      summary: "acceptance output exceeded maxBuffer",
    };
  }
  if (out.timedOut) {
    return {
      pass: false,
      exitCode: out.exitCode,
      summary: `acceptance timed out after ${String(spec.timeoutMs)}ms`,
    };
  }

  // Verify expected files AFTER the acceptance command finishes so build/emit steps can produce them,
  // and enforce canonical symlink containment inside `workspaceDir`.
  const missingFiles: string[] = [];
  const escapedFiles: string[] = [];
  for (const rel of spec.expectFiles) {
    const abs = path.resolve(workspaceDir, rel);
    if (!checkExists(abs)) {
      missingFiles.push(rel);
      continue;
    }
    if (!checkContained(workspaceDir, abs)) {
      escapedFiles.push(rel);
    }
  }

  const exitOk = out.exitCode === spec.expectExitCode;
  const filesOk = missingFiles.length === 0 && escapedFiles.length === 0;
  const pass = exitOk && filesOk;
  const parts: string[] = [];
  if (!exitOk) parts.push(`exit=${String(out.exitCode)} (expected ${String(spec.expectExitCode)})`);
  if (missingFiles.length > 0) parts.push(`missing files: ${missingFiles.join(", ")}`);
  if (escapedFiles.length > 0) parts.push(`symlink escapes workspace: ${escapedFiles.join(", ")}`);
  if (parts.length === 0) parts.push(`exit=${String(spec.expectExitCode)}, all checks passed`);

  return { pass, exitCode: out.exitCode, summary: parts.join("; ") };
}

export interface PairedScratchRigSpecInput {
  readonly rigName: string;
  readonly workspaceDir: string;
  readonly runtime: PairedEvalRuntime;
  readonly pinnedModel: string;
  readonly includeEdgSkill: boolean;
  readonly edgSkillRef: string;
  /**
   * When true on a `pi` runtime arm, declares `pi: { link_operator_models: true }`.
   * Must only be true when the private daemon's `pi.operator_login_dir` is configured AND
   * contains a regular `models.json` file; defaults to `false` so hosts without `models.json`
   * (or without `pi.operator_login_dir`) are never refused by `linkPiOperatorLogin`.
   */
  readonly linkOperatorModels?: boolean;
  /**
   * workspaces-o0fxd: the eval Claude home (canonical absolute path) written as `claude_config_dir` on a
   * `claude-code` member. Required for `claude-code`: a claude arm never runs against the default home.
   * Ignored on other runtimes.
   */
  readonly claudeConfigDir?: string;
  /**
   * workspaces-q0ygw.8: when true, declares `code_mode: true` on the scratch builder member so U7e live
   * runs can compare Code Mode on vs off orthogonally to `edg_off` vs `edg_on`.
   */
  readonly codeMode?: boolean;
}

/** Maximum scratch rig name length; preserves the full `-${armId}-r${String(repetition)}` suffix. */
export const MAX_PAIRED_RIG_NAME_LEN = 48;

/**
 * Builds a collision-free scratch rig name (`<= 48` chars) that ALWAYS preserves the full
 * `-${armId}-r${String(repetition)}` suffix even for long `caseId`s. When truncation is needed,
 * a 6-hex-char SHA-256 tag of the full `caseId` keeps distinct long IDs collision-free.
 */
export function buildPairedScratchRigName(
  caseId: string,
  armId: string,
  repetition: number,
  codeMode = false,
): string {
  const prefix = "paired-";
  const suffix = codeMode ? `-${armId}-cm-r${String(repetition)}` : `-${armId}-r${String(repetition)}`;
  const maxSlugLen = Math.max(1, MAX_PAIRED_RIG_NAME_LEN - prefix.length - suffix.length);
  const cleaned = caseId.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "case";
  let slug: string;
  if (cleaned.length <= maxSlugLen) {
    slug = cleaned;
  } else {
    const tag = createHash("sha256").update(caseId).digest("hex").slice(0, 6);
    if (maxSlugLen >= tag.length + 2) {
      const head = cleaned.slice(0, maxSlugLen - tag.length - 1).replace(/-+$/g, "") || "c";
      slug = `${head}-${tag}`;
    } else {
      slug = tag.slice(0, maxSlugLen);
    }
  }
  return `${prefix}${slug}${suffix}`;
}

/**
 * Renders the isolated `version: "0.2"` pods/members scratch-rig YAML for one arm, validated
 * immediately against the real OpenRig spec validator (`validateRigSpecFromYaml`).
 * `edg_off` and `edg_on` share the exact same runtime, pinned `model:`, and workspace `cwd:`;
 * the ONLY difference between arms is whether the companion `agent.yaml` declares `edgSkillRef`.
 */
/**
 * Explicit refusal thrown when `buildPairedScratchRigYaml` is asked for `codeMode: true` on a
 * runtime whose rigspec schema does not yet support `code_mode: true` (e.g., `codex`/`pi` on
 * `release-7` prior to `workspaces-q0ygw.5`).
 */
export class UnsupportedPairedCodeModeError extends Error {
  readonly runtime: PairedEvalRuntime;
  constructor(runtime: PairedEvalRuntime) {
    super(
      `buildPairedScratchRigYaml: code_mode: true is not supported by the current rigspec schema for runtime "${runtime}"`,
    );
    this.name = "UnsupportedPairedCodeModeError";
    this.runtime = runtime;
  }
}

/**
 * Capability probe against the live `validateRigSpecFromYaml` contract to check whether `runtime`
 * accepts `code_mode: true` in a scratch v0.2 rig spec. On `release-7` before `workspaces-q0ygw.5`,
 * only `claude-code` returns `true`; once `workspaces-q0ygw.5` lands, `codex` and `pi` return `true`
 * automatically with zero code changes here.
 */
export function runtimeSupportsPairedCodeMode(runtime: PairedEvalRuntime): boolean {
  const probeClaudeLines = runtime === "claude-code"
    ? [`        claude_config_dir: "/tmp/openrig-paired-code-mode-probe"`]
    : [];
  const probeYaml = [
    `version: "0.2"`,
    `name: "probe-cm"`,
    `permission_policy: builtin:yolo`,
    `pods:`,
    `  - id: eval`,
    `    label: Eval`,
    `    members:`,
    `      - id: builder`,
    `        agent_ref: "local:./agent"`,
    `        profile: default`,
    `        runtime: ${JSON.stringify(runtime)}`,
    `        model: "probe-model"`,
    `        cwd: "/tmp/openrig-paired-code-mode-ws"`,
    ...probeClaudeLines,
    `        code_mode: true`,
    ``,
  ].join("\n");
  return validateRigSpecFromYaml(probeYaml).valid;
}

export function buildPairedScratchRigYaml(input: PairedScratchRigSpecInput): string {
  if (input.codeMode === true && !runtimeSupportsPairedCodeMode(input.runtime)) {
    throw new UnsupportedPairedCodeModeError(input.runtime);
  }
  const piLines = input.runtime === "pi" && input.linkOperatorModels === true
    ? [
        `        pi:`,
        `          link_operator_models: true`,
      ]
    : [];
  if (input.runtime === "claude-code" && !input.claudeConfigDir) {
    throw new Error("buildPairedScratchRigYaml: a claude-code member requires claudeConfigDir (the eval Claude home); it never runs against the default home");
  }
  const claudeLines = input.runtime === "claude-code"
    ? [`        claude_config_dir: ${JSON.stringify(input.claudeConfigDir)}`]
    : [];
  const codeModeLines = input.codeMode === true
    ? [`        code_mode: true`]
    : [];
  const yaml = [
    `version: "0.2"`,
    `name: ${JSON.stringify(input.rigName)}`,
    `permission_policy: builtin:yolo`,
    `pods:`,
    `  - id: eval`,
    `    label: Eval`,
    `    members:`,
    `      - id: builder`,
    `        agent_ref: "local:./agent"`,
    `        profile: default`,
    `        runtime: ${JSON.stringify(input.runtime)}`,
    `        model: ${JSON.stringify(input.pinnedModel)}`,
    `        cwd: ${JSON.stringify(input.workspaceDir)}`,
    ...piLines,
    ...claudeLines,
    ...codeModeLines,
    ``,
  ].join("\n");
  const verdict = validateRigSpecFromYaml(yaml);
  if (!verdict.valid) {
    throw new Error(`buildPairedScratchRigYaml: invalid v0.2 rig spec: ${verdict.errors.join("; ")}`);
  }
  return yaml;
}

/**
 * Renders the companion `agent.yaml` for one paired arm, validated immediately against
 * `validateAgentSpecFromYaml`. `edg_off` declares zero skills; `edg_on` declares ONLY `edgSkillRef`.
 */
export function buildPairedScratchAgentYaml(input: {
  readonly includeEdgSkill: boolean;
  readonly edgSkillRef: string;
}): string {
  if (!isSafeRelativePath(input.edgSkillRef)) {
    throw new Error(`buildPairedScratchAgentYaml: unsafe edgSkillRef "${input.edgSkillRef}"`);
  }
  const skillId = path.posix.basename(input.edgSkillRef);
  const lines = [
    `name: paired-builder`,
    `version: "1.0"`,
    `description: "Isolated paired-eval builder arm"`,
    `profiles:`,
    `  default:`,
    `    uses:`,
    input.includeEdgSkill
      ? `      skills: [${JSON.stringify(skillId)}]`
      : `      skills: []`,
    `      guidance: []`,
    `      subagents: []`,
    `      plugins: []`,
    `      runtime_resources: []`,
    ...(input.includeEdgSkill
      ? [
          `resources:`,
          `  skills:`,
          `    - id: ${JSON.stringify(skillId)}`,
          `      path: ${JSON.stringify(input.edgSkillRef)}`,
        ]
      : []),
    ``,
  ];
  const yaml = lines.join("\n");
  const verdict = validateAgentSpecFromYaml(yaml);
  if (!verdict.valid) {
    throw new Error(`buildPairedScratchAgentYaml: invalid agent spec: ${verdict.errors.join("; ")}`);
  }
  return yaml;
}

export interface LiveArmRunContext {
  readonly request: PairedArmExecutionRequest;
  /** Canonical scratch rig name (`<= 48` chars, preserving `-${armId}-r${String(repetition)}`). */
  readonly rigName: string;
  readonly workspaceDir: string;
  readonly rigYaml: string;
  /** Path to the materialized `rig.yaml` inside the arm's isolated temp spec directory. */
  readonly rigSpecPath: string;
  /** Companion `agent.yaml` materialized beside `rig.yaml` (varies ONLY `edgSkillRef` between arms). */
  readonly agentYaml: string;
  readonly openrigHome: string;
  /** Resolved operator Pi login folder (`pi.operator_login_dir`) to configure on the private daemon (symlink-only). */
  readonly piOperatorLoginDir?: string;
  /**
   * workspaces-o0fxd: set on every `claude-code` arm. `evalHome` is the eval Claude home written as the member's
   * `claude_config_dir`; `operatorHome` (env HOME) and `accountHome` (the OS user record's home) are the homes whose
   * `.claude.json` the isolation receipt checks.
   */
  readonly claudeHome?: { readonly evalHome: string; readonly operatorHome: string; readonly accountHome: string };
}

export interface LiveArmRunOutput {
  readonly seat: TaskTokenSeatRef;
  readonly window: TaskTokenWindow;
  readonly wallClockMs: number;
  readonly graphFacts: PairedGraphFacts | null;
  readonly error: string | null;
  /** workspaces-q0ygw.1.8: how the prompt reached the seat relative to its startup turn. */
  readonly delivery: PairedPromptDelivery;
}

export interface RigPairedArmDriverDeps {
  /** Root directory containing paired fixture repos (resolved against `request.fixtureRepo`). */
  readonly fixtureReposRoot: string;
  /** Canonical EDG skill ref injected ONLY on `edg_on` (default: `skills/core/rig-graph`). */
  readonly edgSkillRef?: string;
  /** Root directory holding shipped shared skills (default: `packages/daemon/specs/agents/shared`). */
  readonly sharedSkillsRoot?: string;
  /** Per-run ledger registry populated by the default live arm runner before teardown. */
  readonly ledgerLocator?: PairedArmLedgerRegistry;
  /** Overrides for the default live private-instance arm runner (for fake-runtime wiring tests). */
  readonly liveArmDeps?: LiveIsolatedRigArmDeps;
  /** Runs one isolated scratch rig arm inside `ctx.openrigHome` and stops the daemon before returning. */
  readonly runIsolatedRigArm?: (ctx: LiveArmRunContext) => Promise<LiveArmRunOutput>;
  readonly execFile?: ExecFileFn;
  /**
   * workspaces-o0fxd: the eval Claude home for claude-code arms. Omit to read `OPENRIG_EVAL_CLAUDE_HOME` from
   * `parentEnv`; `null` or `""` refuses claude-code arms like an unset setting does.
   */
  readonly evalClaudeHome?: string | null;
  /** The runner's environment (default `process.env`): the eval-home setting, the operator's HOME and PATH. */
  readonly parentEnv?: Readonly<Record<string, string | undefined>>;
  /** The account's home (default: the OS user record's home), checked beside env HOME; `null` refuses claude-code arms. */
  readonly accountHome?: string | null;
  /** Reads the login of one Claude home (default: `claude auth status --json` through the daemon's reader). */
  readonly readClaudeHomeLogin?: (home: string) => Promise<UsageReadOutcome<ClaudeAuthAnswer>>;
  /** workspaces-8z5r3: runs `pi` for the pi model preflight (default: the real `pi` on the child environment's PATH). */
  readonly runPiListModels?: PiListModelsRunner;
}

/** The daemon's own `claude auth status` reader, pointed at one Claude home (never opens a credential file). */
function defaultReadClaudeHomeLogin(env: Readonly<Record<string, string | undefined>>): (home: string) => Promise<UsageReadOutcome<ClaudeAuthAnswer>> {
  return (home) => claudeAuthStatusReader(nodeRunClaudeAuthStatus, fixedHostEnvironment({ environment: env }), nodeClaudeExecutableFiles, {
    launchPath: env["PATH"],
    ...(env["HOME"] ? { home: env["HOME"] } : {}),
    claudeConfigDir: home,
    clock: systemClock,
  })();
}

function sanitizeSegment(raw: string): string {
  const cleaned = raw.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "");
  return cleaned.length > 0 ? cleaned.slice(0, 32) : "case";
}

export class RigPairedArmDriver implements PairedArmDriver {
  readonly name = "rig-paired";
  readonly isWired = true;
  private readonly fixtureReposRoot: string;
  private readonly edgSkillRef: string;
  private readonly sharedSkillsRoot: string;
  private readonly liveArmDeps: LiveIsolatedRigArmDeps | undefined;
  private readonly runIsolatedRigArm: (ctx: LiveArmRunContext) => Promise<LiveArmRunOutput>;
  private readonly execFile: ExecFileFn | undefined;
  private readonly evalClaudeHome: string | null | undefined;
  private readonly parentEnv: Readonly<Record<string, string | undefined>>;
  private readonly accountHome: string | null | undefined;
  private readonly readClaudeHomeLogin: (home: string) => Promise<UsageReadOutcome<ClaudeAuthAnswer>>;
  private readonly runPiListModels: PiListModelsRunner | undefined;
  /** Set only by a preflight that confirmed the eval Claude home is logged in; claude-code arms refuse without it. */
  private confirmedClaudeHome: { readonly evalHome: string; readonly operatorHome: string; readonly accountHome: string } | null = null;

  constructor(deps: RigPairedArmDriverDeps) {
    this.fixtureReposRoot = deps.fixtureReposRoot;
    this.edgSkillRef = deps.edgSkillRef ?? DEFAULT_EDG_SKILL_REF;
    if (!isSafeRelativePath(this.edgSkillRef)) {
      throw new Error(`RigPairedArmDriver: unsafe edgSkillRef "${this.edgSkillRef}"`);
    }
    this.sharedSkillsRoot = deps.sharedSkillsRoot ?? DEFAULT_SHARED_SKILLS_ROOT;
    this.liveArmDeps = deps.liveArmDeps;
    this.runIsolatedRigArm = deps.runIsolatedRigArm
      ?? createLiveIsolatedRigArmRunner({
        ...(deps.ledgerLocator ? { ledgerLocator: deps.ledgerLocator } : {}),
        ...(deps.liveArmDeps ?? {}),
      });
    this.execFile = deps.execFile;
    this.evalClaudeHome = deps.evalClaudeHome;
    this.parentEnv = deps.parentEnv ?? process.env;
    this.accountHome = deps.accountHome;
    this.readClaudeHomeLogin = deps.readClaudeHomeLogin ?? defaultReadClaudeHomeLogin(this.parentEnv);
    this.runPiListModels = deps.runPiListModels;
  }

  /** The operator Pi login a pi arm is given: one resolution, shared by the preflight and every pi arm. */
  private piLoginConfig(): PiOperatorLoginConfig {
    return resolvePiOperatorLoginConfig({
      isolateUserHome: this.liveArmDeps?.isolateUserHome ?? false,
      ...(this.liveArmDeps?.piOperatorLoginDir !== undefined
        ? { explicitOperatorDir: this.liveArmDeps.piOperatorLoginDir }
        : {}),
    });
  }

  /** Capability predicate used by `runPairedEvals` to skip unsupported `(runtime, codeMode=true)` cells cleanly. */
  supportsCodeMode(runtime: PairedEvalRuntime): boolean {
    return runtimeSupportsPairedCodeMode(runtime);
  }

  /**
   * workspaces-o0fxd: before any arm starts. When claude-code is among the runtimes, the eval Claude home must
   * resolve (fail closed: unset, default, missing, linked state) and `claude auth status` in it must report a
   * claude.ai login; otherwise the whole run is refused.
   */
  async preflight(
    runtimes: readonly PairedEvalRuntime[],
    pinnedModels: Partial<Record<PairedEvalRuntime, string>> = {},
  ): Promise<void> {
    this.confirmedClaudeHome = null;
    // workspaces-8z5r3: the pinned pi model must resolve in a pi arm's environment (zero tokens), or no arm starts.
    if (runtimes.includes("pi")) {
      const pinned = pinnedModels.pi?.trim();
      if (!pinned) throw new Error("RigPairedArmDriver: pi arms refused: pi_model_unresolvable: no pinned pi model to check");
      const login = this.piLoginConfig();
      const outcome = await piModelPreflight({
        pinnedModel: pinned,
        operatorLoginDir: login.operatorLoginDir,
        linkOperatorModels: login.linkOperatorModels,
        parentEnv: this.parentEnv,
        ...(this.runPiListModels ? { runListModels: this.runPiListModels } : {}),
      });
      if (!outcome.ok) throw new Error(`RigPairedArmDriver: pi arms refused: ${outcome.reason}`);
    }
    if (!runtimes.includes("claude-code")) return;
    const resolved = resolveEvalClaudeHome({
      env: this.parentEnv,
      ...(this.evalClaudeHome !== undefined ? { explicit: this.evalClaudeHome } : {}),
      ...(this.accountHome !== undefined ? { accountHome: this.accountHome } : {}),
    });
    if (!resolved.ok) throw new Error(`RigPairedArmDriver: claude-code arms refused: ${resolved.reason}`);
    // workspaces-keq00: a home without its first-run state stops an arm at a dialog; refuse it before the login read, naming each gap.
    const gaps = evalClaudeHomeFirstRunGaps(resolved.home);
    if (gaps.length > 0) {
      throw new Error(
        `RigPairedArmDriver: claude-code arms refused: eval_claude_home_first_run_incomplete: ${resolved.home}: ${gaps.join("; ")}; `
        + `run Claude once interactively in it (CLAUDE_CONFIG_DIR=${resolved.home} claude) and set skipDangerousModePermissionPrompt: true in its settings.json`,
      );
    }
    const login = await this.readClaudeHomeLogin(resolved.home);
    if (!login.ok) {
      throw new Error(
        `RigPairedArmDriver: claude-code arms refused: eval_claude_home_not_logged_in: ${resolved.home} (${login.reason}: ${login.detail}); log in to it with CLAUDE_CONFIG_DIR=${resolved.home} claude`,
      );
    }
    this.confirmedClaudeHome = { evalHome: resolved.home, operatorHome: resolved.operatorHome, accountHome: resolved.accountHome };
  }

  async executeArm(request: PairedArmExecutionRequest): Promise<PairedArmExecutionResult> {
    if (!isSafeRelativePath(request.fixtureRepo)) {
      throw new Error(`RigPairedArmDriver: unsafe fixtureRepo path "${request.fixtureRepo}"`);
    }
    const claudeHome = request.runtime === "claude-code" ? this.confirmedClaudeHome : null;
    if (request.runtime === "claude-code" && claudeHome === null) {
      throw new Error("RigPairedArmDriver: claude-code arm refused: no preflight confirmed a logged-in eval Claude home");
    }
    const sourceFixtureDir = path.resolve(this.fixtureReposRoot, request.fixtureRepo);
    if (!existsSync(sourceFixtureDir)) {
      throw new Error(`RigPairedArmDriver: fixtureRepo not found at ${sourceFixtureDir}`);
    }
    if (!isCanonicalPathWithin(this.fixtureReposRoot, sourceFixtureDir)) {
      throw new Error(`RigPairedArmDriver: fixtureRepo "${request.fixtureRepo}" resolves outside fixtureReposRoot`);
    }

    const safeCaseId = sanitizeSegment(request.caseId);
    const tempRoot = mkdtempSync(path.join(os.tmpdir(), `openrig-paired-${safeCaseId}-${request.arm.id}-`));
    const workspaceDir = path.join(tempRoot, "workspace");
    const openrigHome = path.join(tempRoot, "openrig-home");
    const specDir = path.join(tempRoot, "spec");
    const agentDir = path.join(specDir, "agent");
    const rigSpecPath = path.join(specDir, "rig.yaml");
    let disposed = false;
    const dispose = (): void => {
      if (disposed) return;
      disposed = true;
      rmSync(tempRoot, { recursive: true, force: true });
    };

    try {
      cpSync(sourceFixtureDir, workspaceDir, { recursive: true });
      mkdirSync(agentDir, { recursive: true });

      const codeMode = request.codeMode === true;
      const rigName = buildPairedScratchRigName(request.caseId, request.arm.id, request.repetition, codeMode);
      const piLogin = request.runtime === "pi"
        ? this.piLoginConfig()
        : { operatorLoginDir: undefined, linkOperatorModels: false };
      const rigYaml = buildPairedScratchRigYaml({
        rigName,
        workspaceDir,
        runtime: request.runtime,
        pinnedModel: request.pinnedModel,
        includeEdgSkill: request.arm.includeEdgSkill,
        edgSkillRef: this.edgSkillRef,
        linkOperatorModels: piLogin.linkOperatorModels,
        ...(claudeHome ? { claudeConfigDir: claudeHome.evalHome } : {}),
        ...(codeMode ? { codeMode: true } : {}),
      });
      const agentYaml = buildPairedScratchAgentYaml({
        includeEdgSkill: request.arm.includeEdgSkill,
        edgSkillRef: this.edgSkillRef,
      });
      writeFileSync(rigSpecPath, rigYaml, "utf8");
      writeFileSync(path.join(agentDir, "agent.yaml"), agentYaml, "utf8");

      if (request.arm.includeEdgSkill) {
        const sourceSkillDir = path.resolve(this.sharedSkillsRoot, this.edgSkillRef);
        if (!existsSync(sourceSkillDir) || !isCanonicalPathWithin(this.sharedSkillsRoot, sourceSkillDir)) {
          throw new Error(`RigPairedArmDriver: shipped EDG skill not found at ${sourceSkillDir}`);
        }
        const destSkillDir = path.join(agentDir, this.edgSkillRef);
        mkdirSync(path.dirname(destSkillDir), { recursive: true });
        cpSync(sourceSkillDir, destSkillDir, { recursive: true });
      }

      const runOut = await this.runIsolatedRigArm({
        request,
        rigName,
        workspaceDir,
        rigYaml,
        rigSpecPath,
        agentYaml,
        openrigHome,
        ...(piLogin.operatorLoginDir !== undefined ? { piOperatorLoginDir: piLogin.operatorLoginDir } : {}),
        ...(claudeHome ? { claudeHome } : {}),
      });

      const acceptance = runOut.error !== null
        ? { pass: false, exitCode: null, summary: `skipped acceptance after arm error: ${runOut.error}` }
        : await runPairedAcceptanceCheck(workspaceDir, request.acceptance, {
            ...(this.execFile ? { execFile: this.execFile } : {}),
          });

      // Defer tempRoot cleanup to `dispose()` so `runPairedEvals` reads `TaskTokenLedger`
      // from `openrigHome` BEFORE private instance files are removed.
      return {
        seat: runOut.seat,
        window: runOut.window,
        wallClockMs: runOut.wallClockMs,
        acceptance,
        graphFacts: request.arm.id === "edg_on" ? runOut.graphFacts : null,
        error: runOut.error,
        delivery: runOut.delivery,
        dispose,
      };
    } catch (err) {
      dispose();
      throw err;
    }
  }
}
