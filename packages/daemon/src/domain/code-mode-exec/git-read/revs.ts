// workspaces-q0ygw.9a: revision expressions, the subset the Phase 2 verbs accept: a full or short object name, a ref (git's dwim
// order), `@`, and any chain of `~N`, `^N`, `^{type}` and `^{}`. Reflog (`@{...}`), `:/text` and other forms are refused by name.
import { GitReadError, ObjectId, firstMatch } from "./git-objects.js";
import { dwimRef } from "./refs.js";
import type { Repository } from "./repository.js";
import { refuseSecretPath } from "./visible-paths.js";

const MIN_SHORT_HEX = 4;
const MAX_REV_CHARS = 512;
const MAX_STEP = 10_000;
const MAX_PREFIX_CANDIDATES = 64;
const NAMED_BY_ID: ReadonlySet<string> = new Set(["commit", "tag"]);

/** Resolve the base of a revision: a full id, a ref, or a unique short id (refs win over short ids, as in git). */
export function resolveBase(repo: Repository, text: string): ObjectId {
  const name = text === "@" ? "HEAD" : text;
  const full = ObjectId.parse(name, repo.format);
  if (full) return full;
  const ref = dwimRef(repo.refs, name);
  if (ref) {
    const id = repo.refs.resolve(ref);
    if (!id) throw new GitReadError("git_rev_invalid", `${text} names a branch with no commits yet`);
    return id;
  }
  if (name.length >= MIN_SHORT_HEX && /^[0-9a-fA-F]+$/.test(name)) {
    // C2: a short id expands only to a commit or a tag, so a prefix can never recover a blob's or a tree's full id.
    const named = repo.objects.lookAgain(() => {
      const matches = repo.objects.idsWithPrefix(name.toLowerCase(), MAX_PREFIX_CANDIDATES);
      const [first, second] = matches.filter((id) => NAMED_BY_ID.has(repo.objects.typeOf(id) ?? ""));
      if (matches.length >= MAX_PREFIX_CANDIDATES || second) throw new GitReadError("git_rev_invalid", `short object id ${text} is ambiguous`);
      return first ?? null;
    });
    if (named) return named;
  }
  throw new GitReadError("git_rev_invalid", `unknown revision ${text}`);
}

/**
 * workspaces-q0ygw.9a, C2 (verify-sec N1): a blob or a tree is read only through `<rev>:<path>`, where the secret-file
 * denylist checks the path, or as a commit's root tree. An id, a ref or a peeled tag that names anything else - a blob, a
 * tree, or no object at all - gets this one refusal, so the answer does not tell a hidden object from an absent one.
 */
function hiddenObject(text: string): GitReadError {
  return new GitReadError("git_rev_invalid", `${text} names no commit or tag; a blob or a tree is read as <rev>:<path>`);
}

function namedObject(repo: Repository, id: ObjectId, text: string): ObjectId {
  // verify-sec N4: the type comes from the object's header, so a hidden object costs the same whatever its size.
  if (!NAMED_BY_ID.has(repo.objects.typeOf(id) ?? "")) throw hiddenObject(text);
  return id;
}

const PEEL_TYPES = ["commit", "tree", "blob", "tag", ""] as const;
type PeelType = (typeof PEEL_TYPES)[number];
type Step = { readonly op: "~" | "^"; readonly n: number } | { readonly op: "peel"; readonly type: PeelType };

function splitRev(text: string): { base: string; steps: Step[] } {
  if (text.length === 0 || text.length > MAX_REV_CHARS) throw new GitReadError("git_rev_invalid", "a revision is empty or too long");
  if (text.includes("@{") || text.startsWith(":") || text.startsWith("-") || text.includes("..")) {
    throw new GitReadError("git_rev_invalid", `revision form ${text} is not read (reflog, :/text, ranges and options are refused here)`);
  }
  const first = text.search(/[~^]/);
  const base = first === -1 ? text : text.slice(0, first);
  const rest = first === -1 ? "" : text.slice(first);
  if (base === "") throw new GitReadError("git_rev_invalid", `revision ${text} has no base`);
  const steps: Step[] = [];
  const pattern = /^(?:\^\{(commit|tree|blob|tag|)\}|([~^])(\d*))/;
  let at = 0;
  while (at < rest.length) {
    const match = firstMatch(rest.slice(at), pattern);
    if (!match) throw new GitReadError("git_rev_invalid", `revision ${text} has a suffix the reader does not read`);
    const peelType = PEEL_TYPES.find((type) => type === match[1]);
    if (peelType !== undefined) steps.push({ op: "peel", type: peelType });
    else {
      const n = match[3] === "" || match[3] === undefined ? 1 : Number(match[3]);
      if (n > MAX_STEP) throw new GitReadError("git_rev_invalid", `revision ${text} steps too far`);
      steps.push({ op: match[2] === "~" ? "~" : "^", n });
    }
    at += match[0].length;
  }
  return { base, steps };
}

/** Resolve a revision expression to an object id. */
export function resolveRev(repo: Repository, text: string): ObjectId {
  const { base, steps } = splitRev(text);
  let id = namedObject(repo, resolveBase(repo, base), text);
  let before = id;
  for (const step of steps) {
    before = id;
    if (step.op === "peel") {
      if (step.type === "") id = repo.peel(id).id;
      else if (step.type === "commit") id = repo.peelToCommit(id);
      else if (step.type === "tree") id = repo.peelToTree(id);
      else {
        const peeled = step.type === "tag" ? { id, object: repo.read(id) } : repo.peel(id);
        if (peeled.object.type !== step.type) throw new GitReadError("git_rev_invalid", `${text} does not name a ${step.type}`);
        id = peeled.id;
      }
    } else if (step.op === "~") {
      id = repo.peelToCommit(id);
      for (let i = 0; i < step.n; i++) {
        const parent = repo.commit(id).parents[0];
        if (!parent) throw new GitReadError("git_rev_invalid", `${text} steps past the first commit`);
        id = parent;
      }
    } else {
      id = repo.peelToCommit(id);
      if (step.n > 0) {
        const parent = repo.commit(id).parents[step.n - 1];
        if (!parent) throw new GitReadError("git_rev_invalid", `${text} names a parent the commit does not have`);
        id = parent;
      }
    }
  }
  const type = repo.objects.typeOf(id);
  if (type === null || type === "blob") throw hiddenObject(text);
  if (type === "tree" && repo.peel(before).object.type !== "commit") throw hiddenObject(text);
  return id;
}

/** `<rev>:<path>`: the object at a path in a revision's tree. An empty path names the tree itself. */
export function resolveRevPath(repo: Repository, text: string): { id: ObjectId; mode: string; path: string } {
  const colon = text.indexOf(":");
  const rev = text.slice(0, colon);
  const path = text.slice(colon + 1).replace(/^\.?\//, "");
  // `:<path>` (no revision) names the index entry in git; index reads are 9b, so it is refused here rather than read as HEAD.
  if (rev === "") throw new GitReadError("git_rev_invalid", "`:<path>` (an index entry) is not read; name a revision, e.g. HEAD:<path>");
  if (path.split("/").some((part) => part === ".." || part === ".")) throw new GitReadError("git_rev_invalid", `path ${path} is not read`);
  // C2: refused before the lookup, so a secret path that does not exist answers exactly like one that does.
  refuseSecretPath(path);
  const tree = repo.peelToTree(resolveRev(repo, rev));
  if (path === "") return { id: tree, mode: "40000", path };
  const entry = repo.entryAt(tree, path);
  if (!entry) throw new GitReadError("git_rev_invalid", `path ${path} does not exist in ${rev}`);
  return { id: entry.id, mode: entry.mode, path };
}
