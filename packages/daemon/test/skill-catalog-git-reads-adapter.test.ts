// workspaces-7c2: the node adapter of the catalog git judgement's CatalogRepositoryReads port answers as git and the file system do, over
// real temporary repositories. The domain's test-only fallback is the adapter's twin (the domain cannot import an adapter), so the
// same contract runs against both: if either drifts, its rows fail.
import { execFileSync } from "node:child_process";
import { hermeticGitEnv } from "./helpers/hermetic-git-env.js";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { gitDirectoriesFromRevParse, gitDirectoryFailure, NODE_CATALOG_GIT_READS } from "../src/adapters/skill-catalog-git-reads.js";
import type { CatalogRepositoryReads } from "../src/domain/skill/skill-catalog-repository-reads.js";
import { catalogGitDirs } from "../src/domain/skill/skill-catalog.js";
import { NODE_CATALOG_TREE_READS } from "../src/adapters/skill-catalog-tree-reads.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function scratch(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "openrig-7c2-")));
  roots.push(root);
  return root;
}
const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-C", cwd, ...args], { encoding: "utf8", env: hermeticGitEnv() }).trim();

/** The adapter, through the core (workspaces-jda9: the test-only fallback it was once compared with is gone). */
const contracts: [string, (root: string) => ReturnType<typeof catalogGitDirs>][] = [
  ["the adapter", (root) => catalogGitDirs(root, NODE_CATALOG_GIT_READS, NODE_CATALOG_TREE_READS)],
];

describe("the catalog git reads adapter answers as git and the file system do (workspaces-7c2)", () => {
  for (const [who, dirsOf] of contracts) {
    it(`${who}: a repository's git directory and common directory, as git names them`, () => {
      const repo = join(scratch(), "repo");
      git(tmpdir(), "init", "-q", repo);
      mkdirSync(join(repo, "skills"));
      expect(dirsOf(join(repo, "skills"))).toEqual({ kind: "repository", gitDir: join(repo, ".git"), commonDir: join(repo, ".git") });
    });

    it(`${who}: a folder in no repository is none, and one under a .git entry git cannot read is unresolved`, () => {
      const root = scratch();
      mkdirSync(join(root, "plain"));
      expect(dirsOf(join(root, "plain"))).toEqual({ kind: "none" });
      writeFileSync(join(root, ".git"), "not a gitdir pointer\n");
      const dirs = dirsOf(join(root, "plain"));
      expect(dirs.kind).toBe("unresolved");
      if (dirs.kind === "unresolved") expect(dirs.why).toMatch(/^fatal: /);
    });
  }

  it("workspaces-9a80x: git's rev-parse output is read here, at the edge: two lines are the typed directories, fewer is a failed answer", () => {
    expect(gitDirectoriesFromRevParse("/r/.git\n/r/.git\n")).toEqual({ kind: "answered", gitDir: "/r/.git", commonDir: "/r/.git" });
    expect(gitDirectoriesFromRevParse("/w/.git/worktrees/w\n/r/.git\n")).toEqual({ kind: "answered", gitDir: "/w/.git/worktrees/w", commonDir: "/r/.git" });
    expect(gitDirectoriesFromRevParse("/r/.git\n")).toEqual({ kind: "failed", reason: "git named no git directory" });
    expect(gitDirectoriesFromRevParse("")).toEqual({ kind: "failed", reason: "git named no git directory" });
    expect(gitDirectoriesFromRevParse("\n/r/.git\n")).toEqual({ kind: "failed", reason: "git named no git directory" });
  });

  it("workspaces-9a80x: the real adapter answers a repository and a linked worktree with typed directories, not git's output", () => {
    const repo = join(scratch(), "repo");
    git(tmpdir(), "init", "-q", repo);
    git(repo, "-c", "user.name=T", "-c", "user.email=t@openrig.invalid", "commit", "-q", "--allow-empty", "-m", "one");
    expect(NODE_CATALOG_GIT_READS.gitDirectories(repo)).toEqual({ kind: "answered", gitDir: join(repo, ".git"), commonDir: join(repo, ".git") });
    const tree = join(scratch(), "tree");
    git(repo, "worktree", "add", "-q", tree);
    expect(NODE_CATALOG_GIT_READS.gitDirectories(tree)).toEqual({ kind: "answered", gitDir: join(repo, ".git", "worktrees", "tree"), commonDir: join(repo, ".git") });
  });

  it("a real plain folder gets a typed no-repository answer rather than a diagnostic the domain must parse", () => {
    const plain = join(scratch(), "plain");
    mkdirSync(plain);
    const answer = NODE_CATALOG_GIT_READS.gitDirectories(plain);
    expect(answer.kind).toBe("not_repository");
    if (answer.kind === "not_repository") expect(answer.reason).toMatch(/^fatal: /);
  });

  it("a missing folder is an unrecognised git failure, not a no-repository answer", () => {
    const answer = NODE_CATALOG_GIT_READS.gitDirectories(join(scratch(), "missing"));
    expect(answer.kind).toBe("failed");
    if (answer.kind === "failed") expect(answer.reason).toMatch(/^fatal: /);
  });

  it("only the C-locale no-repository diagnostic with git's expected exit status is recognized; other failures stay closed", () => {
    const notRepo = gitDirectoryFailure({ status: 128, stderr: "fatal: not a git repository (or any of the parent directories): .git\n", message: "Command failed" });
    expect(notRepo.kind).toBe("not_repository");
    const changedWords = gitDirectoryFailure({ status: 128, stderr: "fatal: kein Git-Repository\n", message: "Command failed" });
    expect(changedWords).toEqual({ kind: "failed", reason: "fatal: kein Git-Repository" });
    const changedStatus = gitDirectoryFailure({ status: 1, stderr: "fatal: not a git repository\n", message: "Command failed" });
    expect(changedStatus).toEqual({ kind: "failed", reason: "fatal: not a git repository" });
    const laterPhrase = gitDirectoryFailure({ status: 128, stderr: "fatal: bad config line 7\nfatal: not a git repository\n", message: "Command failed" });
    expect(laterPhrase).toEqual({ kind: "failed", reason: "fatal: bad config line 7" });
  });

  it("forces LC_ALL=C when invoking git rev-parse so a non-English host locale still classifies a plain folder as not_repository (L577)", () => {
    const root = scratch();
    const binDir = join(root, "bin");
    const plain = join(root, "plain");
    mkdirSync(binDir);
    mkdirSync(plain);
    const fakeGit = join(binDir, "git");
    writeFileSync(
      fakeGit,
      [
        "#!/bin/sh",
        'if [ "$LC_ALL" != "C" ]; then',
        '  printf "fatal: kein Git-Repository (oder irgendein Elternverzeichnis): .git\\n" >&2',
        "  exit 128",
        "fi",
        'printf "fatal: not a git repository (or any of the parent directories): .git\\n" >&2',
        "exit 128",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    const savedPath = process.env["PATH"];
    const savedLcAll = process.env["LC_ALL"];
    const savedLang = process.env["LANG"];
    const savedLanguage = process.env["LANGUAGE"];
    process.env["PATH"] = `${binDir}:${savedPath ?? ""}`;
    process.env["LC_ALL"] = "de_DE.UTF-8";
    process.env["LANG"] = "de_DE.UTF-8";
    process.env["LANGUAGE"] = "de";
    try {
      const answer = NODE_CATALOG_GIT_READS.gitDirectories(plain);
      expect(answer.kind).toBe("not_repository");
      if (answer.kind === "not_repository") {
        expect(answer.reason).toMatch(/^fatal: not a git repository\b/);
      }
    } finally {
      if (savedPath === undefined) delete process.env["PATH"]; else process.env["PATH"] = savedPath;
      if (savedLcAll === undefined) delete process.env["LC_ALL"]; else process.env["LC_ALL"] = savedLcAll;
      if (savedLang === undefined) delete process.env["LANG"]; else process.env["LANG"] = savedLang;
      if (savedLanguage === undefined) delete process.env["LANGUAGE"]; else process.env["LANGUAGE"] = savedLanguage;
    }
  });
});

// workspaces-vo33: the adapter's answers to the repository questions the catalog reader and the git-ignore planner put, over real
// temporary repositories. The domain's tests of what the answers mean run on an in-memory repository (skill-catalog-repository-reads).
describe("the repository questions answer as git does (workspaces-vo33)", () => {
  const reads: CatalogRepositoryReads = NODE_CATALOG_GIT_READS;
  const commit = (repo: string, message: string) => git(repo, "-c", "user.email=vo33@openrig.invalid", "-c", "user.name=vo33", "commit", "-q", "-m", message);
  /** A repository with skills/a/SKILL.md committed. */
  function repoWithSkill(): { repo: string; skill: string } {
    const repo = join(scratch(), "repo");
    git(tmpdir(), "init", "-q", repo);
    mkdirSync(join(repo, "skills", "a"), { recursive: true });
    const skill = join(repo, "skills", "a", "SKILL.md");
    writeFileSync(skill, "committed text\n");
    git(repo, "add", ".");
    commit(repo, "one");
    return { repo, skill };
  }

  it("repositoryRoot: the top of the repository holding a folder, null for a folder in none", () => {
    const { repo } = repoWithSkill();
    expect(reads.repositoryRoot(join(repo, "skills", "a"))).toBe(repo);
    const plain = join(scratch(), "plain");
    mkdirSync(plain);
    expect(reads.repositoryRoot(plain)).toBeNull();
    expect(reads.repositoryRoot(join(plain, "missing"))).toBeNull();
  });

  it("changedPaths: the modified and the untracked paths under a folder, and nothing for another folder", () => {
    const { repo, skill } = repoWithSkill();
    writeFileSync(skill, "edited\n");
    mkdirSync(join(repo, "skills", "b"));
    writeFileSync(join(repo, "skills", "b", "new.txt"), "new\n");
    expect(reads.changedPaths(repo, "skills")).toEqual(["skills/a/SKILL.md", "skills/b/new.txt"]);
    expect(reads.changedPaths(repo, "other")).toEqual([]);
    expect(() => reads.changedPaths(join(scratch(), "plain"), ".")).toThrow();
  });

  it("returns changed repository paths as typed entries, including both sides of a rename", () => {
    const { repo, skill } = repoWithSkill();
    writeFileSync(skill, "edited\n");
    git(repo, "mv", "skills/a/SKILL.md", "skills/a/RENAMED.md");
    expect(reads.changedPaths(repo, "skills")).toEqual(["skills/a/RENAMED.md", "skills/a/SKILL.md"]);
  });

  it("headRevision: the commit HEAD names; a repository with no commit has none", () => {
    const { repo } = repoWithSkill();
    expect(reads.headRevision(repo)).toBe(git(repo, "rev-parse", "HEAD"));
    const empty = join(scratch(), "empty");
    git(tmpdir(), "init", "-q", empty);
    expect(() => reads.headRevision(empty)).toThrow();
  });

  it("committedText: the file as committed (not as edited), null for a file the revision lacks or a revision git does not have", () => {
    const { repo, skill } = repoWithSkill();
    const head = reads.headRevision(repo);
    writeFileSync(skill, "edited\n");
    expect(reads.committedText(repo, head, "skills/a/SKILL.md")).toBe("committed text\n");
    expect(reads.committedText(repo, head, "skills/missing/SKILL.md")).toBeNull();
    expect(reads.committedText(repo, "0".repeat(40), "skills/a/SKILL.md")).toBeNull();
  });

  it("isIgnored: git's rules, tracked or not: an ignored path is true, another false; a folder that is no repository cannot be asked", () => {
    const { repo } = repoWithSkill();
    writeFileSync(join(repo, ".gitignore"), "skipped/\n");
    expect(reads.isIgnored(repo, join(repo, "skipped", "f"))).toBe(true);
    expect(reads.isIgnored(repo, join(repo, "kept", "f"))).toBe(false);
    expect(() => reads.isIgnored(join(scratch(), "plain"), "/x/y")).toThrow();
  });

  it("isIgnored: a path that is tracked and matched by an ignore rule is still ignored, because git's rules are asked without the index", () => {
    const { repo } = repoWithSkill();
    writeFileSync(join(repo, ".gitignore"), "skipped/\n");
    mkdirSync(join(repo, "skipped"));
    writeFileSync(join(repo, "skipped", "f"), "tracked anyway\n");
    git(repo, "add", "-f", "skipped/f");
    commit(repo, "track an ignored path");
    expect(reads.isTracked(repo, "skipped/f")).toBe(true);
    expect(reads.isIgnored(repo, join(repo, "skipped", "f"))).toBe(true);
  });

  it("isTracked: a committed path is true, an untracked or unknown one false; a folder that is no repository cannot be asked", () => {
    const { repo } = repoWithSkill();
    writeFileSync(join(repo, "untracked.txt"), "x\n");
    expect([reads.isTracked(repo, "skills/a/SKILL.md"), reads.isTracked(repo, "untracked.txt"), reads.isTracked(repo, "nothing")]).toEqual([true, false, false]);
    expect(() => reads.isTracked(join(scratch(), "plain"), "x")).toThrow();
  });
});
