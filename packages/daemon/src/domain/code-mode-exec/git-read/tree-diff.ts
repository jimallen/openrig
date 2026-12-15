// workspaces-q0ygw.9a: which paths differ between two trees, in git's walk order. Renames are not detected (the reader's output is
// git's with --no-renames).
import { GitReadError, isTreeMode, type ObjectId, type TreeEntry } from "./git-objects.js";
import type { Repository } from "./repository.js";

export type ChangeStatus = "A" | "D" | "M" | "T";

export interface TreeChange {
  readonly path: string;
  readonly status: ChangeStatus;
  readonly oldMode: string | null;
  readonly newMode: string | null;
  readonly oldId: ObjectId | null;
  readonly newId: ObjectId | null;
}

const MAX_CHANGES = 50_000;

/** git's tree order: a directory sorts as if its name ended in "/". */
function sortKey(entry: TreeEntry): string {
  return isTreeMode(entry.mode) ? `${entry.name}/` : entry.name;
}

function compareKeys(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

/** The kind of object a mode names, for git's type-change rule: a file and a symlink differ in type; 644 and 755 do not. */
function modeKind(mode: string): "file" | "link" | "gitlink" | "tree" {
  if (mode === "120000") return "link";
  if (mode === "160000") return "gitlink";
  if (isTreeMode(mode)) return "tree";
  return "file";
}

export function diffTrees(repo: Repository, oldTree: ObjectId | null, newTree: ObjectId | null): TreeChange[] {
  const out: TreeChange[] = [];
  const push = (change: TreeChange): void => {
    out.push(change);
    if (out.length > MAX_CHANGES) throw new GitReadError("git_budget_exceeded", `the diff has more than ${String(MAX_CHANGES)} changed paths`);
  };
  const addAll = (tree: ObjectId, prefix: string, side: "A" | "D"): void => {
    for (const entry of [...repo.tree(tree)].sort((x, y) => compareKeys(sortKey(x), sortKey(y)))) {
      const path = `${prefix}${entry.name}`;
      if (isTreeMode(entry.mode)) addAll(entry.id, `${path}/`, side);
      else if (side === "A") push({ path, status: "A", oldMode: null, newMode: entry.mode, oldId: null, newId: entry.id });
      else push({ path, status: "D", oldMode: entry.mode, newMode: null, oldId: entry.id, newId: null });
    }
  };
  const walk = (a: ObjectId | null, b: ObjectId | null, prefix: string): void => {
    if (a && b && a.equals(b)) return;
    const left = a ? [...repo.tree(a)].sort((x, y) => compareKeys(sortKey(x), sortKey(y))) : [];
    const right = b ? [...repo.tree(b)].sort((x, y) => compareKeys(sortKey(x), sortKey(y))) : [];
    let i = 0;
    let j = 0;
    while (i < left.length || j < right.length) {
      const l = left[i];
      const r = right[j];
      const cmp = l && r ? compareKeys(sortKey(l), sortKey(r)) : l ? -1 : 1;
      if (l && cmp < 0) {
        const path = `${prefix}${l.name}`;
        if (isTreeMode(l.mode)) addAll(l.id, `${path}/`, "D");
        else push({ path, status: "D", oldMode: l.mode, newMode: null, oldId: l.id, newId: null });
        i++;
      } else if (r && cmp > 0) {
        const path = `${prefix}${r.name}`;
        if (isTreeMode(r.mode)) addAll(r.id, `${path}/`, "A");
        else push({ path, status: "A", oldMode: null, newMode: r.mode, oldId: null, newId: r.id });
        j++;
      } else if (l && r) {
        const path = `${prefix}${l.name}`;
        if (isTreeMode(l.mode)) walk(l.id, r.id, `${path}/`);
        else if (!l.id.equals(r.id) || l.mode !== r.mode) {
          const status: ChangeStatus = modeKind(l.mode) === modeKind(r.mode) ? "M" : "T";
          push({ path, status, oldMode: l.mode, newMode: r.mode, oldId: l.id, newId: r.id });
        }
        i++;
        j++;
      }
    }
  };
  walk(oldTree, newTree, "");
  return out;
}
