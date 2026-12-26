// workspaces-q0ygw.9a: the Repository aggregate. It owns the invariant "a git read runs no program and reads no byte outside the
// workspace root": every file reaches it through RepositoryFiles (whose adapter is confined), and opening refuses, by name, every
// layout that would make git read elsewhere (commondir, alternates) or read differently (grafts, replace refs, includes).
import { GitReadError, ObjectId, parseCommit, parseTag, parseTree, type Commit, type GitObject, type ObjectFormat, type TreeEntry, type ZlibInflater } from "./git-objects.js";
import { parseIndex, type ParsedIndex } from "./git-index.js";
import { ObjectStore } from "./object-store.js";
import { readRepoConfig, type RepoConfig } from "./repo-config.js";
import { RefStore } from "./refs.js";
import type { GitReadBudget, RepositoryFiles } from "./repository-files.js";

const MAX_CONFIG_BYTES = 256 * 1024;
const MAX_SHALLOW_BYTES = 4 * 1024 * 1024;

export class Repository {
  readonly files: RepositoryFiles;
  readonly config: RepoConfig;
  readonly objects: ObjectStore;
  readonly refs: RefStore;
  /** Commits a shallow clone cut off: git treats them as having no parents. */
  private readonly shallow: ReadonlySet<string>;
  private readonly commits: Map<string, Commit> = new Map();
  private readonly budget: GitReadBudget;

  private constructor(files: RepositoryFiles, config: RepoConfig, budget: GitReadBudget, shallow: ReadonlySet<string>, inflater: ZlibInflater) {
    this.files = files;
    this.config = config;
    this.objects = new ObjectStore(files, config.format, budget, inflater);
    this.refs = new RefStore(files, config.format, () => { this.objects.charge(0); });
    this.shallow = shallow;
    this.budget = budget;
  }

  /** The largest object (or work-tree file) one call may read. */
  get maxObjectBytes(): number {
    return this.budget.maxObjectBytes;
  }

  get format(): ObjectFormat {
    return this.config.format;
  }

  static open(files: RepositoryFiles, budget: GitReadBudget, inflater: ZlibInflater): Repository {
    // R8/R17: a repository that borrows objects or its whole store from elsewhere is refused, never followed.
    if (files.gitFileSize("commondir") !== null) throw new GitReadError("git_repo_denied", "the repository is a linked worktree (commondir); the reader reads only a repository inside the workspace");
    if (files.gitFileSize("objects/info/alternates") !== null) throw new GitReadError("git_repo_denied", "the repository borrows objects through alternates; the reader does not follow them");
    if (files.gitFileSize("objects/info/http-alternates") !== null) throw new GitReadError("git_repo_denied", "the repository borrows objects through http-alternates");
    if (files.gitFileSize("info/grafts") !== null) throw new GitReadError("git_repo_unsupported", "the repository uses grafts");
    if (files.listGitDir("reftable", 1) !== null) throw new GitReadError("git_repo_unsupported", "the repository stores refs in a reftable");
    const configBytes = files.readGitFile("config", MAX_CONFIG_BYTES);
    if (!configBytes) throw new GitReadError("git_read_failed", "the repository has no config");
    const config = readRepoConfig(configBytes.toString("utf8"));
    const shallowBytes = files.readGitFile("shallow", MAX_SHALLOW_BYTES);
    const shallow: Set<string> = new Set();
    for (const line of shallowBytes?.toString("utf8").split("\n") ?? []) {
      const id = ObjectId.parse(line.trim(), config.format);
      if (id) shallow.add(id.hex);
    }
    const repository = new Repository(files, config, budget, shallow, inflater);
    // Replace refs change what every object read returns; the reader would silently disagree with git, so it refuses them.
    if (repository.refs.list("refs/replace/").length > 0) throw new GitReadError("git_repo_unsupported", "the repository uses replace refs");
    return repository;
  }

  /** The index (`.git/index`), charged to the call's byte budget; null when the repository has none (no commit staged yet). */
  index(): ParsedIndex | null {
    const bytes = this.files.readGitFile("index", this.budget.maxBytesRead);
    if (bytes === null) return null;
    this.objects.charge(bytes.length);
    return parseIndex(bytes, this.format);
  }

  read(id: ObjectId): GitObject {
    return this.objects.read(id);
  }

  commit(id: ObjectId): Commit {
    const cached = this.commits.get(id.hex);
    if (cached) return cached;
    const object = this.read(id);
    if (object.type !== "commit") throw new GitReadError("git_rev_invalid", `${id.hex} is a ${object.type}, not a commit`);
    const parsed = parseCommit(object.body, this.format);
    const commit = this.shallow.has(id.hex) ? { ...parsed, parents: [] } : parsed;
    this.commits.set(id.hex, commit);
    return commit;
  }

  tree(id: ObjectId): TreeEntry[] {
    const object = this.read(id);
    if (object.type !== "tree") throw new GitReadError("git_rev_invalid", `${id.hex} is a ${object.type}, not a tree`);
    return parseTree(object.body, this.format);
  }

  /** Follow tags until a non-tag object. */
  peel(id: ObjectId): { id: ObjectId; object: GitObject } {
    let current = id;
    for (let depth = 0; depth < 32; depth++) {
      const object = this.read(current);
      if (object.type !== "tag") return { id: current, object };
      current = parseTag(object.body, this.format).object;
    }
    throw new GitReadError("git_read_failed", "a tag chain is deeper than 32");
  }

  /** Peel to a commit, or refuse when the object is not one. */
  peelToCommit(id: ObjectId): ObjectId {
    const peeled = this.peel(id);
    if (peeled.object.type !== "commit") throw new GitReadError("git_rev_invalid", `${id.hex} does not name a commit`);
    return peeled.id;
  }

  /** Peel to a tree: a commit's tree, or the tree itself. */
  peelToTree(id: ObjectId): ObjectId {
    const peeled = this.peel(id);
    if (peeled.object.type === "tree") return peeled.id;
    if (peeled.object.type === "commit") return this.commit(peeled.id).tree;
    throw new GitReadError("git_rev_invalid", `${id.hex} does not name a tree`);
  }

  /** The entry at `path` (slash-separated) inside `tree`, or null. */
  entryAt(tree: ObjectId, path: string): TreeEntry | null {
    const parts = path.split("/").filter((part) => part !== "");
    let current = tree;
    let found: TreeEntry | null = null;
    for (const [index, part] of parts.entries()) {
      found = this.tree(current).find((entry) => entry.name === part) ?? null;
      if (!found) return null;
      if (index < parts.length - 1) {
        if (found.mode !== "40000") return null;
        current = found.id;
      }
    }
    return found;
  }
}
