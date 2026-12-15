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

export interface GitReadResult {
  readonly stdout: string;
  readonly exitCode: number;
}

export interface GitReadContext {
  readonly repo: Repository;
  /** The work tree as the caller names it (printed by rev-parse --show-toplevel). */
  readonly workTree: string;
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

function patchContext(repo: Repository): PatchContext {
  return { repo, abbreviate: (id) => short(repo, id), abbrevLength: abbrevLength(repo) };
}

function renderChanges(repo: Repository, changes: readonly TreeChange[], output: DiffOutput): string {
  switch (output) {
    case "name-only":
      return changes.map((change) => `${quotePath(change.path)}\n`).join("");
    case "name-status":
      return changes.map((change) => `${change.status}\t${quotePath(change.path)}\n`).join("");
    case "patch":
      return renderPatch(patchContext(repo), changes);
    case "numstat":
      return renderNumstat(patchContext(repo), changes);
    case "stat":
      return renderStat(patchContext(repo), changes);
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

/** `ls-files [-c|--cached]`: every index entry's path, as git lists it (one line per entry, so a conflict lists each stage). */
function lsFiles(ctx: GitReadContext, args: Args): GitReadResult {
  args.flag("-c", "--cached");
  if (args.flag("-m", "--modified", "-o", "--others")) refuse("ls-files: -m and -o read the work tree, which is not available yet");
  if (args.positionals().length > 0) refuse("ls-files: pathspecs are not read; list everything and filter");
  const index = ctx.repo.index();
  return { stdout: withoutSecretPaths(index?.entries ?? []).map((entry) => `${quotePath(entry.path)}\n`).join(""), exitCode: 0 };
}

// ---------------------------------------------------------------------------
// dispatch
// ---------------------------------------------------------------------------

/** Verbs a caller may know from git that the reader deliberately does not offer. */
const DROPPED_VERBS: ReadonlySet<string> = new Set(["grep"]);
const NINE_B_VERBS: ReadonlySet<string> = new Set(["status", "diff"]);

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
    default:
      if (DROPPED_VERBS.has(args.verb)) refuse(`${args.verb} is not in the read-only set; use ws.grep`);
      if (NINE_B_VERBS.has(args.verb)) refuse(`${args.verb} is not available yet`);
      return refuse(`git ${args.verb} is not in the read-only set`);
  }
}
