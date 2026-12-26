// workspaces-q0ygw.9a: walking history as git's default revision walk does (newest committer date first, ties in insertion order),
// ancestry for merge-base, and abbreviation of object names.
import { GitReadError, HEX_LENGTH, type Commit, type ObjectId } from "./git-objects.js";
import type { Repository } from "./repository.js";

const MAX_WALK = 200_000;

/** git's date-ordered queue: the newest committer date first; equal dates keep insertion order (commit_list_insert_by_date). */
class DateQueue {
  private readonly items: { id: ObjectId; date: number; seq: number }[] = [];
  private seq = 0;

  push(id: ObjectId, date: number): void {
    const item = { id, date, seq: this.seq++ };
    let at = this.items.length;
    while (at > 0) {
      const prev = this.items[at - 1];
      if (!prev || prev.date >= date) break;
      at--;
    }
    this.items.splice(at, 0, item);
  }

  shift(): ObjectId | undefined {
    return this.items.shift()?.id;
  }

  get size(): number {
    return this.items.length;
  }
}

export interface WalkOptions {
  readonly include: readonly ObjectId[];
  readonly exclude: readonly ObjectId[];
  readonly firstParent: boolean;
  /** Commits with a committer date before this (epoch seconds) end the walk along their line. */
  readonly since: number | null;
}

/** Every commit reachable from `from` (inclusive). */
export function ancestors(repo: Repository, from: readonly ObjectId[], firstParent = false): Set<string> {
  const seen: Set<string> = new Set();
  const stack = [...from];
  while (stack.length > 0) {
    const id = stack.pop();
    if (!id || seen.has(id.hex)) continue;
    seen.add(id.hex);
    if (seen.size > MAX_WALK) throw new GitReadError("git_budget_exceeded", `the walk passed ${String(MAX_WALK)} commits`);
    const parents = repo.commit(id).parents;
    for (const parent of firstParent ? parents.slice(0, 1) : parents) stack.push(parent);
  }
  return seen;
}

/** git's default log walk order over include minus everything reachable from exclude. */
export function* walk(repo: Repository, options: WalkOptions): Generator<{ id: ObjectId; commit: Commit }> {
  const excluded = options.exclude.length > 0 ? ancestors(repo, options.exclude) : new Set<string>();
  const seen: Set<string> = new Set();
  const queue = new DateQueue();
  for (const id of options.include) {
    if (seen.has(id.hex) || excluded.has(id.hex)) continue;
    seen.add(id.hex);
    queue.push(id, repo.commit(id).committer.seconds);
  }
  let visited = 0;
  while (queue.size > 0) {
    const id = queue.shift();
    if (!id) break;
    if (++visited > MAX_WALK) throw new GitReadError("git_budget_exceeded", `the walk passed ${String(MAX_WALK)} commits`);
    const commit = repo.commit(id);
    if (options.since !== null && commit.committer.seconds < options.since) continue;
    const parents = options.firstParent ? commit.parents.slice(0, 1) : commit.parents;
    for (const parent of parents) {
      if (seen.has(parent.hex) || excluded.has(parent.hex)) continue;
      seen.add(parent.hex);
      queue.push(parent, repo.commit(parent).committer.seconds);
    }
    yield { id, commit };
  }
}

/** True when `ancestor` is reachable from `descendant` (a commit is its own ancestor, as in `merge-base --is-ancestor`). */
export function isAncestor(repo: Repository, ancestor: ObjectId, descendant: ObjectId): boolean {
  return ancestors(repo, [descendant]).has(ancestor.hex);
}

/**
 * The best common ancestors of two commits: common ancestors that are not ancestors of another common ancestor. Ordered as git
 * prints them for `merge-base --all` (newest committer date first).
 */
export function mergeBases(repo: Repository, a: ObjectId, b: ObjectId): ObjectId[] {
  const fromA = ancestors(repo, [a]);
  const common: ObjectId[] = [];
  const stack = [b];
  const seen: Set<string> = new Set();
  while (stack.length > 0) {
    const id = stack.pop();
    if (!id || seen.has(id.hex)) continue;
    seen.add(id.hex);
    if (fromA.has(id.hex)) {
      common.push(id);
      continue; // a common ancestor's own ancestors are never "best"
    }
    for (const parent of repo.commit(id).parents) stack.push(parent);
  }
  const best = common.filter((candidate) => !common.some((other) => other.hex !== candidate.hex && ancestors(repo, repo.commit(other).parents).has(candidate.hex)));
  return best.sort((x, y) => repo.commit(y).committer.seconds - repo.commit(x).committer.seconds);
}

/** git's automatic abbreviation length for a repository holding about `count` objects (never below 7). */
export function defaultAbbrevLength(count: number): number {
  let bits = 0;
  for (let n = count; n > 0; n = Math.floor(n / 2)) bits++;
  return Math.max(7, Math.ceil(bits / 2));
}

/** The shortest unique abbreviation of `id` that is at least `minimum` digits long. */
export function abbreviate(repo: Repository, id: ObjectId, minimum: number): string {
  const max = HEX_LENGTH[repo.format];
  for (let length = Math.min(minimum, max); length < max; length++) {
    const prefix = id.hex.slice(0, length);
    const sharing = repo.objects.lookAgain(() => {
      const ids = repo.objects.idsWithPrefix(prefix, 2);
      return ids.length > 0 ? ids : null; // the object itself shares its prefix: none at all means that it moved
    });
    if (!sharing?.some((other) => !other.equals(id))) return prefix;
  }
  return id.hex;
}
