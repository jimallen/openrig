// workspaces-7c2: the catalog git judgement (workspaces-g9q) as a domain core, driven only through in-memory fakes of its two outbound
// ports: the path judge (PathJudgeIo) and CatalogRepositoryReads (git's answer, real paths, entries, listings, file text). Every path lives
// under /fake-7c2, which exists on no host, so a read that bypassed a port would fail or answer differently; each row also records
// the reads it saw. The real-git rows stay in skill-catalog-git-judged.test.ts.
import type { GuardedReadOps } from "../src/domain/credential-file.js";
import { lstatSync, type Stats } from "node:fs";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import type { PathJudgeIo } from "../src/domain/provider/codex/codex-mcp-servers.js";
import type { CatalogRepositoryReads, GitDirectoryAnswer } from "../src/domain/skill/skill-catalog-repository-reads.js";
import type { CatalogTreeReads } from "../src/domain/skill/skill-catalog-tree-reads.js";
import { catalogGitDirs, catalogGitProblem } from "../src/domain/skill/skill-catalog.js";
const noGuardedRead = (): never => { throw new Error("this judgement reads no guarded file"); };
const NO_GUARDED_READ: GuardedReadOps = { realpath: noGuardedRead, openNoFollow: noGuardedRead, fstat: noGuardedRead, read: noGuardedRead, close: noGuardedRead, pathIdentity: noGuardedRead };

const ME = 1000;

const notAsked = (question: string) => (): never => { throw new Error(`the git judgement asked a repository question: ${question}`); };
const REPOSITORY_QUESTIONS_NOT_ASKED: Omit<CatalogRepositoryReads, "gitDirectories"> = {
  repositoryRoot: notAsked("repositoryRoot"), changedPaths: notAsked("changedPaths"), headRevision: notAsked("headRevision"),
  committedText: notAsked("committedText"), isIgnored: notAsked("isIgnored"), isTracked: notAsked("isTracked"),
};
const OTHER = 4242;
const S_IFDIR = 0o040000;
const S_IFREG = 0o100000;
const S_IFLNK = 0o120000;

interface FakeEntry { kind: "dir" | "file" | "link"; mode?: number; uid?: number; text?: string }

/** A real Stats object (its isDirectory and the like read `mode`), carrying the fake entry's type, mode and owner. */
function statsOf(entry: FakeEntry): Stats {
  const st = lstatSync(tmpdir());
  const type = entry.kind === "dir" ? S_IFDIR : entry.kind === "file" ? S_IFREG : S_IFLNK;
  st.mode = type | (entry.mode ?? (entry.kind === "dir" ? 0o755 : 0o644));
  st.uid = entry.uid ?? ME;
  return st;
}

function enoent(p: string): Error {
  return Object.assign(new Error(`ENOENT: no such file or directory, '${p}'`), { code: "ENOENT" });
}

/** An in-memory world: `tree` maps absolute paths to entries (every folder up to `/` must be named); `git` is git's answer. */
function world(tree: Record<string, FakeEntry>, git: GitDirectoryAnswer, opts: { realpaths?: Record<string, string> } = {}) {
  const seen: string[] = [];
  const entry = (p: string): FakeEntry => {
    const e = tree[p];
    if (!e) throw enoent(p);
    return e;
  };
  const real = (p: string): string => {
    const mapped = opts.realpaths?.[p];
    if (mapped !== undefined) return mapped;
    entry(p);
    return p;
  };
  const io: PathJudgeIo = {
    lstat: (p) => { seen.push(`lstat ${p}`); return statsOf(entry(p)); },
    stat: (p) => { seen.push(`stat ${p}`); return statsOf(entry(real(p))); },
    realpath: (p) => { seen.push(`realpath ${p}`); return real(p); },
    resolve: (p) => { seen.push(`resolve ${p}`); return { kind: "read", value: real(p) }; },
    uid: () => ME,
    tempRoots: () => [],
    exists: () => { throw new Error("this judgement reads no file existence"); },
    isExecutable: () => { throw new Error("this judgement reads no execute bit"); },
    readBytes: () => { throw new Error("this judgement reads no file bytes"); },
    guardedRead: NO_GUARDED_READ,
  };
  const reads: CatalogRepositoryReads = {
    gitDirectories: (root) => { seen.push(`git ${root}`); return git; },
    // workspaces-vo33: the judgement asks none of the other repository questions; a fake that answered would hide a call that should not happen.
    ...REPOSITORY_QUESTIONS_NOT_ASKED,
  };
  // workspaces-je62: the file-system half is the tree port's: real paths, entries, listings and file text.
  const treeNotAsked = (question: string) => (): never => { throw new Error(`the git judgement asked a tree question: ${question}`); };
  const files: CatalogTreeReads = {
    realpath: (p) => { seen.push(`reads.realpath ${p}`); return real(p); },
    hasEntry: (p) => { seen.push(`reads.hasEntry ${p}`); return tree[p] !== undefined; },
    readEntries: (p) => {
      seen.push(`reads.listFolder ${p}`);
      if (entry(p).kind !== "dir") throw enoent(p);
      const prefix = p === "/" ? "/" : `${p}/`;
      return Object.keys(tree).filter((k) => k.startsWith(prefix) && k !== p && !k.slice(prefix.length).includes("/")).map((k) => k.slice(prefix.length)).sort()
        .map((name) => ({ name, isDirectory: () => tree[`${prefix}${name}`]?.kind === "dir" }));
    },
    readText: (p) => { seen.push(`reads.readText ${p}`); const e = entry(p); if (e.kind !== "file") throw enoent(p); return e.text ?? ""; },
    pathExists: treeNotAsked("pathExists"), lstat: treeNotAsked("lstat"), readBytes: treeNotAsked("readBytes"),
    kindOfEntry: treeNotAsked("kindOfEntry"), kindFollowingLinks: treeNotAsked("kindFollowingLinks"),
  };
  return { io, reads, tree: files, seen };
}

/** The folders from `/` down to /fake-7c2/repo, all protected, and a protected repository at /fake-7c2/repo/.git. */
function repoTree(extra: Record<string, FakeEntry> = {}): Record<string, FakeEntry> {
  return {
    "/": { kind: "dir" },
    "/fake-7c2": { kind: "dir" },
    "/fake-7c2/repo": { kind: "dir" },
    "/fake-7c2/repo/skills": { kind: "dir" },
    "/fake-7c2/repo/.git": { kind: "dir" },
    "/fake-7c2/repo/.git/config": { kind: "file" },
    "/fake-7c2/repo/.git/HEAD": { kind: "file" },
    "/fake-7c2/repo/.git/objects": { kind: "dir" },
    "/fake-7c2/repo/.git/objects/ab": { kind: "dir" },
    "/fake-7c2/repo/.git/objects/ab/cdef": { kind: "file" },
    ...extra,
  };
}

const CATALOG = "/fake-7c2/repo/skills";
const GIT_DIR = "/fake-7c2/repo/.git";
const ANSWERED: GitDirectoryAnswer = { kind: "answered", gitDir: GIT_DIR, commonDir: GIT_DIR };
const REPOSITORY = { kind: "repository", gitDir: GIT_DIR, commonDir: GIT_DIR } as const;

describe("the catalog git judgement reads only through its ports (workspaces-7c2)", () => {
  describe("where the git directory is: git's answer, judged", () => {
    it("the port's typed answer names the git directory and the common directory; git is asked once, in the catalog root (workspaces-9a80x: no git stdout reaches the domain)", () => {
      const w = world(repoTree(), ANSWERED);
      expect(catalogGitDirs(CATALOG, w.reads, w.tree)).toEqual(REPOSITORY);
      expect(w.seen).toEqual([`git ${CATALOG}`]);
    });

    it("a linked worktree's answer keeps each directory in its place: the worktree's git directory and the main repository's common one", () => {
      const worktreeGitDir = "/fake-7c2/repo/.git/worktrees/w";
      const w = world(repoTree(), { kind: "answered", gitDir: worktreeGitDir, commonDir: GIT_DIR });
      expect(catalogGitDirs(CATALOG, w.reads, w.tree)).toEqual({ kind: "repository", gitDir: worktreeGitDir, commonDir: GIT_DIR });
    });

    it("an answer that names no git directory (the adapter's failed answer) is unresolved, not a repository, with git's reason", () => {
      const w = world(repoTree(), { kind: "failed", reason: "git named no git directory" });
      expect(catalogGitDirs(CATALOG, w.reads, w.tree)).toEqual({ kind: "unresolved", why: "git named no git directory" });
    });

    it("'not a git repository' with no .git entry from the root up is none", () => {
      const tree = Object.fromEntries(Object.entries(repoTree()).filter(([name]) => name !== GIT_DIR));
      const w = world(tree, { kind: "not_repository", reason: "fatal: not a git repository (or any of the parent directories): .git" });
      expect(catalogGitDirs(CATALOG, w.reads, w.tree)).toEqual({ kind: "none" });
      expect(w.seen.filter((s) => s.startsWith("reads.hasEntry"))).toEqual([
        "reads.hasEntry /fake-7c2/repo/skills/.git", "reads.hasEntry /fake-7c2/repo/.git", "reads.hasEntry /fake-7c2/.git", "reads.hasEntry /.git",
      ]);
    });

    it("a plain folder stays outside git when git's no-repository diagnostic uses different words", () => {
      const tree = Object.fromEntries(Object.entries(repoTree()).filter(([name]) => name !== GIT_DIR));
      const w = world(tree, { kind: "not_repository", reason: "fatal: kein Git-Repository (oder eines der Elternverzeichnisse): .git" });
      expect(catalogGitDirs(CATALOG, w.reads, w.tree)).toEqual({ kind: "none" });
    });

    it("an unrecognised git failure stays unresolved even when the folder has no .git entry", () => {
      const tree = Object.fromEntries(Object.entries(repoTree()).filter(([name]) => name !== GIT_DIR));
      const w = world(tree, { kind: "failed", reason: "fatal: kein Git-Repository" });
      expect(catalogGitDirs(CATALOG, w.reads, w.tree)).toEqual({ kind: "unresolved", why: "fatal: kein Git-Repository" });
    });

    it("'not a git repository' with a .git entry above the root is unresolved, naming git's first line (verify-sec2 F2)", () => {
      const w = world(repoTree(), { kind: "not_repository", reason: "fatal: not a git repository: /fake-7c2/repo/.git" });
      expect(catalogGitDirs(CATALOG, w.reads, w.tree)).toEqual({ kind: "unresolved", why: "fatal: not a git repository: /fake-7c2/repo/.git" });
    });

    it("any other failure is unresolved, named by git's first line, or by the failure's message when git wrote nothing", () => {
      const w1 = world(repoTree(), { kind: "failed", reason: "fatal: bad config line 7 in file .git/config" });
      expect(catalogGitDirs(CATALOG, w1.reads, w1.tree)).toEqual({ kind: "unresolved", why: "fatal: bad config line 7 in file .git/config" });
      const w2 = world(repoTree(), { kind: "failed", reason: "spawn git ENOENT" });
      expect(catalogGitDirs(CATALOG, w2.reads, w2.tree)).toEqual({ kind: "unresolved", why: "spawn git ENOENT" });
    });
  });

  describe("whether another user could change it: the tree, judged", () => {
    it("control: a protected git directory is no problem, and every listing went through the port", () => {
      const w = world(repoTree(), ANSWERED);
      expect(catalogGitProblem(CATALOG, w.reads, w.tree, w.io, undefined, undefined)).toBeNull();
      expect(w.seen).toContain(`git ${CATALOG}`);
      expect(w.seen).toContain("reads.listFolder /fake-7c2/repo/.git/objects/ab");
      expect(w.seen).toContain("reads.readText /fake-7c2/repo/.git/objects/info/alternates");
    });

    it("a file deep in the object store writable by its group is named", () => {
      const w = world(repoTree({ "/fake-7c2/repo/.git/objects/ab/cdef": { kind: "file", mode: 0o664 } }), ANSWERED);
      expect(catalogGitProblem(CATALOG, w.reads, w.tree, w.io, undefined, REPOSITORY))
        .toBe(`the managed skill catalog's git directory ${GIT_DIR} is not protected: /fake-7c2/repo/.git/objects/ab/cdef is writable by group or others`);
    });

    it("an entry owned by another user, and a link, are each named", () => {
      const owned = world(repoTree({ "/fake-7c2/repo/.git/HEAD": { kind: "file", uid: OTHER } }), ANSWERED);
      expect(catalogGitProblem(CATALOG, owned.reads, owned.tree, owned.io, undefined, REPOSITORY)).toContain(`/fake-7c2/repo/.git/HEAD is owned by uid ${String(OTHER)}`);
      const linked = world(repoTree({ "/fake-7c2/repo/.git/hooks": { kind: "link" } }), ANSWERED);
      expect(catalogGitProblem(CATALOG, linked.reads, linked.tree, linked.io, undefined, REPOSITORY)).toContain("/fake-7c2/repo/.git/hooks is a link");
    });

    it("a store borrowed through objects/info/alternates is judged too", () => {
      const w = world(repoTree({
        "/fake-7c2/repo/.git/objects/info": { kind: "dir" },
        "/fake-7c2/repo/.git/objects/info/alternates": { kind: "file", text: "# borrowed\n/fake-7c2/lender/objects\n" },
        "/fake-7c2/lender": { kind: "dir" },
        "/fake-7c2/lender/objects": { kind: "dir" },
        "/fake-7c2/lender/objects/pack": { kind: "dir", mode: 0o757 },
      }), ANSWERED);
      expect(catalogGitProblem(CATALOG, w.reads, w.tree, w.io, undefined, REPOSITORY)).toBe(
        "an object store the managed skill catalog's repository borrows (objects/info/alternates) /fake-7c2/lender/objects is not protected:"
        + " /fake-7c2/lender/objects/pack is writable by group or others");
    });

    it("inside the OpenRig home the git directory's own tree is waived, but a store outside it that it borrows is judged (verify-sec2 F3)", () => {
      const home = "/fake-7c2/repo";
      const waived = world(repoTree({ "/fake-7c2/repo/.git/objects/ab/cdef": { kind: "file", mode: 0o666 } }), ANSWERED);
      expect(catalogGitProblem(CATALOG, waived.reads, waived.tree, waived.io, home, REPOSITORY)).toBeNull();
      const borrowed = world(repoTree({
        "/fake-7c2/repo/.git/objects/info": { kind: "dir" },
        "/fake-7c2/repo/.git/objects/info/alternates": { kind: "file", text: "/fake-7c2/lender/objects\n" },
        "/fake-7c2/lender": { kind: "dir" },
        "/fake-7c2/lender/objects": { kind: "dir", mode: 0o775 },
      }), ANSWERED);
      expect(catalogGitProblem(CATALOG, borrowed.reads, borrowed.tree, borrowed.io, home, REPOSITORY)).toContain("/fake-7c2/lender/objects is writable by group or others");
    });

    it("a repository git could not resolve is a problem; one git says does not exist is not", () => {
      const unresolved = world(repoTree(), { kind: "failed", reason: "fatal: bad config line 7" });
      expect(catalogGitProblem(CATALOG, unresolved.reads, unresolved.tree, unresolved.io, undefined, undefined))
        .toBe(`the managed skill catalog root ${CATALOG} is in a git repository git could not resolve (fatal: bad config line 7), so it cannot be judged`);
      const tree = Object.fromEntries(Object.entries(repoTree()).filter(([name]) => name !== GIT_DIR));
      const none = world(tree, { kind: "not_repository", reason: "fatal: not a git repository" });
      expect(catalogGitProblem(CATALOG, none.reads, none.tree, none.io, undefined, undefined)).toBeNull();
    });
  });
});
