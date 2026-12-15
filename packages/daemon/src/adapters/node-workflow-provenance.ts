// workspaces-q0ygw.3.2 (EDG P3b): OS-truth and git-tracked provenance adapter for WorkflowSpecProvenanceReader.
// Resolves real paths via osRealPath (judge-then-act symlink confinement) and runs bounded git queries
// (timeout: 5_000) to verify clean HEAD-tracked provenance under <workspace.specs_root>/workflows.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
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

function runGit(
  cwd: string,
  args: readonly string[],
  input?: Buffer,
): { readonly ok: true; readonly stdout: string } | { readonly ok: false } {
  try {
    const stdout = execFileSync("git", [...args], {
      cwd,
      encoding: "utf8",
      ...(input !== undefined ? { input, stdio: ["pipe", "pipe", "pipe"] } : { stdio: ["ignore", "pipe", "pipe"] }),
      timeout: GIT_PROVENANCE_TIMEOUT_MS,
    });
    return { ok: true, stdout };
  } catch {
    return { ok: false };
  }
}

function tryReadBytes(target: string): Buffer | null {
  try {
    return readFileSync(target);
  } catch {
    return null;
  }
}

function toContentBuffer(parsedContent: string | Uint8Array | undefined, realSpec: string): Buffer | null {
  if (parsedContent === undefined) return tryReadBytes(realSpec);
  return typeof parsedContent === "string" ? Buffer.from(parsedContent, "utf8") : Buffer.from(parsedContent);
}

export class NodeWorkflowSpecProvenanceReader implements WorkflowSpecProvenanceReader {
  private readonly builtinSpecsDir: string;
  private readonly getWorkspaceSpecsRoot: () => string | null;

  constructor(opts: NodeWorkflowProvenanceOpts) {
    this.builtinSpecsDir = opts.builtinSpecsDir;
    const raw = opts.workspaceSpecsRoot;
    this.getWorkspaceSpecsRoot = typeof raw === "function" ? raw : () => raw;
  }

  private resolveWorkspaceSpecsRoot(): string | null {
    try {
      const root = this.getWorkspaceSpecsRoot();
      return root && root.trim().length > 0 ? root : null;
    } catch {
      return null;
    }
  }

  inspect(specPath: string, parsedContent?: string | Uint8Array): WorkflowSpecProvenance {
    if (!specPath || specPath.includes("\0")) {
      return { kind: "untrusted", reason: "unreadable_path" };
    }
    const realSpec = tryRealPath(specPath);
    if (realSpec === null) {
      return { kind: "untrusted", reason: "unreadable_path" };
    }
    const realParent = tryRealPath(path.dirname(specPath));
    const realBuiltin = tryRealPath(this.builtinSpecsDir);
    const workspaceSpecsRoot = this.resolveWorkspaceSpecsRoot();
    const realSpecsRoot = workspaceSpecsRoot ? tryRealPath(workspaceSpecsRoot) : null;
    const realWorkflows = workspaceSpecsRoot ? tryRealPath(path.join(workspaceSpecsRoot, "workflows")) : null;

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
      if (parsedContent !== undefined) {
        const diskBytes = tryReadBytes(realSpec);
        const parsedBytes = toContentBuffer(parsedContent, realSpec);
        if (diskBytes === null || parsedBytes === null) {
          return { kind: "untrusted", reason: "unreadable_path" };
        }
        if (!diskBytes.equals(parsedBytes)) {
          return { kind: "untrusted", reason: "dirty_working_tree" };
        }
      }
      return { kind: "builtin_starter", resolvedPath: realSpec };
    }

    if (realSpecsRoot === null || realWorkflows === null || !isWithinDir(realWorkflows, realSpecsRoot) || !isWithinDir(realSpec, realWorkflows)) {
      return { kind: "untrusted", reason: "outside_specs_root" };
    }

    // Anchor git provenance to the repository containing the configured workspace.specs_root,
    // NEVER to the workflows subdir or spec's own nearest directory (verify-sec F1: defeats untracked nested repos including workflows/.git and modified submodules).
    const outerTop = runGit(realSpecsRoot, REV_PARSE_SHOW_TOPLEVEL);
    if (!outerTop.ok) return { kind: "untrusted", reason: "not_in_git_repo" };
    const realRepoRoot = tryRealPath(outerTop.stdout.trim());
    if (
      realRepoRoot === null ||
      !isWithinDir(realSpecsRoot, realRepoRoot) ||
      !isWithinDir(realWorkflows, realRepoRoot) ||
      !isWithinDir(realSpec, realRepoRoot)
    ) {
      return { kind: "untrusted", reason: "symlink_escape" };
    }

    // Refuse any nested git repository or submodule boundary below workflows: the spec's nearest toplevel MUST equal the outer workspace repo root.
    const specDir = path.dirname(realSpec);
    const specTop = runGit(specDir, REV_PARSE_SHOW_TOPLEVEL);
    if (!specTop.ok) return { kind: "untrusted", reason: "not_in_git_repo" };
    const realSpecRepoRoot = tryRealPath(specTop.stdout.trim());
    if (realSpecRepoRoot === null || realSpecRepoRoot !== realRepoRoot) {
      return { kind: "untrusted", reason: "nested_git_repo" };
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

    // Must be tracked directly as a regular blob in the outer workspace repo index.
    const tracked = runGit(realRepoRoot, ["ls-files", "--error-unmatch", "--", relPath]);
    if (!tracked.ok) return { kind: "untrusted", reason: "untracked_file" };

    // Outer workspace repo must have zero unstaged or staged modifications relative to HEAD for this path.
    const porcelain = runGit(realRepoRoot, ["status", "--porcelain", "--", relPath]);
    if (!porcelain.ok || porcelain.stdout.trim().length > 0) {
      return { kind: "untrusted", reason: "dirty_working_tree" };
    }
    const diffHead = runGit(realRepoRoot, ["diff", "--quiet", "HEAD", "--", relPath]);
    if (!diffHead.ok) {
      return { kind: "untrusted", reason: "dirty_working_tree" };
    }

    // Content-anchored provenance (build-arch F3): hash the exact parsed bytes (or on-disk bytes) via
    // `git hash-object --stdin` and require byte-for-byte equality with the regular blob at `HEAD:<relPath>`.
    // Defeats `--skip-worktree`, `--assume-unchanged`, clean/smudge filters, and parse-vs-inspect TOCTOU.
    const contentBuf = toContentBuffer(parsedContent, realSpec);
    if (contentBuf === null) {
      return { kind: "untrusted", reason: "unreadable_path" };
    }
    const blobType = runGit(realRepoRoot, ["cat-file", "-t", `HEAD:${relPath}`]);
    if (!blobType.ok || blobType.stdout.trim() !== "blob") {
      return { kind: "untrusted", reason: "untracked_file" };
    }
    const headBlob = runGit(realRepoRoot, ["rev-parse", "--verify", "--quiet", `HEAD:${relPath}`]);
    if (!headBlob.ok) {
      return { kind: "untrusted", reason: "untracked_file" };
    }
    const headBlobOid = headBlob.stdout.trim();
    if (!/^[0-9a-f]{40,64}$/i.test(headBlobOid)) {
      return { kind: "untrusted", reason: "untracked_file" };
    }
    const actualBlob = runGit(realRepoRoot, ["hash-object", "--stdin"], contentBuf);
    if (!actualBlob.ok) {
      return { kind: "untrusted", reason: "dirty_working_tree" };
    }
    const actualBlobOid = actualBlob.stdout.trim();
    if (!/^[0-9a-f]{40,64}$/i.test(actualBlobOid) || actualBlobOid.toLowerCase() !== headBlobOid.toLowerCase()) {
      return { kind: "untrusted", reason: "dirty_working_tree" };
    }

    return { kind: "tracked_clean", resolvedPath: realSpec, repoRoot: realRepoRoot, headCommit };
  }
}
