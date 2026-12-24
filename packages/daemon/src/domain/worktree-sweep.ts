// workspaces-o2ic U2: the worktree sweep's pure core. Bounded context: seat worktree placement. The git shim (git-worktree-shim.ts) places a seat's
// worktree at birth under <repo>/.rig-worktrees and records its owner (U1); this core tells, when a rig comes back, which of a repo's worktrees
// need a look. Jim, 2026-11-25: "When a rig is restarted or crashed, it should eval things to make sure there are no orphan worktrees or any
// cleanup needed." Design: .workspaces/handoffs/workspaces-o2ic-design.md (sections 2-6), with the CoS's go of 16:20Z.
//
// REPORT ONLY. Nothing here removes a tree, deletes a branch or stops a process, and nothing here names git, the file system or /proc: the facts
// arrive through the ports in worktree-sweep-service.ts and this module turns them into rows.
//
// Removal safety uses the same rule, z3's, in domain/worktree/worktree-removal.ts (workspaces-o2ic.2), applied by `rig worktree sweep`:
// merged into the resolved integration branch, clean, unlocked, not in use, not freshly touched. This core reports
// the owner, placement and a removal-safety snapshot for a tree whose owner is gone. Every worktree row's next command is
// `rig worktree gc`'s dry run, which applies that rule and marks each tree REMOVE or KEEP with its reason (workspaces-2kk9 U1, verify-qa F3; it
// was `rig worktree sweep --repo`, which fails in a repo with no origin/HEAD). It names its resolved target explicitly, or says no target can
// be named when the configured branch is invalid or absent and origin/HEAD is unavailable. Classes, in precedence order
// (the first that holds):
//
//   PRUNABLE       registered, but its directory is gone (git would prune the admin dir)
//   OUTSIDE        registered outside <repo>/.rig-worktrees (e.g. the daemon's own rsi builds): its own class, never removed
//   LIVE           its owner seat is running, or a process has its cwd inside it: listed when a stopped owner has a process inside
//   LOCKED         `git worktree lock`ed: someone's explicit keep
//   UNREADABLE     a fact this report needs could not be read (status, the process table, the live seats): never called idle on a missing fact
//   DIRTY          tracked changes or untracked files
//   UNKNOWN_OWNER  no owner marker (made before U1, or by a shell the shim does not wrap)
//   OWNER_STOPPED  none of the above: clean, and its owner seat is not running and no process is inside. While that seat is still known to
//                  the daemon (any rig, archived included) gc keeps the tree as owner-present, so the row names --self from the owner or
//                  removing the seat instead of a gc dry run (workspaces-i56ym)
//   SAFE_TO_REMOVE owner absent from all known rigs and removal checks passed at sweep time; gc must recheck
// plus STRAY: an entry under <repo>/.rig-worktrees that git does not know as a worktree (z3 lists worktrees only, so its command is `ls -la`).
//
// The notice's rows are text built here, escaped here (a path or marker field is data from disk, so a control character must not reach a
// terminal or the queue body raw), and capped here. The rows and the error lines are the report's fingerprint: counts, the trigger and the
// time are outside it, so a sweep that finds the same leftovers again sends nothing.
import path from "node:path";
import { parseSessionName, validateSessionName } from "./session-name.js";
import { surelyWithin, within } from "./worktree/ports.js";
import {
  SWEEP_EXCLUDE_BRANCH_CONFIG_KEY,
  matchBranchGlob,
  matchSweepExcludeBranch,
  validateSweepExcludeBranchGlob,
} from "./worktree-sweep-glob.js";

export {
  SWEEP_EXCLUDE_BRANCH_CONFIG_KEY,
  matchBranchGlob,
  matchSweepExcludeBranch,
  validateSweepExcludeBranchGlob,
};

/** The folder seats' worktrees go in, inside the repo's main work tree (the shim's placement rule). */
export const RIG_WORKTREES_DIR = ".rig-worktrees";
/** The longest one field of a row may be before it is cut. */
export const SWEEP_FIELD_MAX = 240;
/** Age floor for the safety snapshot and the suggested gc dry run. */
const SWEEP_GC_OLDER_THAN_HOURS = 24;
export const SWEEP_GC_OLDER_THAN: string = `${String(SWEEP_GC_OLDER_THAN_HOURS)}h`;
export const SWEEP_GC_OLDER_THAN_MS: number = SWEEP_GC_OLDER_THAN_HOURS * 60 * 60 * 1000;
/** The notice's one line on its gc rows (workspaces-2kk9 U2): what gc's dry run reports, how to remove, and which branch it judges against.
 *  Every claim is gc's own behaviour (packages/cli/src/worktree-gc.ts): REMOVE/KEEP labels with a reason under each KEEP only, a run that reads
 *  every tree afresh (so a removal run re-checks, never replays the preview), `git worktree remove` never --force, no branch deleted
 *  (verify-qa2 F1 and F2, measured on the installed gc). */
export const SWEEP_GC_NOTE: string = "Each `rig worktree gc ... --dry-run` command marks its repo's trees REMOVE or KEEP, with the reason for each KEEP, and removes nothing. "
  + "The same command without --dry-run checks every tree again and removes those it then finds removable (git worktree remove, never --force; their branches stay). "
  + "Its --into names the configured repository integration branch, or origin/HEAD when none is configured.";
/** The most rows one notice lists; the rest are counted. */
export const SWEEP_ROWS_MAX = 200;

export type SweepClass =
  | "PRUNABLE" | "OUTSIDE" | "LIVE" | "LOCKED" | "UNREADABLE" | "DIRTY" | "UNKNOWN_OWNER" | "OWNER_STOPPED" | "SAFE_TO_REMOVE" | "STRAY";

/** The order rows are listed in, and the summary's count order. */
export const SWEEP_CLASS_ORDER: readonly SweepClass[] = [
  "PRUNABLE", "OUTSIDE", "STRAY", "LOCKED", "UNREADABLE", "DIRTY", "UNKNOWN_OWNER", "OWNER_STOPPED", "SAFE_TO_REMOVE", "LIVE",
];

/** A repo the rig's seats work in: git's common dir, main worktree, and validated integration target for assessment and gc preview. */
export interface SweepRepo {
  commonDir: string;
  mainWorktree: string;
  mergeTarget: string | null;
  /** Why a configured target is unusable, distinct from an absent target. */
  mergeTargetError?: string;
  /** Validated per-repo branch globs excluded from sweep notices (`openrig.sweepExcludeBranch`). */
  sweepExcludeBranches?: readonly string[] | undefined;
  /** Why `openrig.sweepExcludeBranch` could not be read or validated (fail-closed: excludes nothing). */
  sweepExcludeBranchError?: string;
}

/** What the inventory port read about one registered worktree (never the main work tree). A null fact could not be read; `factError` says why. */
export interface WorktreeFacts {
  path: string;
  /** git marked it prunable: its directory is gone. */
  prunable: boolean;
  locked: boolean;
  /** The branch's short name, or null for a detached HEAD. */
  branch: string | null;
  head: string | null;
  /** Tracked changes plus untracked files; null when status could not be read. */
  dirtyEntries: number | null;
  /** The raw text of the tree's openrig-owner marker (U1), or null when there is none. */
  ownerMarker: string | null;
  /** Why a fact above is null, when one is. */
  factError: string | null;
}

/** One repo as the inventory port read it: its registered worktrees and every entry directly under .rig-worktrees (canonical paths). */
export interface RepoListing {
  trees: readonly WorktreeFacts[];
  rigWorktreeEntries: readonly string[];
  /** Dot-prefixed directories directly under `.rig-worktrees` that the inventory proved carry no `.git` entry (canonical paths). */
  nonGitDotEntries?: readonly string[];
}

/** The file, in a linked worktree's own git dir (<git-common-dir>/worktrees/<id>), where the shim records its owner (U1). */
export const OWNER_MARKER_FILE = "openrig-owner";

/** The owner recorded by the shim at `worktree add` (U1): `session=<name>`, `node=<id>`, `created=<UTC>`, one per line. */
export interface WorktreeOwner {
  session: string | null;
  node: string | null;
  created: string | null;
}

/** Who is running now, across every rig: a tree whose owner is among them is live. */
export interface LiveSeats {
  sessions: ReadonlySet<string>;
  nodeIds: ReadonlySet<string>;
}

/** The live seats, or why they could not be read (then no owned tree is called OWNER_STOPPED: never stopped on a missing fact). */
export type LiveSeatsRead = LiveSeats | { ok: false; reason: string };

/** The process table's working directories, or why it could not be read (then no tree is called idle). */
export interface WorktreeProcess { pid: number; ppid: number; startedAt: string; cwd: string; command: string }
/** workspaces-31yzx: a process of our own uid whose working directory the kernel refuses to show, such as a live Codex: it could stand in any tree. */
export interface UnplacedProcess { pid: number; command: string }
/** `unplaced` is present only when such processes are all that is missing: the rest of the table was read, so only idleness is undecided. */
export type ProcessCwds = { ok: true; cwds: readonly string[]; processes?: readonly WorktreeProcess[] }
  | { ok: false; reason: string; cwds?: readonly string[]; processes?: readonly WorktreeProcess[]; unplaced?: readonly UnplacedProcess[] };

export interface SweepRow {
  cls: SweepClass;
  repo: string;
  path: string;
  owner: string;
  why: string;
  command: string;
  processes?: readonly WorktreeProcess[];
  /** Only an unplaced process keeps this clean tree of a stopped owner from being judged (workspaces-31yzx). */
  heldByUnplaced?: true;
  /** First matching branch exclusion glob when this worktree is excluded from sweep notices. */
  excludedByGlob?: string;
}

export interface RepoSweep {
  repo: SweepRepo;
  /** The repo could not be listed: the error line, and no rows. */
  error?: string;
  rows: readonly SweepRow[];
}

/** Parse a marker. Unknown keys are ignored; a marker with neither a session nor a node names no owner. */
export function parseOwnerMarker(text: string): WorktreeOwner | null {
  const owner: WorktreeOwner = { session: null, node: null, created: null };
  for (const line of text.split("\n")) {
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim();
    if (!value) continue;
    if (key === "session") owner.session = value;
    else if (key === "node") owner.node = value;
    else if (key === "created") owner.created = value;
  }
  return owner.session || owner.node ? owner : null;
}

/** A marker is evidence only when every supplied identity is valid and unambiguous. */
export function validOwnerMarker(text: string): boolean {
  if (text.includes("\uFFFD")) return false;
  const values: Map<string, string> = new Map();
  for (const line of text.split("\n")) {
    if (!line) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) return false;
    const key = line.slice(0, eq);
    if (key !== "session" && key !== "node") continue;
    if (values.has(key)) return false;
    values.set(key, line.slice(eq + 1));
  }
  const session = values.get("session") ?? "";
  const node = values.get("node") ?? "";
  if (!session && !node) return false;
  if (session && (!validateSessionName(session) || parseSessionName(session).kind === "malformed")) return false;
  // Nodes are generated by ulid(): 48-bit timestamp plus Crockford Base32 entropy.
  if (node && !/^[0-7][0123456789ABCDEFGHJKMNPQRSTVWXYZ]{25}$/.test(node)) return false;
  return true;
}

/** The class of one registered tree. `processes` failing makes every tree that would otherwise be idle UNREADABLE: never idle on a missing fact. */
export function classifyWorktree(tree: WorktreeFacts, repo: SweepRepo, live: LiveSeatsRead, processes: ProcessCwds): { cls: SweepClass; why: string; heldByUnplaced?: true } {
  if (tree.prunable) return { cls: "PRUNABLE", why: "registered, but its directory is gone" };
  if (!surelyWithin(path.posix.join(repo.mainWorktree, RIG_WORKTREES_DIR), tree.path) || path.posix.resolve(tree.path) === path.posix.resolve(repo.mainWorktree, RIG_WORKTREES_DIR)) {
    return { cls: "OUTSIDE", why: `registered outside ${RIG_WORKTREES_DIR}; the sweep never removes it` };
  }
  const malformedOwner = tree.ownerMarker !== null && !validOwnerMarker(tree.ownerMarker);
  const owner = tree.ownerMarker === null || malformedOwner ? null : parseOwnerMarker(tree.ownerMarker);
  if (owner && !("ok" in live) && ((owner.session !== null && live.sessions.has(owner.session)) || (owner.node !== null && live.nodeIds.has(owner.node)))) {
    return { cls: "LIVE", why: "its owner seat is running" };
  }
  if (processes.cwds?.some((cwd) => within(tree.path, cwd))) return { cls: "LIVE", why: "a process has its cwd inside it" };
  if (tree.locked) return { cls: "LOCKED", why: "locked with git worktree lock" };
  // Any fact that failed (the status, or the owner marker: an unreadable marker is not "no marker") makes the tree UNREADABLE.
  if (tree.dirtyEntries === null || tree.factError !== null) return { cls: "UNREADABLE", why: tree.factError ?? "a fact could not be read" };
  if (!processes.ok && !processes.unplaced) return { cls: "UNREADABLE", why: `the process table could not be read (${processes.reason}), so nothing is called idle` };
  if (tree.dirtyEntries > 0) return { cls: "DIRTY", why: `${String(tree.dirtyEntries)} changed or untracked path(s)` };
  if (malformedOwner) return { cls: "UNREADABLE", why: "owner marker is malformed" };
  if (!owner) return { cls: "UNKNOWN_OWNER", why: "no owner marker (made before markers, or outside the shim)" };
  // o2ic U2 review F1: "its owner seat is not running" rests on the live seats, so an unreadable read never says it.
  if ("ok" in live) return { cls: "UNREADABLE", why: `the live seats could not be read (${live.reason}), so no owner is called stopped` };
  if (!processes.ok) {
    return { cls: "UNREADABLE", heldByUnplaced: true, why: `clean and its owner seat is not running, but ${unplacedText(processes.unplaced ?? [])}, so it is not called idle` };
  }
  return { cls: "OWNER_STOPPED", why: "clean; its owner seat is not running and no process is inside" };
}

const UNPLACED_NAMED_MAX = 5;

/** The unplaced processes in words. Prose only: a pid never enters the fingerprint. */
export function unplacedText(unplaced: readonly UnplacedProcess[]): string {
  const named = unplaced.slice(0, UNPLACED_NAMED_MAX).map((p) => `pid ${String(p.pid)} ${escapeSweepField(p.command)}`).join(", ");
  const more = unplaced.length > UNPLACED_NAMED_MAX ? ` and ${String(unplaced.length - UNPLACED_NAMED_MAX)} more` : "";
  return `${String(unplaced.length)} process(es) of this user do not show their working directory (${named}${more})`;
}

/** Control characters (C0, DEL, C1) and the bidirectional controls become visible escapes; `|` (the column separator) too. */
export function escapeSweepField(value: string, max: number = SWEEP_FIELD_MAX): string {
  let out = "";
  for (const ch of value) {
    const cp = ch.codePointAt(0);
    if (cp === undefined) throw new Error("unreachable: codePointAt(0) returned undefined for iterated character");
    if (cp < 0x20 || cp === 0x7f || (cp >= 0x80 && cp < 0xa0) || cp === 0x7c) out += `\\x${cp.toString(16).padStart(2, "0")}`;
    else if ((cp >= 0x202a && cp <= 0x202e) || (cp >= 0x2066 && cp <= 0x2069) || cp === 0x200e || cp === 0x200f) out += `\\u{${cp.toString(16)}}`;
    else out += ch;
  }
  return out.length > max ? `${out.slice(0, max - 1)}…` : out;
}

/** A report is a snapshot: the operator must check identity again before acting on one PID. */
export function formatWorktreeProcess(p: WorktreeProcess): string {
  return `pid ${String(p.pid)} parent ${String(p.ppid < 0 ? "unavailable" : p.ppid)} started ${escapeSweepField(p.startedAt)} cwd ${escapeSweepField(p.cwd)} command ${escapeSweepField(p.command)}; check: ps -o lstart= -p ${String(p.pid)}; stop: kill ${String(p.pid)}`;
}

/** A POSIX single-quoted shell word. */
export function shellQuote(value: string): string {
  return /^[A-Za-z0-9_./@:+=-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

/** gc's dry run for a worktree row (it reports, never removes, with --dry-run), --into the resolved merge target, or a line saying none can be
 *  named; `ls -la` for a stray, which gc does not list.
 *  Exported for a seat's removal (workspaces-2kk9 U1), which names the same next command for each tree it leaves behind. */
export function nextCommand(cls: SweepClass, repo: SweepRepo, treePath: string): string {
  if (cls === "STRAY") return `ls -la ${shellQuote(treePath)}`;
  return gcDryRun(repo, cls === "SAFE_TO_REMOVE" ? " --owner-gone" : "");
}

/** workspaces-i56ym: the advice for a clean tree whose owner seat is stopped but still known to the daemon (any rig, archived included).
 *  gc keeps such a tree as `owner-present` (docs/reference/worktree-sweep.md, the gc guard this report must agree with), so a plain gc dry
 *  run is not the next command: only the owner itself (`--self`, which needs that seat running with its credential) or removing the seat
 *  (after which the sweep can call the tree SAFE_TO_REMOVE for `--owner-gone`) collects it. */
export function ownerPresentAdvice(repo: SweepRepo): { why: string; command: string } {
  return {
    why: "clean; its owner seat is stopped but still known to the daemon, so gc keeps it (owner-present): its owner collects it with --self once running, or remove the seat and sweep again",
    command: `start the owner seat, then run there: ${gcDryRun(repo, " --self")}`,
  };
}

/** gc's dry run with `flag`, --into the resolved merge target, or a line saying none can be named. */
function gcDryRun(repo: SweepRepo, flag: string): string {
  const gc = `rig worktree gc --repo ${shellQuote(repo.mainWorktree)} --merged --older-than ${SWEEP_GC_OLDER_THAN}${flag}`;
  if (repo.mergeTargetError) return `none runnable: ${escapeSweepField(repo.mergeTargetError)}; add --into <branch> to "${gc} --dry-run"`;
  if (repo.mergeTarget === null) {
    return `none runnable: the repo has no origin/HEAD and OpenRig records no integration branch, so no merge target can be named; `
      + `add --into <branch> to "${gc} --dry-run"`;
  }
  return `${gc} --into ${shellQuote(repo.mergeTarget)} --dry-run`;
}

function ownerText(marker: string | null): string {
  if (marker === null) return "unknown";
  const owner = parseOwnerMarker(marker);
  if (!owner) return "unknown (marker names no owner)";
  return [owner.session, owner.node ? `node ${owner.node}` : null, owner.created ? `since ${owner.created}` : null].filter(Boolean).join(", ");
}

const LOCK_DIR_PATTERN = /^\.ui-run\.lock\..+/;

/** Whether a dot-prefixed directory directly under `.rig-worktrees` is tooling metadata to skip from STRAY reporting:
 *  when the inventory provides `nonGitDotEntries`, only entries proved to carry no `.git` entry are skipped (so a stray
 *  dot-dir with a `.git` is still reported as STRAY); when omitted (pure domain callers), only the `.ui-run.lock.*`
 *  lock-dir pattern is skipped. Registered git worktrees arrive via `listing.trees` and are never skipped. */
export function isIgnoredDotWorktreeEntry(entryPath: string, nonGitDotEntries?: ReadonlySet<string>): boolean {
  const base = path.posix.basename(entryPath);
  if (!base.startsWith(".")) return false;
  if (nonGitDotEntries !== undefined) return nonGitDotEntries.has(entryPath);
  return LOCK_DIR_PATTERN.test(base);
}

/** Every row for one repo: one per registered tree (LIVE included, for the count) and one per stray. */
export function sweepRepo(repo: SweepRepo, listing: RepoListing, live: LiveSeatsRead, processes: ProcessCwds): RepoSweep {
  const rows: SweepRow[] = listing.trees.map((tree) => {
    const { cls, why, heldByUnplaced } = classifyWorktree(tree, repo, live, processes);
    const owner = tree.ownerMarker === null ? null : parseOwnerMarker(tree.ownerMarker);
    const ownerLive = owner && !("ok" in live) && ((owner.session !== null && live.sessions.has(owner.session)) || (owner.node !== null && live.nodeIds.has(owner.node)));
    const held = !ownerLive ? processes.processes?.filter((p) => surelyWithin(tree.path, p.cwd)) : undefined;
    const excludedByGlob = matchSweepExcludeBranch(tree.branch, repo.sweepExcludeBranches);
    return {
      cls, repo: repo.mainWorktree, path: tree.path, owner: ownerText(tree.ownerMarker), why, command: nextCommand(cls, repo, tree.path),
      ...(held?.length ? { processes: held } : {}),
      ...(heldByUnplaced ? { heldByUnplaced } : {}),
      ...(excludedByGlob !== null ? { excludedByGlob } : {}),
    };
  });
  // A stray is an entry under .rig-worktrees that is not a registered tree and holds none: the shim's placement allows nested paths
  // (.rig-worktrees/a/b), so a folder that holds a tree is the tree's parent, not a stray (DDD review Q001). Non-git dot-prefixed
  // tooling directories (e.g. `.ui-run.lock.*`, workspaces-dl9r) are skipped; any dot-dir carrying `.git` is still reported as STRAY.
  const nonGitDotSet = listing.nonGitDotEntries === undefined ? undefined : new Set(listing.nonGitDotEntries);
  const strays = listing.rigWorktreeEntries.filter(
    (entry) => !isIgnoredDotWorktreeEntry(entry, nonGitDotSet) && !listing.trees.some((tree) => surelyWithin(entry, tree.path)),
  );
  for (const stray of strays) {
    rows.push({ cls: "STRAY", repo: repo.mainWorktree, path: stray, owner: "unknown", why: `under ${RIG_WORKTREES_DIR} but not a registered worktree`, command: nextCommand("STRAY", repo, stray) });
  }
  return { repo, rows };
}

export interface SweepReport {
  rigName: string;
  repos: readonly RepoSweep[];
  /** Named failures outside one repo (a seat's cwd that could not be resolved, the process table). */
  errors: readonly string[];
  /** Processes that could stand in any tree (workspaces-31yzx): told in the notice, never a reason to file one. */
  unplaced?: readonly UnplacedProcess[];
}

export interface RenderedSweep {
  /** The listed rows and the errors, as shown: what the fingerprint is made of. */
  rows: readonly SweepRow[];
  errors: readonly string[];
  /** Listed (path + class) set and error lines only: what the ledger compares. Empty when there is nothing to tell. */
  fingerprint: string;
  summary: string;
  body: string;
  listed: number;
  live: number;
  locked: number;
  excluded: number;
  excludedByGlob: Readonly<Record<string, number>>;
}

function rowLine(row: SweepRow): string {
  const line = [row.path, row.owner, row.cls, row.why, row.command].map((f) => escapeSweepField(f)).join(" | ");
  return [line, ...(row.processes ?? []).map((p) => `  ${formatWorktreeProcess(p)}`)].join("\n");
}

function rowKey(row: Pick<SweepRow, "path" | "cls">): string {
  return `${escapeSweepField(row.path)} | ${row.cls}`;
}

/** Normalize a stored sweep fingerprint (current `path | class` or legacy 5-column `rowLine` format) into canonical `(path + class)` + `error:` lines. */
export function normalizeSweepFingerprint(raw: string): string {
  if (raw === "") return "";
  const lines: string[] = [];
  for (const line of raw.split("\n")) {
    if (line === "" || line.startsWith("  ")) continue;
    if (line.startsWith("error: ")) {
      lines.push(line);
      continue;
    }
    const cols = line.split(" | ");
    if (cols.length === 5 && cols[0] !== undefined && cols[2] !== undefined) {
      lines.push(`${cols[0]} | ${cols[2]}`);
    } else if (cols.length === 2 && cols[0] !== undefined && cols[1] !== undefined) {
      lines.push(`${cols[0]} | ${cols[1]}`);
    } else {
      lines.push(line);
    }
  }
  return lines.join("\n");
}

function byClassThenPath(a: Pick<SweepRow, "path" | "cls">, b: Pick<SweepRow, "path" | "cls">): number {
  return SWEEP_CLASS_ORDER.indexOf(a.cls) - SWEEP_CLASS_ORDER.indexOf(b.cls) || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}

const IDLE_CLASSES = ["OWNER_STOPPED", "SAFE_TO_REMOVE"] as const;

/** What the sweep tells, in the words of an earlier notice (`earlier`, a normalized fingerprint): a tree that notice called idle and only an unplaced
 *  process now keeps from being judged is not news, so it keeps the class it had there (workspaces-31yzx). Everything else is as the notice shows it. */
export function fingerprintAgainst(rendered: Pick<RenderedSweep, "rows" | "errors">, earlier: string): string {
  const known = new Set(earlier.split("\n"));
  return rendered.rows
    .map((row) => ({ path: row.path, cls: (row.heldByUnplaced ? IDLE_CLASSES.find((cls) => known.has(rowKey({ path: row.path, cls }))) : undefined) ?? row.cls }))
    // In the order of the class compared, not the class shown: a held tree must not move among the lines either.
    .sort(byClassThenPath).map(rowKey).concat(rendered.errors.map((e) => `error: ${e}`)).join("\n");
}

/** The notice for one rig. `trigger`, `at`, live/locked counts, and per-row prose are outside the fingerprint; only the listed `(path + class)` set and errors belong to it. */
export function renderSweep(report: SweepReport, trigger: string, at: string, recipientNote: string): RenderedSweep {
  const all = report.repos.flatMap((r) => r.rows);
  // release-7's rule: a LIVE or LOCKED tree holding no process is counted, not listed; a tree holding a process is always listed.
  const unlisted = all.filter((r) => (r.cls === "LIVE" || r.cls === "LOCKED") && !(r.processes?.length ?? 0));
  const live = unlisted.filter((r) => r.cls === "LIVE").length;
  const locked = unlisted.filter((r) => r.cls === "LOCKED").length;
  const candidates = all.filter((r) => !unlisted.includes(r));
  // weaq: an exclusion silences the stale-tree notice only. A tree that holds a process is still listed with its PIDs.
  const isExcluded = (r: SweepRow): boolean => r.excludedByGlob !== undefined && (r.processes?.length ?? 0) === 0;
  const excludedRows = candidates.filter(isExcluded);
  const listedRows = candidates
    .filter((r) => !isExcluded(r))
    .sort(byClassThenPath);

  const globCounts: Map<string, number> = new Map();
  for (const r of excludedRows) {
    const g = r.excludedByGlob;
    if (g === undefined) throw new Error("excluded row is missing excludedByGlob");
    globCounts.set(g, (globCounts.get(g) ?? 0) + 1);
  }
  const sortedGlobs = [...globCounts.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const excludedByGlob: Record<string, number> = Object.fromEntries(sortedGlobs);
  const excludedBreakdown = sortedGlobs.map(([glob, n]) => `${escapeSweepField(glob)}: ${String(n)}`).join(", ");

  const repoErrors = report.repos.flatMap((r) => [
    ...(r.error ? [`repo ${r.repo.mainWorktree}: ${r.error}`] : []),
    ...(r.repo.sweepExcludeBranchError ? [`repo ${r.repo.mainWorktree}: ${r.repo.sweepExcludeBranchError}`] : []),
  ]);
  const errors = [...repoErrors, ...report.errors]
    .map((e) => escapeSweepField(e, SWEEP_FIELD_MAX * 2));
  // Never hide a process behind the ordinary worktree-row cap: every PID must be actionable in the notice.
  const withProcesses = listedRows.filter((r) => (r.processes?.length ?? 0) > 0);
  const ordinary = listedRows.filter((r) => !r.processes?.length);
  const shown = [...withProcesses, ...ordinary.slice(0, Math.max(0, SWEEP_ROWS_MAX - withProcesses.length))].map(rowLine);
  const hidden = listedRows.length - shown.length;
  const fingerprint = fingerprintAgainst({ rows: listedRows, errors }, "");

  const counts = SWEEP_CLASS_ORDER.filter((c) => c !== "LIVE" && c !== "LOCKED")
    .map((c) => [c, listedRows.filter((r) => r.cls === c).length] as const).filter(([, n]) => n > 0)
    .map(([c, n]) => `${c.toLowerCase().replaceAll("_", " ")} ${String(n)}`);
  const rig = escapeSweepField(report.rigName);
  const lockedSummary = locked > 0 ? `, ${String(locked)} kept with git worktree lock` : "";
  const excludedSummary = excludedRows.length > 0 ? `, ${String(excludedRows.length)} excluded by branch glob (${excludedBreakdown})` : "";
  const summary = `${rig}: worktree sweep after ${trigger}: ${String(listedRows.length)} to look at${counts.length ? ` (${counts.join(", ")})` : ""}, ${String(live)} held by a live seat${lockedSummary}${excludedSummary}${errors.length ? `, ${String(errors.length)} error(s)` : ""}`;
  const heldCounts = locked > 0 ? `${String(live)} held by a live seat, ${String(locked)} kept with git worktree lock` : `${String(live)} held by a live seat`;
  const notListed = excludedRows.length > 0
    ? `${heldCounts} and ${String(excludedRows.length)} excluded by branch glob (${excludedBreakdown}) are not listed.`
    : `${heldCounts} are not listed.`;

  const lines = [
    `Worktree sweep of rig ${rig} after ${trigger} (${at}). Report only: nothing was removed, pruned or stopped.`,
    `${String(listedRows.length)} worktree(s) need a look; ${notListed}`,
  ];
  if (listedRows.some((r) => r.processes?.length)) lines.push("Process identities are snapshots; check the start time and parent before stopping each PID. Nothing is stopped automatically.");
  if (shown.length) {
    lines.push("", "path | owner | class | why | command", ...shown);
    if (hidden > 0) lines.push(`… and ${String(hidden)} more row(s) not shown (cap ${String(SWEEP_ROWS_MAX)}).`);
    // Every row but a stray names gc's dry run (or why none can be named), so a notice with one carries the note; it is outside the fingerprint.
    if (listedRows.some((r) => r.cls !== "STRAY")) lines.push("", SWEEP_GC_NOTE);
  }
  if (errors.length) lines.push("", "Errors (each part named here was not swept):", ...errors.map((e) => `- ${e}`));
  if (report.unplaced?.length) lines.push("", `Note: ${unplacedText(report.unplaced)}. No tree is called idle or safe to remove while such a process runs.`);
  lines.push("", recipientNote);
  return { fingerprint, rows: listedRows, errors, summary, body: lines.join("\n"), listed: listedRows.length, live, locked, excluded: excludedRows.length, excludedByGlob };
}

const SWEEP_HEADER_RE = /^Worktree sweep of rig (.+) after .+ \([^)]+\)\. Report only:/;
const SWEEP_ROWS_HEADER = "path | owner | class | why | command";
const SWEEP_ERRORS_HEADER = "Errors (each part named here was not swept):";
const SWEEP_TRUNCATION_RE = /^… and \d+ more row\(s\) not shown \(cap \d+\)\.$/;

/** Recover the escaped rig name and canonical `(path + class)` fingerprint from a previously rendered sweep notice body (workspaces-dl9r, workspaces-ggqr).
 *  Returns null if the body is truncated or unrecognized so we never suppress a notice on incomplete evidence. */
export function extractSweepNoticeKey(body: string): { rigName: string; fingerprint: string } | null {
  const lines = body.split("\n");
  const header = SWEEP_HEADER_RE.exec(lines[0] ?? "");
  const rigName = header?.[1];
  if (rigName === undefined) return null;
  const fingerprintLines: string[] = [];

  const rowsIdx = lines.indexOf(SWEEP_ROWS_HEADER);
  if (rowsIdx >= 0) {
    for (const line of lines.slice(rowsIdx + 1)) {
      if (line === "") break;
      if (SWEEP_TRUNCATION_RE.test(line)) return null;
      if (line.startsWith("  ")) continue;
      const cols = line.split(" | ");
      if (cols.length !== 5 || cols[0] === undefined || cols[2] === undefined) return null;
      fingerprintLines.push(`${cols[0]} | ${cols[2]}`);
    }
  }

  const errorsIdx = lines.indexOf(SWEEP_ERRORS_HEADER);
  if (errorsIdx >= 0) {
    for (const line of lines.slice(errorsIdx + 1)) {
      if (line === "") break;
      if (line.startsWith("- ")) fingerprintLines.push(`error: ${line.slice(2)}`);
    }
  }

  if (fingerprintLines.length === 0) return null;
  return { rigName, fingerprint: fingerprintLines.join("\n") };
}
