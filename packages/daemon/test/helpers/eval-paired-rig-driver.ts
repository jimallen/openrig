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
import { cpSync, existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { TaskTokenSeatRef, TaskTokenWindow } from "./eval-ledger.js";
import type { PairedAcceptanceVerdict, PairedGraphFacts } from "./eval-paired-report.js";
import type { PairedArmDriver, PairedArmExecutionRequest, PairedArmExecutionResult } from "./eval-paired-runner.js";
import { isSafeRelativePath, type PairedAcceptanceSpec, type PairedEvalRuntime } from "./eval-paired-schema.js";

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
      resolve({ exitCode, stdout: stdout ?? "", stderr: stderr || err.message, timedOut, maxBufferExceeded });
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

  const out = await execFn(spec.argv[0]!, spec.argv.slice(1), {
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
      summary: `acceptance timed out after ${spec.timeoutMs}ms`,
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
  if (!exitOk) parts.push(`exit=${String(out.exitCode)} (expected ${spec.expectExitCode})`);
  if (missingFiles.length > 0) parts.push(`missing files: ${missingFiles.join(", ")}`);
  if (escapedFiles.length > 0) parts.push(`symlink escapes workspace: ${escapedFiles.join(", ")}`);
  if (parts.length === 0) parts.push(`exit=${spec.expectExitCode}, all checks passed`);

  return { pass, exitCode: out.exitCode, summary: parts.join("; ") };
}

export interface PairedScratchRigSpecInput {
  readonly rigName: string;
  readonly workspaceDir: string;
  readonly runtime: PairedEvalRuntime;
  readonly pinnedModel: string;
  readonly includeEdgSkill: boolean;
  readonly edgSkillRef: string;
}

/**
 * Renders the isolated scratch-rig YAML for one arm. `edg_off` and `edg_on` share the exact same
 * runtime, pinned `model:`, and workspace; the ONLY difference is whether `edgSkillRef` is listed.
 */
export function buildPairedScratchRigYaml(input: PairedScratchRigSpecInput): string {
  const skillBlock = input.includeEdgSkill
    ? `    skills:\n      - ${JSON.stringify(input.edgSkillRef)}\n`
    : `    skills: []\n`;
  return [
    `name: ${JSON.stringify(input.rigName)}`,
    `workspace: ${JSON.stringify(input.workspaceDir)}`,
    `members:`,
    `  - name: builder`,
    `    runtime: ${JSON.stringify(input.runtime)}`,
    `    model: ${JSON.stringify(input.pinnedModel)}`,
    skillBlock.trimEnd(),
    ``,
  ].join("\n");
}

export interface LiveArmRunContext {
  readonly request: PairedArmExecutionRequest;
  readonly workspaceDir: string;
  readonly rigYaml: string;
  readonly openrigHome: string;
}

export interface LiveArmRunOutput {
  readonly seat: TaskTokenSeatRef;
  readonly window: TaskTokenWindow;
  readonly wallClockMs: number;
  readonly graphFacts: PairedGraphFacts | null;
  readonly error: string | null;
}

export interface RigPairedArmDriverDeps {
  /** Root directory containing paired fixture repos (resolved against `request.fixtureRepo`). */
  readonly fixtureReposRoot: string;
  /** Canonical EDG skill ref injected ONLY on `edg_on` (e.g. `skills/openrig/rig-graph`). */
  readonly edgSkillRef?: string;
  /** Runs one isolated scratch rig arm inside `ctx.openrigHome` and stops the daemon before returning. */
  readonly runIsolatedRigArm?: (ctx: LiveArmRunContext) => Promise<LiveArmRunOutput>;
  readonly execFile?: ExecFileFn;
}

function sanitizeSegment(raw: string): string {
  const cleaned = raw.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "");
  return cleaned.length > 0 ? cleaned.slice(0, 32) : "case";
}

export class RigPairedArmDriver implements PairedArmDriver {
  readonly name = "rig-paired";
  private readonly fixtureReposRoot: string;
  private readonly edgSkillRef: string;
  private readonly runIsolatedRigArm: ((ctx: LiveArmRunContext) => Promise<LiveArmRunOutput>) | null;
  private readonly execFile: ExecFileFn | undefined;

  constructor(deps: RigPairedArmDriverDeps) {
    this.fixtureReposRoot = deps.fixtureReposRoot;
    this.edgSkillRef = deps.edgSkillRef ?? "skills/openrig/rig-graph";
    this.runIsolatedRigArm = deps.runIsolatedRigArm ?? null;
    this.execFile = deps.execFile;
  }

  get isWired(): boolean {
    return this.runIsolatedRigArm !== null;
  }

  async executeArm(request: PairedArmExecutionRequest): Promise<PairedArmExecutionResult> {
    if (!this.runIsolatedRigArm) {
      throw new Error(
        "RigPairedArmDriver: live private-instance arm launcher is not wired yet (awaits U4 `rig graph` + U6 skill merge). "
          + "Pass --provider fake for CI/end-to-end verification, or inject runIsolatedRigArm for live private-instance runs.",
      );
    }

    if (!isSafeRelativePath(request.fixtureRepo)) {
      throw new Error(`RigPairedArmDriver: unsafe fixtureRepo path "${request.fixtureRepo}"`);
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
    let disposed = false;
    const dispose = (): void => {
      if (disposed) return;
      disposed = true;
      rmSync(tempRoot, { recursive: true, force: true });
    };

    try {
      cpSync(sourceFixtureDir, workspaceDir, { recursive: true });
      const rigName = `paired-${safeCaseId}-${request.arm.id}-r${request.repetition}`.slice(0, 48);
      const rigYaml = buildPairedScratchRigYaml({
        rigName,
        workspaceDir,
        runtime: request.runtime,
        pinnedModel: request.pinnedModel,
        includeEdgSkill: request.arm.includeEdgSkill,
        edgSkillRef: this.edgSkillRef,
      });

      const runOut = await this.runIsolatedRigArm({
        request,
        workspaceDir,
        rigYaml,
        openrigHome,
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
        dispose,
      };
    } catch (err) {
      dispose();
      throw err;
    }
  }
}
