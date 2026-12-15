// workspaces-q0ygw.5: Host-side adapter implementing `CodeModeExecutorPort`.
// Enforces all 4 trust-boundary layers & CoS conditions C1-C5:
//   - Layer 1: Shared vendored Acorn 8.19.0 AST guard (`rig-body-guard.cjs:checkCodeModeExec`) BEFORE spawning a worker.
//   - Layer 2 (C3): Short-lived detached worker under Node `--permission` (`--allow-fs-read` scoped strictly to
//     workerScriptReal only; zero workspace fs-read, zero write/child/worker/addons) + `--disallow-code-generation-from-strings`,
//     stripped zero-secret env, hard timeout + pgroup kill. Residual: network sockets and same-UID `process.kill`.
//   - Layer 3 (C4): Symlink-race-safe workspace file reader (O_RDONLY|O_NOFOLLOW|O_NONBLOCK + fstat regular file + Linux readlink /proc/self/fd/<fd>
//     never opening it / POSIX dev+ino match + parent realpath + domain secret denylist).
//   - Layer 4 (C1, C2, C5): Host IPC bridge serving `ws.gitRead` (fail-closed git-dir confinement: real `.git`
//     directory in workspace root only, no file/symlink `.git`, no alternates/commondir/in-`.git` symlinks,
//     no enclosing-repo walk-up, pinned GIT_DIR/GIT_WORK_TREE/GIT_CEILING_DIRECTORIES, `rev-parse` git-dir &
//     git-common-dir check + repo-config preflight audit + host -c overrides + secret denylist)
//     and `ws.rigRead` (closed verb+flag allowlist + --json + secret token redaction + 64 KiB cap).
import fs from "node:fs";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { createRequire } from "node:module";
import {
  CODE_MODE_LIMITS,
  GIT_CONFIG_PREFLIGHT_ARGS,
  GIT_REPO_CONFINEMENT_PREFLIGHT_ARGS,
  auditGitRepoConfigForCodeMode,
  buildSafeGitEnv,
  buildWorkerPermissionArgs,
  buildWorkerStrippedEnv,
  capCodeModeExecOutput,
  clampCodeModeTimeout,
  filterGitOutputSecretPaths,
  isSecretPath,
  isSecretPathSegment,
  isSkippedWorkspaceDir,
  redactSecretTokens,
  truncateUtf8Output,
  validateCodeModeScript,
  validateConfinedGitDirs,
  validateGitConfinementUnchanged,
  validateGrepPattern,
  validateReadOnlyGitArgs,
  validateReadOnlyRigArgs,
  validateWorkspaceRelativePath,
  type CodeModeExecRequest,
  type CodeModeExecResult,
  type CodeModeExecutorPort,
  type GitConfinementSnapshot,
  type GitPathStatFingerprint,
} from "../domain/code-mode-exec/ports.js";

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
  /** Optional custom Node binary path (defaults to `process.execPath`). */
  readonly nodeBinary?: string | undefined;
  /** Optional custom worker script path (defaults to shipped `code-mode-worker.cjs`). */
  readonly workerScriptPath?: string | undefined;
  /** Optional custom git binary path (defaults to `"git"` resolved via stripped PATH). */
  readonly gitBinary?: string | undefined;
  /** Optional custom rig CLI runner for `ws.rigRead` (defaults to spawning `rig`). */
  readonly rigReadRunner?: RigReadRunner | undefined;
  /** Optional custom platform override for testing Linux `/proc/self/fd` verification paths. */
  readonly platform?: NodeJS.Platform | undefined;
  /** Optional custom readlink implementation for testing C4 `/proc/self/fd/<n>` verification. */
  readonly readlinkSync?: ((p: string) => string) | undefined;
}

/**
 * C4: Walk path segments from `workspaceRootReal` rejecting symlinks, traversal, and secret segments.
 */
function walkSafePathUnderRoot(workspaceRootReal: string, rawRelPath: string, allowRootSelf: boolean): string {
  if (typeof rawRelPath !== "string" || rawRelPath.includes("\0")) {
    throw new Error("invalid_path: path must be a string without NUL bytes");
  }
  const trimmed = rawRelPath.trim();
  if (trimmed.length === 0) {
    if (allowRootSelf) return workspaceRootReal;
    throw new Error("invalid_path: path must not be empty");
  }
  if (isSecretPath(trimmed)) {
    throw new Error(`secret_path_denied: "${rawRelPath}" matches secret-file denylist`);
  }
  const candidate = path.isAbsolute(trimmed)
    ? path.resolve(trimmed)
    : path.resolve(workspaceRootReal, trimmed);
  const preCheck = validateWorkspaceRelativePath(workspaceRootReal, candidate, rawRelPath);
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
    if (isSecretPathSegment(part)) {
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
 * fstat the open fd (regular file only, size <= maxReadBytes),
 * verify the open descriptor remains inside `workspaceRootReal` (Linux: readlink `/proc/self/fd/<fd>`
 * ONLY, never opening it; non-Linux: non-symlink lstat dev/ino match + realpath of parent),
 * re-check secret denylist on verified path, and read exclusively from `fd`.
 */
export function readWorkspaceFileC4(
  workspaceRootReal: string,
  rawRelPath: string,
  opts?: { platform?: NodeJS.Platform | undefined; readlinkSync?: ((p: string) => string) | undefined },
): string {
  const targetPath = walkSafePathUnderRoot(workspaceRootReal, rawRelPath, false);
  const fd = fs.openSync(targetPath, fs.constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const fstat = fs.fstatSync(fd);
    if (!fstat.isFile()) {
      throw new Error(`not_regular_file: "${rawRelPath}" is not a regular file`);
    }
    if (fstat.size > CODE_MODE_LIMITS.maxReadBytes) {
      throw new Error(`file_too_large: "${rawRelPath}" exceeds ${String(CODE_MODE_LIMITS.maxReadBytes)} byte read limit`);
    }
    const platform = opts?.platform ?? process.platform;
    if (platform === "linux") {
      const readlink = opts?.readlinkSync ?? ((p: string) => fs.readlinkSync(p));
      // C4: readlink `/proc/self/fd/<fd>` ONLY — NEVER open it.
      const fdTarget = readlink(`/proc/self/fd/${String(fd)}`);
      if (fdTarget.endsWith(" (deleted)")) {
        throw new Error(`fd_deleted_mismatch: open descriptor for "${rawRelPath}" was unlinked during open`);
      }
      const postCheck = validateWorkspaceRelativePath(workspaceRootReal, fdTarget, rawRelPath);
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
      const postCheck = validateWorkspaceRelativePath(workspaceRootReal, verifiedPath, rawRelPath);
      if (!postCheck.ok) {
        throw new Error(`fd_verification_failed (${postCheck.code}): ${postCheck.reason}`);
      }
    }

    const buf = Buffer.alloc(fstat.size);
    let offset = 0;
    while (offset < fstat.size) {
      const n = fs.readSync(fd, buf, offset, fstat.size - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    return buf.subarray(0, offset).toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
}

export function listWorkspaceFilesC4(workspaceRootReal: string, rawRelDir = "."): string[] {
  const startDir = walkSafePathUnderRoot(workspaceRootReal, rawRelDir, true);
  const startStat = fs.lstatSync(startDir);
  if (!startStat.isDirectory() || startStat.isSymbolicLink()) {
    throw new Error(`not_a_directory: "${rawRelDir}" is not a regular directory`);
  }
  const results: string[] = [];
  const stack: string[] = [startDir];
  while (stack.length > 0 && results.length < CODE_MODE_LIMITS.maxListEntries) {
    const current = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (results.length >= CODE_MODE_LIMITS.maxListEntries) break;
      if (isSkippedWorkspaceDir(ent.name) || isSecretPathSegment(ent.name)) continue;
      if (ent.isSymbolicLink()) continue;
      const full = path.join(current, ent.name);
      const check = validateWorkspaceRelativePath(workspaceRootReal, full, path.relative(workspaceRootReal, full));
      if (!check.ok) continue;
      if (ent.isDirectory()) {
        stack.push(full);
      } else if (ent.isFile()) {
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
  opts?: { platform?: NodeJS.Platform | undefined; readlinkSync?: ((p: string) => string) | undefined },
): { file: string; line: number; text: string }[] {
  const patternCheck = validateGrepPattern(pattern);
  if (!patternCheck.ok) {
    throw new Error(patternCheck.reason);
  }
  const re = patternCheck.regex;
  const files = listWorkspaceFilesC4(workspaceRootReal, rawRelDir);
  const matches: { file: string; line: number; text: string }[] = [];
  for (const rel of files) {
    if (matches.length >= CODE_MODE_LIMITS.maxGrepMatches) break;
    let text: string;
    try {
      text = readWorkspaceFileC4(workspaceRootReal, rel, opts);
    } catch {
      continue;
    }
    const lines = text.split("\n");
    for (let idx = 0; idx < lines.length; idx++) {
      if (matches.length >= CODE_MODE_LIMITS.maxGrepMatches) break;
      const line = lines[idx]!;
      if (re.test(line)) {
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

    child.stdout?.on("data", (chunk: Buffer) => {
      if (outBytes < opts.maxBytes) {
        const take = Math.min(chunk.length, opts.maxBytes - outBytes);
        outChunks.push(chunk.subarray(0, take));
        outBytes += take;
        if (take < chunk.length) truncated = true;
      } else {
        truncated = true;
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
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

const FORBIDDEN_DOT_GIT_RELATIVE_PATHS: readonly string[] = [
  "commondir",
  path.join("objects", "info", "alternates"),
  path.join("objects", "info", "http-alternates"),
];

const ANCHOR_DOT_GIT_WATCH_PATHS: readonly string[] = [
  "",
  "objects",
  path.join("objects", "info"),
  path.join("objects", "pack"),
  "config",
  "config.worktree",
  "info",
];

function statGitConfinementPath(dotGitReal: string, relPath: string): GitPathStatFingerprint {
  const absPath = relPath.length === 0 ? dotGitReal : path.join(dotGitReal, relPath);
  try {
    const st = fs.lstatSync(absPath, { bigint: true });
    return {
      relPath,
      exists: true,
      dev: st.dev,
      ino: st.ino,
      mode: st.mode,
      nlink: st.nlink,
      size: st.size,
      mtimeNs: st.mtimeNs,
      ctimeNs: st.ctimeNs,
    };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return {
        relPath,
        exists: false,
        dev: 0n,
        ino: 0n,
        mode: 0n,
        nlink: 0n,
        size: 0n,
        mtimeNs: 0n,
        ctimeNs: 0n,
      };
    }
    throw new Error(`git_repo_denied: failed to stat .git/${relPath} (fail closed)`, { cause: err });
  }
}

function captureGitConfinementSnapshot(
  dotGitReal: string,
  watchedRelPaths: readonly string[],
): GitConfinementSnapshot {
  return watchedRelPaths.map((relPath) => statGitConfinementPath(dotGitReal, relPath));
}

function assertNoForbiddenDotGitEntries(dotGitReal: string): void {
  for (const forbiddenRel of FORBIDDEN_DOT_GIT_RELATIVE_PATHS) {
    const forbiddenPath = path.join(dotGitReal, forbiddenRel);
    let exists = false;
    try {
      fs.lstatSync(forbiddenPath);
      exists = true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        throw new Error(`git_repo_denied: unable to inspect .git/${forbiddenRel} (fail closed)`, { cause: err });
      }
    }
    if (exists) {
      throw new Error(`git_repo_denied: .git/${forbiddenRel} is refused (outside object/common stores forbidden)`);
    }
  }
}

interface ConfinedGitRunContext {
  readonly gitEnv: Readonly<Record<string, string>>;
  readonly dotGitReal: string;
  readonly watchedRelPaths: readonly string[];
  readonly preSnapshot: GitConfinementSnapshot;
}

/**
 * C1 & C2 (F4 + F5): Fail-closed repository confinement check + TOCTOU pre-snapshot before every `ws.gitRead` call.
 *
 * Enforces:
 * - R12: A workspace root without its own `.git` directory gets NO git reads (never walks up into an enclosing repo).
 * - R6 / R7: `.git` must be a real directory directly inside `workspaceRootReal` (files with `gitdir:` and symlinks are refused).
 * - R8: Refuses `.git/objects/info/alternates`, `.git/objects/info/http-alternates`, `.git/commondir`, and any symlink inside `.git/`.
 * - F5 (R17): Captures `bigint` `(dev, ino, mode, nlink, size, mtimeNs, ctimeNs)` for `.git`, `.git/objects`,
 *   `.git/objects/info`, `.git/objects/pack`, `.git/config`, `.git/config.worktree`, `.git/info`, and every walked
 *   subdirectory inside `.git/` BEFORE any git spawn, so `assertPostGitConfinementUnchanged` detects any concurrent
 *   mutation or toggle-and-restore race after git exits and drops all output.
 * - Env pinning: `GIT_DIR`, `GIT_WORK_TREE`, `GIT_CEILING_DIRECTORIES`, `GIT_NO_REPLACE_OBJECTS=1`, `GIT_OPTIONAL_LOCKS=0`
 *   (never inheriting `GIT_ALTERNATE_OBJECT_DIRECTORIES`).
 * - Live git probe: `git rev-parse --absolute-git-dir --git-common-dir` must return two real non-symlink directories equal to `<workspaceRootReal>/.git`.
 */
async function assertConfinedGitRepository(
  workspaceRootReal: string,
  gitBinary: string,
  remainingMs: number,
): Promise<ConfinedGitRunContext> {
  const dotGitPath = path.join(workspaceRootReal, ".git");
  let dotGitStat: fs.Stats;
  try {
    dotGitStat = fs.lstatSync(dotGitPath);
  } catch (err) {
    throw new Error(
      "git_repo_denied: workspace root has no own .git directory (parent repository walk-up is forbidden)",
      { cause: err },
    );
  }
  if (dotGitStat.isSymbolicLink() || !dotGitStat.isDirectory()) {
    throw new Error(
      "git_repo_denied: workspace .git must be a real directory inside the workspace root (files and symlinks are refused)",
    );
  }
  const dotGitReal = fs.realpathSync(dotGitPath);
  if (dotGitReal !== dotGitPath) {
    throw new Error(
      "git_repo_denied: workspace .git canonical path does not match workspace root",
    );
  }

  // Refuse alternates and commondir files/symlinks before spawning git (R8 + commondir escape).
  assertNoForbiddenDotGitEntries(dotGitReal);

  // Bounded walk of `.git` refusing any symlink anywhere inside `.git/` (blocks symlinked objects/pack/refs/config/HEAD)
  // while collecting every subdirectory inside `.git/` for F5 pre/post stat fingerprinting.
  const watchedSet: Set<string> = new Set(ANCHOR_DOT_GIT_WATCH_PATHS);
  const dirStack: string[] = [dotGitReal];
  let inspected = 0;
  while (dirStack.length > 0) {
    const current = dirStack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch (err) {
      throw new Error("git_repo_denied: failed to inspect workspace .git directory (fail closed)", { cause: err });
    }
    for (const ent of entries) {
      inspected += 1;
      if (inspected > CODE_MODE_LIMITS.maxGitDirWalkEntries) {
        throw new Error("git_repo_denied: workspace .git directory exceeded inspection bound (fail closed)");
      }
      if (ent.isSymbolicLink()) {
        const rel = path.relative(dotGitReal, path.join(current, ent.name));
        throw new Error(`git_repo_denied: symlink inside .git is refused (${rel})`);
      }
      if (ent.isDirectory()) {
        const fullDir = path.join(current, ent.name);
        watchedSet.add(path.relative(dotGitReal, fullDir));
        dirStack.push(fullDir);
      }
    }
  }

  const watchedRelPaths = [...watchedSet].sort();
  const preSnapshot = captureGitConfinementSnapshot(dotGitReal, watchedRelPaths);

  const gitEnv = buildSafeGitEnv(workspaceRootReal);
  const probe = await spawnBoundedChild(gitBinary, GIT_REPO_CONFINEMENT_PREFLIGHT_ARGS, {
    cwd: workspaceRootReal,
    env: gitEnv,
    timeoutMs: remainingMs,
    maxBytes: 8_192,
  });
  if (probe.exitCode !== 0 || probe.truncated) {
    throw new Error(
      `git_repo_denied: failed to resolve confined git-dir/git-common-dir (exit=${String(probe.exitCode)}, truncated=${String(probe.truncated)})`,
    );
  }
  const lines = probe.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length !== 2) {
    throw new Error(
      `git_repo_denied: unexpected rev-parse confinement output (${String(lines.length)} lines)`,
    );
  }
  const resolveRealDir = (rawPath: string, label: string): string => {
    const absPath = path.isAbsolute(rawPath) ? rawPath : path.resolve(workspaceRootReal, rawPath);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(absPath);
    } catch (err) {
      throw new Error(`git_repo_denied: ${label} "${absPath}" does not exist`, { cause: err });
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`git_repo_denied: ${label} "${absPath}" must be a real directory`);
    }
    return fs.realpathSync(absPath);
  };
  const resolvedGitDirReal = resolveRealDir(lines[0]!, "git-dir");
  const resolvedCommonDirReal = resolveRealDir(lines[1]!, "git-common-dir");
  const confinement = validateConfinedGitDirs(workspaceRootReal, resolvedGitDirReal, resolvedCommonDirReal);
  if (!confinement.ok) {
    throw new Error(`${confinement.code}: ${confinement.reason}`);
  }
  return { gitEnv, dotGitReal, watchedRelPaths, preSnapshot };
}

/**
 * C1 & C2 (F5): Post-run TOCTOU verification executed AFTER git exits and BEFORE returning any
 * stdout/stderr to the worker. Any change in `.git` identity, `ctimeNs`/`mtimeNs`, or appearance
 * of forbidden files throws `git_repo_denied` and discards all output.
 */
function assertPostGitConfinementUnchanged(
  workspaceRootReal: string,
  ctx: ConfinedGitRunContext,
): void {
  const dotGitPath = path.join(workspaceRootReal, ".git");
  let dotGitStat: fs.Stats;
  try {
    dotGitStat = fs.lstatSync(dotGitPath);
  } catch (err) {
    throw new Error("git_repo_denied: workspace .git disappeared during ws.gitRead (output discarded)", { cause: err });
  }
  if (dotGitStat.isSymbolicLink() || !dotGitStat.isDirectory() || fs.realpathSync(dotGitPath) !== ctx.dotGitReal) {
    throw new Error("git_repo_denied: workspace .git identity changed during ws.gitRead (output discarded)");
  }
  assertNoForbiddenDotGitEntries(ctx.dotGitReal);
  const postSnapshot = captureGitConfinementSnapshot(ctx.dotGitReal, ctx.watchedRelPaths);
  const unchanged = validateGitConfinementUnchanged(ctx.preSnapshot, postSnapshot);
  if (!unchanged.ok) {
    throw new Error(`${unchanged.code}: ${unchanged.reason}`);
  }
}

export class NodeCodeModeExecutor implements CodeModeExecutorPort {
  private readonly nodeBinary: string;
  private readonly workerScriptPath: string;
  private readonly gitBinary: string;
  private readonly rigReadRunner: RigReadRunner | undefined;
  private readonly platform: NodeJS.Platform | undefined;
  private readonly readlinkSync: ((p: string) => string) | undefined;

  constructor(opts: NodeCodeModeExecutorOptions = {}) {
    this.nodeBinary = opts.nodeBinary ?? process.execPath;
    this.workerScriptPath = opts.workerScriptPath ?? resolveCodeModeWorkerScriptPath();
    this.gitBinary = opts.gitBinary ?? "git";
    this.rigReadRunner = opts.rigReadRunner;
    this.platform = opts.platform;
    this.readlinkSync = opts.readlinkSync;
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
      };
    }

    // Resolve realpaths for workspace root & worker script (essential for Node --permission on macOS /tmp -> /private/tmp).
    let workspaceRootReal: string;
    try {
      workspaceRootReal = fs.realpathSync(req.workspaceRoot);
      if (!fs.statSync(workspaceRootReal).isDirectory()) {
        return {
          ok: false,
          code: "invalid_workspace",
          error: `workspaceRoot "${req.workspaceRoot}" is not a directory`,
          logs: [],
          durationMs: elapsed(),
        };
      }
    } catch (err) {
      return {
        ok: false,
        code: "invalid_workspace",
        error: `workspaceRoot "${req.workspaceRoot}" could not be resolved: ${err instanceof Error ? err.message : String(err)}`,
        logs: [],
        durationMs: elapsed(),
      };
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
      };
    }

    const timeoutMs = clampCodeModeTimeout(req.timeoutMs);
    const deadlineAt = startedAt + timeoutMs;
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
        });
      }, timeoutMs);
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
              value: capped.value,
              logs: capped.logs,
              truncated: capped.truncated,
              durationMs: elapsed(),
            });
          } else {
            finish({
              ok: false,
              code: "runtime_error",
              error: typeof msg["error"] === "string" ? msg["error"] : "runtime error",
              logs: capped.logs,
              durationMs: elapsed(),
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
          void this.handleBridgeRequest(workspaceRootReal, kind, payload, remainingMs)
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
          });
          return;
        }
        finish({
          ok: false,
          code: "worker_failed",
          error: errText || `worker exited unexpectedly with code ${String(code)}`,
          logs: [],
          durationMs: elapsed(),
        });
      });

      child.send({ type: "exec", code: req.code, timeoutMs, maxOutputBytes: CODE_MODE_LIMITS.maxOutputBytes });
    });
  }

  private async handleBridgeRequest(
    workspaceRootReal: string,
    kind: unknown,
    payload: Record<string, unknown>,
    remainingMs: number,
  ): Promise<unknown> {
    const c4Opts = { platform: this.platform, readlinkSync: this.readlinkSync };
    switch (kind) {
      case "readText": {
        const relPath = payload["relPath"];
        if (typeof relPath !== "string") throw new Error("readText requires a string path");
        return readWorkspaceFileC4(workspaceRootReal, relPath, c4Opts);
      }
      case "listFiles": {
        const relDir = payload["relDir"];
        if (relDir !== undefined && typeof relDir !== "string") throw new Error("listFiles requires a string directory");
        return listWorkspaceFilesC4(workspaceRootReal, relDir ?? ".");
      }
      case "grep": {
        const pattern = payload["pattern"];
        const relDir = payload["relDir"];
        if (typeof pattern !== "string") throw new Error("grep requires a string pattern");
        if (relDir !== undefined && typeof relDir !== "string") throw new Error("grep relDir must be a string");
        return grepWorkspaceFilesC4(workspaceRootReal, pattern, relDir ?? ".", c4Opts);
      }
      case "gitRead": {
        const args = payload["args"];
        if (!Array.isArray(args)) throw new Error("gitRead requires an array of string arguments");
        const validated = validateReadOnlyGitArgs(args as readonly string[]);
        if (!validated.ok) throw new Error(`${validated.code}: ${validated.reason}`);
        // C1 & C2 (F4 + F5): Verify workspace root owns a real, confined `.git` directory (no file/symlink `.git`,
        // no alternates/commondir/in-`.git` symlinks, no parent repo walk-up), pin GIT_DIR/GIT_WORK_TREE/GIT_CEILING_DIRECTORIES/GIT_OPTIONAL_LOCKS,
        // and capture pre-run bigint stat fingerprints across `.git` to detect check-then-run TOCTOU races.
        const confinementCtx = await assertConfinedGitRepository(workspaceRootReal, this.gitBinary, remainingMs);
        // C1 preflight: audit repo-local + worktree + included git config fail-closed before running the subcommand
        // so dynamic subsection drivers (`filter.<x>.clean/smudge/process`, `diff.<x>.command/textconv`,
        // `merge.<x>.driver`, `hook.<x>.command`, `trailer.<x>.cmd/command`, custom `gpg.<fmt>.program`,
        // `core.worktree`, etc.) can never execute a program or redirect workspace reads.
        const preflight = await spawnBoundedChild(this.gitBinary, GIT_CONFIG_PREFLIGHT_ARGS, {
          cwd: workspaceRootReal,
          env: confinementCtx.gitEnv,
          timeoutMs: remainingMs,
          maxBytes: CODE_MODE_LIMITS.maxGitConfigBytes,
        });
        if (preflight.exitCode !== 0 || preflight.truncated) {
          throw new Error(
            `git_config_denied: failed to audit repository git config (exit=${String(preflight.exitCode)}, truncated=${String(preflight.truncated)})`,
          );
        }
        const configAudit = auditGitRepoConfigForCodeMode(preflight.stdout);
        if (!configAudit.ok) {
          throw new Error(`${configAudit.code}: ${configAudit.reason}`);
        }
        const res = await spawnBoundedChild(this.gitBinary, validated.safeArgv, {
          cwd: workspaceRootReal,
          env: confinementCtx.gitEnv,
          timeoutMs: remainingMs,
          maxBytes: CODE_MODE_LIMITS.maxGitOutputBytes,
        });
        // F5 (R17): Re-verify `.git` identity, absence of alternates/commondir, and unchanged bigint stat
        // fingerprints AFTER git exits and BEFORE returning any stdout/stderr (drops all output on any change).
        assertPostGitConfinementUnchanged(workspaceRootReal, confinementCtx);
        const filtered = filterGitOutputSecretPaths(validated.subcommand, res.stdout);
        const capped = truncateUtf8Output(filtered, CODE_MODE_LIMITS.maxGitOutputBytes);
        return {
          exitCode: res.exitCode,
          stdout: capped.text,
          stderr: res.stderr,
          truncated: res.truncated || capped.truncated,
        };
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
