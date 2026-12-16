// workspaces-q0ygw.9a: the closed Phase 2 verb set (9a: the object verbs). Every verb and flag outside the set is refused with
// git_verb_refused, by name; nothing is passed through to anything that could interpret it.
import { GitReadError, parseTag, type ObjectId } from "./git-objects.js";
import { formatMediumCommit, formatTagHeader, subject } from "./format.js";
import { abbreviate, defaultAbbrevLength, isAncestor, mergeBases, walk } from "./history.js";
import type { Repository } from "./repository.js";
import { dwimRef } from "./refs.js";
import { resolveRev, resolveRevPath } from "./revs.js";
import { quotePath, renderNumstat, renderPatch, renderStat, type PatchContext } from "./patch.js";
import { diffTrees, type TreeChange } from "./tree-diff.js";
import { childPath, withoutSecretPaths } from "./visible-paths.js";
import type { WorkTreeFiles } from "./work-tree-files.js";
import { WorkTree } from "./work-tree.js";

export interface GitReadResult {
  readonly stdout: string;
  readonly exitCode: number;
}

export interface GitReadContext {
  readonly repo: Repository;
  /** The work tree as the caller names it (printed by rev-parse --show-toplevel). */
  readonly workTree: string;
  /** 9b: the work tree's files, or null where there is none to compare (the work-tree verbs then refuse). */
  readonly workTreeFiles: WorkTreeFiles | null;
}

const MAX_ARGS = 64;
const MAX_LOG = 10_000;

function refuse(message: string): never {
  throw new GitReadError("git_verb_refused", message);
}

/** Reads argv for one verb; every flag must be claimed, and anything left over is refused by name. */
class Args {
  private readonly rest: string[];
  readonly verb: string;

  constructor(argv: readonly string[]) {
    if (argv.length === 0) refuse("no git verb given");
    if (argv.length > MAX_ARGS) refuse(`more than ${String(MAX_ARGS)} arguments`);
    for (const arg of argv) if (typeof arg !== "string" || arg.includes("\0")) refuse("arguments must be strings without NUL");
    this.verb = argv[0] ?? "";
    this.rest = argv.slice(1);
    if (this.rest.includes("--")) refuse(`${this.verb}: pathspecs ("--") are not read`);
  }

  flag(...names: string[]): boolean {
    let found = false;
    for (let i = this.rest.length - 1; i >= 0; i--) {
      if (names.includes(this.rest[i] ?? "")) {
        this.rest.splice(i, 1);
        found = true;
      }
    }
    return found;
  }

  /** `--name=value` or `--name value`; the last one wins, as in git. */
  value(name: string): string | null {
    let found: string | null = null;
    for (let i = 0; i < this.rest.length; ) {
      const arg = this.rest[i] ?? "";
      if (arg.startsWith(`${name}=`)) {
        found = arg.slice(name.length + 1);
        this.rest.splice(i, 1);
      } else if (arg === name) {
        const next = this.rest[i + 1];
        if (next === undefined) refuse(`${this.verb}: ${name} needs a value`);
        found = next;
        this.rest.splice(i, 2);
      } else i++;
    }
    return found;
  }

  /** Remove and return every argument matching `pattern` (for forms such as -5 and -n5). */
  matching(pattern: RegExp): string[] {
    const taken = this.rest.filter((arg) => pattern.test(arg));
    for (const arg of taken) this.rest.splice(this.rest.indexOf(arg), 1);
    return taken;
  }

  /** The remaining positional arguments; any remaining option is refused. */
  positionals(): string[] {
    const option = this.rest.find((arg) => arg.startsWith("-"));
    if (option !== undefined) refuse(`${this.verb}: option ${option} is not in the read-only set`);
    return [...this.rest];
  }
}

function abbrevLength(repo: Repository): number {
  return repo.config.abbrev ?? defaultAbbrevLength(repo.objects.packedObjectCount());
}

function short(repo: Repository, id: ObjectId): string {
  return abbreviate(repo, id, abbrevLength(repo));
}

// ---------------------------------------------------------------------------
// rev-parse
// ---------------------------------------------------------------------------

function abbrevRef(repo: Repository, rev: string): string {
  const full = symbolicFullName(repo, rev);
  if (full === null) return rev;
  if (full === "HEAD") return "HEAD";
  for (const prefix of ["refs/heads/", "refs/tags/", "refs/remotes/"]) if (full.startsWith(prefix)) return full.slice(prefix.length);
  return full.startsWith("refs/") ? full.slice(5) : full;
}

/** The full ref name a revision names, following symbolic refs as git's dwim_ref does; null for anything that is not a ref. */
function symbolicFullName(repo: Repository, rev: string): string | null {
  if (/[~^:]/.test(rev)) return null;
  const ref = dwimRef(repo.refs, rev === "@" ? "HEAD" : rev);
  if (ref === null) return null;
  return repo.refs.symbolicTarget(ref) ?? ref;
}

function revParse(ctx: GitReadContext, args: Args): GitReadResult {
  const { repo } = ctx;
  if (args.flag("--show-toplevel")) return { stdout: `${ctx.workTree}\n`, exitCode: 0 };
  if (args.flag("--is-inside-work-tree")) return { stdout: "true\n", exitCode: 0 };
  if (args.flag("--show-prefix")) return { stdout: "\n", exitCode: 0 };
  const verify = args.flag("--verify");
  const quiet = args.flag("-q", "--quiet");
  if (quiet && !verify) refuse("rev-parse: -q needs --verify");
  const abbrev = args.flag("--abbrev-ref");
  const symbolic = args.flag("--symbolic-full-name");
  let shortLength: number | null = null;
  if (args.flag("--short")) shortLength = abbrevLength(repo);
  const shortValue = args.value("--short");
  if (shortValue !== null) {
    if (!/^\d+$/.test(shortValue)) refuse("rev-parse: --short takes a number");
    shortLength = Math.max(4, Number(shortValue));
  }
  const revs = args.positionals();
  if (revs.length === 0) refuse("rev-parse: name a revision");
  if (verify && revs.length !== 1) refuse("rev-parse: --verify takes exactly one revision");
  for (const rev of revs) if (rev.includes("..")) refuse("rev-parse: ranges are not read");
  const lines: string[] = [];
  for (const rev of revs) {
    if (abbrev) lines.push(abbrevRef(repo, rev));
    else if (symbolic) {
      const name = symbolicFullName(repo, rev);
      if (name !== null) lines.push(name);
    } else {
      let id: ObjectId;
      try {
        id = rev.includes(":") ? resolveRevPath(repo, rev).id : resolveRev(repo, rev);
      } catch (error) {
        if (quiet && error instanceof GitReadError && error.code === "git_rev_invalid") return { stdout: "", exitCode: 1 };
        throw error;
      }
      if (verify && !repo.objects.has(id)) throw new GitReadError("git_rev_invalid", `${rev} names no object`);
      lines.push(shortLength === null ? id.hex : abbreviate(repo, id, shortLength));
    }
  }
  return { stdout: lines.map((line) => `${line}\n`).join(""), exitCode: 0 };
}

// ---------------------------------------------------------------------------
// merge-base
// ---------------------------------------------------------------------------

function mergeBase(ctx: GitReadContext, args: Args): GitReadResult {
  const { repo } = ctx;
  const isAncestorMode = args.flag("--is-ancestor");
  const all = args.flag("--all", "-a");
  const revs = args.positionals();
  if (revs.length !== 2) refuse("merge-base: name exactly two revisions");
  const [a, b] = revs.map((rev) => repo.peelToCommit(resolveRev(repo, rev)));
  if (!a || !b) refuse("merge-base: name exactly two revisions");
  if (isAncestorMode) {
    if (all) refuse("merge-base: --is-ancestor takes no --all");
    return { stdout: "", exitCode: isAncestor(repo, a, b) ? 0 : 1 };
  }
  const bases = mergeBases(repo, a, b);
  if (bases.length === 0) return { stdout: "", exitCode: 1 };
  return { stdout: (all ? bases : bases.slice(0, 1)).map((id) => `${id.hex}\n`).join(""), exitCode: 0 };
}

// ---------------------------------------------------------------------------
// branch
// ---------------------------------------------------------------------------

function branch(ctx: GitReadContext, args: Args): GitReadResult {
  const { repo } = ctx;
  const head = repo.refs.head();
  if (args.flag("--show-current")) {
    args.positionals();
    return { stdout: head.kind === "symbolic" && head.target.startsWith("refs/heads/") ? `${head.target.slice(11)}\n` : "", exitCode: 0 };
  }
  args.flag("--list", "-l");
  const all = args.flag("-a", "--all");
  const remotes = args.flag("-r", "--remotes");
  const verbose = args.flag("-v", "--verbose");
  const contains = args.value("--contains");
  const merged = args.value("--merged");
  const patterns = args.positionals();
  if (patterns.length > 0) refuse("branch: patterns are not read; list all and filter in code");
  if (head.kind === "detached") {
    refuse("branch: listing with a detached HEAD is not read (git words that line from the reflog); use rev-parse HEAD");
  }
  const containsId = contains === null ? null : repo.peelToCommit(resolveRev(repo, contains));
  const mergedId = merged === null ? null : repo.peelToCommit(resolveRev(repo, merged));
  interface Row {
    readonly display: string;
    readonly current: boolean;
    readonly id: ObjectId | null;
    readonly symref: string | null;
  }
  const rows: Row[] = [];
  const keep = (id: ObjectId): boolean => {
    const commit = repo.peelToCommit(id);
    if (containsId && !isAncestor(repo, containsId, commit)) return false;
    if (mergedId && !isAncestor(repo, commit, mergedId)) return false;
    return true;
  };
  if (!remotes) {
    for (const ref of repo.refs.list("refs/heads/")) {
      if (keep(ref.id)) rows.push({ display: ref.name.slice(11), current: head.target === ref.name, id: ref.id, symref: null });
    }
  }
  if (remotes || all) {
    for (const ref of repo.refs.list("refs/remotes/")) {
      const shown = all ? `remotes/${ref.name.slice(13)}` : ref.name.slice(13);
      const target = repo.refs.symbolicTarget(ref.name);
      if (!keep(ref.id)) continue;
      rows.push({ display: shown, current: false, id: ref.id, symref: target === null ? null : target.replace(/^refs\/remotes\//, "") });
    }
  }
  const width = Math.max(0, ...rows.filter((row) => row.symref === null).map((row) => row.display.length));
  const lines = rows.map((row) => {
    const mark = row.current ? "* " : "  ";
    if (row.symref !== null) return `${mark}${row.display} -> ${row.symref}`;
    if (!verbose || !row.id) return `${mark}${row.display}`;
    const commitId = repo.peelToCommit(row.id);
    return `${mark}${row.display.padEnd(width)} ${short(repo, commitId)} ${subject(repo.commit(commitId).message)}`;
  });
  return { stdout: lines.map((line) => `${line}\n`).join(""), exitCode: 0 };
}

// ---------------------------------------------------------------------------
// log and show
// ---------------------------------------------------------------------------

type DiffOutput = "none" | "name-only" | "name-status" | "patch" | "numstat" | "stat";

function changesOf(repo: Repository, id: ObjectId): TreeChange[] | null {
  const commit = repo.commit(id);
  if (commit.parents.length > 1) return null; // merges: git log shows no diff; show refuses (combined diffs are not read)
  const parent = commit.parents[0];
  // C2: the one filter every log/show output form renders from.
  return withoutSecretPaths(diffTrees(repo, parent ? repo.commit(parent).tree : null, commit.tree));
}

function patchContext(repo: Repository, extra: Partial<Pick<PatchContext, "content" | "contextLines">> = {}): PatchContext {
  return { repo, abbreviate: (id) => short(repo, id), abbrevLength: abbrevLength(repo), ...extra };
}

function renderChanges(repo: Repository, changes: readonly TreeChange[], output: DiffOutput, extra: Partial<Pick<PatchContext, "content" | "contextLines">> = {}): string {
  switch (output) {
    case "name-only":
      return changes.map((change) => `${quotePath(change.path)}\n`).join("");
    case "name-status":
      return changes.map((change) => `${change.status}\t${quotePath(change.path)}\n`).join("");
    case "patch":
      return renderPatch(patchContext(repo, extra), changes);
    case "numstat":
      return renderNumstat(patchContext(repo, extra), changes);
    case "stat":
      return renderStat(patchContext(repo, extra), changes);
    case "none":
      return "";
  }
}

/** The one diff output a call asks for; git can combine them, the reader reads one at a time. */
function diffOutputFlags(args: Args, verb: string): DiffOutput | null {
  const asked: DiffOutput[] = [];
  if (args.flag("-p", "--patch", "-u")) asked.push("patch");
  if (args.flag("--stat")) asked.push("stat");
  if (args.flag("--numstat")) asked.push("numstat");
  if (args.flag("--name-only")) asked.push("name-only");
  if (args.flag("--name-status")) asked.push("name-status");
  if (asked.length > 1) refuse(`${verb}: one of -p, --stat, --numstat, --name-only, --name-status at a time`);
  return asked[0] ?? null;
}

/** An ISO 8601 time with a zone (`2023-11-14T22:13:20Z`, `...+01:00`): the only date form read, so the answer is exact. */
function isoSeconds(text: string, flag: string): number {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:Z|[+-]\d{2}:\d{2})$/.test(text)) {
    refuse(`${flag} takes an ISO 8601 time with a zone, e.g. 2026-01-31T12:00:00Z`);
  }
  return Math.floor(Date.parse(text) / 1000);
}

/** A literal pattern only: a regex metacharacter would make git's answer and the reader's differ, so it is refused. */
function literalPattern(text: string, flag: string): string {
  if (/[.[\]*^$\\]/.test(text)) refuse(`${flag} takes a literal string (no . [ ] * ^ $ or \\)`);
  return text;
}

function log(ctx: GitReadContext, args: Args): GitReadResult {
  const { repo } = ctx;
  let limit: number | null = null;
  for (const name of ["-n", "--max-count"]) {
    const value = args.value(name);
    if (value !== null) {
      if (!/^\d+$/.test(value)) refuse(`log: ${name} takes a number`);
      limit = Number(value);
    }
  }
  for (const arg of args.matching(/^-n?\d+$/)) limit = Number(arg.replace(/^-n?/, ""));
  const oneline = args.flag("--oneline");
  const output = diffOutputFlags(args, "log") ?? "none";
  const firstParent = args.flag("--first-parent");
  const reverse = args.flag("--reverse");
  const merges = args.flag("--merges");
  const noMerges = args.flag("--no-merges");
  const author = args.value("--author");
  const grep = args.value("--grep");
  const since = args.value("--since") ?? args.value("--after");
  const until = args.value("--until") ?? args.value("--before");
  const revs = args.positionals();
  const include: ObjectId[] = [];
  const exclude: ObjectId[] = [];
  for (const rev of revs.length > 0 ? revs : ["HEAD"]) {
    if (rev.includes("...")) refuse("log: symmetric ranges (...) are not read");
    const range = rev.indexOf("..");
    if (range !== -1) {
      exclude.push(repo.peelToCommit(resolveRev(repo, rev.slice(0, range) || "HEAD")));
      include.push(repo.peelToCommit(resolveRev(repo, rev.slice(range + 2) || "HEAD")));
    } else if (rev.startsWith("^")) exclude.push(repo.peelToCommit(resolveRev(repo, rev.slice(1))));
    else include.push(repo.peelToCommit(resolveRev(repo, rev)));
  }
  const authorText = author === null ? null : literalPattern(author, "--author");
  const grepText = grep === null ? null : literalPattern(grep, "--grep");
  const sinceSeconds = since === null ? null : isoSeconds(since, "--since");
  const untilSeconds = until === null ? null : isoSeconds(until, "--until");
  const max = Math.min(limit ?? MAX_LOG, MAX_LOG);
  const picked: ObjectId[] = [];
  if (max > 0) {
    for (const { id, commit } of walk(repo, { include, exclude, firstParent, since: sinceSeconds })) {
      if (merges && commit.parents.length < 2) continue;
      if (noMerges && commit.parents.length > 1) continue;
      if (untilSeconds !== null && commit.committer.seconds > untilSeconds) continue;
      if (authorText !== null && !`${commit.author.name} <${commit.author.email}>`.includes(authorText)) continue;
      if (grepText !== null && !commit.message.includes(grepText)) continue;
      picked.push(id);
      if (picked.length >= max) break;
    }
  }
  if (reverse) picked.reverse();
  const entries = picked.map((id) => {
    const commit = repo.commit(id);
    const changes = output === "none" ? [] : changesOf(repo, id);
    const names = changes === null ? "" : renderChanges(repo, changes, output);
    if (oneline) return `${short(repo, id)} ${subject(commit.message)}\n${names}`;
    const mergeParents = commit.parents.length > 1 ? commit.parents.map((parent) => short(repo, parent)) : null;
    return `${formatMediumCommit(id.hex, commit, mergeParents)}${names === "" ? "" : `\n${names}`}`;
  });
  return { stdout: entries.join(oneline ? "" : "\n"), exitCode: 0 };
}

function show(ctx: GitReadContext, args: Args): GitReadResult {
  const { repo } = ctx;
  const noPatch = args.flag("-s", "--no-patch");
  const oneline = args.flag("--oneline");
  const asked = diffOutputFlags(args, "show");
  if (noPatch && asked !== null) refuse("show: -s with a diff output");
  const output: DiffOutput = noPatch ? "none" : (asked ?? "patch");
  const targets = args.positionals();
  const pieces: string[] = [];
  for (const target of targets.length > 0 ? targets : ["HEAD"]) {
    if (target.includes("..")) refuse("show: ranges are not read");
    const isPath = target.includes(":");
    const atPath = isPath ? resolveRevPath(repo, target) : null;
    const id = atPath ? atPath.id : resolveRev(repo, target);
    const path = atPath ? atPath.path : isRootTreeRev(repo, target, id) ? "" : null;
    const piece = showObject(repo, id, target, { noPatch, oneline, output, path });
    // git separates successive commits (and tags) in the medium format with a blank line.
    const separated = pieces.length > 0 && !oneline && repo.read(id).type !== "blob" && repo.read(id).type !== "tree";
    pieces.push(separated ? `\n${piece}` : piece);
  }
  return { stdout: pieces.join(""), exitCode: 0 };
}

/**
 * `<commit-ish>^{tree}` names a commit's root tree, whose path is known (the root), so its listing is checked like `<rev>:`.
 * A tag that points straight at a tree does not peel to a commit, so its tree's path stays unknown and it is refused.
 */
function isRootTreeRev(repo: Repository, target: string, id: ObjectId): boolean {
  const suffix = "^{tree}";
  if (!target.endsWith(suffix)) return false;
  const base = resolveRev(repo, target.slice(0, -suffix.length));
  if (repo.peel(base).object.type !== "commit") return false;
  return repo.commit(repo.peelToCommit(base)).tree.hex === id.hex;
}

interface ShowOptions {
  readonly noPatch: boolean;
  readonly oneline: boolean;
  readonly output: DiffOutput;
  /** The path a blob or tree was named by; null when it was named by id (or through a tag), whose path the denylist cannot check. */
  readonly path: string | null;
}

function showObject(repo: Repository, id: ObjectId, named: string, opts: ShowOptions): string {
  const object = repo.read(id);
  if (object.type === "blob") {
    if (opts.path === null) refuse("show: name a blob as <rev>:<path>, so the secret-file denylist can check its path");
    return object.body.toString("utf8");
  }
  if (object.type === "tree") {
    const treePath = opts.path;
    if (treePath === null) refuse("show: name a tree as <rev>:<path>, so the secret-file denylist can check its entries");
    const entries = withoutSecretPaths(repo.tree(id).map((entry) => ({ entry, path: childPath(treePath, entry.name) })));
    const names = entries.map(({ entry }) => (entry.mode === "40000" ? `${entry.name}/` : entry.name));
    return `tree ${named}\n\n${names.map((name) => `${name}\n`).join("")}`;
  }
  if (object.type === "tag") {
    const tag = parseTag(object.body, repo.format);
    return `${formatTagHeader(tag)}\n${showObject(repo, tag.object, named, { ...opts, path: null })}`;
  }
  const commit = repo.commit(id);
  const changes = opts.output === "none" ? [] : changesOf(repo, id);
  if (changes === null) refuse("show: a merge's combined diff is not read; add -s");
  const names = renderChanges(repo, changes, opts.output);
  if (opts.oneline) return `${short(repo, id)} ${subject(commit.message)}\n${names}`;
  const mergeParents = commit.parents.length > 1 ? commit.parents.map((parent) => short(repo, parent)) : null;
  return `${formatMediumCommit(id.hex, commit, mergeParents)}${names === "" ? "" : `\n${names}`}`;
}

// ---------------------------------------------------------------------------
// ls-files
// ---------------------------------------------------------------------------

/**
 * `ls-files [-c|--cached]`: every index entry's path, as git lists it (one line per entry, so a conflict lists each stage).
 * 9b: `-m` lists the tracked paths the work tree changes; `-o --exclude-standard` lists every untracked, not ignored file.
 */
function lsFiles(ctx: GitReadContext, args: Args): GitReadResult {
  const cached = args.flag("-c", "--cached");
  const modified = args.flag("-m", "--modified");
  const others = args.flag("-o", "--others");
  const excludeStandard = args.flag("--exclude-standard");
  if (args.positionals().length > 0) refuse("ls-files: pathspecs are not read; list everything and filter");
  if ([cached, modified, others].filter(Boolean).length > 1) refuse("ls-files: one of -c, -m and -o at a time");
  if (excludeStandard && !others) refuse("ls-files: --exclude-standard goes with -o");
  if (others) {
    if (!excludeStandard) refuse("ls-files: -o is read only with --exclude-standard (ignored files are not listed)");
    const tree = openWorkTree(ctx, "ls-files");
    return { stdout: tree.untracked("files").map((path) => `${quotePath(path)}\n`).join(""), exitCode: 0 };
  }
  if (modified) {
    const tree = openWorkTree(ctx, "ls-files");
    if (tree.unmerged().length > 0) refuse("ls-files: -m with unmerged paths is not read");
    return { stdout: tree.unstaged().map((change) => `${quotePath(change.path)}\n`).join(""), exitCode: 0 };
  }
  const index = ctx.repo.index();
  return { stdout: withoutSecretPaths(index?.entries ?? []).map((entry) => `${quotePath(entry.path)}\n`).join(""), exitCode: 0 };
}

// ---------------------------------------------------------------------------
// the work-tree verbs (9b): status, diff
// ---------------------------------------------------------------------------

function openWorkTree(ctx: GitReadContext, verb: string): WorkTree {
  if (ctx.workTreeFiles === null || ctx.repo.config.bare) refuse(`${verb}: there is no work tree to compare`);
  return WorkTree.open(ctx.repo, ctx.workTreeFiles);
}

/** The tree HEAD names, or null on an unborn branch. */
function headTree(repo: Repository): ObjectId | null {
  const head = repo.refs.head();
  if (head.id === null) return null;
  return repo.commit(repo.peelToCommit(head.id)).tree;
}

/** status's path quoting: git's C quoting, and a path with a space is quoted too (QUOTE_PATH_QUOTE_SP). */
function statusPath(path: string): string {
  const quoted = quotePath(path);
  return quoted === path && path.includes(" ") ? `"${path}"` : quoted;
}

/** The remote-tracking ref a branch's merge ref maps to through the remote's fetch refspecs (or the merge ref itself for remote "."). */
function trackingRef(repo: Repository, remote: string, merge: string): string {
  if (remote === ".") return merge;
  for (const spec of repo.config.workTree.fetchSpecs.get(remote) ?? []) {
    const [src, dst] = spec.replace(/^\+/, "").split(":");
    if (src === undefined || dst === undefined) continue;
    if (!src.includes("*")) {
      if (src === merge) return dst;
      continue;
    }
    const [srcHead, srcTail] = src.split("*");
    const [dstHead, dstTail] = dst.split("*");
    if (srcHead === undefined || srcTail === undefined || dstHead === undefined || dstTail === undefined) continue;
    if (merge.startsWith(srcHead) && merge.endsWith(srcTail) && merge.length >= srcHead.length + srcTail.length) {
      return `${dstHead}${merge.slice(srcHead.length, merge.length - srcTail.length)}${dstTail}`;
    }
  }
  return refuse(`status: the merge ref ${merge} of remote ${remote} matches none of its fetch refspecs`);
}

function shortRefName(name: string): string {
  for (const prefix of ["refs/heads/", "refs/remotes/", "refs/tags/"]) if (name.startsWith(prefix)) return name.slice(prefix.length);
  return name.startsWith("refs/") ? name.slice(5) : name;
}

/** status -b's `## ...` line, as git's short format words it. */
function branchLine(repo: Repository): string {
  const head = repo.refs.head();
  if (head.kind === "detached") return "## HEAD (no branch)\n";
  const name = head.target.startsWith("refs/heads/") ? head.target.slice(11) : head.target;
  if (head.id === null) return `## No commits yet on ${name}\n`;
  const branchMerge = repo.config.workTree.branchMerges.get(name);
  if (branchMerge === undefined) return `## ${name}\n`;
  if (repo.config.workTree.aheadBehindSet) refuse("status: -b with status.aheadBehind set is not read");
  const tracking = trackingRef(repo, branchMerge.remote, branchMerge.merge);
  const trackingId = repo.refs.resolve(tracking);
  const shown = `## ${name}...${shortRefName(tracking)}`;
  if (trackingId === null) return `${shown} [gone]\n`;
  const local = repo.peelToCommit(head.id);
  const remote = repo.peelToCommit(trackingId);
  const count = (include: ObjectId, exclude: ObjectId): number => [...walk(repo, { include: [include], exclude: [exclude], firstParent: false, since: null })].length;
  const ahead = count(local, remote);
  const behind = count(remote, local);
  const parts = [ahead > 0 ? `ahead ${String(ahead)}` : "", behind > 0 ? `behind ${String(behind)}` : ""].filter((part) => part !== "");
  return parts.length === 0 ? `${shown}\n` : `${shown} [${parts.join(", ")}]\n`;
}

type UntrackedMode = "no" | "normal";

function untrackedMode(repo: Repository, args: Args): UntrackedMode {
  const asked = args.matching(/^(-u|--untracked-files)(=?.*)?$/);
  const configured = repo.config.workTree.showUntrackedFiles;
  let mode = configured === null ? "normal" : configured === "false" ? "no" : configured === "true" ? "normal" : configured;
  for (const arg of asked) {
    const value = arg.replace(/^(-u|--untracked-files)=?/, "");
    mode = value === "" ? "all" : value;
  }
  if (mode === "no" || mode === "normal") return mode;
  if (mode === "all") return refuse("status: -uall is not in the read-only set (untracked directories are listed as dir/)");
  return refuse(`status: untracked mode ${mode} is not read`);
}

function status(ctx: GitReadContext, args: Args): GitReadResult {
  const { repo } = ctx;
  const porcelain = args.matching(/^--porcelain(=v1)?$/).length > 0;
  const shortFormat = args.flag("-s", "--short");
  if (porcelain === shortFormat) refuse("status: one of --porcelain (v1) and -s; the long format is not read");
  const branchFlag = args.flag("-b", "--branch");
  const untracked = untrackedMode(repo, args);
  if (args.positionals().length > 0) refuse("status: pathspecs are not read; filter the output");
  if (shortFormat && repo.config.workTree.colorAlways) refuse("status: -s with color.status or color.ui = always is not read");
  const tree = openWorkTree(ctx, "status");
  const rows: Map<string, { x: string; y: string }> = new Map();
  const row = (path: string): { x: string; y: string } => {
    const found = rows.get(path) ?? { x: " ", y: " " };
    rows.set(path, found);
    return found;
  };
  for (const change of tree.staged(headTree(repo))) row(change.path).x = change.status;
  for (const change of tree.unstaged()) row(change.path).y = change.status;
  const lines: { path: string; text: string }[] = [...rows].map(([path, { x, y }]) => ({ path, text: `${x}${y} ${statusPath(path)}\n` }));
  for (const { path, code } of tree.unmerged()) lines.push({ path, text: `${code} ${statusPath(path)}\n` });
  lines.sort((a, b) => Buffer.compare(Buffer.from(a.path, "utf8"), Buffer.from(b.path, "utf8")));
  const showBranch = branchFlag || (shortFormat && repo.config.workTree.statusBranch);
  let out = showBranch ? branchLine(repo) : "";
  out += lines.map((line) => line.text).join("");
  if (untracked === "normal") out += tree.untracked("collapse").map((path) => `?? ${statusPath(path)}\n`).join("");
  return { stdout: out, exitCode: 0 };
}

function contextLines(args: Args): number | undefined {
  let lines: number | undefined;
  for (const arg of args.matching(/^-U\d+$/)) lines = Number(arg.slice(2));
  const unified = args.value("--unified");
  if (unified !== null) {
    if (!/^\d+$/.test(unified)) refuse("diff: --unified takes a number");
    lines = Number(unified);
  }
  if (args.matching(/^-U/).length > 0) refuse("diff: -U takes a number");
  return lines;
}

/**
 * `diff` (the index against the work tree), `diff --cached [<rev>]` (a tree against the index), `diff <rev>` (a tree against the
 * work tree), and `diff <rev> <rev>` / `<rev>..<rev>` (two trees). Renames are not detected (D4: git's --no-renames).
 */
function diff(ctx: GitReadContext, args: Args): GitReadResult {
  const { repo } = ctx;
  const cached = args.flag("--cached", "--staged");
  args.flag("--no-renames");
  const context = contextLines(args);
  const output = diffOutputFlags(args, "diff") ?? "patch";
  const revs = args.positionals();
  if (revs.some((rev) => rev.includes("..."))) refuse("diff: symmetric ranges (...) are not read");
  const treeOf = (rev: string): ObjectId => repo.peelToTree(resolveRev(repo, rev));
  const range = revs.length === 1 ? (revs[0] ?? "").indexOf("..") : -1;
  if (revs.length === 2 || range !== -1) {
    if (cached) refuse("diff: --cached compares a tree with the index; name one revision");
    const [from, to] = revs.length === 2 ? [revs[0] ?? "", revs[1] ?? ""] : [(revs[0] ?? "").slice(0, range) || "HEAD", (revs[0] ?? "").slice(range + 2) || "HEAD"];
    const changes = withoutSecretPaths(diffTrees(repo, treeOf(from), treeOf(to)));
    return { stdout: renderChanges(repo, changes, output, { contextLines: context }), exitCode: 0 };
  }
  if (revs.length > 2) refuse("diff: at most two revisions");
  const tree = openWorkTree(ctx, "diff");
  if (tree.unmerged().length > 0) refuse("diff: the index has unmerged paths, which git words in a form not read here; compare two revisions instead");
  const rev = revs[0];
  let changes: TreeChange[];
  if (cached) changes = tree.staged(rev === undefined ? headTree(repo) : treeOf(rev));
  else changes = rev === undefined ? tree.unstaged() : tree.againstTree(treeOf(rev));
  return { stdout: renderChanges(repo, changes, output, { content: (id) => tree.content(id), contextLines: context }), exitCode: 0 };
}

// ---------------------------------------------------------------------------
// dispatch
// ---------------------------------------------------------------------------

/** Verbs a caller may know from git that the reader deliberately does not offer. */
const DROPPED_VERBS: ReadonlySet<string> = new Set(["grep"]);

export function runGitRead(ctx: GitReadContext, argv: readonly string[]): GitReadResult {
  const args = new Args(argv);
  switch (args.verb) {
    case "rev-parse":
      return revParse(ctx, args);
    case "merge-base":
      return mergeBase(ctx, args);
    case "branch":
      return branch(ctx, args);
    case "log":
      return log(ctx, args);
    case "show":
      return show(ctx, args);
    case "ls-files":
      return lsFiles(ctx, args);
    case "status":
      return status(ctx, args);
    case "diff":
      return diff(ctx, args);
    default:
      if (DROPPED_VERBS.has(args.verb)) refuse(`${args.verb} is not in the read-only set; use ws.grep`);
      return refuse(`git ${args.verb} is not in the read-only set`);
  }
}
