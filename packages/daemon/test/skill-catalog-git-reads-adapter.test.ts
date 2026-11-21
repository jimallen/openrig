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

/** The fallback, reached the only way it can be: catalogGitDirs with no reads, compared with the adapter through the same core. */
const contracts: Array<[string, (root: string) => ReturnType<typeof catalogGitDirs>]> = [
  ["the adapter", (root) => catalogGitDirs(root, NODE_CATALOG_GIT_READS)],
  ["the test-only fallback", (root) => catalogGitDirs(root)],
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
