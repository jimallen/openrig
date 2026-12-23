// workspaces-wm5tu: which repository a seat's Code Mode reads. By house layout a seat works in <repository>/.workspaces/<seat>, and that
// repository's linked worktrees live in <repository>/.rig-worktrees. Pure path rules: an adapter proves the paths on disk.
import path from "node:path";
import { GitReadError } from "./git-read/git-objects.js";
import { isSecretPath } from "./policy.js";

const SEAT_FOLDERS_DIR = ".workspaces";
const RIG_WORKTREES_DIR = ".rig-worktrees";

/**
 * The repository root a seat root names by the house layout, or null when the seat is not in <repository>/.workspaces/<seat>. A
 * folder that is, or holds, the home directory is never one: it would open every other project and the user's own files.
 */
export function repositoryOfSeatLayout(seatRoot: string, homeDirectory: string): string | null {
  const seatFolders = path.dirname(seatRoot);
  if (path.basename(seatFolders) !== SEAT_FOLDERS_DIR) return null;
  const repository = path.dirname(seatFolders);
  return isAtOrUnder(repository, homeDirectory) ? null : repository;
}

/** True when `candidate` is `root` or lies under it. */
export function isAtOrUnder(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/** True when `candidate` is a folder inside the repository's .rig-worktrees. */
export function isRigWorktreePath(repositoryRoot: string, candidate: string): boolean {
  const worktrees = path.join(repositoryRoot, RIG_WORKTREES_DIR);
  return candidate !== worktrees && isAtOrUnder(worktrees, candidate);
}

/** The seat, its enclosing repository, and whether the seat folder has metadata of its own. */
export interface SeatRepositories {
  readonly seatRoot: string;
  readonly repository: string;
  readonly seatHasOwn: boolean;
}

export interface SeatGitCall {
  /** The root whose repository is read, or a linked worktree of the enclosing repository. */
  readonly target: { readonly kind: "root" | "linked_worktree"; readonly path: string };
  readonly argv: readonly string[];
}

/**
 * Which repository a seat's call reads: its own when it has one, else the enclosing one, read as from its root. A leading
 * `-C <dir>` names the enclosing repository or one of its .rig-worktrees trees, and nothing else.
 */
export function seatGitCall(seat: SeatRepositories, argv: readonly string[]): SeatGitCall {
  const byDefault = { kind: "root", path: seat.seatHasOwn ? seat.seatRoot : seat.repository } as const;
  if (argv[0] !== "-C") return { target: byDefault, argv };
  const dir = argv[1];
  if (dir === undefined || dir === "") throw new GitReadError("git_verb_refused", "-C needs a directory");
  if (isSecretPath(dir)) throw new GitReadError("git_repo_denied", `-C "${dir}" matches the secret-file denylist`);
  const named = path.resolve(seat.seatRoot, dir);
  const rest = argv.slice(2);
  if (named === seat.seatRoot) return { target: byDefault, argv: rest };
  if (named === seat.repository) return { target: { kind: "root", path: named }, argv: rest };
  if (isRigWorktreePath(seat.repository, named)) return { target: { kind: "linked_worktree", path: named }, argv: rest };
  throw new GitReadError("git_repo_denied", "-C names the seat's repository root or one of its .rig-worktrees trees");
}

/**
 * The repository's own folders of seats and worktrees. A listing of the repository leaves them out: each worktree is another copy
 * of the project, and the copies would use up the listing's entry limit. Naming one of them lists it.
 */
export function isRepositoryCopiesDir(relativeToRepository: string): boolean {
  return relativeToRepository === SEAT_FOLDERS_DIR || relativeToRepository === RIG_WORKTREES_DIR;
}
