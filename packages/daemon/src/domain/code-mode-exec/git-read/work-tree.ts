// workspaces-q0ygw.9b: the work tree compared with the index and with a tree, as git's status and diff compare it, and the
// untracked files git lists. The WorkTree aggregate owns the 9b invariants by name:
// - C2: a secret path is invisible: no change, untracked name or content of one leaves this module, and none is ever read;
// - D1: only `.gitignore` files in the work tree and `.git/info/exclude` are read (never core.excludesFile, outside the root);
// - D2: any possible end-of-line or content conversion is refused (git_repo_unsupported), never imitated;
// - D3: a gitlink (submodule) in the index is refused;
// - D4: no rename detection;
// - D5: core.ignoreCase is honoured, core.symlinks=false is refused, and core.precomposeUnicode is refused on a non-NFC name.
// Pure: every byte arrives through the WorkTreeFiles and RepositoryFiles ports. A byte held in memory is charged to the call's byte
// budget; a work-tree file that is only hashed is read in pieces, whatever its size, inside the call's time budget (workspaces-yqlx2).
import { createHash } from "node:crypto";
import { isSecretPath } from "../policy.js";
import { GitReadError, ObjectId, isTreeMode, type ObjectFormat } from "./git-objects.js";
import type { IndexEntry, IndexStage } from "./git-index.js";
import { isIgnored, parseIgnore, type IgnoreRules } from "./gitignore.js";
import type { Repository } from "./repository.js";
import type { FileTime } from "./repository-files.js";
import type { ChangeStatus, TreeChange } from "./tree-diff.js";
import type { WorkTreeEntry, WorkTreeFiles, WorkTreeStat } from "./work-tree-files.js";

const MAX_DIR_ENTRIES = 100_000;
const MAX_PATHS = 200_000;
const MAX_IGNORE_BYTES = 1024 * 1024;
const MAX_ATTRIBUTES_BYTES = 1024 * 1024;
/** D2: the attributes that can convert content between the work tree and the index when set. */
const CONVERSION_ATTRIBUTES: ReadonlySet<string> = new Set(["text", "eol", "crlf", "filter", "ident", "working-tree-encoding"]);

/** The unmerged stages of one path, as git's short status codes them. */
export type UnmergedCode = "DD" | "AU" | "UD" | "UA" | "DU" | "AA" | "UU";

export interface TreeSide {
  readonly mode: string;
  readonly id: ObjectId;
}

function compareBytes(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

function modeKind(mode: string): "file" | "link" | "gitlink" {
  if (mode === "120000") return "link";
  if (mode === "160000") return "gitlink";
  return "file";
}

function changeStatus(oldMode: string, newMode: string): ChangeStatus {
  return modeKind(oldMode) === modeKind(newMode) ? "M" : "T";
}

/** git's blob id of some bytes: the hash of `blob <size>\0<bytes>`. */
export function hashBlob(bytes: Buffer, format: ObjectFormat): ObjectId {
  const digest = createHash(format).update(`blob ${String(bytes.length)}\0`).update(bytes).digest();
  return ObjectId.fromBytes(digest, format);
}

/** D2: the first conversion attribute a gitattributes text sets, or null. A `-` (unset) or `!` (unspecified) prefix sets nothing. */
export function conversionAttribute(text: string): string | null {
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    for (const token of line.split(/\s+/).slice(1)) {
      if (token.startsWith("-") || token.startsWith("!")) continue;
      const name = token.split("=")[0] ?? "";
      if (CONVERSION_ATTRIBUTES.has(name)) return name;
    }
  }
  return null;
}

function unmergedCode(stages: ReadonlySet<IndexStage>): UnmergedCode {
  const has = (stage: IndexStage): boolean => stages.has(stage);
  if (has(1) && has(2) && has(3)) return "UU";
  if (has(2) && has(3)) return "AA";
  if (has(1) && has(2)) return "UD";
  if (has(1) && has(3)) return "DU";
  if (has(2)) return "AU";
  if (has(3)) return "UA";
  return "DD";
}

function parentDirs(path: string): string[] {
  const dirs: string[] = [];
  for (let slash = path.indexOf("/"); slash !== -1; slash = path.indexOf("/", slash + 1)) dirs.push(path.slice(0, slash));
  return dirs;
}

function joinPath(dir: string, name: string): string {
  return dir === "" ? name : `${dir}/${name}`;
}

export class WorkTree {
  private readonly repo: Repository;
  private readonly files: WorkTreeFiles;
  /** Every index entry, secret paths included: they decide what is tracked, never what is shown. */
  private readonly entries: readonly IndexEntry[];
  private readonly indexTime: FileTime | null;
  /** What the reader hashed in the work tree, by id, for the patch renderer: a link's text, or a file's path. Never a secret path's. */
  private readonly hashed: Map<string, { readonly link: Buffer } | { readonly file: string }> = new Map();
  private paths = 0;

  private constructor(repo: Repository, files: WorkTreeFiles, entries: readonly IndexEntry[], indexTime: FileTime | null) {
    this.repo = repo;
    this.files = files;
    this.entries = entries;
    this.indexTime = indexTime;
  }

  /** The work tree of `repo`, after the D2, D3 and D5 refusals. */
  static open(repo: Repository, files: WorkTreeFiles): WorkTree {
    const config = repo.config.workTree;
    if (!config.symlinks) throw new GitReadError("git_repo_unsupported", "core.symlinks is false; the reader compares links as links only");
    if (config.conversionKeys.length > 0) {
      throw new GitReadError("git_repo_unsupported", `${config.conversionKeys.join(" and ")} may convert line endings; the work tree is not compared (D2)`);
    }
    const index = repo.index();
    const entries = index?.entries ?? [];
    const gitlink = entries.find((entry) => entry.mode === "160000");
    if (gitlink) throw new GitReadError("git_repo_unsupported", `the index holds a submodule (${isSecretPath(gitlink.path) ? "a hidden path" : gitlink.path}); the work tree is not compared (D3)`);
    const tree = new WorkTree(repo, files, entries, repo.files.gitFileMtime("index"));
    tree.refuseConversionAttributes();
    return tree;
  }

  /** Visible stage-0 and unmerged entries (C2). */
  visibleEntries(): IndexEntry[] {
    return this.entries.filter((entry) => !isSecretPath(entry.path));
  }

  /** Paths with unmerged stages, with git's short-status code, sorted. Secret paths are invisible (C2). */
  unmerged(): { readonly path: string; readonly code: UnmergedCode }[] {
    const stages: Map<string, Set<IndexStage>> = new Map();
    for (const entry of this.visibleEntries()) {
      if (entry.stage === 0) continue;
      const set = stages.get(entry.path) ?? new Set();
      set.add(entry.stage);
      stages.set(entry.path, set);
    }
    return [...stages].map(([path, set]) => ({ path, code: unmergedCode(set) })).sort((a, b) => compareBytes(a.path, b.path));
  }

  /** The bytes of a blob hashed from the work tree, for the patch renderer; null for an id the store holds. */
  content(id: ObjectId): Buffer | null {
    const found = this.hashed.get(id.hex);
    if (found === undefined) return null;
    if ("link" in found) return found.link;
    const bytes = this.files.readFile(found.file, this.repo.maxObjectBytes);
    if (bytes === null || !hashBlob(bytes, this.repo.format).equals(id)) {
      throw new GitReadError("git_read_failed", `work-tree file ${found.file} changed during the read`);
    }
    this.repo.objects.charge(bytes.length);
    return bytes;
  }

  /** The blob id of a work-tree file of any size, or null when it is absent. Only the time budget bounds it: no content is kept. */
  private hashFile(path: string): ObjectId | null {
    const digest = createHash(this.repo.format);
    const read = this.files.readFileInPieces(path, {
      begin: (size) => { digest.update(`blob ${String(size)}\0`); },
      piece: (bytes) => {
        this.repo.objects.charge(0);
        digest.update(bytes);
      },
    });
    return read ? ObjectId.fromBytes(digest.digest(), this.repo.format) : null;
  }

  /** The index side (stage 0, visible, not intent-to-add) of every path, as a flat map. */
  private indexSides(): Map<string, TreeSide> {
    const sides: Map<string, TreeSide> = new Map();
    for (const entry of this.visibleEntries()) if (entry.stage === 0 && !entry.intentToAdd) sides.set(entry.path, { mode: entry.mode, id: entry.id });
    return sides;
  }

  /** Every blob path under `tree` (null: the empty tree), flattened. Secret paths are left out (C2). */
  treeSides(tree: ObjectId | null): Map<string, TreeSide> {
    const sides: Map<string, TreeSide> = new Map();
    const walk = (id: ObjectId, prefix: string): void => {
      for (const entry of this.repo.tree(id)) {
        const path = `${prefix}${entry.name}`;
        if (isTreeMode(entry.mode)) walk(entry.id, `${path}/`);
        else {
          this.count();
          if (!isSecretPath(path)) sides.set(path, { mode: entry.mode, id: entry.id });
        }
      }
    };
    if (tree !== null) walk(tree, "");
    return sides;
  }

  /** `git diff --cached <tree>` and status's first column: the tree compared with the index. Intent-to-add entries are not staged. */
  staged(tree: ObjectId | null): TreeChange[] {
    const unmerged = new Set(this.unmerged().map((u) => u.path));
    const from = this.treeSides(tree);
    for (const path of unmerged) from.delete(path);
    return diffSides(from, this.indexSides());
  }

  /** `git diff` and status's second column: the index compared with the work tree. An intent-to-add entry is an addition. */
  unstaged(): TreeChange[] {
    const out: TreeChange[] = [];
    for (const entry of this.visibleEntries()) {
      if (entry.stage !== 0) continue;
      const side = this.workTreeSide(entry);
      if (entry.intentToAdd) {
        if (side !== null) out.push({ path: entry.path, status: "A", oldMode: null, newMode: side.mode, oldId: null, newId: side.id });
        continue;
      }
      if (side === null) out.push({ path: entry.path, status: "D", oldMode: entry.mode, newMode: null, oldId: entry.id, newId: null });
      else if (side.mode !== entry.mode || !side.id.equals(entry.id)) {
        out.push({ path: entry.path, status: changeStatus(entry.mode, side.mode), oldMode: entry.mode, newMode: side.mode, oldId: entry.id, newId: side.id });
      }
    }
    return out;
  }

  /** `git diff <tree>`: the tree compared with the work tree, for every path the index tracks (git's diff-index without --cached). */
  againstTree(tree: ObjectId | null): TreeChange[] {
    const unmerged = new Set(this.unmerged().map((u) => u.path));
    const from = this.treeSides(tree);
    for (const path of unmerged) from.delete(path);
    const to: Map<string, TreeSide> = new Map();
    for (const entry of this.visibleEntries()) {
      if (entry.stage !== 0) continue;
      const side = this.workTreeSide(entry);
      if (side !== null) to.set(entry.path, side);
    }
    return diffSides(from, to);
  }

  /** The work-tree side of an index entry: null when it is absent (or a directory now). Hashes only when the stat cache cannot answer. */
  private workTreeSide(entry: IndexEntry): TreeSide | null {
    if (entry.skipWorktree || entry.assumeValid) return { mode: entry.mode, id: entry.id };
    const stat = this.files.stat(entry.path);
    this.count();
    if (stat === null || stat.kind === "dir") return null;
    if (stat.kind === "other") throw new GitReadError("git_repo_unsupported", `${entry.path} is a special file; the reader compares files and links only`);
    const mode = this.workTreeMode(entry, stat);
    if (!entry.intentToAdd && mode === entry.mode && this.statClean(entry, stat)) return { mode, id: entry.id };
    if (stat.kind === "file") {
      const id = this.hashFile(entry.path);
      if (id === null) return null;
      this.hashed.set(id.hex, { file: entry.path });
      return { mode, id };
    }
    const link = this.files.readLink(entry.path);
    if (link === null) return null;
    this.repo.objects.charge(link.length);
    const id = hashBlob(link, this.repo.format);
    this.hashed.set(id.hex, { link });
    return { mode, id };
  }

  private workTreeMode(entry: IndexEntry, stat: WorkTreeStat): string {
    if (stat.kind === "symlink") return "120000";
    if (!this.repo.config.workTree.fileMode && (entry.mode === "100644" || entry.mode === "100755")) return entry.mode;
    return stat.executable ? "100755" : "100644";
  }

  /**
   * git's stat cache: the entry is unchanged when every recorded stat field matches and the entry is not racy (modified in the
   * same instant the index was written, or later). Comparing more fields than a given git build does only causes more hashing.
   */
  private statClean(entry: IndexEntry, stat: WorkTreeStat): boolean {
    const same =
      entry.size === stat.size &&
      entry.mtimeSec === stat.mtimeSec &&
      entry.mtimeNsec === stat.mtimeNsec &&
      entry.ctimeSec === stat.ctimeSec &&
      entry.ctimeNsec === stat.ctimeNsec &&
      entry.ino === stat.ino &&
      entry.dev === stat.dev &&
      entry.uid === stat.uid &&
      entry.gid === stat.gid;
    if (!same) return false;
    const index = this.indexTime;
    if (index === null) return false;
    const racy = index.sec < entry.mtimeSec || (index.sec === entry.mtimeSec && index.nsec <= entry.mtimeNsec);
    return !racy;
  }

  /**
   * Untracked paths, sorted. `collapse` is status's -unormal: an untracked directory is one `dir/` line, shown only when it
   * holds something untracked and not ignored. `files` is ls-files -o --exclude-standard: every such file, one per line. A
   * nested repository is `dir/` in both. Ignored paths, `.git` and secret paths (C2) are never listed.
   */
  untracked(mode: "collapse" | "files"): string[] {
    const ignoreCase = this.repo.config.workTree.ignoreCase;
    const fold = (text: string): string => (ignoreCase ? text.toLowerCase() : text);
    const trackedFiles: Set<string> = new Set();
    const trackedDirs: Set<string> = new Set();
    // git drops an untracked "dir/" whose name is itself an index path, byte for byte (index_name_is_other).
    const indexPaths: Set<string> = new Set();
    for (const entry of this.entries) {
      indexPaths.add(entry.path);
      trackedFiles.add(fold(entry.path));
      for (const dir of parentDirs(entry.path)) trackedDirs.add(fold(dir));
    }
    const out: string[] = [];
    const base: IgnoreRules[] = [];
    const exclude = this.repo.files.readGitFile("info/exclude", MAX_IGNORE_BYTES);
    if (exclude !== null) {
      this.repo.objects.charge(exclude.length);
      base.push(parseIgnore(fold(exclude.toString("utf8")), ""));
    }
    const ignored = (stack: readonly IgnoreRules[], path: string, isDir: boolean): boolean => isIgnored(stack, fold(path), isDir);
    const visit = (dir: string, stack: readonly IgnoreRules[], tracked: boolean): boolean => {
      const listing = this.list(dir);
      if (listing === null) return false;
      const rules = this.ignoreRulesIn(dir, listing, fold);
      const here = rules === null ? stack : [...stack, rules];
      let any = false;
      for (const entry of listing) {
        if (entry.name.toLowerCase() === ".git") continue;
        const path = joinPath(dir, entry.name);
        if (isSecretPath(path)) continue;
        if (this.repo.config.workTree.precomposeUnicode && entry.name !== entry.name.normalize("NFC")) {
          throw new GitReadError("git_repo_unsupported", "core.precomposeUnicode is set and a work-tree name is not precomposed (D5)");
        }
        this.count();
        const kind = entry.kind === "other" ? (this.files.stat(path)?.kind ?? "other") : entry.kind;
        if (kind === "other") continue;
        if (kind === "dir") {
          if (tracked && trackedDirs.has(fold(path))) {
            visit(path, here, true);
            continue;
          }
          // A tracked file replaced by a directory falls through: its contents are untracked, as git lists them.
          if (ignored(here, path, true)) continue;
          const nested = this.list(path)?.some((child) => child.name === ".git" && child.kind !== "other") ?? false;
          if (nested) {
            if (indexPaths.has(path)) continue;
            any = true;
            out.push(`${path}/`);
            continue;
          }
          if (mode === "collapse") {
            if (this.holdsUntracked(path, here, fold) && !indexPaths.has(path)) {
              any = true;
              out.push(`${path}/`);
            }
          } else if (visit(path, here, false)) any = true;
          continue;
        }
        if (tracked && trackedFiles.has(fold(path))) continue;
        if (ignored(here, path, false)) continue;
        any = true;
        out.push(path);
      }
      return any;
    };
    visit("", base, true);
    return out.sort(compareBytes);
  }

  /** Whether an untracked directory holds anything untracked that is not ignored (git hides empty and all-ignored directories). */
  private holdsUntracked(dir: string, stack: readonly IgnoreRules[], fold: (text: string) => string): boolean {
    const listing = this.list(dir);
    if (listing === null) return false;
    const rules = this.ignoreRulesIn(dir, listing, fold);
    const here = rules === null ? stack : [...stack, rules];
    for (const entry of listing) {
      if (entry.name.toLowerCase() === ".git") return true;
      const path = joinPath(dir, entry.name);
      if (isSecretPath(path)) continue;
      this.count();
      const kind = entry.kind === "other" ? (this.files.stat(path)?.kind ?? "other") : entry.kind;
      if (kind === "other") continue;
      if (isIgnored(here, fold(path), kind === "dir")) continue;
      if (kind !== "dir" || this.holdsUntracked(path, here, fold)) return true;
    }
    return false;
  }

  private list(dir: string): readonly WorkTreeEntry[] | null {
    this.repo.objects.charge(0);
    return this.files.listDir(dir, MAX_DIR_ENTRIES);
  }

  /** The `.gitignore` of a directory, when it is a regular file (git does not follow a symlinked .gitignore). */
  private ignoreRulesIn(dir: string, listing: readonly WorkTreeEntry[], fold: (text: string) => string): IgnoreRules | null {
    const entry = listing.find((e) => e.name === ".gitignore");
    if (entry?.kind !== "file") return null;
    const bytes = this.files.readFile(joinPath(dir, ".gitignore"), MAX_IGNORE_BYTES);
    if (bytes === null) return null;
    this.repo.objects.charge(bytes.length);
    return parseIgnore(fold(bytes.toString("utf8")), fold(dir));
  }

  /**
   * D2: refuse when any gitattributes file git would consult for a visible tracked path sets a conversion attribute:
   * `.git/info/attributes`, and `.gitattributes` in the work tree and in the index, in the root and in every directory that holds a
   * visible tracked path. A secret directory is never visited (C2): every path under it is secret, so its attributes reach only
   * paths this module never shows, and reading or naming them would breach C2 (workspaces-43k2.72).
   */
  private refuseConversionAttributes(): void {
    const sources: { readonly name: string; readonly text: string }[] = [];
    const info = this.repo.files.readGitFile("info/attributes", MAX_ATTRIBUTES_BYTES);
    if (info !== null) sources.push({ name: ".git/info/attributes", text: info.toString("utf8") });
    const dirs: Set<string> = new Set([""]);
    const visible = this.visibleEntries();
    for (const entry of visible) for (const dir of parentDirs(entry.path)) dirs.add(dir);
    for (const dir of dirs) {
      const path = joinPath(dir, ".gitattributes");
      const stat = this.files.stat(path);
      if (stat === null) continue;
      if (stat.kind === "symlink") throw new GitReadError("git_repo_unsupported", `${path} is a symbolic link; the reader does not read attributes through it (D2)`);
      if (stat.kind !== "file") continue;
      const bytes = this.files.readFile(path, MAX_ATTRIBUTES_BYTES);
      if (bytes !== null) sources.push({ name: path, text: bytes.toString("utf8") });
    }
    for (const entry of visible) {
      if (entry.path !== ".gitattributes" && !entry.path.endsWith("/.gitattributes")) continue;
      const object = this.repo.read(entry.id);
      sources.push({ name: `${entry.path} (index)`, text: object.body.toString("utf8") });
    }
    for (const source of sources) {
      this.repo.objects.charge(source.text.length);
      const attribute = conversionAttribute(source.text);
      if (attribute !== null) throw new GitReadError("git_repo_unsupported", `${source.name} sets ${attribute}, which may convert content; the work tree is not compared (D2)`);
    }
  }

  private count(): void {
    this.paths++;
    if (this.paths > MAX_PATHS) throw new GitReadError("git_budget_exceeded", `the work tree has more than ${String(MAX_PATHS)} paths to compare`);
  }
}

/** The changes from one flat path map to another, sorted by path (git's order for a whole-path list). No renames (D4). */
export function diffSides(from: ReadonlyMap<string, TreeSide>, to: ReadonlyMap<string, TreeSide>): TreeChange[] {
  const out: TreeChange[] = [];
  for (const [path, old] of from) {
    const next = to.get(path);
    if (next === undefined) out.push({ path, status: "D", oldMode: old.mode, newMode: null, oldId: old.id, newId: null });
    else if (next.mode !== old.mode || !next.id.equals(old.id)) {
      out.push({ path, status: changeStatus(old.mode, next.mode), oldMode: old.mode, newMode: next.mode, oldId: old.id, newId: next.id });
    }
  }
  for (const [path, next] of to) {
    if (!from.has(path)) out.push({ path, status: "A", oldMode: null, newMode: next.mode, oldId: null, newId: next.id });
  }
  return out.sort((a, b) => compareBytes(a.path, b.path));
}
