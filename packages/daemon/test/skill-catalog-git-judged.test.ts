// workspaces-g9q: a skill loadout judges the catalog's git directory, not only the catalog root (workspaces-n31), before it reads
// anything. The reader asks git for HEAD, `git status` and committed SKILL.md text, so a git directory another user can write could
// take a commit the catalog then reads as clean, and a writable .git/config (core.fsmonitor, core.hooksPath) runs that user's
// command when the reader calls `git status`. Judged by the same owner and mode rule as the root, over the whole git directory and
// its common directory (a linked worktree keeps objects and refs there), every object store it borrows (objects/info/alternates),
// and the folders above each. Real git fixtures; the judge reads the real filesystem's Stats, presented as protected except where a
// row says otherwise (the n31 pattern), so every row holds on any host.
import { execFileSync } from "node:child_process";
import { hermeticGitEnv } from "./helpers/hermetic-git-env.js";
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync, type Stats } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type PathJudgeIo } from "../src/domain/provider/codex/codex-mcp-servers.js";
import { NODE_PATH_JUDGE_IO } from "./helpers/node-path-judge-io.js";
import { judgeCatalogGit } from "../src/domain/host-readiness.js";
import { CATALOG_GIT_FIX, catalogGitProblem, resolveSkillLoadout } from "../src/domain/skill/skill-catalog.js";
import { NODE_CATALOG_GIT_READS } from "../src/adapters/skill-catalog-git-reads.js";
import { NODE_CATALOG_TREE_READS } from "../src/adapters/skill-catalog-tree-reads.js";

const ME = process.getuid?.() ?? 0;
const OTHER = ME + 4242;
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-C", cwd, ...args], { encoding: "utf8", env: hermeticGitEnv() }).trim();

/** A committed catalog with one skill, `s1`, at <repo>/skills; the repository at <root>/repo. */
function fixture(): { root: string; repo: string; catalog: string; gitDir: string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "openrig-g9q-")));
  roots.push(root);
  const repo = join(root, "repo");
  const catalog = join(repo, "skills");
  mkdirSync(join(catalog, "s1"), { recursive: true });
  writeFileSync(join(catalog, "catalog.yaml"), "schema: openrig.skill-catalog/v1\nsystem: []\n");
  writeFileSync(join(catalog, "s1", "SKILL.md"), "---\nname: s1\ndescription: Use when testing s1.\n---\n\n# s1\n");
  git(root, "init", "-q", repo);
  git(repo, "add", ".");
  git(repo, "-c", "user.name=T", "-c", "user.email=t@openrig.invalid", "commit", "-qm", "fixture");
  return { root, repo, catalog, gitDir: join(repo, ".git") };
}

/** The real filesystem, presented as protected (each entry yours, with no group or other write) except `over`. */
function presented(over: Record<string, { mode?: number; uid?: number }> = {}): PathJudgeIo {
  const shown = (read: (p: string) => Stats) => (p: string): Stats => {
    const st = read(p);
    const o = over[p];
    st.uid = o?.uid ?? ME;
    st.mode = (st.mode & ~0o7777) | (o?.mode ?? (st.mode & 0o7777 & ~0o022));
    return st;
  };
  return { ...NODE_PATH_JUDGE_IO, lstat: shown(lstatSync), stat: shown(statSync), uid: () => ME };
}

const refusedFor = (result: ReturnType<typeof resolveSkillLoadout>, text: string): void => {
  expect(result).toMatchObject({ ok: false, errors: [{ code: "catalog_git_unprotected" }] });
  expect(JSON.stringify(result)).toContain(text);
};

describe("the managed skill catalog's git directory is judged before anything is read from it (workspaces-g9q)", () => {
  it("control: a catalog whose git directory and every folder above it are protected is read and resolved", () => {
    const { catalog } = fixture();
    const result = resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, catalogRoot: catalog, projectSkills: ["s1"], pathJudgeIo: presented() });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.loadout.entries.map((e) => e.id)).toEqual(["s1"]);
  });

  it("the git directory itself writable by its group is refused, naming it", () => {
    const { catalog, gitDir } = fixture();
    refusedFor(resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, catalogRoot: catalog, projectSkills: ["s1"], pathJudgeIo: presented({ [gitDir]: { mode: 0o775 } }) }),
      `${gitDir} is writable by group or others`);
  });

  it("a folder deep in its object store writable by others is refused (a commit can be written there)", () => {
    const { catalog, gitDir } = fixture();
    const head = git(gitDir, "rev-parse", "HEAD");
    const loose = join(gitDir, "objects", head.slice(0, 2));
    refusedFor(resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, catalogRoot: catalog, projectSkills: ["s1"], pathJudgeIo: presented({ [loose]: { mode: 0o757 } }) }),
      `${loose} is writable by group or others`);
  });

  it("its config file writable by its group is refused (core.fsmonitor or core.hooksPath would run another user's command)", () => {
    const { catalog, gitDir } = fixture();
    const config = join(gitDir, "config");
    refusedFor(resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, catalogRoot: catalog, projectSkills: ["s1"], pathJudgeIo: presented({ [config]: { mode: 0o664 } }) }),
      `${config} is writable by group or others`);
  });

  it("its refs owned by another user are refused, naming the owner", () => {
    const { catalog, gitDir } = fixture();
    const heads = join(gitDir, "refs", "heads");
    refusedFor(resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, catalogRoot: catalog, projectSkills: ["s1"], pathJudgeIo: presented({ [heads]: { uid: OTHER } }) }),
      `${heads} is owned by uid ${String(OTHER)}, not by you or root`);
  });

  it("a file in it owned by another user is refused (HEAD names the commit the catalog reads)", () => {
    const { catalog, gitDir } = fixture();
    const head = join(gitDir, "HEAD");
    refusedFor(resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, catalogRoot: catalog, projectSkills: ["s1"], pathJudgeIo: presented({ [head]: { uid: OTHER } }) }),
      `${head} is owned by uid ${String(OTHER)}`);
  });

  it("a link inside it is refused: git would follow it out of the judged folder", () => {
    const { root, catalog, gitDir } = fixture();
    const outside = join(root, "elsewhere");
    mkdirSync(outside);
    mkdirSync(join(gitDir, "info"), { recursive: true });
    const link = join(gitDir, "info", "exclude-link");
    symlinkSync(outside, link);
    refusedFor(resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, catalogRoot: catalog, projectSkills: ["s1"], pathJudgeIo: presented() }), `${link} is a link`);
  });

  it("a linked worktree is judged through its common directory too: the main repository's refs writable by its group are refused", () => {
    const { root, repo, gitDir } = fixture();
    const tree = join(root, "tree");
    git(repo, "worktree", "add", "-q", tree);
    const catalog = join(tree, "skills");
    const control = resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, catalogRoot: catalog, projectSkills: ["s1"], pathJudgeIo: presented() });
    expect(control.ok, "control: the worktree catalog reads when all is protected").toBe(true);
    const refs = join(gitDir, "refs");
    refusedFor(resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, catalogRoot: catalog, projectSkills: ["s1"], pathJudgeIo: presented({ [refs]: { mode: 0o775 } }) }),
      `${refs} is writable by group or others`);
  });

  it("an object store the repository borrows (objects/info/alternates) is judged: writable by its group, it is refused", () => {
    const { root, catalog, gitDir } = fixture();
    const lender = join(root, "lender");
    git(root, "init", "-q", lender);
    const lent = join(lender, ".git", "objects");
    writeFileSync(join(gitDir, "objects", "info", "alternates"), `${lent}\n`);
    const control = resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, catalogRoot: catalog, projectSkills: ["s1"], pathJudgeIo: presented() });
    expect(control.ok, "control: a protected lender is fine").toBe(true);
    refusedFor(resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, catalogRoot: catalog, projectSkills: ["s1"], pathJudgeIo: presented({ [lent]: { mode: 0o775 } }) }),
      `${lent} is writable by group or others`);
  });

  it("a git directory kept apart from the work tree is judged with every folder above it", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "openrig-g9q-")));
    roots.push(root);
    const repo = join(root, "repo");
    const store = join(root, "stores");
    mkdirSync(store);
    const gitDir = join(store, "catalog.git");
    const catalog = join(repo, "skills");
    mkdirSync(join(catalog, "s1"), { recursive: true });
    writeFileSync(join(catalog, "catalog.yaml"), "schema: openrig.skill-catalog/v1\nsystem: []\n");
    writeFileSync(join(catalog, "s1", "SKILL.md"), "---\nname: s1\ndescription: Use when testing s1.\n---\n\n# s1\n");
    git(root, "init", "-q", `--separate-git-dir=${gitDir}`, repo);
    git(repo, "add", ".");
    git(repo, "-c", "user.name=T", "-c", "user.email=t@openrig.invalid", "commit", "-qm", "fixture");
    expect(resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, catalogRoot: catalog, projectSkills: ["s1"], pathJudgeIo: presented() }).ok, "control").toBe(true);
    refusedFor(resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, catalogRoot: catalog, projectSkills: ["s1"], pathJudgeIo: presented({ [store]: { mode: 0o777 } }) }),
      `${store} is writable by group or others`);
  });

  it("CoS ruling (A) carried over: a git directory that resolves inside the OpenRig home is not judged", () => {
    const { root, catalog, gitDir } = fixture();
    const result = resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, catalogRoot: catalog, projectSkills: ["s1"], openrigHome: root,
      pathJudgeIo: presented({ [gitDir]: { mode: 0o777 } }) });
    expect(result.ok).toBe(true);
  });

  it("but a worktree inside the OpenRig home whose common directory lies outside it is judged there", () => {
    const { root, repo, gitDir } = fixture();
    const home = join(root, "home");
    mkdirSync(home);
    const tree = join(home, "tree");
    git(repo, "worktree", "add", "-q", tree);
    refusedFor(resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, catalogRoot: join(tree, "skills"), projectSkills: ["s1"], openrigHome: home,
      pathJudgeIo: presented({ [join(gitDir, "objects")]: { mode: 0o775 } }) }), `${join(gitDir, "objects")} is writable by group or others`);
  });

  it("the home exemption is per folder: a git directory kept inside the home whose common directory lies outside is judged there", () => {
    // A linked worktree's own git directory normally sits in <common>/worktrees/<name>; here it is moved inside the home, and its
    // commondir file names the main repository's .git, outside. Git follows that, so the common directory is what must be judged.
    const { root, repo, gitDir } = fixture();
    const home = join(root, "home");
    mkdirSync(home);
    const tree = join(root, "tree");
    git(repo, "worktree", "add", "-q", tree);
    const moved = join(home, "tree-git");
    renameSync(join(gitDir, "worktrees", "tree"), moved);
    writeFileSync(join(tree, ".git"), `gitdir: ${moved}\n`);
    writeFileSync(join(moved, "commondir"), `${gitDir}\n`);
    expect(git(tree, "rev-parse", "--path-format=absolute", "--git-common-dir"), "premise: git resolves the common directory outside").toBe(gitDir);
    const catalog = join(tree, "skills");
    expect(resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, catalogRoot: catalog, projectSkills: ["s1"], openrigHome: home, pathJudgeIo: presented() }).ok, "control").toBe(true);
    refusedFor(resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, catalogRoot: catalog, projectSkills: ["s1"], openrigHome: home,
      pathJudgeIo: presented({ [join(gitDir, "refs")]: { mode: 0o775 } }) }), `${join(gitDir, "refs")} is writable by group or others`);
  });
});

describe("verify-sec2 review of e944f1a4e: every alias, every git error, every store outside the home (workspaces-g9q)", () => {
  it("F1: an alternates entry that reaches a judged store through a link in a writable folder is refused, even listed after the store's real path", () => {
    const { root, catalog, gitDir } = fixture();
    const lender = join(root, "lender");
    git(root, "init", "-q", lender);
    const lent = join(lender, ".git", "objects");
    const aliasParent = join(root, "alias-parent");
    mkdirSync(aliasParent);
    const alias = join(aliasParent, "lent-link");
    symlinkSync(lent, alias);
    const alternates = join(gitDir, "objects", "info", "alternates");
    writeFileSync(alternates, `${alias}\n`);
    const open = presented({ [aliasParent]: { mode: 0o777 } });
    refusedFor(resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, catalogRoot: catalog, projectSkills: ["s1"], pathJudgeIo: open }), aliasParent);
    writeFileSync(alternates, `${lent}\n${alias}\n`);
    expect(resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, catalogRoot: catalog, projectSkills: ["s1"], pathJudgeIo: presented() }).ok, "control: the real path alone is protected").toBe(true);
    refusedFor(resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, catalogRoot: catalog, projectSkills: ["s1"], pathJudgeIo: open }), aliasParent);
  });

  it("F1 residual (verify-sec, 2nd review): an alternates entry written through a link in a writable folder outside the home is refused even when it resolves inside the home", () => {
    const { root, catalog, gitDir } = fixture();
    const home = join(root, "home");
    const lender = join(home, "lender");
    mkdirSync(lender, { recursive: true });
    git(lender, "init", "-q");
    const lent = join(lender, ".git", "objects");
    const aliasParent = join(root, "alias-parent");
    mkdirSync(aliasParent);
    const alias = join(aliasParent, "lent-link");
    symlinkSync(lent, alias);
    const alternates = join(gitDir, "objects", "info", "alternates");
    const open = presented({ [aliasParent]: { mode: 0o777 } });
    writeFileSync(alternates, `${lent}\n`);
    expect(resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, catalogRoot: catalog, projectSkills: ["s1"], openrigHome: home, pathJudgeIo: open }).ok, "control: the store's in-home path as written").toBe(true);
    writeFileSync(alternates, `${alias}\n`);
    refusedFor(resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, catalogRoot: catalog, projectSkills: ["s1"], openrigHome: home, pathJudgeIo: open }), aliasParent);
    expect(judgeCatalogGit(catalog, open, NODE_CATALOG_GIT_READS, NODE_CATALOG_TREE_READS, home)).toMatchObject({ status: "fail" });
  });

  it("F2: a repository git cannot resolve (a malformed .git/config) is refused, never taken for no repository", () => {
    const { catalog, gitDir } = fixture();
    writeFileSync(join(gitDir, "config"), "[core\n\trepositoryformatversion = 0\n");
    const problem = catalogGitProblem(catalog, NODE_CATALOG_GIT_READS, NODE_CATALOG_TREE_READS, presented());
    expect(problem).toContain("could not resolve");
    expect(problem).toContain(catalog);
    refusedFor(resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, catalogRoot: catalog, projectSkills: ["s1"], pathJudgeIo: presented() }), "could not resolve");
    const row = judgeCatalogGit(catalog, presented(), NODE_CATALOG_GIT_READS, NODE_CATALOG_TREE_READS);
    expect(row).toMatchObject({ name: "skill_catalog_git", status: "fail" });
    expect(row.reason).toContain("could not resolve");
  });

  it("F2: a .git git calls 'not a git repository' (a HEAD another user overwrote) is still refused, not taken for a plain folder", () => {
    const { catalog, gitDir } = fixture();
    writeFileSync(join(gitDir, "HEAD"), "garbage\n");
    expect(() => git(catalog, "rev-parse", "--git-dir"), "premise: git reports no repository").toThrow(/not a git repository/);
    expect(catalogGitProblem(catalog, NODE_CATALOG_GIT_READS, NODE_CATALOG_TREE_READS, presented())).toContain("could not resolve");
  });

  it("F3: a git directory inside the OpenRig home still has its borrowed stores outside the home judged", () => {
    const { root, catalog, gitDir } = fixture();
    const elsewhere = realpathSync(mkdtempSync(join(tmpdir(), "openrig-g9q-lender-")));
    roots.push(elsewhere);
    git(elsewhere, "init", "-q", "lender");
    const lent = join(elsewhere, "lender", ".git", "objects");
    writeFileSync(join(gitDir, "objects", "info", "alternates"), `${lent}\n`);
    expect(resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, catalogRoot: catalog, projectSkills: ["s1"], openrigHome: root, pathJudgeIo: presented() }).ok, "control").toBe(true);
    refusedFor(resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, catalogRoot: catalog, projectSkills: ["s1"], openrigHome: root, pathJudgeIo: presented({ [lent]: { mode: 0o775 } }) }),
      `${lent} is writable by group or others`);
  });
});

describe("rig doctor's skill_catalog_git row judges the same git directory (workspaces-g9q)", () => {
  it("fails an unprotected git directory, names it, and gives the fix", () => {
    const { catalog, gitDir } = fixture();
    const config = join(gitDir, "config");
    const row = judgeCatalogGit(catalog, presented({ [config]: { mode: 0o666 } }), NODE_CATALOG_GIT_READS, NODE_CATALOG_TREE_READS);
    expect(row).toMatchObject({ name: "skill_catalog_git", status: "fail" });
    expect(row.message).toContain("catalog_git_unprotected");
    expect(row.reason).toContain(`${config} is writable by group or others`);
    expect(row.fix).toContain(CATALOG_GIT_FIX);
    expect(row.fix).toContain("rig doctor");
  });

  it("passes a protected git directory, naming it and its common directory", () => {
    const { catalog, gitDir } = fixture();
    const row = judgeCatalogGit(catalog, presented(), NODE_CATALOG_GIT_READS, NODE_CATALOG_TREE_READS);
    expect(row).toMatchObject({ name: "skill_catalog_git", status: "pass" });
    expect(row.message).toContain(gitDir);
  });

  it("passes, and says why, a root that does not exist or is not in a repository (there is no git directory to judge)", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "openrig-g9q-")));
    roots.push(root);
    expect(judgeCatalogGit(join(root, "missing"), presented(), NODE_CATALOG_GIT_READS, NODE_CATALOG_TREE_READS)).toMatchObject({ status: "pass" });
    expect(judgeCatalogGit(join(root, "missing"), presented(), NODE_CATALOG_GIT_READS, NODE_CATALOG_TREE_READS).message).toContain("does not exist yet");
    mkdirSync(join(root, "plain"));
    expect(catalogGitProblem(join(root, "plain"), NODE_CATALOG_GIT_READS, NODE_CATALOG_TREE_READS, presented())).toBeNull();
    expect(judgeCatalogGit(join(root, "plain"), presented(), NODE_CATALOG_GIT_READS, NODE_CATALOG_TREE_READS).message).toContain("is not in a git repository");
  });
});
