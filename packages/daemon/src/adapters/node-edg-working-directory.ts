// workspaces-q0ygw.3.5 (EDG P3c, lane irreversible): OS-truth working-directory confinement and
// 0o700/0o600 spill-path adapter for daemon `guarded_exec` workflow steps.
// Uses osRealPath (judge-then-act OS traversal, never lexical fs.realpathSync(path.resolve(...)))
// so symlink escapes and sibling-prefix paths fail closed.
import { chmodSync, lstatSync, mkdirSync, statSync } from "node:fs";
import * as path from "node:path";
import type { ConfinedCwd, SpillTarget, WorkingDirectory } from "../domain/edg/ports.js";
import type { GuardedExecSpillPathsPort } from "../domain/workflow/edg-workflow-executor.js";
import { osRealPath } from "./os-real-path.js";

const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function isWithinDir(candidate: string, root: string): boolean {
  const normalizedRoot = root.endsWith(path.sep) ? root.slice(0, -1) : root;
  return candidate === normalizedRoot || candidate.startsWith(`${normalizedRoot}${path.sep}`);
}

function tryRealDir(target: string): string | null {
  try {
    const real = osRealPath(target);
    return statSync(real).isDirectory() ? real : null;
  } catch {
    return null;
  }
}

export class NodeEdgWorkingDirectory implements WorkingDirectory {
  private readonly rawRoot: string;

  constructor(workspaceRoot: string) {
    this.rawRoot = workspaceRoot;
  }

  confine(relative: string | undefined): { readonly ok: true; readonly cwd: ConfinedCwd } | { readonly ok: false; readonly reason: string } {
    if (!this.rawRoot || this.rawRoot.includes("\0")) {
      return { ok: false, reason: "workspace root is empty or contains NUL" };
    }
    const rootReal = tryRealDir(this.rawRoot);
    if (rootReal === null) {
      return { ok: false, reason: `workspace root "${this.rawRoot}" does not exist or is not a directory` };
    }
    if (relative === undefined || relative === "" || relative === ".") {
      return { ok: true, cwd: rootReal as ConfinedCwd };
    }
    if (relative.includes("\0")) {
      return { ok: false, reason: "relative cwd contains NUL" };
    }
    if (path.isAbsolute(relative)) {
      return { ok: false, reason: `relative cwd "${relative}" must not be absolute` };
    }
    const segments = relative.split(/[\\/]+/);
    if (segments.some((seg) => seg === "..")) {
      return { ok: false, reason: `relative cwd "${relative}" must not contain parent traversal ("..")` };
    }
    const candidate = path.join(rootReal, relative);
    const targetReal = tryRealDir(candidate);
    if (targetReal === null) {
      return { ok: false, reason: `cwd "${relative}" does not exist or is not a directory` };
    }
    if (!isWithinDir(targetReal, rootReal)) {
      return { ok: false, reason: `cwd "${relative}" resolves outside workspace root (${targetReal})` };
    }
    return { ok: true, cwd: targetReal as ConfinedCwd };
  }
}

function sanitizeSegment(raw: string, label: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 96);
  if (!cleaned || !SAFE_SEGMENT.test(cleaned) || cleaned === "." || cleaned === "..") {
    throw new Error(`NodeEdgSpillPaths: invalid ${label} segment`);
  }
  return cleaned;
}

export class NodeEdgSpillPaths implements GuardedExecSpillPathsPort {
  private readonly openrigHome: string;

  constructor(openrigHome: string) {
    this.openrigHome = openrigHome;
  }

  prepare(graphId: string, stepId: string): SpillTarget {
    const safeGraph = sanitizeSegment(graphId, "graphId");
    const safeStep = sanitizeSegment(stepId, "stepId");
    const baseDir = path.join(this.openrigHome, "edg", "runs", safeGraph);
    mkdirSync(baseDir, { recursive: true, mode: 0o700 });
    const st = lstatSync(baseDir);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`NodeEdgSpillPaths: spill directory "${baseDir}" is a symlink or not a directory`);
    }
    chmodSync(baseDir, 0o700);
    return {
      stdoutPath: path.join(baseDir, `${safeStep}.stdout.log`),
      stderrPath: path.join(baseDir, `${safeStep}.stderr.log`),
    };
  }
}
