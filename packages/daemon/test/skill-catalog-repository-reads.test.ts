// workspaces-vo33: the managed skill catalog's reader and its git-ignore planner put their git questions to the domain's
// CatalogRepositoryReads port (carried by CatalogRepositoryReads) instead of running git. These rows drive the domain with an in-memory
// repository (helpers/catalog-repository-fake.ts): no git, no repository. What the answers MEAN stays the domain's: which folders are
// dirty, what a skill was named at HEAD, what an ignore entry must cover. The node adapter's answers are checked against real git in
// skill-catalog-git-reads-adapter.test.ts.
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { NODE_CATALOG_TREE_READS } from "../src/adapters/skill-catalog-tree-reads.js";
import { planGitIgnores, readCatalogGitState } from "../src/domain/skill/skill-catalog.js";
import { catalogReadsOver } from "./helpers/catalog-repository-fake.js";
import { fakeTree } from "./helpers/catalog-tree-fake.js";
import { must } from "./helpers/must.js";

const skillText = (name: string) => `---\nname: ${name}\ndescription: Use when testing the catalog reader.\n---\n\n# ${name}\n`;

describe("the catalog's git state is read through the port (workspaces-vo33)", () => {
  const ROOT = "/repo/skills";

  it("a catalog outside any repository is refused, naming the catalog", () => {
    const reads = catalogReadsOver({ root: null });
    expect(() => readCatalogGitState(ROOT, reads, fakeTree({}))).toThrow(`managed skill catalog is not inside a readable Git repository: ${ROOT}`);
    expect(reads.asked).toEqual([`repositoryRoot ${ROOT}`]);
  });

  it("a clean catalog: the revision, no dirty folder, and exactly the questions asked: where, what is dirty (the catalog's own folder), HEAD", () => {
    const reads = catalogReadsOver({ root: "/repo", changedPaths: [], head: "abc123" });
    const state = readCatalogGitState(ROOT, reads, fakeTree({}));
    expect([state.revision, [...state.dirtyDirs]]).toEqual(["abc123", []]);
    expect(reads.asked).toEqual([`repositoryRoot ${ROOT}`, "changedPaths /repo skills", "headRevision /repo"]);
  });

  it("a catalog that is the repository's top asks for the whole repository", () => {
    const reads = catalogReadsOver({ root: "/repo", head: "abc123" });
    readCatalogGitState("/repo", reads, fakeTree({}));
    expect(reads.asked).toContain("changedPaths /repo .");
  });

  it("a modified, untracked or staged file marks its top-level skill folder dirty; a path outside the catalog marks nothing", () => {
    const reads = catalogReadsOver({
      root: "/repo", head: "h",
      changedPaths: ["skills/alpha/SKILL.md", "skills/beta/notes/new.txt", "skills/gamma/SKILL.md", "elsewhere/file"],
    });
    expect([...readCatalogGitState(ROOT, reads, fakeTree({})).dirtyDirs].sort()).toEqual(["alpha", "beta", "gamma"]);
  });

  it("a rename or copy marks both the new folder and the original, which follows as the next field", () => {
    const reads = catalogReadsOver({ root: "/repo", head: "h", changedPaths: ["skills/new-name/SKILL.md", "skills/old-name/SKILL.md", "skills/copy/SKILL.md", "skills/source/SKILL.md"] });
    expect([...readCatalogGitState(ROOT, reads, fakeTree({})).dirtyDirs].sort()).toEqual(["copy", "new-name", "old-name", "source"]);
  });

  it("uncommitted content directly in the catalog root (catalog.yaml) makes the whole catalog unavailable, naming the file", () => {
    const reads = catalogReadsOver({ root: "/repo", head: "h", changedPaths: ["skills/catalog.yaml"] });
    expect(() => readCatalogGitState(ROOT, reads, fakeTree({}))).toThrow(`managed skill catalog has uncommitted content at ${ROOT}/catalog.yaml; commit or restore it before projection`);
  });

  it("a question git cannot answer is not swallowed: status, and HEAD of a repository with no commit", () => {
    expect(() => readCatalogGitState(ROOT, catalogReadsOver({ root: "/repo", head: "h", broken: new Set(["changedPaths"]) }), fakeTree({}))).toThrow(/cannot answer changedPaths/);
    expect(() => readCatalogGitState(ROOT, catalogReadsOver({ root: "/repo" }), fakeTree({}))).toThrow(/unknown revision/);
  });

  it("a skill's committed name: the frontmatter name at that revision, null with no committed SKILL.md, empty when it does not parse or is not a bounded name", () => {
    const reads = catalogReadsOver({
      root: "/repo", head: "rev9",
      committed: {
        "skills/alpha/SKILL.md": skillText("alpha-renamed"),
        "skills/garbled/SKILL.md": "no frontmatter at all\n",
        "skills/unsafe/SKILL.md": skillText("has/slash"),
      },
    });
    const { committedName } = readCatalogGitState(ROOT, reads, fakeTree({}));
    expect([committedName("alpha"), committedName("missing"), committedName("garbled"), committedName("unsafe")]).toEqual(["alpha-renamed", null, "", ""]);
    expect(reads.asked).toContain("committedText /repo rev9 skills/alpha/SKILL.md");
  });

  it("a catalog at the repository's top reads a skill at <folder>/SKILL.md, with no folder prefix", () => {
    const reads = catalogReadsOver({ root: "/repo", head: "r", committed: { "alpha/SKILL.md": skillText("alpha") } });
    expect(readCatalogGitState("/repo", reads, fakeTree({})).committedName("alpha")).toBe("alpha");
  });
});

describe("the git-ignore planner puts its git questions to the port (workspaces-vo33)", () => {
  const dirs: string[] = [];
  afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
  /** A real, empty seat folder (the planner looks for .gitignore files there), and one owned skill projected into it. */
  function seat() {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), "openrig-vo33-")));
    dirs.push(cwd);
    mkdirSync(join(cwd, ".claude", "skills"), { recursive: true });
    const targetRoot = join(cwd, ".claude", "skills");
    return {
      cwd, targetRoot,
      input: {
        cwd, runtime: "claude-code" as const, targetRoot, manifestPath: join(cwd, ".openrig", "skill-loadouts", "claude-code.json"),
        owned: [{ id: "alpha", target: join(targetRoot, "alpha"), sourceDir: "/cat/alpha", sourceRoot: "/cat", revision: "r", digest: "d",
          files: { "SKILL.md": "h" }, selectedBy: ["system" as const] }],
      },
    };
  }

  it("a seat folder in no repository has nothing to ignore: no plan, and git was asked only where the repository is", () => {
    const s = seat();
    const reads = catalogReadsOver({ root: null });
    expect(planGitIgnores({ ...s.input, catalogGitReads: reads, catalogTreeReads: NODE_CATALOG_TREE_READS })).toEqual([]);
    expect(reads.asked).toEqual([`repositoryRoot ${s.cwd}`]);
  });

  it("every projected path already ignored: no plan, each path checked against the canonical repository, nothing asked about tracking", () => {
    const s = seat();
    const ignored = new Set([join(s.targetRoot, "alpha", "SKILL.md"), join(s.cwd, ".openrig", "skill-loadouts", "claude-code.json")]);
    const reads = catalogReadsOver({ root: s.cwd, ignored });
    expect(planGitIgnores({ ...s.input, catalogGitReads: reads, catalogTreeReads: NODE_CATALOG_TREE_READS })).toEqual([]);
    expect(reads.asked).toEqual([`repositoryRoot ${s.cwd}`, ...[...ignored].map((p) => `isIgnored ${s.cwd} ${p}`)]);
  });

  it("one projected path not yet ignored is enough to plan: only a fully covered seat has nothing to ignore", () => {
    const s = seat();
    const two = { ...s.input, owned: [{ ...must(s.input.owned[0]), files: { "SKILL.md": "h", "extra.md": "h" } }] };
    const reads = catalogReadsOver({ root: s.cwd, ignored: new Set([join(s.targetRoot, "alpha", "SKILL.md"), join(s.cwd, ".openrig", "skill-loadouts", "claude-code.json")]) });
    expect(planGitIgnores({ ...two, catalogGitReads: reads, catalogTreeReads: NODE_CATALOG_TREE_READS }).map((p) => p.path)).toEqual([join(s.targetRoot, ".gitignore")]);
  });

  it("nothing ignored: a block for the skill folder and one for the manifest, each file first checked for being tracked, by its path in the repository", () => {
    const s = seat();
    const reads = catalogReadsOver({ root: s.cwd });
    const plans = planGitIgnores({ ...s.input, catalogGitReads: reads, catalogTreeReads: NODE_CATALOG_TREE_READS });
    expect(plans.map((p) => [p.path, p.changed])).toEqual([
      [join(s.targetRoot, ".gitignore"), true],
      [join(s.cwd, ".openrig", "skill-loadouts", ".gitignore"), true],
    ]);
    expect(must(plans[0]).nextContent).toContain("# BEGIN OpenRig managed skill loadout claude-code\n/.gitignore\n/alpha/\n# END OpenRig managed skill loadout claude-code");
    expect(must(plans[1]).nextContent).toContain("/claude-code.json");
    expect(reads.asked.filter((q) => q.startsWith("isTracked"))).toEqual([
      `isTracked ${s.cwd} .claude/skills/.gitignore`, `isTracked ${s.cwd} .openrig/skill-loadouts/.gitignore`,
    ]);
  });

  it("an ignore file git tracks is never rewritten, and the refusal names it", () => {
    const s = seat();
    const reads = catalogReadsOver({ root: s.cwd, tracked: new Set([".claude/skills/.gitignore"]) });
    expect(() => planGitIgnores({ ...s.input, catalogGitReads: reads, catalogTreeReads: NODE_CATALOG_TREE_READS })).toThrow(`refusing to modify a tracked Git ignore file at ${join(s.targetRoot, ".gitignore")}`);
  });

  it("a question git cannot answer (is it ignored? is it tracked?) stops the plan instead of reading as 'no'", () => {
    const s = seat();
    expect(() => planGitIgnores({ ...s.input, catalogTreeReads: NODE_CATALOG_TREE_READS, catalogGitReads: catalogReadsOver({ root: s.cwd, broken: new Set(["isIgnored"]) }) })).toThrow(/cannot answer isIgnored/);
    expect(() => planGitIgnores({ ...s.input, catalogTreeReads: NODE_CATALOG_TREE_READS, catalogGitReads: catalogReadsOver({ root: s.cwd, broken: new Set(["isTracked"]) }) })).toThrow(/cannot answer isTracked/);
  });
});
