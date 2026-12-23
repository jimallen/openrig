// workspaces-q0ygw.5: Host-side adapter implementing `CodeModeExecutorPort`.
// Enforces all 4 trust-boundary layers & CoS conditions C2-C5:
//   - Layer 1: Shared vendored Acorn 8.19.0 AST guard (`rig-body-guard.cjs:checkCodeModeExec`) BEFORE spawning a worker.
//   - Layer 2 (C3): Short-lived detached worker under Node `--permission` (`--allow-fs-read` scoped strictly to
//     workerScriptReal only; zero workspace fs-read, zero write/child/worker/addons) + `--disallow-code-generation-from-strings`,
//     stripped zero-secret env, hard timeout + pgroup kill. Residual: network sockets and same-UID `process.kill`.
//   - Layer 3 (C4): Symlink-race-safe workspace file reader (O_RDONLY|O_NOFOLLOW|O_NONBLOCK + fstat regular file + Linux readlink /proc/self/fd/<fd>
//     never opening it / POSIX dev+ino match + parent realpath + domain secret denylist).
//   - Layer 4 (C5): Host IPC bridge serving `ws.rigRead` (closed verb+flag allowlist + --json + secret token redaction + 64 KiB cap).
//   - Layer 4 (q0ygw.9b): Host IPC bridge serving `ws.gitRead` through the in-process confined reader
//     (`runConfinedGitRead`): no git process and no child_process on that path; the reader opens only the workspace's
//     own `.git` and work tree through the C4 opener, a secret path is invisible (C2), and every unread form fails closed.
//   - workspaces-wm5tu: a seat in <repository>/.workspaces/<seat> also reads that repository and its .rig-worktrees trees
//     (`enclosingRepositoryOf`), through the same layers. No other parent directory is ever a root.
import fs from "node:fs";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { createRequire } from "node:module";
import {
  CODE_MODE_LIMITS,
  ReadCoverage,
  buildWorkerEnvironmentGrant,
  buildWorkerSandboxGrant,
  capCodeModeExecOutput,
  clampCodeModeTimeout,
  isRepositoryCopiesDir,
  isSecretPath,
  isSecretPathSegment,
  isSkippedWorkspaceDir,
  redactSecretTokens,
  truncateUtf8Output,
  validateCodeModeScript,
  validateGrepPattern,
  validateReadOnlyRigArgs,
  validateWorkspaceRelativePath,
  type CodeModeExecRequest,
  type CodeModeExecResult,
  type CodeModeExecutorPort,
  type IncompleteRead,
  type WorkerSandboxGrant,
} from "../domain/code-mode-exec/ports.js";
import { GitReadError } from "../domain/code-mode-exec/git-read/git-objects.js";
import { enclosingRepositoryOf, runSeatGitRead } from "./code-mode-seat-repository.js";
import { GIT_READ_LIMITS } from "./confined-repository-files.js";
import { getDarwinHeldDir, type DarwinHeldDirAddon } from "./darwin-held-dir.js";

const requireCjs = createRequire(import.meta.url);
const O_NOFOLLOW = typeof fs.constants.O_NOFOLLOW === "number" ? fs.constants.O_NOFOLLOW : 0;
const O_NONBLOCK = typeof fs.constants.O_NONBLOCK === "number" ? fs.constants.O_NONBLOCK : 0;

interface AstGuardVerdict {
  readonly block: boolean;
  readonly reason: string;
}

interface RigBodyGuardModule {
  checkCodeModeExec(code: unknown, options?: { maxBytes?: number }): AstGuardVerdict;
}

export function resolveCodeModeHookScriptsDir(): string {
  // Both src/adapters/*.ts and dist/adapters/*.js sit 2 levels under packages/daemon/.
  return path.resolve(import.meta.dirname, "../../assets/plugins/openrig-core/hooks/scripts");
}

export function resolveCodeModeWorkerScriptPath(): string {
  return path.join(resolveCodeModeHookScriptsDir(), "code-mode-worker.cjs");
}

export function resolveCodeModeMcpServerPath(): string {
  return path.resolve(import.meta.dirname, "code-mode-mcp-server.js");
}

const WORKER_CODEGEN_FLAG: Record<WorkerSandboxGrant["codeGenerationFromStrings"], string> = {
  disallow: "--disallow-code-generation-from-strings",
};

const WORKER_PERMISSION_MODEL_FLAG: Record<WorkerSandboxGrant["permissionModel"], string> = {
  enforced: "--permission",
};

/**
 * C3: Map the domain `WorkerSandboxGrant` to the exact Node CLI argv for launching the isolated worker.
 * - `--disallow-code-generation-from-strings`: blocks host-realm `Function`/`eval` escapes while `vm.Script` remains functional.
 * - `--allow-fs-read=${workerScriptReal}` ONLY (zero workspace fs-read — all `ws.*` reads execute on the parent host over IPC).
 * - Never grants `--allow-fs-write`, `--allow-child-process`, `--allow-worker`, or `--allow-addons`.
 * - Documented C3 residual: Node's `--permission` model does not gate network sockets or `process.kill`
 *   (same-UID OS signaling / broad kill, threat-line class 1); a process-level escape past Layer 1
 *   (`vm.Context` + `--disallow-code-generation-from-strings`) would retain those two primitives until
 *   hard timeout / process-group teardown fires.
 */
export function buildWorkerPermissionArgs(workerScriptReal: string): readonly string[] {
  const grant = buildWorkerSandboxGrant(workerScriptReal);
  // Denied capabilities (`fsWrite`, `childProcess`, `workerThreads`, `nativeAddons`) translate to the absence of `--allow-*` flags.
  const deniedCapabilities: readonly ["deny", "deny", "deny", "deny"] = [
    grant.fsWrite,
    grant.childProcess,
    grant.workerThreads,
    grant.nativeAddons,
  ];
  if (!deniedCapabilities.every((capability: string) => capability === "deny")) {
    throw new Error("Worker sandbox grant must deny fsWrite, childProcess, workerThreads, and nativeAddons");
  }
  return [
    `--max-old-space-size=${String(grant.heapLimitMb)}`,
    WORKER_CODEGEN_FLAG[grant.codeGenerationFromStrings],
    WORKER_PERMISSION_MODEL_FLAG[grant.permissionModel],
    ...grant.fsReadPaths.map((readPath) => `--allow-fs-read=${readPath}`),
    grant.workerEntrypoint,
  ];
}

export function buildWorkerStrippedEnv(): Readonly<Record<string, string>> {
  const grant = buildWorkerEnvironmentGrant();
  return {
    NODE_ENV: grant.environment,
    LC_ALL: grant.locale,
    TZ: grant.timezone,
  };
}

let cachedGuard: RigBodyGuardModule | null | undefined;
function loadSharedAstGuard(): RigBodyGuardModule | null {
  if (cachedGuard === undefined) {
    try {
      const guardPath = path.join(resolveCodeModeHookScriptsDir(), "rig-body-guard.cjs");
      cachedGuard = requireCjs(guardPath) as RigBodyGuardModule;
    } catch {
      cachedGuard = null;
    }
  }
  return cachedGuard;
}

function killProcessGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (pid === undefined || pid <= 0) return;
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      /* already exited */
    }
  }
}

function terminateChildGroup(child: ChildProcess, graceMs = 250): void {
  const pid = child.pid;
  if (pid === undefined || pid <= 0) return;
  killProcessGroup(pid, "SIGTERM");
  const timer = setTimeout(() => {
    killProcessGroup(pid, "SIGKILL");
  }, graceMs);
  timer.unref();
}

export interface HostBridgeChildResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly truncated: boolean;
}

export type RigReadRunner = (
  safeArgv: readonly string[],
  timeoutMs: number,
) => Promise<{ readonly stdout: string; readonly stderr: string; readonly exitCode: number }>;

export interface NodeCodeModeExecutorOptions {
  /** Trusted owner inventory, evaluated for each execution; absent means the seat root only. */
  readonly ownedWorktreeRoots?: ((workspaceRoot: string) => Promise<readonly string[]>) | undefined;
  /** Optional custom Node binary path (defaults to `process.execPath`). */
  readonly nodeBinary?: string | undefined;
  /** Optional custom worker script path (defaults to shipped `code-mode-worker.cjs`). */
  readonly workerScriptPath?: string | undefined;
  /** Optional custom rig CLI runner for `ws.rigRead` (defaults to spawning `rig`). */
  readonly rigReadRunner?: RigReadRunner | undefined;
  /** Optional custom platform override for testing Linux `/proc/self/fd` verification paths. */
  readonly platform?: NodeJS.Platform | undefined;
  /** Optional custom readlink implementation for testing C4 `/proc/self/fd/<n>` verification. */
  readonly readlinkSync?: ((p: string) => string) | undefined;
  /** Optional darwin held-directory addon override (pass `null` to pin fail-closed refusal). */
  readonly darwinAddon?: DarwinHeldDirAddon | null | undefined;
}

/**
 * C4: Walk path segments from `workspaceRootReal` rejecting symlinks, traversal, and secret segments.
 */
export function walkSafePathUnderRoot(
  workspaceRootReal: string,
  rawRelPath: string,
  allowRootSelf: boolean,
  isDenied: (candidatePath: string) => boolean = isSecretPath,
): string {
  if (typeof rawRelPath !== "string" || rawRelPath.includes("\0")) {
    throw new Error("invalid_path: path must be a string without NUL bytes");
  }
  const trimmed = rawRelPath.trim();
  if (trimmed.length === 0) {
    if (allowRootSelf) return workspaceRootReal;
    throw new Error("invalid_path: path must not be empty");
  }
  if (isDenied(trimmed)) {
    throw new Error(`secret_path_denied: "${rawRelPath}" matches secret-file denylist`);
  }
  const candidate = path.isAbsolute(trimmed)
    ? path.resolve(trimmed)
    : path.resolve(workspaceRootReal, trimmed);
  const preCheck = validateWorkspaceRelativePath(workspaceRootReal, candidate, rawRelPath, isDenied);
  if (!preCheck.ok) {
    throw new Error(`${preCheck.code}: ${preCheck.reason}`);
  }
  if (preCheck.relativePath === ".") {
    if (allowRootSelf) return workspaceRootReal;
    throw new Error("invalid_path: cannot open workspace root as a file");
  }
  const parts = preCheck.relativePath.split(path.sep).filter(Boolean);
  let cur = workspaceRootReal;
  for (const part of parts) {
    if (isDenied === isSecretPath && isSecretPathSegment(part)) {
      throw new Error(`secret_path_denied: "${rawRelPath}" matches secret-file denylist`);
    }
    cur = path.join(cur, part);
    const lst = fs.lstatSync(cur);
    if (lst.isSymbolicLink()) {
      throw new Error(`symlink_denied: "${rawRelPath}" traverses a symbolic link`);
    }
  }
  return cur;
}

/**
 * C4: Open target with O_RDONLY | O_NOFOLLOW | O_NONBLOCK (so FIFOs never hang the host),
 * fstat the open fd (regular file only),
 * verify the open descriptor remains inside `workspaceRootReal` (Linux: readlink `/proc/self/fd/<fd>`
 * ONLY, never opening it; macOS/darwin: component-wise `openat(O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC)` +
 * `openat(O_NOFOLLOW|O_NONBLOCK|O_CLOEXEC)` + explicit root/parent/file `fcntl(F_GETPATH)` equality
 * via the SHA-256-verified darwin native module, closing workspaces-rlah5; other platforms:
 * non-symlink lstat dev/ino match + realpath of parent),
 * re-check secret denylist on verified path. Returns the verified descriptor; the caller reads exclusively
 * from it and closes it. (workspaces-q0ygw.9a: shared by readWorkspaceFileC4 and the confined repository reader.)
 */
export function openWorkspaceFileC4(
  workspaceRootReal: string,
  rawRelPath: string,
  opts?: {
    platform?: NodeJS.Platform | undefined;
    readlinkSync?: ((p: string) => string) | undefined;
    /** The path denylist; the secret-file denylist unless a caller with its own content rule supplies one. */
    isDenied?: ((candidatePath: string) => boolean) | undefined;
    /** Optional darwin addon override (pass `null` in tests to pin fail-closed refusal when unavailable). */
    darwinAddon?: DarwinHeldDirAddon | null | undefined;
    /** Test-only hook fired inside darwin `openFileAt` after parent proof and before leaf `openat`. */
    onHeldHook?: (() => void) | undefined;
  },
): { readonly fd: number; readonly size: number } {
  const isDenied = opts?.isDenied ?? isSecretPath;
  const platform = opts?.platform ?? process.platform;
  if (platform === "darwin") {
    const addon = opts?.darwinAddon === undefined ? getDarwinHeldDir() : opts.darwinAddon;
    if (!addon) {
      throw new Error("held_directory_unsupported: macOS C4 file open requires the verified darwin held-directory native module");
    }
    const targetPath = walkSafePathUnderRoot(workspaceRootReal, rawRelPath, false, isDenied);
    const relFromRoot = path.relative(workspaceRootReal, targetPath);
    const parts = relFromRoot.split(path.sep).filter(Boolean);
    const name = parts.pop();
    if (!name) {
      throw new Error("invalid_path: cannot open workspace root as a file");
    }
    const opened = addon.openFileAt(workspaceRootReal, parts, name, opts?.onHeldHook);
    if (!opened) {
      const enoent: NodeJS.ErrnoException = new Error(`ENOENT: no such file or directory, open '${rawRelPath}'`);
      enoent.code = "ENOENT";
      throw enoent;
    }
    const postCheck = validateWorkspaceRelativePath(workspaceRootReal, opened.verifiedPath, rawRelPath, isDenied);
    if (!postCheck.ok) {
      fs.closeSync(opened.fd);
      throw new Error(`fd_verification_failed (${postCheck.code}): ${postCheck.reason}`);
    }
    return { fd: opened.fd, size: opened.size };
  }

  const targetPath = walkSafePathUnderRoot(workspaceRootReal, rawRelPath, false, isDenied);
  const fd = fs.openSync(targetPath, fs.constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const fstat = fs.fstatSync(fd);
    if (!fstat.isFile()) {
      throw new Error(`not_regular_file: "${rawRelPath}" is not a regular file`);
    }
    if (platform === "linux") {
      const readlink = opts?.readlinkSync ?? ((p: string) => fs.readlinkSync(p));
      // C4: readlink `/proc/self/fd/<fd>` ONLY — NEVER open it.
      const fdTarget = readlink(`/proc/self/fd/${String(fd)}`);
      if (fdTarget.endsWith(" (deleted)")) {
        throw new Error(`fd_deleted_mismatch: open descriptor for "${rawRelPath}" was unlinked during open`);
      }
      const postCheck = validateWorkspaceRelativePath(workspaceRootReal, fdTarget, rawRelPath, isDenied);
      if (!postCheck.ok) {
        throw new Error(`fd_verification_failed (${postCheck.code}): ${postCheck.reason}`);
      }
    } else {
      const postLstat = fs.lstatSync(targetPath);
      if (postLstat.isSymbolicLink() || postLstat.dev !== fstat.dev || postLstat.ino !== fstat.ino) {
        throw new Error(`symlink_race_detected: "${rawRelPath}" changed between walk and open`);
      }
      const parentReal = fs.realpathSync(path.dirname(targetPath));
      const verifiedPath = path.join(parentReal, path.basename(targetPath));
      const postCheck = validateWorkspaceRelativePath(workspaceRootReal, verifiedPath, rawRelPath, isDenied);
      if (!postCheck.ok) {
        throw new Error(`fd_verification_failed (${postCheck.code}): ${postCheck.reason}`);
      }
    }
    return { fd, size: fstat.size };
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
}

/**
 * C4: read a whole workspace file (at most `CODE_MODE_LIMITS.maxReadBytes`) through `openWorkspaceFileC4`.
 */
export function readWorkspaceFileC4(
  workspaceRootReal: string,
  rawRelPath: string,
  opts?: {
    platform?: NodeJS.Platform | undefined;
    readlinkSync?: ((p: string) => string) | undefined;
    darwinAddon?: DarwinHeldDirAddon | null | undefined;
    onHeldHook?: (() => void) | undefined;
  },
): string {
  const { fd, size } = openWorkspaceFileC4(workspaceRootReal, rawRelPath, opts);
  try {
    if (size > CODE_MODE_LIMITS.maxReadBytes) {
      throw new Error(`file_too_large: "${rawRelPath}" exceeds ${String(CODE_MODE_LIMITS.maxReadBytes)} byte read limit`);
    }
    const buf = Buffer.alloc(size);
    let offset = 0;
    while (offset < size) {
      const n = fs.readSync(fd, buf, offset, size - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    return buf.subarray(0, offset).toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
}

export function listWorkspaceFilesC4(
  workspaceRootReal: string,
  rawRelDir = ".",
  /** Directories (relative to the root) a walk passes over unless it starts there. */
  isLeftOut: (relativeDir: string) => boolean = () => false,
  /** Told of the limit the walk stopped at and of what it passed over. */
  coverage: ReadCoverage = new ReadCoverage(),
): string[] {
  const startDir = walkSafePathUnderRoot(workspaceRootReal, rawRelDir, true);
  const startStat = fs.lstatSync(startDir);
  if (!startStat.isDirectory() || startStat.isSymbolicLink()) {
    throw new Error(`not_a_directory: "${rawRelDir}" is not a regular directory`);
  }
  const results: string[] = [];
  const stack: string[] = [startDir];
  // At the limit the walk goes on only until it meets one more file: that file is what makes the listing incomplete.
  let full = false;
  while (!full) {
    const current = stack.pop();
    if (current === undefined) break;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      coverage.skip("unreadable");
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (ent.name === ".git") continue; // repository data, never part of a listing
      if (ent.isSymbolicLink()) {
        coverage.skip("symbolic_link");
        continue;
      }
      if (isSkippedWorkspaceDir(ent.name)) {
        coverage.skip("excluded_directory");
        continue;
      }
      const entryPath = path.join(current, ent.name);
      const check = validateWorkspaceRelativePath(workspaceRootReal, entryPath, path.relative(workspaceRootReal, entryPath));
      if (isSecretPathSegment(ent.name) || !check.ok) {
        coverage.skip("secret_path");
        continue;
      }
      if (ent.isDirectory()) {
        if (isLeftOut(check.relativePath)) coverage.skip("excluded_directory");
        else stack.push(entryPath);
      } else if (ent.isFile()) {
        if (results.length >= CODE_MODE_LIMITS.maxListEntries) {
          coverage.stoppedAt("files", CODE_MODE_LIMITS.maxListEntries);
          full = true;
          break;
        }
        results.push(check.relativePath);
      }
    }
  }
  results.sort();
  return results;
}

export function grepWorkspaceFilesC4(
  workspaceRootReal: string,
  pattern: string,
  rawRelDir = ".",
  opts?: {
    platform?: NodeJS.Platform | undefined;
    readlinkSync?: ((p: string) => string) | undefined;
    darwinAddon?: DarwinHeldDirAddon | null | undefined;
    isLeftOut?: ((relativeDir: string) => boolean) | undefined;
  },
  coverage: ReadCoverage = new ReadCoverage(),
): { file: string; line: number; text: string }[] {
  const patternCheck = validateGrepPattern(pattern);
  if (!patternCheck.ok) {
    throw new Error(patternCheck.reason);
  }
  const re = patternCheck.regex;
  const files = listWorkspaceFilesC4(workspaceRootReal, rawRelDir, opts?.isLeftOut, coverage);
  const matches: { file: string; line: number; text: string }[] = [];
  for (const rel of files) {
    let text: string;
    try {
      text = readWorkspaceFileC4(workspaceRootReal, rel, opts);
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("file_too_large")) coverage.skipTooLarge(rel);
      else coverage.skip("unreadable");
      continue;
    }
    const lines = text.split("\n");
    for (const [idx, line] of lines.entries()) {
      if (re.test(line)) {
        if (matches.length >= CODE_MODE_LIMITS.maxGrepMatches) {
          coverage.stoppedAt("matches", CODE_MODE_LIMITS.maxGrepMatches);
          return matches;
        }
        matches.push({ file: rel, line: idx + 1, text: line.slice(0, CODE_MODE_LIMITS.maxGrepLineChars) });
      }
    }
  }
  return matches;
}

function spawnBoundedChild(
  binary: string,
  argv: readonly string[],
  opts: { cwd: string; env: Readonly<Record<string, string>>; timeoutMs: number; maxBytes: number },
): Promise<HostBridgeChildResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, [...argv], {
      cwd: opts.cwd,
      env: { ...opts.env },
      shell: false,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let outBytes = 0;
    let errBytes = 0;
    let truncated = false;
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      terminateChildGroup(child);
      reject(new Error(`host_bridge_timeout: ${binary} exceeded ${String(opts.timeoutMs)}ms`));
    }, Math.max(100, opts.timeoutMs));
    timer.unref();

    child.stdout.on("data", (chunk: Buffer) => {
      if (outBytes < opts.maxBytes) {
        const take = Math.min(chunk.length, opts.maxBytes - outBytes);
        outChunks.push(chunk.subarray(0, take));
        outBytes += take;
        if (take < chunk.length) truncated = true;
      } else {
        truncated = true;
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (errBytes < 8_192) {
        const take = Math.min(chunk.length, 8_192 - errBytes);
        errChunks.push(chunk.subarray(0, take));
        errBytes += take;
      }
    });
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      terminateChildGroup(child);
      reject(err);
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      killProcessGroup(child.pid, "SIGKILL");
      resolve({
        exitCode: code ?? 1,
        stdout: Buffer.concat(outChunks).toString("utf8"),
        stderr: Buffer.concat(errChunks).toString("utf8"),
        truncated,
      });
    });
  });
}

export class NodeCodeModeExecutor implements CodeModeExecutorPort {
  private readonly ownedWorktreeRoots: NodeCodeModeExecutorOptions["ownedWorktreeRoots"];
  private readonly nodeBinary: string;
  private readonly workerScriptPath: string;
  private readonly rigReadRunner: RigReadRunner | undefined;
  private readonly platform: NodeJS.Platform | undefined;
  private readonly readlinkSync: ((p: string) => string) | undefined;
  private readonly darwinAddon: DarwinHeldDirAddon | null | undefined;

  constructor(opts: NodeCodeModeExecutorOptions = {}) {
    this.ownedWorktreeRoots = opts.ownedWorktreeRoots;
    this.nodeBinary = opts.nodeBinary ?? process.execPath;
    this.workerScriptPath = opts.workerScriptPath ?? resolveCodeModeWorkerScriptPath();
    this.rigReadRunner = opts.rigReadRunner;
    this.platform = opts.platform;
    this.readlinkSync = opts.readlinkSync;
    this.darwinAddon = opts.darwinAddon;
  }

  async execute(req: CodeModeExecRequest): Promise<CodeModeExecResult> {
    const startedAt = Date.now();
    const elapsed = (): number => Date.now() - startedAt;

    // Layer 1: Domain script size/shape check + shared Acorn 8.19.0 AST guard (fail closed before any worker spawn).
    const scriptCheck = validateCodeModeScript(req.code, CODE_MODE_LIMITS.maxCodeBytes);
    if (!scriptCheck.ok) {
      return {
        ok: false,
        code: "ast_guard_blocked",
        error: scriptCheck.reason,
        logs: [],
        durationMs: elapsed(),
        bridgeCalls: 0,
      };
    }
    const guard = loadSharedAstGuard();
    if (!guard || typeof guard.checkCodeModeExec !== "function") {
      return {
        ok: false,
        code: "ast_guard_blocked",
        error: "openrig_code_exec AST guard unavailable (fail closed)",
        logs: [],
        durationMs: elapsed(),
        bridgeCalls: 0,
      };
    }
    const astVerdict = guard.checkCodeModeExec(req.code, { maxBytes: CODE_MODE_LIMITS.maxCodeBytes });
    if (astVerdict.block) {
      return {
        ok: false,
        code: "ast_guard_blocked",
        error: astVerdict.reason,
        logs: [],
        durationMs: elapsed(),
        bridgeCalls: 0,
      };
    }

    // Resolve realpaths for workspace root & worker script (essential for Node --permission on macOS /tmp -> /private/tmp).
    let workspaceRootReal: string;
    try {
      workspaceRootReal = fs.realpathSync.native(req.workspaceRoot);
      if (!fs.statSync(workspaceRootReal).isDirectory()) {
        return {
          ok: false,
          code: "invalid_workspace",
          error: `workspaceRoot "${req.workspaceRoot}" is not a directory`,
          logs: [],
          durationMs: elapsed(),
          bridgeCalls: 0,
        };
      }
    } catch (err) {
      return {
        ok: false,
        code: "invalid_workspace",
        error: `workspaceRoot "${req.workspaceRoot}" could not be resolved: ${err instanceof Error ? err.message : String(err)}`,
        logs: [],
        durationMs: elapsed(),
        bridgeCalls: 0,
      };
    }

    const timeoutMs = clampCodeModeTimeout(req.timeoutMs);
    const deadlineAt = startedAt + timeoutMs;
    // Roots come from the seat's own location and the trusted owner inventory, never from a model-supplied path.
    const repository = enclosingRepositoryOf(workspaceRootReal);
    let ownedRoots: readonly string[] = [];
    if (this.ownedWorktreeRoots) {
      const resolveOwnedRoots = this.ownedWorktreeRoots;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const timeout: Promise<null> = new Promise((resolve) => { timer = setTimeout(() => { resolve(null); }, Math.max(1, deadlineAt - Date.now())); });
        const roots = await Promise.race([Promise.resolve().then(() => resolveOwnedRoots(workspaceRootReal)).catch(() => []), timeout]);
        if (roots === null) return { ok: false, code: "timeout", error: `openrig_code_exec timed out after ${String(timeoutMs)}ms`, logs: [], durationMs: elapsed(), bridgeCalls: 0 };
        ownedRoots = roots;
      } finally { if (timer) clearTimeout(timer); }
    }

    let workerScriptReal: string;
    try {
      workerScriptReal = fs.realpathSync(this.workerScriptPath);
    } catch (err) {
      return {
        ok: false,
        code: "worker_failed",
        error: `code-mode worker script unavailable: ${err instanceof Error ? err.message : String(err)}`,
        logs: [],
        durationMs: elapsed(),
        bridgeCalls: 0,
      };
    }

    const workerArgv = buildWorkerPermissionArgs(workerScriptReal);
    const workerEnv = buildWorkerStrippedEnv();

    return new Promise<CodeModeExecResult>((resolve) => {
      const child = spawn(this.nodeBinary, [...workerArgv], {
        cwd: workspaceRootReal,
        env: { ...workerEnv },
        shell: false,
        detached: true,
        stdio: ["ignore", "pipe", "pipe", "ipc"],
      });

      let settled = false;
      let bridgeCalls = 0;
      const incompleteReads: IncompleteRead[] = [];
      const stderrChunks: Buffer[] = [];

      const finish = (result: CodeModeExecResult): void => {
        if (settled) return;
        settled = true;
        clearTimeout(killTimer);
        terminateChildGroup(child);
        resolve(result);
      };

      const killTimer = setTimeout(() => {
        finish({
          ok: false,
          code: "timeout",
          error: `openrig_code_exec timed out after ${String(timeoutMs)}ms`,
          logs: [],
          durationMs: elapsed(),
          bridgeCalls,
        });
      }, Math.max(1, deadlineAt - Date.now()));
      killTimer.unref();

      child.stderr?.on("data", (chunk: Buffer) => {
        if (stderrChunks.length < 16) stderrChunks.push(chunk);
      });

      child.on("message", (raw: unknown) => {
        if (!raw || typeof raw !== "object") return;
        const msg = raw as Record<string, unknown>;
        if (msg["type"] === "exec_result") {
          const rawLogs = Array.isArray(msg["logs"]) ? msg["logs"].map(String) : [];
          const capped = capCodeModeExecOutput(
            msg["value"],
            rawLogs,
            msg["truncated"] === true,
            CODE_MODE_LIMITS.maxOutputBytes,
          );
          if (msg["ok"] === true) {
            finish({
              ok: true,
              ...(incompleteReads.length > 0 ? { incompleteReads } : {}),
              value: capped.value,
              logs: capped.logs,
              truncated: capped.truncated,
              durationMs: elapsed(),
              bridgeCalls,
            });
          } else {
            finish({
              ok: false,
              code: "runtime_error",
              error: typeof msg["error"] === "string" ? msg["error"] : "runtime error",
              logs: capped.logs,
              durationMs: elapsed(),
              bridgeCalls,
            });
          }
          return;
        }
        if (msg["type"] === "bridge_req") {
          const id = msg["id"];
          const kind = msg["kind"];
          const payload = (msg["payload"] ?? {}) as Record<string, unknown>;
          bridgeCalls += 1;
          if (bridgeCalls > CODE_MODE_LIMITS.maxBridgeCalls) {
            child.send({ type: "bridge_res", id, ok: false, error: `max bridge calls (${String(CODE_MODE_LIMITS.maxBridgeCalls)}) exceeded` });
            return;
          }
          const remainingMs = Math.max(100, deadlineAt - Date.now());
          void this.handleBridgeRequest(workspaceRootReal, repository, ownedRoots, kind, payload, remainingMs, (read) => { incompleteReads.push(read); })
            .then((value) => {
              if (!settled && child.connected) child.send({ type: "bridge_res", id, ok: true, value });
            })
            .catch((err: unknown) => {
              if (!settled && child.connected) {
                child.send({
                  type: "bridge_res",
                  id,
                  ok: false,
                  error: err instanceof Error ? err.message : String(err),
                });
              }
            });
        }
      });

      child.on("error", (err) => {
        finish({
          ok: false,
          code: "worker_failed",
          error: `worker spawn failed: ${err.message}`,
          logs: [],
          durationMs: elapsed(),
          bridgeCalls,
        });
      });

      child.on("exit", (code) => {
        if (settled) return;
        const errText = Buffer.concat(stderrChunks).toString("utf8").trim();
        if (code === 78 || errText.includes("code_mode_permission_model_inactive")) {
          finish({
            ok: false,
            code: "permission_model_inactive",
            error: errText || "Node --permission model inactive (fail closed)",
            logs: [],
            durationMs: elapsed(),
            bridgeCalls,
          });
          return;
        }
        finish({
          ok: false,
          code: "worker_failed",
          error: errText || `worker exited unexpectedly with code ${String(code)}`,
          logs: [],
          durationMs: elapsed(),
          bridgeCalls,
        });
      });

      child.send({ type: "exec", code: req.code, timeoutMs, maxOutputBytes: CODE_MODE_LIMITS.maxOutputBytes });
    });
  }

  private async handleBridgeRequest(
    workspaceRootReal: string,
    repository: string | null,
    ownedRoots: readonly string[],
    kind: unknown,
    payload: Record<string, unknown>,
    remainingMs: number,
    onIncomplete: (read: IncompleteRead) => void,
  ): Promise<unknown> {
    const c4Opts = { platform: this.platform, readlinkSync: this.readlinkSync, darwinAddon: this.darwinAddon };
    const rootFor = (input: string): { root: string; target: string } => {
      if (input.includes("\0")) throw new Error("invalid_path: path must be a string without NUL bytes");
      const trimmed = input.trim();
      if (isSecretPath(trimmed)) throw new Error(`secret_path_denied: "${input}" matches secret-file denylist`);
      const target = path.isAbsolute(trimmed) ? path.resolve(trimmed) : path.resolve(workspaceRootReal, trimmed);
      const root = [workspaceRootReal, ...(repository === null ? [] : [repository]), ...ownedRoots].find((candidate) =>
        target === candidate || target.startsWith(candidate + path.sep));
      if (!root) throw new Error(`outside_workspace: path "${input}" resolves outside authorized roots`);
      return { root, target: path.relative(root, target) || "." };
    };
    const fromRoot = (root: string, relative: string): string =>
      root === workspaceRootReal ? relative : path.relative(workspaceRootReal, path.join(root, relative));
    const isLeftOutOf = (root: string): ((relativeDir: string) => boolean) | undefined =>
      root === repository ? isRepositoryCopiesDir : undefined;
    switch (kind) {
      case "readText": {
        const relPath = payload["relPath"];
        if (typeof relPath !== "string") throw new Error("readText requires a string path");
        const { root, target } = rootFor(relPath);
        return readWorkspaceFileC4(root, target, c4Opts);
      }
      case "listFiles": {
        const relDir = payload["relDir"];
        if (relDir !== undefined && typeof relDir !== "string") throw new Error("listFiles requires a string directory");
        const { root, target } = rootFor(relDir ?? ".");
        const coverage = new ReadCoverage();
        const files = listWorkspaceFilesC4(root, target, isLeftOutOf(root), coverage).map((entry) => fromRoot(root, entry));
        const report = coverage.report("listFiles", relDir ?? ".", files.length, (file) => fromRoot(root, file));
        if (report !== null) onIncomplete(report);
        return files;
      }
      case "grep": {
        const pattern = payload["pattern"];
        const relDir = payload["relDir"];
        if (typeof pattern !== "string") throw new Error("grep requires a string pattern");
        if (relDir !== undefined && typeof relDir !== "string") throw new Error("grep relDir must be a string");
        const { root, target } = rootFor(relDir ?? ".");
        const coverage = new ReadCoverage();
        const hits = grepWorkspaceFilesC4(root, pattern, target, { ...c4Opts, isLeftOut: isLeftOutOf(root) }, coverage).map((hit) => ({ ...hit, file: fromRoot(root, hit.file) }));
        const report = coverage.report("grep", relDir ?? ".", hits.length, (file) => fromRoot(root, file));
        if (report !== null) onIncomplete(report);
        return hits;
      }
      case "gitRead": {
        const args = payload["args"];
        if (!Array.isArray(args) || !args.every((arg): arg is string => typeof arg === "string")) {
          throw new Error("gitRead requires an array of string arguments");
        }
        let result: { readonly stdout: string; readonly exitCode: number };
        try {
          result = runSeatGitRead(workspaceRootReal, repository, args, { ...c4Opts, limits: { timeoutMs: Math.max(1, Math.min(remainingMs, GIT_READ_LIMITS.timeoutMs)) } });
        } catch (error) {
          if (error instanceof GitReadError) throw new Error(`${error.code}: ${error.message}`, { cause: error });
          throw error;
        }
        const capped = truncateUtf8Output(result.stdout, CODE_MODE_LIMITS.maxGitOutputBytes);
        return { exitCode: result.exitCode, stdout: capped.text, stderr: "", truncated: capped.truncated };
      }
      case "rigRead": {
        const args = payload["args"];
        if (!Array.isArray(args)) throw new Error("rigRead requires an array of string arguments");
        const validated = validateReadOnlyRigArgs(args as readonly string[]);
        if (!validated.ok) throw new Error(`${validated.code}: ${validated.reason}`);
        const raw = this.rigReadRunner
          ? await this.rigReadRunner(validated.safeArgv, remainingMs)
          : await spawnBoundedChild("rig", validated.safeArgv, {
              cwd: workspaceRootReal,
              env: {
                PATH: process.env["PATH"] ?? "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin",
                LC_ALL: "C",
                TZ: "UTC",
                ...(process.env["OPENRIG_HOME"] ? { OPENRIG_HOME: process.env["OPENRIG_HOME"] } : {}),
                ...(process.env["OPENRIG_DAEMON_URL"] ? { OPENRIG_DAEMON_URL: process.env["OPENRIG_DAEMON_URL"] } : {}),
              },
              timeoutMs: remainingMs,
              maxBytes: CODE_MODE_LIMITS.maxRigOutputBytes,
            });
        const redacted = redactSecretTokens(raw.stdout);
        const capped = truncateUtf8Output(redacted, CODE_MODE_LIMITS.maxRigOutputBytes);
        return {
          exitCode: raw.exitCode,
          stdout: capped.text,
          stderr: redactSecretTokens(raw.stderr),
          truncated: capped.truncated,
        };
      }
      default:
        throw new Error(`unknown bridge capability "${String(kind)}"`);
    }
  }
}
