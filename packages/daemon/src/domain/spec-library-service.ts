import { join, relative, dirname, extname, sep } from "node:path";
import { createHash } from "node:crypto";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { checkGuardedFileWith, SPEC_FILE_KIND } from "./culture-file-guard.js";
import type { GuardedReadOps } from "./credential-file.js";
import type { SpecReviewService } from "./spec-review-service.js";

export interface SpecLibraryEntry {
  id: string;
  kind: "rig" | "agent" | "workflow";
  name: string;
  version: string;
  sourceType: "builtin" | "user_file";
  sourcePath: string;
  /** OF-32: the library path that reached `sourcePath` through a symlink, present only when the two differ.
   *  A rig launched from this entry records it, so a later fresh seat follows where the link points then. */
  linkPath?: string;
  relativePath: string;
  updatedAt: string;
  summary?: string | undefined;
  hasServices?: boolean;
  /** Workflows in Spec Library v0 — workflow-only metadata (kind === "workflow"). */
  isBuiltIn?: boolean;
  rolesCount?: number;
  stepsCount?: number;
  terminalTurnRule?: string;
  targetRig?: string | null;
  /** Slice 11 (workflow-spec-folder-discovery) — diagnostic state for
   *  workflow entries surfaced from the folder scan. "error" rows came
   *  from malformed YAML and carry the parse/validate reason in
   *  errorMessage so the Library UI can render a diagnostic row. */
  status?: "valid" | "error";
  errorMessage?: string | null;
}

export interface SpecLibraryDirent {
  name: string;
  isDirectory(): boolean;
  isFile(): boolean;
  isSymbolicLink(): boolean;
}

export interface SpecLibraryFiles {
  realpath(path: string): string;
  readdirWithTypes(path: string): SpecLibraryDirent[];
  stat(path: string): { isDirectory(): boolean; isFile(): boolean; mtimeMs: number };
  unlink(path: string): void;
  writeText(path: string, content: string): void;
}

export interface SpecLibraryOpts {
  roots: { path: string; sourceType: "builtin" | "user_file" }[];
  specReviewService: SpecReviewService;
  /** workspaces-c2w: the shared guarded file reader every spec is read through (production: adapters/node-guarded-file-reader.ts
   *  nodeGuardedReadOps). */
  guardedRead: GuardedReadOps;
  /** Filesystem port for spec directory walking and user-file rename/remove (production: adapters/node-spec-library-files.ts). */
  files: SpecLibraryFiles;
}

export type SpecLibraryMutationResult =
  | { ok: true; entry: SpecLibraryEntry }
  | { ok: false; code: "not_found" | "read_only" | "conflict" | "invalid_spec"; error: string };

function makeId(sourceType: string, relativePath: string): string {
  return createHash("sha256")
    .update(`${sourceType}:${relativePath}`)
    .digest("hex")
    .slice(0, 16);
}

function isYamlFile(filename: string): boolean {
  return filename.endsWith(".yaml") || filename.endsWith(".yml");
}

// OPR.0.3.2.22 Bug 4 — noise directories that should never enter the
// spec library walk. The set matches progress-indexer.ts:81 exactly.
// frontmatter-validator.ts:103 is a related scanner that uses a
// narrower subset (node_modules / .git / .worktrees / dist / build);
// if this list and the progress-indexer list ever diverge, reconcile
// there first. The `.worktrees` entry closes the stale-row class
// where conveyor.yaml inside a worktree was sliding into the library
// cache and producing the `rig specs show conveyor` ambiguous-match UX.
const SKIP_DIRS = new Set([
  ".worktrees",
  "node_modules",
  ".git",
  "dist",
  "build",
  ".turbo",
  ".next",
]);

function walkYamlFiles(filesPort: SpecLibraryFiles, rootPath: string): string[] {
  const files: string[] = [];
  const stack = [rootPath];
  // Symlinked folders and files are followed (a spec kept in its own repo can be linked
  // into the library); real paths already walked are skipped, so a link cycle ends.
  const visited: Set<string> = new Set();

  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined) break;
    try {
      const real = filesPort.realpath(current);
      if (visited.has(real)) continue;
      visited.add(real);
    } catch {
      continue;
    }
    let entries: SpecLibraryDirent[];
    try {
      entries = filesPort.readdirWithTypes(current);
    } catch {
      continue;
    }

    for (const entry of entries) {
      const absPath = join(current, entry.name);
      let isDirectory = entry.isDirectory();
      let isFile = entry.isFile();
      if (entry.isSymbolicLink()) {
        try {
          const target = filesPort.stat(absPath);
          isDirectory = target.isDirectory();
          isFile = target.isFile();
        } catch {
          continue; // broken link
        }
      }
      if (isDirectory) {
        if (SKIP_DIRS.has(entry.name)) continue;
        stack.push(absPath);
        continue;
      }
      if (isFile && isYamlFile(entry.name)) {
        files.push(absPath);
      }
    }
  }

  files.sort();
  return files;
}

/** The real path of a file reached through a symlink below `rootPath`; otherwise the
 *  path as walked (a root that is itself a link keeps its own spelling). */
function realPathIfLinked(filesPort: SpecLibraryFiles, rootPath: string, absPath: string): string {
  try {
    const real = filesPort.realpath(absPath);
    return real === join(filesPort.realpath(rootPath), relative(rootPath, absPath)) ? absPath : real;
  } catch {
    return absPath;
  }
}

function shouldIndexRelativePath(sourceType: "builtin" | "user_file", relPath: string): boolean {
  if (sourceType !== "builtin") {
    return true;
  }

  const normalized = relPath.replaceAll("\\", "/");
  return normalized.startsWith("rigs/") ? normalized.endsWith("/rig.yaml") : normalized.endsWith("/agent.yaml");
}

export class SpecLibraryService {
  private entries: Map<string, SpecLibraryEntry> = new Map();
  /** Workflow entries are written by the route layer via
   *  setWorkflowEntries() — kept separate from the rig+agent scan
   *  because their source-of-truth is the workflow_specs SQLite cache,
   *  not YAML files on disk. */
  private workflowEntries: Map<string, SpecLibraryEntry> = new Map();
  private readonly roots: SpecLibraryOpts["roots"];
  private readonly specReviewService: SpecReviewService;
  private readonly guardedRead: GuardedReadOps;
  private readonly files: SpecLibraryFiles;

  constructor(opts: SpecLibraryOpts) {
    this.roots = opts.roots;
    this.specReviewService = opts.specReviewService;
    this.guardedRead = opts.guardedRead;
    this.files = opts.files;
  }

  scan(): void {
    const newEntries: Map<string, SpecLibraryEntry> = new Map();

    for (const root of this.roots) {
      const files = walkYamlFiles(this.files, root.path);
      if (files.length === 0) {
        continue;
      }

      for (const absPath of files) {
        const relPath = relative(root.path, absPath);
        if (!shouldIndexRelativePath(root.sourceType, relPath)) {
          continue;
        }

        // Guarded read (OF-16): the walk's stat said "file", but the entry can change before the read, and
        // a runaway or hard-linked file is not a spec. Skip and log a refusal; a vanished file is silent.
        const checked = checkGuardedFileWith(this.guardedRead, SPEC_FILE_KIND, absPath, absPath);
        if (!checked.ok) {
          if (checked.reason !== "not_found") console.warn(`[openrig] spec library skipped ${absPath}: ${checked.message}`);
          continue;
        }
        const yaml = checked.content;

        let stat: { mtimeMs: number };
        try {
          stat = this.files.stat(absPath);
        } catch {
          continue;
        }

        // A spec reached through a link is launched from where its file really lives, so
        // its relative refs (local:, culture_file) resolve beside the real file.
        const sourcePath = realPathIfLinked(this.files, root.path, absPath);
        const entry = this.classifySpec(yaml, root.sourceType, sourcePath, relPath, stat.mtimeMs);
        if (entry) {
          if (sourcePath !== absPath) entry.linkPath = absPath;
          newEntries.set(entry.id, entry);
        }
      }
    }

    this.entries = newEntries;
  }

  list(filter?: { kind?: "rig" | "agent" | "workflow" }): SpecLibraryEntry[] {
    const entries = [
      ...Array.from(this.entries.values()),
      ...Array.from(this.workflowEntries.values()),
    ];
    if (filter?.kind) {
      return entries.filter((e) => e.kind === filter.kind);
    }
    return entries;
  }

  /** Workflows in Spec Library v0: replace the workflow-entry projection
   *  in one shot. Called by the route layer after running
   *  scanWorkflowSpecs() against the workflow_specs SQLite cache. */
  setWorkflowEntries(entries: SpecLibraryEntry[]): void {
    const next: Map<string, SpecLibraryEntry> = new Map();
    for (const entry of entries) {
      if (entry.kind !== "workflow") continue;
      next.set(entry.id, entry);
    }
    this.workflowEntries = next;
  }

  get(id: string): { entry: SpecLibraryEntry; yaml: string } | null {
    // Workflow entries: yaml is read from the source path on demand.
    const wfEntry = this.workflowEntries.get(id);
    if (wfEntry) {
      // OF-111: the guarded reader the scan uses (a FIFO, runaway or hard-linked file swapped in since the scan is refused).
      const checked = checkGuardedFileWith(this.guardedRead, SPEC_FILE_KIND, wfEntry.sourcePath, wfEntry.sourcePath);
      return { entry: wfEntry, yaml: checked.ok ? checked.content : "" };
    }
    const entry = this.entries.get(id);
    if (!entry) return null;

    // OF-111: guarded as the scan is; a refused or vanished file is "not readable", as a failed read was.
    const checked = checkGuardedFileWith(this.guardedRead, SPEC_FILE_KIND, entry.sourcePath, entry.sourcePath);
    return checked.ok ? { entry, yaml: checked.content } : null;
  }

  /** True when a library path reaches its file through a symlink, so a library edit
   *  would change a file the library does not own. */
  private isLinked(sourcePath: string): boolean {
    try {
      const root = this.roots.find((r) => sourcePath === r.path || sourcePath.startsWith(r.path + sep));
      if (!root) return true;
      const expected = join(this.files.realpath(root.path), relative(root.path, sourcePath));
      return this.files.realpath(sourcePath) !== expected;
    } catch {
      return true;
    }
  }

  remove(id: string): SpecLibraryMutationResult {
    const entry = this.entries.get(id);
    if (!entry) {
      return { ok: false, code: "not_found", error: `Spec '${id}' not found in library` };
    }
    if (entry.sourceType !== "user_file") {
      return { ok: false, code: "read_only", error: `Spec '${entry.name}' is built in and cannot be removed.` };
    }
    if (this.isLinked(entry.sourcePath)) {
      return { ok: false, code: "read_only", error: `Spec '${entry.name}' is linked into the library from ${entry.sourcePath}; change it there.` };
    }

    this.files.unlink(entry.sourcePath);
    this.scan();
    return { ok: true, entry };
  }

  rename(id: string, newName: string): SpecLibraryMutationResult {
    const entry = this.entries.get(id);
    if (!entry) {
      return { ok: false, code: "not_found", error: `Spec '${id}' not found in library` };
    }
    if (entry.sourceType !== "user_file") {
      return { ok: false, code: "read_only", error: `Spec '${entry.name}' is built in and cannot be renamed.` };
    }
    if (this.isLinked(entry.sourcePath)) {
      return { ok: false, code: "read_only", error: `Spec '${entry.name}' is linked into the library from ${entry.sourcePath}; change it there.` };
    }

    const trimmedName = newName.trim();
    if (!trimmedName) {
      return { ok: false, code: "invalid_spec", error: "name is required" };
    }
    if (Array.from(this.entries.values()).some((candidate) => candidate.id !== id && candidate.name === trimmedName)) {
      return { ok: false, code: "conflict", error: `Spec name '${trimmedName}' already exists in the library.` };
    }

    // OF-111: nothing is written over a file the guarded reader refuses (rename rewrites it in place).
    const checked = checkGuardedFileWith(this.guardedRead, SPEC_FILE_KIND, entry.sourcePath, entry.sourcePath);
    if (!checked.ok) {
      return { ok: false, code: "invalid_spec", error: `Spec '${entry.name}' could not be read for rename: ${checked.message}` };
    }
    const raw = parseYaml(checked.content) as Record<string, unknown> | null;
    if (!raw || typeof raw !== "object") {
      return { ok: false, code: "invalid_spec", error: `Spec '${entry.name}' could not be parsed for rename.` };
    }
    raw["name"] = trimmedName;

    const extension = extname(entry.sourcePath) || ".yaml";
    const fileSafeName = trimmedName.replace(/[^A-Za-z0-9._-]+/g, "-");
    const nextPath = join(dirname(entry.sourcePath), `${fileSafeName}${extension}`);
    if (nextPath !== entry.sourcePath) {
      try {
        this.files.stat(nextPath);
        return { ok: false, code: "conflict", error: `A spec file already exists at ${nextPath}.` };
      } catch {
        // target path is free
      }
    }

    const nextYaml = stringifyYaml(raw);
    if (nextPath === entry.sourcePath) {
      this.files.writeText(entry.sourcePath, nextYaml);
    } else {
      this.files.writeText(nextPath, nextYaml);
      this.files.unlink(entry.sourcePath);
    }

    this.scan();
    const renamed = Array.from(this.entries.values()).find((candidate) => candidate.sourcePath === nextPath);
    return renamed
      ? { ok: true, entry: renamed }
      : { ok: false, code: "invalid_spec", error: `Renamed spec '${trimmedName}' could not be reloaded.` };
  }

  private classifySpec(
    yaml: string,
    sourceType: "builtin" | "user_file",
    absPath: string,
    relPath: string,
    mtimeMs: number,
  ): SpecLibraryEntry | null {
    // Try rig first
    try {
      const review = this.specReviewService.reviewRigSpec(yaml, "library_item");
      let hasServices = false;
      try {
        const raw = parseYaml(yaml) as Record<string, unknown>;
        hasServices = !!(raw["services"] && typeof raw["services"] === "object");
      } catch { /* safe default */ }
      return {
        id: makeId(sourceType, relPath),
        kind: "rig",
        name: review.name,
        version: review.version,
        sourceType,
        sourcePath: absPath,
        relativePath: relPath,
        updatedAt: new Date(mtimeMs).toISOString(),
        summary: review.summary,
        ...(hasServices ? { hasServices } : {}),
      };
    } catch {
      // Not a valid rig spec
    }

    // Try agent
    try {
      const review = this.specReviewService.reviewAgentSpec(yaml, "library_item");
      return {
        id: makeId(sourceType, relPath),
        kind: "agent",
        name: review.name,
        version: review.version,
        sourceType,
        sourcePath: absPath,
        relativePath: relPath,
        updatedAt: new Date(mtimeMs).toISOString(),
        summary: review.description,
      };
    } catch {
      // Not a valid agent spec either — skip
    }

    return null;
  }
}
