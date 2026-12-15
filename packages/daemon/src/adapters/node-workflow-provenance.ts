// workspaces-q0ygw.3.2 (EDG P3b): OS-truth and git-tracked provenance adapter for WorkflowSpecProvenanceReader.
// Resolves real paths via osRealPath (judge-then-act symlink confinement) and runs bounded git queries
// (timeout: 5_000) to verify clean HEAD-tracked provenance under <workspace.specs_root>/workflows.
import { execFileSync } from "node:child_process";
import * as path from "node:path";
import type { WorkflowSpecProvenance, WorkflowSpecProvenanceReader } from "../domain/workflow/ports.js";
import { REV_PARSE_HEAD, REV_PARSE_SHOW_TOPLEVEL } from "./git-rev-parse.js";
import { osRealPath } from "./os-real-path.js";

const GIT_PROVENANCE_TIMEOUT_MS = 5_000;

export interface NodeWorkflowProvenanceOpts {
  /** Absolute path to the daemon's shipped built-in workflow-specs directory. */
  readonly builtinSpecsDir: string;
  /** Configured workspace.specs_root or live getter (null/empty disables workspace workflow provenance). */
  readonly workspaceSpecsRoot: string | null | (() => string | null);
}

function tryRealPath(target: string): string | null {
  try {
    return osRealPath(target);
  } catch {
    return null;
  }
}

function isWithinDir(candidate: string, dir: string): boolean {
  const normalizedDir = dir.endsWith(path.sep) ? dir.slice(0, -1) : dir;
  return candidate === normalizedDir || candidate.startsWith(`${normalizedDir}${path.sep}`);
}

function runGit(cwd: string, args: readonly string[]): { readonly ok: true; readonly stdout: string } | { readonly ok: false } {
  try {
    const stdout = execFileSync("git", [...args], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: GIT_PROVENANCE_TIMEOUT_MS,
    });
    return { ok: true, stdout };
  } catch {
    return { ok: false };
  }
}

export class NodeWorkflowSpecProvenanceReader implements WorkflowSpecProvenanceReader {
  private readonly builtinSpecsDir: string;
  private readonly getWorkspaceSpecsRoot: () => string | null;

  constructor(opts: NodeWorkflowProvenanceOpts) {
    this.builtinSpecsDir = opts.builtinSpecsDir;
    const raw = opts.workspaceSpecsRoot;
    this.getWorkspaceSpecsRoot = typeof raw === "function" ? raw : () => raw;
  }

  private resolveWorkspaceWorkflowsDir(): string | null {
    try {
      const root = this.getWorkspaceSpecsRoot();
      return root && root.trim().length > 0 ? path.join(root, "workflows") : null;
    } catch {
      return null;
    }
  }

  inspect(specPath: string): WorkflowSpecProvenance {
    if (!specPath || specPath.includes("\0")) {
      return { kind: "untrusted", reason: "unreadable_path" };
    }
    const realSpec = tryRealPath(specPath);
    if (realSpec === null) {
      return { kind: "untrusted", reason: "unreadable_path" };
    }
    const realParent = tryRealPath(path.dirname(specPath));
    const realBuiltin = tryRealPath(this.builtinSpecsDir);
    const workspaceWorkflowsDir = this.resolveWorkspaceWorkflowsDir();
    const realWorkflows = workspaceWorkflowsDir ? tryRealPath(workspaceWorkflowsDir) : null;

    // Detect symlink escape first: parent directory lies inside a trusted root, but resolved file target escapes it.
    if (realParent !== null) {
      if (realBuiltin !== null && isWithinDir(realParent, realBuiltin) && !isWithinDir(realSpec, realBuiltin)) {
        return { kind: "untrusted", reason: "symlink_escape" };
      }
      if (realWorkflows !== null && isWithinDir(realParent, realWorkflows) && !isWithinDir(realSpec, realWorkflows)) {
        return { kind: "untrusted", reason: "symlink_escape" };
      }
    }

    if (realBuiltin !== null && isWithinDir(realSpec, realBuiltin)) {
      return { kind: "builtin_starter", resolvedPath: realSpec };
    }

    if (realWorkflows === null || !isWithinDir(realSpec, realWorkflows)) {
      return { kind: "untrusted", reason: "outside_specs_root" };
    }

    const specDir = path.dirname(realSpec);
    const top = runGit(specDir, REV_PARSE_SHOW_TOPLEVEL);
    if (!top.ok) return { kind: "untrusted", reason: "not_in_git_repo" };
    const realRepoRoot = tryRealPath(top.stdout.trim());
    if (realRepoRoot === null || !isWithinDir(realSpec, realRepoRoot)) {
      return { kind: "untrusted", reason: "symlink_escape" };
    }

    const head = runGit(realRepoRoot, REV_PARSE_HEAD);
    if (!head.ok) return { kind: "untrusted", reason: "not_in_git_repo" };
    const headCommit = head.stdout.trim();
    if (!/^[0-9a-f]{40,64}$/i.test(headCommit)) {
      return { kind: "untrusted", reason: "not_in_git_repo" };
    }

    const relPath = path.relative(realRepoRoot, realSpec).split(path.sep).join("/");
    if (!relPath || relPath.startsWith("..") || path.isAbsolute(relPath)) {
      return { kind: "untrusted", reason: "symlink_escape" };
    }

    // Must be tracked in git index.
    const tracked = runGit(realRepoRoot, ["ls-files", "--error-unmatch", "--", relPath]);
    if (!tracked.ok) return { kind: "untrusted", reason: "untracked_file" };

    // Must have zero unstaged or staged modifications relative to HEAD.
    const porcelain = runGit(realRepoRoot, ["status", "--porcelain", "--", relPath]);
    if (!porcelain.ok || porcelain.stdout.trim().length > 0) {
      return { kind: "untrusted", reason: "dirty_working_tree" };
    }
    const diffHead = runGit(realRepoRoot, ["diff", "--quiet", "HEAD", "--", relPath]);
    if (!diffHead.ok) {
      return { kind: "untrusted", reason: "dirty_working_tree" };
    }

    return { kind: "tracked_clean", resolvedPath: realSpec, repoRoot: realRepoRoot, headCommit };
  }
}
