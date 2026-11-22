// workspaces-7c2: the node adapter of the catalog git judgement's CatalogGitReads port answers as git and the file system do, over
// real temporary repositories. The domain's test-only fallback is the adapter's twin (the domain cannot import an adapter), so the
// same contract runs against both: if either drifts, its rows fail.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { NODE_CATALOG_GIT_READS } from "../src/adapters/skill-catalog-git-reads.js";
import type { CatalogGitReads } from "../src/domain/skill-catalog-git-judge.js";
import { catalogGitDirs } from "../src/domain/skill-catalog.js";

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
  execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-C", cwd, ...args], { encoding: "utf8" }).trim();

/** The adapter, through the core (workspaces-jda9: the test-only fallback it was once compared with is gone). */
const contracts: Array<[string, (root: string) => ReturnType<typeof catalogGitDirs>]> = [
  ["the adapter", (root) => catalogGitDirs(root, NODE_CATALOG_GIT_READS)],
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

  it("each plain read: real path, entry (a dangling link included), listing and text", () => {
    const root = scratch();
    const reads: CatalogGitReads = NODE_CATALOG_GIT_READS;
    mkdirSync(join(root, "d"));
    writeFileSync(join(root, "d", "f"), "text\n");
    symlinkSync(join(root, "nowhere"), join(root, "dangling"));
    symlinkSync(join(root, "d"), join(root, "l"));
    expect(reads.realpath(join(root, "l"))).toBe(join(root, "d"));
    expect([reads.hasEntry(join(root, "dangling")), reads.hasEntry(join(root, "d", "f")), reads.hasEntry(join(root, "absent"))]).toEqual([true, true, false]);
    expect(reads.listFolder(join(root, "d"))).toEqual(["f"]);
    expect(reads.readText(join(root, "d", "f"))).toBe("text\n");
    expect(() => reads.readText(join(root, "absent"))).toThrow();
    expect(() => reads.listFolder(join(root, "absent"))).toThrow();
  });

  it("git's failure is answered, not thrown: its stderr and the error's message", () => {
    const answer = NODE_CATALOG_GIT_READS.gitDirectories(join(scratch(), "missing"));
    expect(answer.kind).toBe("failed");
    if (answer.kind === "failed") {
      expect(answer.stderr).toMatch(/^fatal: /);
      expect(answer.message).not.toBe("");
    }
  });
});

// workspaces-vo33: the adapter's answers to the repository questions the catalog reader and the git-ignore planner put, over real
// temporary repositories. The domain's tests of what the answers mean run on an in-memory repository (skill-catalog-repository-reads).
describe("the repository questions answer as git does (workspaces-vo33)", () => {
  const reads: CatalogGitReads = NODE_CATALOG_GIT_READS;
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

  it("statusPorcelain: the modified and the untracked paths under a folder, in git's -z form, and nothing for another folder", () => {
    const { repo, skill } = repoWithSkill();
    writeFileSync(skill, "edited\n");
    mkdirSync(join(repo, "skills", "b"));
    writeFileSync(join(repo, "skills", "b", "new.txt"), "new\n");
    expect(reads.statusPorcelain(repo, "skills")).toBe(" M skills/a/SKILL.md\0?? skills/b/new.txt\0");
    expect(reads.statusPorcelain(repo, "other")).toBe("");
    expect(() => reads.statusPorcelain(join(scratch(), "plain"), ".")).toThrow();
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
