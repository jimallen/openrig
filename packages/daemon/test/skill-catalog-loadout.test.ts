import { execFileSync } from "node:child_process";
import { hermeticGitEnv } from "./helpers/hermetic-git-env.js";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import * as nodeFs from "node:fs";
import { guardedFileOpsFrom } from "../src/adapters/node-credential-file-ops.js";
import { listPluginSkillNames, reconcileSkillLoadout, resolvePluginSkills, resolveSkillLoadout, writeGitIgnoreWith, type SkillLoadout } from "../src/domain/skill/skill-catalog.js";
import { UNJUDGED_CATALOG_ROOT } from "./helpers/catalog-root-trust.js";
import { NODE_CATALOG_GIT_READS } from "../src/adapters/skill-catalog-git-reads.js";
import { NODE_CATALOG_TREE_READS, NODE_PROJECTION_FILE_OPS } from "../src/adapters/skill-catalog-tree-reads.js";
import { must } from "./helpers/must.js";
import { systemClock } from "../src/adapters/system-clock.js";

const roots: string[] = [];

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", env: hermeticGitEnv() }).trim();
}

function writeSkill(catalog: string, dir: string, id = dir, body = `# ${id}\n`): void {
  const root = join(catalog, dir);
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "SKILL.md"), `---\nname: ${id}\ndescription: Use when testing ${id}.\n---\n\n${body}`);
}

function fixture(system: string[] = []): { root: string; catalog: string; project: string } {
  const root = mkdtempSync(join(tmpdir(), "openrig-skill-catalog-"));
  roots.push(root);
  const catalog = join(root, "skills");
  const project = join(root, "project");
  mkdirSync(catalog, { recursive: true });
  mkdirSync(project, { recursive: true });
  git(root, "init", "-q");
  git(root, "config", "user.email", "test@openrig.invalid");
  git(root, "config", "user.name", "OpenRig Test");
  writeFileSync(join(catalog, "catalog.yaml"), `schema: openrig.skill-catalog/v1\nsystem:\n${system.map((id) => `  - ${id}`).join("\n")}${system.length ? "\n" : "  []\n"}`);
  return { root, catalog, project };
}

function commit(root: string): string {
  git(root, "add", ".");
  git(root, "commit", "-qm", "fixture");
  return git(root, "rev-parse", "HEAD");
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("managed skill catalog and composable loadouts", () => {
  it("uses an explicit System World selector instead of the legacy catalog selector", () => {
    const f = fixture(["legacy-system"]);
    for (const id of ["legacy-system", "world-system", "topology-skill"]) writeSkill(f.catalog, id);
    commit(f.root);

    const result = resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, pathJudgeIo: UNJUDGED_CATALOG_ROOT,
      catalogRoot: f.catalog,
      systemSkills: ["world-system"],
      topologySkills: ["topology-skill"],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.loadout.entries.map((entry) => [entry.id, entry.selectedBy])).toEqual([
      ["topology-skill", ["topology"]],
      ["world-system", ["system"]],
    ]);
  });

  it("composes system, topology, and project selectors deterministically with exact deduplication and provenance", () => {
    const f = fixture(["system-skill", "shared"]);
    writeSkill(f.catalog, "system-skill");
    writeSkill(f.catalog, "topology-skill");
    writeSkill(f.catalog, "project-skill");
    writeSkill(f.catalog, "shared");
    writeFileSync(join(f.project, "project.yaml"), "install:\n  skills: [project-skill, shared]\n");
    const revision = commit(f.root);

    const result = resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, pathJudgeIo: UNJUDGED_CATALOG_ROOT,
      catalogRoot: f.catalog,
      topologySkills: ["topology-skill", "shared"],
      projectRoot: f.project,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.loadout.entries.map((entry) => entry.id)).toEqual([
      "project-skill",
      "shared",
      "system-skill",
      "topology-skill",
    ]);
    expect(must(result.loadout.entries.find((entry) => entry.id === "shared")).selectedBy)
      .toEqual(["system", "topology", "project"]);
    expect(result.loadout.catalogRevision).toBe(revision);
    expect(result.loadout.catalogDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(result.loadout.entries.every((entry) => entry.sourceRoot === f.catalog)).toBe(true);
  });

  it("skips a skill with uncommitted content by itself, names it, and still projects its clean sibling", () => {
    const f = fixture([]);
    writeSkill(f.catalog, "known");
    writeSkill(f.catalog, "edited");
    const revision = commit(f.root);
    writeFileSync(join(f.catalog, "edited", "SKILL.md"), "---\nname: edited\ndescription: Use when testing edited.\n---\n\n# work in progress\n");

    const result = resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, pathJudgeIo: UNJUDGED_CATALOG_ROOT, catalogRoot: f.catalog, projectSkills: ["known"] });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.loadout.catalogRevision).toBe(revision);
    expect(result.loadout.entries.map((entry) => entry.id)).toEqual(["known"]);
    expect(result.loadout.skipped).toEqual([{
      id: "edited",
      sourceDir: join(f.catalog, "edited"),
      selectedBy: [],
      message: `catalog_skill_skipped: 'edited' has uncommitted content at ${join(f.catalog, "edited")}; commit or restore it`,
    }]);
  });

  it("fails only a selected dirty skill, naming who selected it, while the other selected skills resolve", () => {
    const f = fixture(["known"]);
    writeSkill(f.catalog, "known");
    writeSkill(f.catalog, "edited");
    commit(f.root);
    writeFileSync(join(f.catalog, "edited", "notes.md"), "untracked work in progress\n");

    const result = resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, pathJudgeIo: UNJUDGED_CATALOG_ROOT, catalogRoot: f.catalog, projectSkills: ["edited"] });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.loadout.entries.map((entry) => [entry.id, entry.selectedBy])).toEqual([["known", ["system"]]]);
    expect(result.loadout.skipped).toHaveLength(1);
    expect(must(result.loadout.skipped)[0]).toMatchObject({ id: "edited", selectedBy: ["project"] });
    expect(must(must(result.loadout.skipped)[0]).message).toMatch(/^selected_skill_skipped: 'edited' \(selected by project\) has uncommitted content at .*edited; a copy already projected is kept as it was/);
  });

  it("keeps a clean catalog unchanged and still reports a missing selected identity", () => {
    const f = fixture([]);
    writeSkill(f.catalog, "known");
    const revision = commit(f.root);
    const clean = resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, pathJudgeIo: UNJUDGED_CATALOG_ROOT, catalogRoot: f.catalog, projectSkills: ["known"] });
    expect(clean.ok).toBe(true);
    if (!clean.ok) return;
    expect(clean.loadout.catalogRevision).toBe(revision);
    expect(clean.loadout.skipped).toBeUndefined();

    const missing = resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, pathJudgeIo: UNJUDGED_CATALOG_ROOT, catalogRoot: f.catalog, projectSkills: ["absent"] });
    expect(missing).toMatchObject({ ok: false, errors: [{ code: "selected_skill_missing" }] });
  });

  it("keeps uncommitted content in the catalog root catalog-wide, because catalog.yaml changes every selection", () => {
    const f = fixture([]);
    writeSkill(f.catalog, "known");
    commit(f.root);
    writeFileSync(join(f.catalog, "catalog.yaml"), "schema: openrig.skill-catalog/v1\nsystem: [known]\n");
    const dirty = resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, pathJudgeIo: UNJUDGED_CATALOG_ROOT, catalogRoot: f.catalog, projectSkills: ["known"] });
    expect(dirty).toMatchObject({ ok: false, errors: [{ code: "catalog_unavailable" }] });
    if (!dirty.ok) expect(must(dirty.errors[0]).message).toContain(join(f.catalog, "catalog.yaml"));
  });

  it("ignores a dirty folder that is not a skill, and names a committed skill whose folder was deleted", () => {
    const f = fixture([]);
    writeSkill(f.catalog, "known");
    writeSkill(f.catalog, "removed");
    commit(f.root);
    mkdirSync(join(f.catalog, "scratch"));
    writeFileSync(join(f.catalog, "scratch", "draft.md"), "not a skill\n");
    rmSync(join(f.catalog, "removed"), { recursive: true });

    const result = resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, pathJudgeIo: UNJUDGED_CATALOG_ROOT, catalogRoot: f.catalog, projectSkills: ["known", "removed"] });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.loadout.entries.map((entry) => entry.id)).toEqual(["known"]);
    expect(must(result.loadout.skipped).map((skip) => [skip.id, skip.selectedBy])).toEqual([["removed", ["project"]]]);
  });

  it("keeps a selected skill's projected copy while its catalog content is uncommitted, and refreshes it after commit", () => {
    const f = fixture([]);
    writeSkill(f.catalog, "known");
    writeSkill(f.catalog, "edited");
    commit(f.root);
    const first = resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, pathJudgeIo: UNJUDGED_CATALOG_ROOT, catalogRoot: f.catalog, projectSkills: ["known", "edited"] });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(reconcileSkillLoadout({ fileOps: NODE_PROJECTION_FILE_OPS, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout: first.loadout, runtime: "codex", cwd: f.project, apply: true, clock: systemClock }).ok).toBe(true);
    const target = join(f.project, ".agents", "skills", "edited");
    const projected = readFileSync(join(target, "SKILL.md"), "utf8");

    writeFileSync(join(f.catalog, "edited", "SKILL.md"), "---\nname: edited\ndescription: Use when testing edited.\n---\n\n# draft\n");
    const dirty = resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, pathJudgeIo: UNJUDGED_CATALOG_ROOT, catalogRoot: f.catalog, projectSkills: ["known", "edited"] });
    expect(dirty.ok).toBe(true);
    if (!dirty.ok) return;
    const kept = reconcileSkillLoadout({ fileOps: NODE_PROJECTION_FILE_OPS, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout: dirty.loadout, runtime: "codex", cwd: f.project, apply: true, clock: systemClock });
    expect(kept).toMatchObject({ ok: true, removed: [] });
    expect(kept.receipts.find((receipt) => receipt.id === "edited")?.status).toBe("current");
    expect(readFileSync(join(target, "SKILL.md"), "utf8")).toBe(projected);

    commit(f.root);
    const committed = resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, pathJudgeIo: UNJUDGED_CATALOG_ROOT, catalogRoot: f.catalog, projectSkills: ["known", "edited"] });
    expect(committed.ok).toBe(true);
    if (!committed.ok) return;
    expect(reconcileSkillLoadout({ fileOps: NODE_PROJECTION_FILE_OPS, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout: committed.loadout, runtime: "codex", cwd: f.project, apply: true, clock: systemClock }).ok).toBe(true);
    expect(readFileSync(join(target, "SKILL.md"), "utf8")).toContain("# draft");
  });

  it("projects the rest when a selected skill was never projected and is now uncommitted", () => {
    const f = fixture([]);
    writeSkill(f.catalog, "known");
    writeSkill(f.catalog, "edited");
    commit(f.root);
    writeFileSync(join(f.catalog, "edited", "extra.md"), "untracked\n");
    const dirty = resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, pathJudgeIo: UNJUDGED_CATALOG_ROOT, catalogRoot: f.catalog, projectSkills: ["known", "edited"] });
    expect(dirty.ok).toBe(true);
    if (!dirty.ok) return;
    const projection = reconcileSkillLoadout({ fileOps: NODE_PROJECTION_FILE_OPS, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout: dirty.loadout, runtime: "codex", cwd: f.project, apply: true, clock: systemClock });
    expect(projection.ok).toBe(true);
    expect(existsSync(join(f.project, ".agents", "skills", "known", "SKILL.md"))).toBe(true);
    expect(existsSync(join(f.project, ".agents", "skills", "edited"))).toBe(false);
  });

  it.each(["folder", "SKILL.md", "frontmatter name"] as const)(
    "finds a dirty skill by its committed name after its %s is deleted or renamed, in a folder named otherwise",
    (change) => {
      const f = fixture([]);
      writeSkill(f.catalog, "known");
      writeSkill(f.catalog, "folder alias", "edited");
      commit(f.root);
      const dir = join(f.catalog, "folder alias");
      if (change === "folder") rmSync(dir, { recursive: true });
      else if (change === "SKILL.md") rmSync(join(dir, "SKILL.md"));
      else writeSkill(f.catalog, "folder alias", "renamed");

      const result = resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, pathJudgeIo: UNJUDGED_CATALOG_ROOT, catalogRoot: f.catalog, projectSkills: ["known", "edited"] });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.loadout.entries.map((entry) => entry.id)).toEqual(["known"]);
      expect(must(result.loadout.skipped).map((skip) => [skip.id, skip.sourceDir, skip.selectedBy])).toEqual([["edited", dir, ["project"]]]);
    },
  );

  it("marks both skills dirty for a staged move between them, with spaces in the paths", () => {
    const f = fixture([]);
    writeSkill(f.catalog, "known");
    writeSkill(f.catalog, "from skill", "from");
    writeSkill(f.catalog, "to skill", "to");
    writeFileSync(join(f.catalog, "from skill", "old name.md"), "helper\n");
    commit(f.root);
    git(f.root, "mv", "skills/from skill/old name.md", "skills/to skill/new name.md");

    const result = resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, pathJudgeIo: UNJUDGED_CATALOG_ROOT, catalogRoot: f.catalog, projectSkills: ["known", "from", "to"] });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.loadout.entries.map((entry) => entry.id)).toEqual(["known"]);
    expect(must(result.loadout.skipped).map((skip) => [skip.id, skip.sourceDir])).toEqual([
      ["from", join(f.catalog, "from skill")],
      ["to", join(f.catalog, "to skill")],
    ]);
  });

  it("keeps one owner's selection and kept copy when another owner reconciles the same cwd", () => {
    const f = fixture([]);
    writeSkill(f.catalog, "known");
    writeSkill(f.catalog, "edited");
    commit(f.root);
    const reconcile = (owner: string, topologySkills: string[]) => {
      const resolved = resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, pathJudgeIo: UNJUDGED_CATALOG_ROOT, catalogRoot: f.catalog, topologySkills });
      if (!resolved.ok) throw new Error(JSON.stringify(resolved.errors));
      return reconcileSkillLoadout({ fileOps: NODE_PROJECTION_FILE_OPS, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout: resolved.loadout, runtime: "codex", cwd: f.project, topologyOwner: owner, apply: true, clock: systemClock });
    };
    expect(reconcile("a@rig", ["edited"]).ok).toBe(true);
    const target = join(f.project, ".agents", "skills", "edited", "SKILL.md");
    const projected = readFileSync(target, "utf8");

    writeFileSync(join(f.catalog, "edited", "SKILL.md"), "---\nname: edited\ndescription: Use when testing edited.\n---\n\n# draft\n");
    expect(reconcile("a@rig", ["edited"]).ok).toBe(true);
    const other = reconcile("b@rig", ["known"]);
    expect(other).toMatchObject({ ok: true, removed: [] });
    expect(readFileSync(target, "utf8")).toBe(projected);
    expect((JSON.parse(readFileSync(other.manifestPath, "utf8")) as { topologySelections: Record<string, string[]> }).topologySelections).toEqual({ "a@rig": ["edited"], "b@rig": ["known"] });
  });

  it("reports duplicate catalog identities explicitly", () => {
    const f = fixture([]);
    writeSkill(f.catalog, "first", "same-id");
    writeSkill(f.catalog, "second", "same-id");
    commit(f.root);
    const result = resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, pathJudgeIo: UNJUDGED_CATALOG_ROOT, catalogRoot: f.catalog, projectSkills: ["same-id"] });
    expect(result).toMatchObject({ ok: false, errors: [{ code: "catalog_unavailable" }] });
    if (!result.ok) expect(must(result.errors[0]).message).toMatch(/duplicate managed skill identity/);
  });

  it.each([
    ["claude-code", ".claude"],
    ["codex", ".agents"],
  ] as const)("projects exact bytes idempotently for %s and removes only stale owned unchanged skills", (runtime, harnessDir) => {
    const f = fixture([]);
    writeSkill(f.catalog, "one");
    writeSkill(f.catalog, "two");
    writeFileSync(join(f.catalog, "two", "helper.sh"), "#!/bin/sh\necho two\n");
    chmodSync(join(f.catalog, "two", "helper.sh"), 0o755);
    commit(f.root);

    const first = resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, pathJudgeIo: UNJUDGED_CATALOG_ROOT, catalogRoot: f.catalog, projectSkills: ["one", "two"] });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const planned = reconcileSkillLoadout({ fileOps: NODE_PROJECTION_FILE_OPS, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout: first.loadout, runtime, cwd: f.project, clock: systemClock });
    expect(planned.receipts.map((receipt) => receipt.status)).toEqual(["missing", "missing"]);
    expect(readFileSync(join(f.catalog, "two", "SKILL.md"), "utf8")).not.toBe("");

    const applied = reconcileSkillLoadout({ fileOps: NODE_PROJECTION_FILE_OPS, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout: first.loadout, runtime, cwd: f.project, apply: true, clock: systemClock });
    expect(applied.ok).toBe(true);
    expect(applied.freshLaunchRequired).toBe(true);
    expect(applied.receipts.every((receipt) => receipt.status === "current")).toBe(true);
    expect(readFileSync(join(f.project, harnessDir, "skills", "two", "helper.sh"), "utf8")).toBe("#!/bin/sh\necho two\n");

    const idempotent = reconcileSkillLoadout({ fileOps: NODE_PROJECTION_FILE_OPS, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout: first.loadout, runtime, cwd: f.project, apply: true, clock: systemClock });
    expect(idempotent.ok).toBe(true);
    expect(idempotent.applied).toBe(false);
    expect(idempotent.freshLaunchRequired).toBe(false);
    expect(idempotent.receipts.every((receipt) => receipt.detail === "owned target matches selected source bytes")).toBe(true);

    writeSkill(join(f.project, harnessDir, "skills"), "unrelated", "unrelated", "# user-owned\n");
    const switched = resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, pathJudgeIo: UNJUDGED_CATALOG_ROOT, catalogRoot: f.catalog, projectSkills: ["two"] });
    expect(switched.ok).toBe(true);
    if (!switched.ok) return;
    const switchedApply = reconcileSkillLoadout({ fileOps: NODE_PROJECTION_FILE_OPS, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout: switched.loadout, runtime, cwd: f.project, apply: true, clock: systemClock });
    expect(switchedApply.ok).toBe(true);
    expect(switchedApply.removed).toEqual(["one"]);
    expect(() => readFileSync(join(f.project, harnessDir, "skills", "one", "SKILL.md"), "utf8")).toThrow();
    expect(readFileSync(join(f.project, harnessDir, "skills", "unrelated", "SKILL.md"), "utf8")).toContain("user-owned");
  });

  it.each([
    ["claude-code", ".claude"],
    ["codex", ".agents"],
  ] as const)("keeps a successful %s projection clean in ordinary Git without hiding unrelated harness entries", (runtime, harnessDir) => {
    const f = fixture([]);
    writeSkill(f.catalog, "managed");
    const localSkill = join(f.project, harnessDir, "skills", "local-only", "SKILL.md");
    mkdirSync(join(localSkill, ".."), { recursive: true });
    writeFileSync(localSkill, "# tracked local skill\n");
    commit(f.root);

    const excludePath = join(f.root, ".git", "info", "exclude");
    // The git template may have no info/exclude (workspaces-o9o.70): an absent file reads as empty.
    const operatorExclude = `${existsSync(excludePath) ? readFileSync(excludePath, "utf8") : ""}\n# operator-owned rule\n/private-cache/\n`;
    mkdirSync(join(f.root, ".git", "info"), { recursive: true });
    writeFileSync(excludePath, operatorExclude);
    const selected = resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, pathJudgeIo: UNJUDGED_CATALOG_ROOT, catalogRoot: f.catalog, projectSkills: ["managed"] });
    expect(selected.ok).toBe(true);
    if (!selected.ok) return;

    const first = reconcileSkillLoadout({ fileOps: NODE_PROJECTION_FILE_OPS, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout: selected.loadout, runtime, cwd: f.project, apply: true, clock: systemClock });
    expect(first.errors).toEqual([]);
    expect(first).toMatchObject({ ok: true, applied: true });
    expect(git(f.root, "status", "--porcelain=v1", "--untracked-files=all")).toBe("");
    expect(readFileSync(excludePath, "utf8")).toBe(operatorExclude);
    expect(git(f.root, "check-ignore", "-v", "--no-index", join(f.project, harnessDir, "skills", "managed", "SKILL.md")))
      .toContain(`${harnessDir}/skills/.gitignore`);
    expect(() => git(f.root, "check-ignore", "--no-index", localSkill)).toThrow();

    rmSync(join(f.project, harnessDir, "skills", ".gitignore"));
    expect(git(f.root, "status", "--porcelain=v1", "--untracked-files=all")).not.toBe("");
    const healed = reconcileSkillLoadout({ fileOps: NODE_PROJECTION_FILE_OPS, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout: selected.loadout, runtime, cwd: f.project, apply: true, clock: systemClock });
    expect(healed).toMatchObject({ ok: true, applied: true, freshLaunchRequired: false });
    expect(git(f.root, "status", "--porcelain=v1", "--untracked-files=all")).toBe("");

    const idempotent = reconcileSkillLoadout({ fileOps: NODE_PROJECTION_FILE_OPS, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout: selected.loadout, runtime, cwd: f.project, apply: true, clock: systemClock });
    expect(idempotent).toMatchObject({ ok: true, applied: false, freshLaunchRequired: false });
    expect(git(f.root, "status", "--porcelain=v1", "--untracked-files=all")).toBe("");

    const empty = resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, pathJudgeIo: UNJUDGED_CATALOG_ROOT, catalogRoot: f.catalog, projectSkills: [] });
    expect(empty.ok).toBe(true);
    if (!empty.ok) return;
    expect(reconcileSkillLoadout({ fileOps: NODE_PROJECTION_FILE_OPS, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout: empty.loadout, runtime, cwd: f.project, apply: true, clock: systemClock }))
      .toMatchObject({ ok: true, removed: ["managed"] });
    expect(() => git(f.root, "check-ignore", "--no-index", join(f.project, harnessDir, "skills", "managed", "SKILL.md"))).toThrow();
    expect(readFileSync(excludePath, "utf8")).toBe(operatorExclude);
    expect(git(f.root, "status", "--porcelain=v1", "--untracked-files=all")).toBe("");
  });

  it("refuses before projecting when a foreign ignore covers only part of a multi-file skill", () => {
    const f = fixture([]);
    writeSkill(f.catalog, "managed");
    mkdirSync(join(f.catalog, "managed", "scripts"), { recursive: true });
    writeFileSync(join(f.catalog, "managed", "scripts", "helper.txt"), "managed helper\n");
    const ignorePath = join(f.project, ".agents", "skills", ".gitignore");
    mkdirSync(join(ignorePath, ".."), { recursive: true });
    writeFileSync(ignorePath, "/managed/SKILL.md\n");
    commit(f.root);

    const selected = resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, pathJudgeIo: UNJUDGED_CATALOG_ROOT, catalogRoot: f.catalog, projectSkills: ["managed"] });
    expect(selected.ok).toBe(true);
    if (!selected.ok) return;
    const result = reconcileSkillLoadout({ fileOps: NODE_PROJECTION_FILE_OPS, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout: selected.loadout, runtime: "codex", cwd: f.project, apply: true, clock: systemClock });
    const repeated = reconcileSkillLoadout({ fileOps: NODE_PROJECTION_FILE_OPS, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout: selected.loadout, runtime: "codex", cwd: f.project, apply: true, clock: systemClock });

    expect(result).toMatchObject({ ok: false, applied: false, errors: [{ code: "git_exclusion_failed" }] });
    expect(repeated).toMatchObject({ ok: false, applied: false, errors: [{ code: "git_exclusion_failed" }] });
    expect(existsSync(join(f.project, ".agents", "skills", "managed"))).toBe(false);
    expect(existsSync(join(f.project, ".openrig", "skill-loadouts", "codex.json"))).toBe(false);
    expect(readFileSync(ignorePath, "utf8")).toBe("/managed/SKILL.md\n");
    expect(git(f.root, "status", "--porcelain=v1", "--untracked-files=all")).toBe("");
  });

  // workspaces-727 (from the kgu census): writeFileAtomic took the replacement's mode from lstat(path), so a symlinked managed .gitignore
  // was replaced by a WORLD-WRITABLE file (the link's own 0777) and the file it named was left behind. A link is never rewritten now.
  it("never replaces a symlinked managed .gitignore, and never writes one world-writable: the link and its target are left as they are", () => {
    const f = fixture([]);
    writeSkill(f.catalog, "managed");
    writeSkill(f.catalog, "second");
    commit(f.root);
    const first = resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, pathJudgeIo: UNJUDGED_CATALOG_ROOT, catalogRoot: f.catalog, projectSkills: ["managed"] });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(reconcileSkillLoadout({ fileOps: NODE_PROJECTION_FILE_OPS, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout: first.loadout, runtime: "codex", cwd: f.project, apply: true, clock: systemClock })).toMatchObject({ ok: true });
    // The managed .gitignore moves to a dotfiles copy at 0644 and is linked back in its place.
    const ignorePath = join(f.project, ".agents", "skills", ".gitignore");
    const dotfiles = join(f.root, "dotfiles");
    mkdirSync(dotfiles, { recursive: true });
    const real = join(dotfiles, "skills.gitignore");
    renameSync(ignorePath, real);
    chmodSync(real, 0o644);
    symlinkSync(real, ignorePath);
    const before = readFileSync(real, "utf8");

    const both = resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, pathJudgeIo: UNJUDGED_CATALOG_ROOT, catalogRoot: f.catalog, projectSkills: ["managed", "second"] });
    expect(both.ok).toBe(true);
    if (!both.ok) return;
    const result = reconcileSkillLoadout({ fileOps: NODE_PROJECTION_FILE_OPS, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout: both.loadout, runtime: "codex", cwd: f.project, apply: true, clock: systemClock });

    // The reported symptom first: what the path names (followed) must not be writable by others.
    expect((statSync(ignorePath).mode & 0o777).toString(8)).not.toBe("777");
    expect(lstatSync(ignorePath).isSymbolicLink()).toBe(true);
    expect(lstatSync(real).mode & 0o777).toBe(0o644);
    expect(readFileSync(real, "utf8")).toBe(before);
    // Refused at planning, before anything is projected (the writer's own refusal is the layer behind it).
    expect(result).toMatchObject({ ok: false, applied: false, errors: [{ code: "git_exclusion_failed" }] });
    expect(JSON.stringify(result)).toContain("Git ignore file that is a symbolic link");
  });

  it("does not hide an unowned same-path skill in a sibling linked worktree", () => {
    const f = fixture([]);
    writeSkill(f.catalog, "managed");
    commit(f.root);
    const sibling = mkdtempSync(join(tmpdir(), "openrig-skill-loadout-linked-"));
    roots.push(sibling);
    rmSync(sibling, { recursive: true, force: true });
    git(f.root, "worktree", "add", "-q", "--detach", sibling, "HEAD");
    const foreignSkill = join(sibling, "project", ".agents", "skills", "managed", "SKILL.md");
    mkdirSync(join(foreignSkill, ".."), { recursive: true });
    writeFileSync(foreignSkill, "# unowned sibling skill\n");
    const visible = "?? project/.agents/skills/managed/SKILL.md";
    expect(git(sibling, "status", "--porcelain=v1", "--untracked-files=all")).toBe(visible);

    const selected = resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, pathJudgeIo: UNJUDGED_CATALOG_ROOT, catalogRoot: f.catalog, projectSkills: ["managed"] });
    expect(selected.ok).toBe(true);
    if (!selected.ok) return;
    expect(reconcileSkillLoadout({ fileOps: NODE_PROJECTION_FILE_OPS, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout: selected.loadout, runtime: "codex", cwd: f.project, apply: true, clock: systemClock }))
      .toMatchObject({ ok: true, applied: true });

    expect(git(f.root, "status", "--porcelain=v1", "--untracked-files=all")).toBe("");
    expect(git(sibling, "status", "--porcelain=v1", "--untracked-files=all")).toBe(visible);
  });

  it("composes both runtime projections in one Git working tree", () => {
    const f = fixture([]);
    writeSkill(f.catalog, "managed");
    commit(f.root);
    const selected = resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, pathJudgeIo: UNJUDGED_CATALOG_ROOT, catalogRoot: f.catalog, projectSkills: ["managed"] });
    expect(selected.ok).toBe(true);
    if (!selected.ok) return;

    expect(reconcileSkillLoadout({ fileOps: NODE_PROJECTION_FILE_OPS, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout: selected.loadout, runtime: "codex", cwd: f.project, apply: true, clock: systemClock }))
      .toMatchObject({ ok: true, applied: true });
    expect(reconcileSkillLoadout({ fileOps: NODE_PROJECTION_FILE_OPS, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout: selected.loadout, runtime: "claude-code", cwd: f.project, apply: true, clock: systemClock }))
      .toMatchObject({ ok: true, applied: true });
    expect(reconcileSkillLoadout({ fileOps: NODE_PROJECTION_FILE_OPS, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout: selected.loadout, runtime: "codex", cwd: f.project, apply: true, clock: systemClock }))
      .toMatchObject({ ok: true, applied: false });

    const manifestIgnore = readFileSync(join(f.project, ".openrig", "skill-loadouts", ".gitignore"), "utf8");
    expect(manifestIgnore).toContain("# BEGIN OpenRig managed skill loadout codex");
    expect(manifestIgnore).toContain("# BEGIN OpenRig managed skill loadout claude-code");
    expect(git(f.root, "status", "--porcelain=v1", "--untracked-files=all")).toBe("");
  });

  it("projects safely when the working directory is outside Git", () => {
    const f = fixture([]);
    writeSkill(f.catalog, "managed");
    commit(f.root);
    const cwd = mkdtempSync(join(tmpdir(), "openrig-skill-loadout-no-git-"));
    roots.push(cwd);
    const selected = resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, pathJudgeIo: UNJUDGED_CATALOG_ROOT, catalogRoot: f.catalog, projectSkills: ["managed"] });
    expect(selected.ok).toBe(true);
    if (!selected.ok) return;

    expect(reconcileSkillLoadout({ fileOps: NODE_PROJECTION_FILE_OPS, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout: selected.loadout, runtime: "codex", cwd, apply: true, clock: systemClock }))
      .toMatchObject({ ok: true, applied: true });
    expect(reconcileSkillLoadout({ fileOps: NODE_PROJECTION_FILE_OPS, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout: selected.loadout, runtime: "codex", cwd, apply: true, clock: systemClock }))
      .toMatchObject({ ok: true, applied: false });
    expect(readFileSync(join(cwd, ".agents", "skills", "managed", "SKILL.md"), "utf8")).toContain("name: managed");
    expect(existsSync(join(cwd, ".git"))).toBe(false);
  });

  it.each([
    ["claude-code", ".claude"],
    ["codex", ".agents"],
  ] as const)("preserves a %s projection after a mode-only local edit", (runtime, harnessDir) => {
    const f = fixture([]);
    writeSkill(f.catalog, "executable");
    writeFileSync(join(f.catalog, "executable", "helper.sh"), "#!/bin/sh\necho executable\n");
    chmodSync(join(f.catalog, "executable", "helper.sh"), 0o755);
    commit(f.root);

    const selected = resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, pathJudgeIo: UNJUDGED_CATALOG_ROOT, catalogRoot: f.catalog, projectSkills: ["executable"] });
    expect(selected.ok).toBe(true);
    if (!selected.ok) return;
    expect(reconcileSkillLoadout({ fileOps: NODE_PROJECTION_FILE_OPS, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout: selected.loadout, runtime, cwd: f.project, apply: true, clock: systemClock }).ok).toBe(true);

    const target = join(f.project, harnessDir, "skills", "executable");
    const helper = join(target, "helper.sh");
    chmodSync(helper, 0o644);
    const inspection = reconcileSkillLoadout({ fileOps: NODE_PROJECTION_FILE_OPS, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout: selected.loadout, runtime, cwd: f.project, clock: systemClock });

    const empty = resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, pathJudgeIo: UNJUDGED_CATALOG_ROOT, catalogRoot: f.catalog, projectSkills: [] });
    expect(empty.ok).toBe(true);
    if (!empty.ok) return;
    const deselected = reconcileSkillLoadout({ fileOps: NODE_PROJECTION_FILE_OPS, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout: empty.loadout, runtime, cwd: f.project, apply: true, clock: systemClock });

    expect({
      inspectionStatus: inspection.receipts[0]?.status,
      deselectionOk: deselected.ok,
      deselectionApplied: deselected.applied,
      removed: deselected.removed,
      errorCodes: deselected.errors.map((error) => error.code),
      targetExists: existsSync(target),
      helperMode: existsSync(helper) ? lstatSync(helper).mode & 0o777 : null,
    }).toEqual({
      inspectionStatus: "conflicting",
      deselectionOk: false,
      deselectionApplied: false,
      removed: [],
      errorCodes: ["stale_target_modified"],
      targetExists: true,
      helperMode: 0o644,
    });
  });

  it("protects modified owned targets and leaves an equal unowned shadow untouched", () => {
    const f = fixture([]);
    writeSkill(f.catalog, "owned");
    writeSkill(f.catalog, "shadow");
    commit(f.root);
    const selected = resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, pathJudgeIo: UNJUDGED_CATALOG_ROOT, catalogRoot: f.catalog, projectSkills: ["owned"] });
    expect(selected.ok).toBe(true);
    if (!selected.ok) return;
    expect(reconcileSkillLoadout({ fileOps: NODE_PROJECTION_FILE_OPS, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout: selected.loadout, runtime: "codex", cwd: f.project, apply: true, clock: systemClock }).ok).toBe(true);
    writeFileSync(join(f.project, ".agents", "skills", "owned", "SKILL.md"), "operator edit\n");

    const empty = resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, pathJudgeIo: UNJUDGED_CATALOG_ROOT, catalogRoot: f.catalog, projectSkills: [] });
    expect(empty.ok).toBe(true);
    if (!empty.ok) return;
    const refused = reconcileSkillLoadout({ fileOps: NODE_PROJECTION_FILE_OPS, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout: empty.loadout, runtime: "codex", cwd: f.project, apply: true, clock: systemClock });
    expect(refused).toMatchObject({ ok: false, applied: false, errors: [{ code: "stale_target_modified" }] });
    expect(readFileSync(join(f.project, ".agents", "skills", "owned", "SKILL.md"), "utf8")).toBe("operator edit\n");

    rmSync(join(f.project, ".agents", "skills", "owned"), { recursive: true, force: true });
    mkdirSync(join(f.project, ".agents", "skills", "shadow"), { recursive: true });
    writeFileSync(
      join(f.project, ".agents", "skills", "shadow", "SKILL.md"),
      readFileSync(join(f.catalog, "shadow", "SKILL.md")),
    );
    const shadow = resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, pathJudgeIo: UNJUDGED_CATALOG_ROOT, catalogRoot: f.catalog, projectSkills: ["shadow"] });
    expect(shadow.ok).toBe(true);
    if (!shadow.ok) return;
    const observed = reconcileSkillLoadout({ fileOps: NODE_PROJECTION_FILE_OPS, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout: shadow.loadout, runtime: "codex", cwd: f.project, clock: systemClock });
    expect(must(observed.receipts[0]).status).toBe("shadowed");
  });

  it("adds and switches project selections in place while system, topology, and unrelated entries stay byte-stable", () => {
    const f = fixture(["system-skill"]);
    for (const id of ["system-skill", "topology-skill", "project-a", "project-b"]) writeSkill(f.catalog, id);
    commit(f.root);
    const unrelated = join(f.project, ".agents", "skills", "local-only");
    mkdirSync(unrelated, { recursive: true });
    writeFileSync(join(unrelated, "SKILL.md"), "local bytes\n");

    const noProject = resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, pathJudgeIo: UNJUDGED_CATALOG_ROOT,
      catalogRoot: f.catalog,
      topologySkills: ["topology-skill"],
      projectSkills: [],
    });
    expect(noProject.ok).toBe(true);
    if (!noProject.ok) return;
    expect(reconcileSkillLoadout({ fileOps: NODE_PROJECTION_FILE_OPS, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout: noProject.loadout, runtime: "codex", cwd: f.project, apply: true, clock: systemClock }).ok).toBe(true);
    const systemBefore = readFileSync(join(f.project, ".agents", "skills", "system-skill", "SKILL.md"));
    const topologyBefore = readFileSync(join(f.project, ".agents", "skills", "topology-skill", "SKILL.md"));

    const projectA = resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, pathJudgeIo: UNJUDGED_CATALOG_ROOT,
      catalogRoot: f.catalog,
      topologySkills: ["topology-skill"],
      projectSkills: ["project-a"],
    });
    expect(projectA.ok).toBe(true);
    if (!projectA.ok) return;
    expect(reconcileSkillLoadout({ fileOps: NODE_PROJECTION_FILE_OPS, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout: projectA.loadout, runtime: "codex", cwd: f.project, apply: true, clock: systemClock }))
      .toMatchObject({ ok: true, removed: [] });

    const projectB = resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, pathJudgeIo: UNJUDGED_CATALOG_ROOT,
      catalogRoot: f.catalog,
      topologySkills: ["topology-skill"],
      projectSkills: ["project-b"],
    });
    expect(projectB.ok).toBe(true);
    if (!projectB.ok) return;
    expect(reconcileSkillLoadout({ fileOps: NODE_PROJECTION_FILE_OPS, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout: projectB.loadout, runtime: "codex", cwd: f.project, apply: true, clock: systemClock }))
      .toMatchObject({ ok: true, removed: ["project-a"] });

    expect(readFileSync(join(f.project, ".agents", "skills", "system-skill", "SKILL.md"))).toEqual(systemBefore);
    expect(readFileSync(join(f.project, ".agents", "skills", "topology-skill", "SKILL.md"))).toEqual(topologyBefore);
    expect(readFileSync(join(unrelated, "SKILL.md"), "utf8")).toBe("local bytes\n");
    expect(() => readFileSync(join(f.project, ".agents", "skills", "project-a", "SKILL.md"))).toThrow();
    expect(readFileSync(join(f.project, ".agents", "skills", "project-b", "SKILL.md"), "utf8")).toContain("project-b");
  });

  it("retains an installed project selection when seat startup has no project input and clears it only on explicit empty install", () => {
    const f = fixture(["system-skill"]);
    writeSkill(f.catalog, "system-skill");
    writeSkill(f.catalog, "project-skill");
    commit(f.root);

    const installed = resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, pathJudgeIo: UNJUDGED_CATALOG_ROOT, catalogRoot: f.catalog, projectSkills: ["project-skill"] });
    expect(installed.ok).toBe(true);
    if (!installed.ok) return;
    expect(reconcileSkillLoadout({ fileOps: NODE_PROJECTION_FILE_OPS, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout: installed.loadout, runtime: "codex", cwd: f.project, apply: true, clock: systemClock }).ok).toBe(true);

    const startupWithoutProject = resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, pathJudgeIo: UNJUDGED_CATALOG_ROOT,
      catalogRoot: f.catalog,
      topologySkills: [],
      projectRoot: join(f.root, "cwd-with-no-project-manifest"),
    });
    expect(startupWithoutProject.ok).toBe(true);
    if (!startupWithoutProject.ok) return;
    expect(startupWithoutProject.loadout.projectSelectionDeclared).toBe(false);
    const preserved = reconcileSkillLoadout({ fileOps: NODE_PROJECTION_FILE_OPS, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS,
      loadout: startupWithoutProject.loadout,
      runtime: "codex",
      cwd: f.project,
      topologyOwner: "seat-a",
      apply: true,
      clock: systemClock,
    });
    expect(preserved).toMatchObject({ ok: true, applied: false, removed: [] });
    expect(preserved.receipts.find((receipt) => receipt.id === "project-skill")?.selectedBy).toEqual(["project"]);
    expect(existsSync(join(f.project, ".agents", "skills", "project-skill", "SKILL.md"))).toBe(true);

    const explicitEmpty = resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, pathJudgeIo: UNJUDGED_CATALOG_ROOT, catalogRoot: f.catalog, projectSkills: [] });
    expect(explicitEmpty.ok).toBe(true);
    if (!explicitEmpty.ok) return;
    expect(explicitEmpty.loadout.projectSelectionDeclared).toBe(true);
    const cleared = reconcileSkillLoadout({ fileOps: NODE_PROJECTION_FILE_OPS, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout: explicitEmpty.loadout, runtime: "codex", cwd: f.project, apply: true, clock: systemClock });
    expect(cleared).toMatchObject({ ok: true, removed: ["project-skill"] });
    expect(existsSync(join(f.project, ".agents", "skills", "project-skill", "SKILL.md"))).toBe(false);
  });

  it("refuses incompatible symlink targets and reports restored state after a projection rollback", () => {
    const f = fixture([]);
    writeSkill(f.catalog, "selected");
    commit(f.root);
    const selected = resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, pathJudgeIo: UNJUDGED_CATALOG_ROOT, catalogRoot: f.catalog, projectSkills: ["selected"] });
    expect(selected.ok).toBe(true);
    if (!selected.ok) return;

    const external = join(f.root, "external");
    writeSkill(external, "selected");
    mkdirSync(join(f.project, ".agents", "skills"), { recursive: true });
    symlinkSync(join(external, "selected"), join(f.project, ".agents", "skills", "selected"));
    const linked = reconcileSkillLoadout({ fileOps: NODE_PROJECTION_FILE_OPS, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout: selected.loadout, runtime: "codex", cwd: f.project, apply: true, clock: systemClock });
    expect(linked).toMatchObject({ ok: false, applied: false, errors: [{ code: "target_conflict" }] });

    rmSync(join(f.project, ".agents"), { recursive: true, force: true });
    mkdirSync(join(f.project, ".agents", "skills"), { recursive: true });
    mkdirSync(join(f.project, ".openrig"), { recursive: true });
    writeFileSync(join(f.project, ".openrig", "skill-loadouts"), "not a directory\n");
    const failed = reconcileSkillLoadout({ fileOps: NODE_PROJECTION_FILE_OPS, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout: selected.loadout, runtime: "codex", cwd: f.project, apply: true, clock: systemClock });
    expect(failed).toMatchObject({ ok: false, applied: false, errors: [{ code: "projection_failed" }] });
    expect(failed.receipts).toMatchObject([{
      id: "selected",
      status: "missing",
      detail: "selected skill is not projected",
    }]);
    expect(existsSync(join(f.project, ".agents", "skills", "selected"))).toBe(false);
    expect(existsSync(join(f.project, ".openrig", "skill-loadouts", "codex.json"))).toBe(false);
    expect(readFileSync(join(f.project, ".openrig", "skill-loadouts"), "utf8")).toBe("not a directory\n");
    expect(existsSync(join(f.project, ".agents", "skills", ".gitignore"))).toBe(false);

    const prior = fixture([]);
    writeSkill(prior.catalog, "selected", "selected", "# prior bytes\n");
    commit(prior.root);
    const initial = resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, pathJudgeIo: UNJUDGED_CATALOG_ROOT, catalogRoot: prior.catalog, projectSkills: ["selected"] });
    expect(initial.ok).toBe(true);
    if (!initial.ok) return;
    expect(reconcileSkillLoadout({ fileOps: NODE_PROJECTION_FILE_OPS, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout: initial.loadout, runtime: "codex", cwd: prior.project, apply: true, clock: systemClock }).ok).toBe(true);

    writeSkill(prior.catalog, "selected", "selected", "# replacement bytes\n");
    writeSkill(prior.catalog, "new-skill");
    commit(prior.root);
    const replacement = resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, pathJudgeIo: UNJUDGED_CATALOG_ROOT, catalogRoot: prior.catalog, projectSkills: ["new-skill", "selected"] });
    expect(replacement.ok).toBe(true);
    if (!replacement.ok) return;

    const manifestDirectory = join(prior.project, ".openrig", "skill-loadouts");
    chmodSync(manifestDirectory, 0o555);
    let rolledBack;
    try {
      rolledBack = reconcileSkillLoadout({ fileOps: NODE_PROJECTION_FILE_OPS, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout: replacement.loadout, runtime: "codex", cwd: prior.project, apply: true, clock: systemClock });
    } finally {
      chmodSync(manifestDirectory, 0o755);
    }
    expect(rolledBack).toMatchObject({ ok: false, applied: false, errors: [{ code: "projection_failed" }] });
    expect(rolledBack.receipts).toMatchObject([
      { id: "new-skill", status: "missing", detail: "selected skill is not projected" },
      { id: "selected", status: "stale", detail: "owned target still matches the prior projection and can be refreshed safely" },
    ]);
    expect(existsSync(join(prior.project, ".agents", "skills", "new-skill"))).toBe(false);
    expect(readFileSync(join(prior.project, ".agents", "skills", "selected", "SKILL.md"), "utf8")).toContain("prior bytes");
  });

  it("unions topology selections from seats that share one runtime working directory", () => {
    const f = fixture(["system-skill"]);
    for (const id of ["system-skill", "role-a", "role-b"]) writeSkill(f.catalog, id);
    commit(f.root);

    const loadoutA = resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, pathJudgeIo: UNJUDGED_CATALOG_ROOT, catalogRoot: f.catalog, topologySkills: ["role-a"] });
    const loadoutB = resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, pathJudgeIo: UNJUDGED_CATALOG_ROOT, catalogRoot: f.catalog, topologySkills: ["role-b"] });
    expect(loadoutA.ok).toBe(true);
    expect(loadoutB.ok).toBe(true);
    if (!loadoutA.ok || !loadoutB.ok) return;
    expect(reconcileSkillLoadout({ fileOps: NODE_PROJECTION_FILE_OPS, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout: loadoutA.loadout, runtime: "codex", cwd: f.project, topologyOwner: "seat-a", apply: true, clock: systemClock }).ok).toBe(true);
    expect(reconcileSkillLoadout({ fileOps: NODE_PROJECTION_FILE_OPS, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout: loadoutB.loadout, runtime: "codex", cwd: f.project, topologyOwner: "seat-b", apply: true, clock: systemClock }).ok).toBe(true);
    expect(existsSync(join(f.project, ".agents", "skills", "role-a", "SKILL.md"))).toBe(true);
    expect(existsSync(join(f.project, ".agents", "skills", "role-b", "SKILL.md"))).toBe(true);

    const systemOnly = resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, pathJudgeIo: UNJUDGED_CATALOG_ROOT, catalogRoot: f.catalog, topologySkills: [] });
    expect(systemOnly.ok).toBe(true);
    if (!systemOnly.ok) return;
    const clearedA = reconcileSkillLoadout({ fileOps: NODE_PROJECTION_FILE_OPS, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout: systemOnly.loadout, runtime: "codex", cwd: f.project, topologyOwner: "seat-a", apply: true, clock: systemClock });
    expect(clearedA).toMatchObject({ ok: true, removed: ["role-a"] });
    expect(existsSync(join(f.project, ".agents", "skills", "role-a", "SKILL.md"))).toBe(false);
    expect(existsSync(join(f.project, ".agents", "skills", "role-b", "SKILL.md"))).toBe(true);

    const clearedB = reconcileSkillLoadout({ fileOps: NODE_PROJECTION_FILE_OPS, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout: systemOnly.loadout, runtime: "codex", cwd: f.project, topologyOwner: "seat-b", apply: true, clock: systemClock });
    expect(clearedB).toMatchObject({ ok: true, removed: ["role-b"] });
    expect(existsSync(join(f.project, ".agents", "skills", "role-b", "SKILL.md"))).toBe(false);
    expect(existsSync(join(f.project, ".agents", "skills", "system-skill", "SKILL.md"))).toBe(true);
  });

  it("refuses an unsafe topology owner and a manifest that redirects ownership outside the harness root", () => {
    const f = fixture([]);
    writeSkill(f.catalog, "owned");
    commit(f.root);
    const selected = resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, pathJudgeIo: UNJUDGED_CATALOG_ROOT, catalogRoot: f.catalog, topologySkills: ["owned"] });
    expect(selected.ok).toBe(true);
    if (!selected.ok) return;

    const unsafeOwner = reconcileSkillLoadout({ fileOps: NODE_PROJECTION_FILE_OPS, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS,
      loadout: selected.loadout,
      runtime: "codex",
      cwd: f.project,
      topologyOwner: "__proto__",
      apply: true,
      clock: systemClock,
    });
    expect(unsafeOwner).toMatchObject({ ok: false, errors: [{ code: "topology_owner_invalid" }] });

    expect(reconcileSkillLoadout({ fileOps: NODE_PROJECTION_FILE_OPS, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout: selected.loadout, runtime: "codex", cwd: f.project, apply: true, clock: systemClock }).ok).toBe(true);
    const manifestPath = join(f.project, ".openrig", "skill-loadouts", "codex.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { skills: { target: string }[] };
    const external = join(f.root, "must-survive");
    mkdirSync(external);
    writeFileSync(join(external, "marker"), "preserved\n");
    must(manifest.skills[0]).target = external;
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

    const empty = resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, pathJudgeIo: UNJUDGED_CATALOG_ROOT, catalogRoot: f.catalog, topologySkills: [] });
    expect(empty.ok).toBe(true);
    if (!empty.ok) return;
    const refused = reconcileSkillLoadout({ fileOps: NODE_PROJECTION_FILE_OPS, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout: empty.loadout, runtime: "codex", cwd: f.project, apply: true, clock: systemClock });
    expect(refused).toMatchObject({ ok: false, errors: [{ code: "ownership_manifest_invalid" }] });
    expect(readFileSync(join(external, "marker"), "utf8")).toBe("preserved\n");
  });

  it("refuses an ownership manifest carrying an unknown selectedBy source", () => {
    const f = fixture([]);
    writeSkill(f.catalog, "owned");
    commit(f.root);
    const selected = resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, pathJudgeIo: UNJUDGED_CATALOG_ROOT, catalogRoot: f.catalog, topologySkills: ["owned"] });
    expect(selected.ok).toBe(true);
    if (!selected.ok) return;
    expect(reconcileSkillLoadout({ fileOps: NODE_PROJECTION_FILE_OPS, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout: selected.loadout, runtime: "codex", cwd: f.project, apply: true, clock: systemClock }).ok).toBe(true);

    const manifestPath = join(f.project, ".openrig", "skill-loadouts", "codex.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { skills: { selectedBy: string[] }[] };
    must(manifest.skills[0]).selectedBy = ["rogue"];
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

    const refused = reconcileSkillLoadout({ fileOps: NODE_PROJECTION_FILE_OPS, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout: selected.loadout, runtime: "codex", cwd: f.project, apply: true, clock: systemClock });
    expect(refused).toMatchObject({ ok: false, errors: [{ code: "ownership_manifest_invalid" }] });
  });
});

describe("plugin skills in the managed loadout", () => {
  function writePlugin(root: string, manifests: string[], skills: string[]): string {
    const plugin = join(root, "plugins", "core");
    for (const manifest of manifests) {
      mkdirSync(join(plugin, manifest), { recursive: true });
      writeFileSync(join(plugin, manifest, "plugin.json"), JSON.stringify({ name: "core", version: "1.2.3", skills: "./skills" }));
    }
    for (const id of skills) writeSkill(join(plugin, "skills"), id);
    return plugin;
  }

  function loadoutOf(entries: SkillLoadout["entries"], root: string): SkillLoadout {
    return { catalogRoot: join(root, "no-catalog"), catalogRevision: null, catalogDigest: null, projectSelectionDeclared: false, projectSelection: [], entries };
  }

  it("selects a plugin's skills only for the runtimes its manifests or plugin type name", () => {
    const f = fixture([]);
    const plugin = writePlugin(f.root, [".claude-plugin"], ["queue-handoff", "delegating-work"]);

    const claude = resolvePluginSkills({ tree: NODE_CATALOG_TREE_READS, pluginId: "core", pluginRoot: plugin, runtime: "claude-code" });
    expect(claude.warnings).toEqual([]);
    expect(claude.entries.map((entry) => [entry.id, entry.selectedBy, entry.revision, entry.pluginId, entry.sourceDir])).toEqual([
      ["delegating-work", ["topology"], "plugin:core@1.2.3", "core", join(plugin, "skills", "delegating-work")],
      ["queue-handoff", ["topology"], "plugin:core@1.2.3", "core", join(plugin, "skills", "queue-handoff")],
    ]);
    expect(resolvePluginSkills({ tree: NODE_CATALOG_TREE_READS, pluginId: "core", pluginRoot: plugin, runtime: "codex" }).entries).toEqual([]);
    expect(resolvePluginSkills({ tree: NODE_CATALOG_TREE_READS, pluginId: "core", pluginRoot: plugin, runtime: "codex", pluginType: "codex" }).entries.map((entry) => entry.id))
      .toEqual(["delegating-work", "queue-handoff"]);
    expect(resolvePluginSkills({ tree: NODE_CATALOG_TREE_READS, pluginId: "core", pluginRoot: plugin, runtime: "claude-code", pluginType: "codex" }).entries).toEqual([]);
  });

  it("returns only the included skills, and every skill when nothing is included", () => {
    const f = fixture([]);
    const plugin = writePlugin(f.root, [".claude-plugin", ".codex-plugin"], ["queue-handoff", "delegating-work", "refocusing"]);
    const all = resolvePluginSkills({ tree: NODE_CATALOG_TREE_READS, pluginId: "core", pluginRoot: plugin, runtime: "claude-code" });
    expect(all.entries.map((entry) => entry.id)).toEqual(["delegating-work", "queue-handoff", "refocusing"]);

    for (const runtime of ["claude-code", "codex"] as const) {
      const some = resolvePluginSkills({ tree: NODE_CATALOG_TREE_READS, pluginId: "core", pluginRoot: plugin, runtime, include: ["refocusing", "queue-handoff"] });
      expect(some.entries.map((entry) => entry.id)).toEqual(["queue-handoff", "refocusing"]);
    }
    // The kept entries are the same records the unfiltered read produces.
    expect(resolvePluginSkills({ tree: NODE_CATALOG_TREE_READS, pluginId: "core", pluginRoot: plugin, runtime: "claude-code", include: ["queue-handoff"] }).entries)
      .toEqual(all.entries.filter((entry) => entry.id === "queue-handoff"));
    expect(resolvePluginSkills({ tree: NODE_CATALOG_TREE_READS, pluginId: "core", pluginRoot: plugin, runtime: "claude-code", include: [] }).entries).toEqual([]);
    expect(listPluginSkillNames(NODE_CATALOG_TREE_READS, plugin)).toEqual(["delegating-work", "queue-handoff", "refocusing"]);
  });

  it("matches included names against each skill's frontmatter name, not its folder name", () => {
    const f = fixture([]);
    const plugin = writePlugin(f.root, [".claude-plugin"], ["queue-handoff"]);
    writeSkill(join(plugin, "skills"), "handover-folder", "seat-handover");

    expect(listPluginSkillNames(NODE_CATALOG_TREE_READS, plugin)).toEqual(["queue-handoff", "seat-handover"]);
    const byName = resolvePluginSkills({ tree: NODE_CATALOG_TREE_READS, pluginId: "core", pluginRoot: plugin, runtime: "claude-code", include: ["seat-handover"] });
    expect(byName.entries.map((entry) => [entry.id, entry.sourceDir])).toEqual([["seat-handover", join(plugin, "skills", "handover-folder")]]);
    expect(resolvePluginSkills({ tree: NODE_CATALOG_TREE_READS, pluginId: "core", pluginRoot: plugin, runtime: "claude-code", include: ["handover-folder"] }).entries).toEqual([]);
  });

  it("lists the skill names each runtime's own manifest points at when the two manifests name different folders", () => {
    const f = fixture([]);
    const plugin = join(f.root, "plugins", "core");
    for (const [manifest, folder] of [[".claude-plugin", "claude-skills"], [".codex-plugin", "codex-skills"]] as const) {
      mkdirSync(join(plugin, manifest), { recursive: true });
      writeFileSync(join(plugin, manifest, "plugin.json"), JSON.stringify({ name: "core", version: "1.2.3", skills: `./${folder}` }));
    }
    writeSkill(join(plugin, "claude-skills"), "claude-only");
    writeSkill(join(plugin, "codex-skills"), "codex-only");

    expect(listPluginSkillNames(NODE_CATALOG_TREE_READS, plugin)).toEqual(["claude-only"]);
    expect(listPluginSkillNames(NODE_CATALOG_TREE_READS, plugin, "claude-code")).toEqual(["claude-only"]);
    expect(listPluginSkillNames(NODE_CATALOG_TREE_READS, plugin, "codex")).toEqual(["codex-only"]);
    // The names checked are the ones each runtime's resolve projects.
    expect(resolvePluginSkills({ tree: NODE_CATALOG_TREE_READS, pluginId: "core", pluginRoot: plugin, runtime: "codex" }).entries.map((entry) => entry.id)).toEqual(["codex-only"]);
    expect(resolvePluginSkills({ tree: NODE_CATALOG_TREE_READS, pluginId: "core", pluginRoot: plugin, runtime: "claude-code" }).entries.map((entry) => entry.id)).toEqual(["claude-only"]);
  });

  it("removes only the deselected copies OpenRig owns when a seat's selection narrows, and adds them back when it widens", () => {
    const f = fixture([]);
    const plugin = writePlugin(f.root, [".claude-plugin"], ["queue-handoff", "delegating-work", "refocusing", "mission-slice-sop"]);
    const skillsDir = join(f.project, ".claude", "skills");
    const resolve = (include?: string[]) =>
      loadoutOf(resolvePluginSkills({ tree: NODE_CATALOG_TREE_READS, pluginId: "core", pluginRoot: plugin, runtime: "claude-code", ...(include ? { include } : {}) }).entries, f.root);
    const reconcile = (loadout: SkillLoadout) =>
      reconcileSkillLoadout({ fileOps: NODE_PROJECTION_FILE_OPS, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout, runtime: "claude-code", cwd: f.project, topologyOwner: "build-impl@proj", apply: true, clock: systemClock });

    // The user's own skill, which OpenRig never projected.
    mkdirSync(join(skillsDir, "mine"), { recursive: true });
    writeFileSync(join(skillsDir, "mine", "SKILL.md"), "---\nname: mine\ndescription: The user's own.\n---\n");
    expect(reconcile(resolve())).toMatchObject({ ok: true, applied: true });
    expect(readdirSync(skillsDir).filter((name) => name !== ".gitignore").sort()).toEqual(["delegating-work", "mine", "mission-slice-sop", "queue-handoff", "refocusing"]);
    // An operator edit to a copy that is about to be deselected.
    const edited = join(skillsDir, "mission-slice-sop", "SKILL.md");
    writeFileSync(edited, "operator edit\n");

    const narrowed = reconcile(resolve(["queue-handoff", "refocusing"]));
    expect(narrowed).toMatchObject({ ok: true, applied: true, removed: ["delegating-work"], errors: [] });
    const missionReceipt = narrowed.receipts.find((receipt) => receipt.id === "mission-slice-sop");
    expect(missionReceipt?.status).toBe("shadowed");
    expect(missionReceipt?.detail).toMatch(/^kept: .*no longer selected/);
    expect(readdirSync(skillsDir).filter((name) => name !== ".gitignore").sort()).toEqual(["mine", "mission-slice-sop", "queue-handoff", "refocusing"]);
    expect(readFileSync(edited, "utf8")).toBe("operator edit\n");
    expect(readFileSync(join(skillsDir, "mine", "SKILL.md"), "utf8")).toContain("The user's own.");
    const manifestPath = join(f.project, ".openrig", "skill-loadouts", "claude-code.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { skills: { id: string }[]; topologySelections: Record<string, string[]> };
    expect(manifest.skills.map((skill) => skill.id)).toEqual(["queue-handoff", "refocusing"]);
    expect(manifest.topologySelections).toEqual({ "build-impl@proj": ["queue-handoff", "refocusing"] });
    // The ignore block lists only the copies OpenRig still owns.
    const ignore = readFileSync(join(skillsDir, ".gitignore"), "utf8");
    expect(ignore).toMatch(/\/queue-handoff\//);
    expect(ignore).toMatch(/\/refocusing\//);
    expect(ignore).not.toMatch(/delegating-work|mission-slice-sop|mine/);

    // Relaunching with the same narrow list changes nothing.
    expect(reconcile(resolve(["queue-handoff", "refocusing"]))).toMatchObject({ ok: true, applied: false, removed: [] });

    // Widening again projects delegating-work; the edited copy, no longer OpenRig's, is left as it is.
    const widened = reconcile(resolve());
    expect(widened).toMatchObject({ ok: true, errors: [] });
    expect(existsSync(join(skillsDir, "delegating-work", "SKILL.md"))).toBe(true);
    expect(readFileSync(edited, "utf8")).toBe("operator edit\n");
  });

  it("skips a plugin skill it cannot copy exactly and says why", () => {
    const f = fixture([]);
    const plugin = writePlugin(f.root, [".claude-plugin"], ["good", "linked"]);
    symlinkSync(join(plugin, "skills", "good", "SKILL.md"), join(plugin, "skills", "linked", "extra.md"));

    const result = resolvePluginSkills({ tree: NODE_CATALOG_TREE_READS, pluginId: "core", pluginRoot: plugin, runtime: "claude-code" });
    expect(result.entries.map((entry) => entry.id)).toEqual(["good"]);
    expect(result.warnings).toEqual([expect.stringMatching(/^plugin_skill_skipped: .*linked.*symlink/)]);
  });

  it.each([
    ["claude-code", ".claude"],
    ["codex", ".agents"],
  ] as const)("projects a plugin's skills into the %s project skill folder and owns them", (runtime, harnessDir) => {
    const f = fixture([]);
    const plugin = writePlugin(f.root, [".claude-plugin", ".codex-plugin"], ["queue-handoff", "delegating-work"]);
    const loadout = loadoutOf(resolvePluginSkills({ tree: NODE_CATALOG_TREE_READS, pluginId: "core", pluginRoot: plugin, runtime }).entries, f.root);

    expect(reconcileSkillLoadout({ fileOps: NODE_PROJECTION_FILE_OPS, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout, runtime, cwd: f.project, topologyOwner: "seat-a", apply: true, clock: systemClock }))
      .toMatchObject({ ok: true, applied: true });
    for (const id of ["queue-handoff", "delegating-work"]) {
      expect(readFileSync(join(f.project, harnessDir, "skills", id, "SKILL.md"), "utf8"))
        .toBe(readFileSync(join(plugin, "skills", id, "SKILL.md"), "utf8"));
    }
    const manifest = JSON.parse(readFileSync(join(f.project, ".openrig", "skill-loadouts", `${runtime}.json`), "utf8")) as {
      skills: { id: string; revision: string }[];
    };
    expect(manifest.skills.map((skill) => [skill.id, skill.revision])).toEqual([
      ["delegating-work", "plugin:core@1.2.3"],
      ["queue-handoff", "plugin:core@1.2.3"],
    ]);
    expect(reconcileSkillLoadout({ fileOps: NODE_PROJECTION_FILE_OPS, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout, runtime, cwd: f.project, topologyOwner: "seat-a", apply: true, clock: systemClock }))
      .toMatchObject({ ok: true, applied: false });
  });

  it("keeps a same-name skill OpenRig does not own and records no ownership or selection for it", () => {
    const f = fixture([]);
    const plugin = writePlugin(f.root, [".codex-plugin"], ["queue-handoff", "delegating-work"]);
    const own = join(f.project, ".agents", "skills", "queue-handoff");
    mkdirSync(own, { recursive: true });
    writeFileSync(join(own, "SKILL.md"), "---\nname: queue-handoff\ndescription: The repository's own copy.\n---\n");
    commit(f.root);
    const loadout = loadoutOf(resolvePluginSkills({ tree: NODE_CATALOG_TREE_READS, pluginId: "core", pluginRoot: plugin, runtime: "codex" }).entries, f.root);

    const result = reconcileSkillLoadout({ fileOps: NODE_PROJECTION_FILE_OPS, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout, runtime: "codex", cwd: f.project, topologyOwner: "seat-a", apply: true, clock: systemClock });
    expect(result).toMatchObject({ ok: true, applied: true, errors: [] });
    expect(readFileSync(join(own, "SKILL.md"), "utf8")).toContain("The repository's own copy.");
    expect(git(f.root, "status", "--porcelain", "--untracked-files=no")).toBe("");
    const queueReceipt = result.receipts.find((receipt) => receipt.id === "queue-handoff");
    expect(queueReceipt?.status).toBe("shadowed");
    expect(queueReceipt?.detail).toMatch(/^kept: .*does not own/);
    expect(existsSync(join(f.project, ".agents", "skills", "delegating-work", "SKILL.md"))).toBe(true);
    const manifest = JSON.parse(readFileSync(join(f.project, ".openrig", "skill-loadouts", "codex.json"), "utf8")) as {
      skills: { id: string }[];
      topologySelections: Record<string, string[]>;
    };
    expect(manifest.skills.map((skill) => skill.id)).toEqual(["delegating-work"]);
    expect(manifest.topologySelections).toEqual({ "seat-a": ["delegating-work"] });

    // A seat that shares this folder without the plugin is not blocked by the kept skill.
    expect(reconcileSkillLoadout({ fileOps: NODE_PROJECTION_FILE_OPS, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout: loadoutOf([], f.root), runtime: "codex", cwd: f.project, topologyOwner: "seat-b", apply: true, clock: systemClock }))
      .toMatchObject({ ok: true, errors: [] });
  });

  it("refreshes its own copy when the plugin's skill changes", () => {
    const f = fixture([]);
    const plugin = writePlugin(f.root, [".claude-plugin"], ["queue-handoff"]);
    const resolve = () => loadoutOf(resolvePluginSkills({ tree: NODE_CATALOG_TREE_READS, pluginId: "core", pluginRoot: plugin, runtime: "claude-code" }).entries, f.root);
    expect(reconcileSkillLoadout({ fileOps: NODE_PROJECTION_FILE_OPS, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout: resolve(), runtime: "claude-code", cwd: f.project, apply: true, clock: systemClock }).ok).toBe(true);

    writeSkill(join(plugin, "skills"), "queue-handoff", "queue-handoff", "# newer plugin bytes\n");
    const refreshed = reconcileSkillLoadout({ fileOps: NODE_PROJECTION_FILE_OPS, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout: resolve(), runtime: "claude-code", cwd: f.project, apply: true, clock: systemClock });
    expect(refreshed).toMatchObject({ ok: true, applied: true });
    expect(refreshed.receipts.find((receipt) => receipt.id === "queue-handoff")?.status).toBe("current");
    expect(readFileSync(join(f.project, ".claude", "skills", "queue-handoff", "SKILL.md"), "utf8")).toContain("newer plugin bytes");
  });

  it("keeps an edit to its own plugin copy under the same ownership record", () => {
    const f = fixture([]);
    const plugin = writePlugin(f.root, [".claude-plugin"], ["queue-handoff"]);
    const resolve = () => loadoutOf(resolvePluginSkills({ tree: NODE_CATALOG_TREE_READS, pluginId: "core", pluginRoot: plugin, runtime: "claude-code" }).entries, f.root);
    expect(reconcileSkillLoadout({ fileOps: NODE_PROJECTION_FILE_OPS, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout: resolve(), runtime: "claude-code", cwd: f.project, apply: true, clock: systemClock }).ok).toBe(true);
    const manifestPath = join(f.project, ".openrig", "skill-loadouts", "claude-code.json");
    const ownedBefore = readFileSync(manifestPath, "utf8");
    const target = join(f.project, ".claude", "skills", "queue-handoff", "SKILL.md");
    writeFileSync(target, "operator edit\n");

    writeSkill(join(plugin, "skills"), "queue-handoff", "queue-handoff", "# newer plugin bytes\n");
    const kept = reconcileSkillLoadout({ fileOps: NODE_PROJECTION_FILE_OPS, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout: resolve(), runtime: "claude-code", cwd: f.project, apply: true, clock: systemClock });
    expect(kept).toMatchObject({ ok: true, errors: [] });
    expect(kept.receipts[0]).toMatchObject({ id: "queue-handoff", status: "shadowed" });
    expect(kept.receipts[0]?.detail).toMatch(/^kept: .*changed after OpenRig projected it/);
    expect(readFileSync(target, "utf8")).toBe("operator edit\n");
    expect((JSON.parse(readFileSync(manifestPath, "utf8")) as { skills: unknown[] }).skills).toEqual((JSON.parse(ownedBefore) as { skills: unknown[] }).skills);
  });

  it("keeps an edited plugin copy that another seat sharing the folder still selects", () => {
    const f = fixture([]);
    const plugin = writePlugin(f.root, [".codex-plugin"], ["queue-handoff"]);
    const loadout = loadoutOf(resolvePluginSkills({ tree: NODE_CATALOG_TREE_READS, pluginId: "core", pluginRoot: plugin, runtime: "codex" }).entries, f.root);
    expect(reconcileSkillLoadout({ fileOps: NODE_PROJECTION_FILE_OPS, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout, runtime: "codex", cwd: f.project, topologyOwner: "seat-a", apply: true, clock: systemClock }).ok).toBe(true);
    const target = join(f.project, ".agents", "skills", "queue-handoff", "SKILL.md");
    writeFileSync(target, "operator edit\n");

    const other = reconcileSkillLoadout({ fileOps: NODE_PROJECTION_FILE_OPS, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout: loadoutOf([], f.root), runtime: "codex", cwd: f.project, topologyOwner: "seat-b", apply: true, clock: systemClock });
    expect(other).toMatchObject({ ok: true, errors: [] });
    expect(other.receipts[0]).toMatchObject({ id: "queue-handoff", status: "shadowed" });
    expect(other.receipts[0]?.detail).toMatch(/^kept: /);
    expect(readFileSync(target, "utf8")).toBe("operator edit\n");
  });

  it("leaves an edited plugin copy in place, no longer owned, when the plugin is deselected", () => {
    const f = fixture([]);
    const plugin = writePlugin(f.root, [".claude-plugin"], ["queue-handoff", "delegating-work"]);
    const loadout = loadoutOf(resolvePluginSkills({ tree: NODE_CATALOG_TREE_READS, pluginId: "core", pluginRoot: plugin, runtime: "claude-code" }).entries, f.root);
    expect(reconcileSkillLoadout({ fileOps: NODE_PROJECTION_FILE_OPS, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout, runtime: "claude-code", cwd: f.project, apply: true, clock: systemClock }).ok).toBe(true);
    const edited = join(f.project, ".claude", "skills", "queue-handoff", "SKILL.md");
    writeFileSync(edited, "operator edit\n");

    const deselected = reconcileSkillLoadout({ fileOps: NODE_PROJECTION_FILE_OPS, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout: loadoutOf([], f.root), runtime: "claude-code", cwd: f.project, apply: true, clock: systemClock });
    expect(deselected).toMatchObject({ ok: true, applied: true, removed: ["delegating-work"], errors: [] });
    const queueDeselected = deselected.receipts.find((receipt) => receipt.id === "queue-handoff");
    expect(queueDeselected?.status).toBe("shadowed");
    expect(queueDeselected?.detail).toMatch(/^kept: /);
    expect(readFileSync(edited, "utf8")).toBe("operator edit\n");
    expect(existsSync(join(f.project, ".claude", "skills", "delegating-work"))).toBe(false);
    const manifest = JSON.parse(readFileSync(join(f.project, ".openrig", "skill-loadouts", "claude-code.json"), "utf8")) as { skills: unknown[] };
    expect(manifest.skills).toEqual([]);
  });

  it("lets every seat sharing the folder keep launching after an edit to a plugin copy (review replay)", () => {
    const f = fixture([]);
    const plugin = writePlugin(f.root, [".claude-plugin"], ["queue-handoff", "delegating-work"]);
    const full = resolvePluginSkills({ tree: NODE_CATALOG_TREE_READS, pluginId: "core", pluginRoot: plugin, runtime: "claude-code" }).entries;
    const reconcile = (entries: SkillLoadout["entries"], owner: string) =>
      reconcileSkillLoadout({ fileOps: NODE_PROJECTION_FILE_OPS, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout: loadoutOf(entries, f.root), runtime: "claude-code", cwd: f.project, topologyOwner: owner, apply: true, clock: systemClock });
    const edited = join(f.project, ".claude", "skills", "queue-handoff", "SKILL.md");

    expect(reconcile(full, "dev-a")).toMatchObject({ ok: true, applied: true });
    writeFileSync(edited, "operator edit\n");
    // Seat B shares the folder and does not select the plugin.
    expect(reconcile([], "dev-b")).toMatchObject({ ok: true, errors: [] });
    // A plugin release drops the edited skill while seat A still selects the plugin.
    expect(reconcile(full.filter((entry) => entry.id !== "queue-handoff"), "dev-a")).toMatchObject({ ok: true, errors: [] });
    // Seat A deselects the plugin altogether.
    expect(reconcile([], "dev-a")).toMatchObject({ ok: true, errors: [] });
    expect(readFileSync(edited, "utf8")).toBe("operator edit\n");
  });

  it("treats a same-name skill in another letter case as the user's and adds no ignore entry for it", () => {
    const f = fixture([]);
    git(f.root, "config", "core.ignorecase", "true");
    const plugin = writePlugin(f.root, [".claude-plugin"], ["queue-handoff"]);
    const own = join(f.project, ".claude", "skills", "Queue-Handoff");
    mkdirSync(own, { recursive: true });
    writeFileSync(join(own, "SKILL.md"), "---\nname: Queue-Handoff\ndescription: The user's own.\n---\n");
    const loadout = loadoutOf(resolvePluginSkills({ tree: NODE_CATALOG_TREE_READS, pluginId: "core", pluginRoot: plugin, runtime: "claude-code" }).entries, f.root);

    const result = reconcileSkillLoadout({ fileOps: NODE_PROJECTION_FILE_OPS, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout, runtime: "claude-code", cwd: f.project, apply: true, clock: systemClock });
    expect(result).toMatchObject({ ok: true, errors: [] });
    expect(result.receipts).toHaveLength(1);
    expect(result.receipts[0]).toMatchObject({ id: "queue-handoff", status: "shadowed", target: own });
    expect(result.receipts[0]?.detail).toMatch(/^kept: /);
    expect(readdirSync(join(f.project, ".claude", "skills"))).toEqual(["Queue-Handoff"]);
    expect(git(f.root, "status", "--porcelain", "--untracked-files=all")).toContain("project/.claude/skills/Queue-Handoff/SKILL.md");
  });

  it("keeps a deleted plugin copy whose source changed for another seat, and lets the owner refresh it (review replay)", () => {
    const f = fixture([]);
    const plugin = writePlugin(f.root, [".claude-plugin"], ["queue-handoff"]);
    const resolve = () => loadoutOf(resolvePluginSkills({ tree: NODE_CATALOG_TREE_READS, pluginId: "core", pluginRoot: plugin, runtime: "claude-code" }).entries, f.root);
    expect(reconcileSkillLoadout({ fileOps: NODE_PROJECTION_FILE_OPS, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout: resolve(), runtime: "claude-code", cwd: f.project, topologyOwner: "dev-a", apply: true, clock: systemClock }).ok).toBe(true);
    const manifestPath = join(f.project, ".openrig", "skill-loadouts", "claude-code.json");
    const ownedBefore = (JSON.parse(readFileSync(manifestPath, "utf8")) as { skills: unknown[] }).skills;
    // An upgrade changes the plugin's bytes, and the ignored copy is cleaned away.
    writeSkill(join(plugin, "skills"), "queue-handoff", "queue-handoff", "# newer plugin bytes\n");
    const copy = join(f.project, ".claude", "skills", "queue-handoff");
    mkdirSync(join(f.root, "cleaned"));
    renameSync(copy, join(f.root, "cleaned", "queue-handoff"));

    // Seat B shares the folder and does not select the plugin.
    const other = reconcileSkillLoadout({ fileOps: NODE_PROJECTION_FILE_OPS, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout: loadoutOf([], f.root), runtime: "claude-code", cwd: f.project, topologyOwner: "dev-b", apply: true, clock: systemClock });
    expect(other).toMatchObject({ ok: true, errors: [] });
    expect(other.receipts).toHaveLength(1);
    expect(other.receipts[0]).toMatchObject({ id: "queue-handoff", status: "shadowed" });
    expect(other.receipts[0]?.detail).toMatch(/^kept: /);
    expect(existsSync(copy)).toBe(false);
    expect((JSON.parse(readFileSync(manifestPath, "utf8")) as { skills: unknown[] }).skills).toEqual(ownedBefore);

    // Seat A's next launch projects the new bytes and refreshes the record.
    const owner = reconcileSkillLoadout({ fileOps: NODE_PROJECTION_FILE_OPS, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout: resolve(), runtime: "claude-code", cwd: f.project, topologyOwner: "dev-a", apply: true, clock: systemClock });
    expect(owner).toMatchObject({ ok: true, applied: true, errors: [] });
    expect(readFileSync(join(copy, "SKILL.md"), "utf8")).toContain("newer plugin bytes");
  });

  it("still refuses a deleted catalog copy whose source changed, as before", () => {
    const f = fixture([]);
    writeSkill(f.catalog, "managed");
    commit(f.root);
    const selected = resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, pathJudgeIo: UNJUDGED_CATALOG_ROOT, catalogRoot: f.catalog, topologySkills: ["managed"] });
    expect(selected.ok).toBe(true);
    if (!selected.ok) return;
    expect(reconcileSkillLoadout({ fileOps: NODE_PROJECTION_FILE_OPS, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout: selected.loadout, runtime: "codex", cwd: f.project, topologyOwner: "dev-a", apply: true, clock: systemClock }).ok).toBe(true);
    writeFileSync(join(f.catalog, "managed", "SKILL.md"), "---\nname: managed\ndescription: Use when testing managed.\n---\n\n# changed\n");
    mkdirSync(join(f.root, "cleaned"));
    renameSync(join(f.project, ".agents", "skills", "managed"), join(f.root, "cleaned", "managed"));

    const other = reconcileSkillLoadout({ fileOps: NODE_PROJECTION_FILE_OPS, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout: loadoutOf([], f.root), runtime: "codex", cwd: f.project, topologyOwner: "dev-b", apply: true, clock: systemClock });
    expect(other).toMatchObject({ ok: false, errors: [{ code: "target_conflict" }] });
  });

  it("does not keep a same-name catalog record when a plugin's source changes under it", () => {
    const f = fixture([]);
    writeSkill(f.catalog, "queue-handoff");
    commit(f.root);
    const catalog = resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, pathJudgeIo: UNJUDGED_CATALOG_ROOT, catalogRoot: f.catalog, topologySkills: ["queue-handoff"] });
    expect(catalog.ok).toBe(true);
    if (!catalog.ok) return;
    expect(reconcileSkillLoadout({ fileOps: NODE_PROJECTION_FILE_OPS, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout: catalog.loadout, runtime: "codex", cwd: f.project, topologyOwner: "dev-a", apply: true, clock: systemClock }).ok).toBe(true);
    const target = join(f.project, ".agents", "skills", "queue-handoff", "SKILL.md");
    const catalogBytes = readFileSync(target, "utf8");

    // Another seat's plugin supplies its own queue-handoff, and its source changes before the reconcile applies.
    const plugin = writePlugin(f.root, [".codex-plugin"], ["queue-handoff"]);
    writeSkill(join(plugin, "skills"), "queue-handoff", "queue-handoff", "# the plugin's own bytes\n");
    const entries = resolvePluginSkills({ tree: NODE_CATALOG_TREE_READS, pluginId: "core", pluginRoot: plugin, runtime: "codex" }).entries;
    writeSkill(join(plugin, "skills"), "queue-handoff", "queue-handoff", "# changed after resolve\n");
    const other = reconcileSkillLoadout({ fileOps: NODE_PROJECTION_FILE_OPS, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout: loadoutOf(entries, f.root), runtime: "codex", cwd: f.project, topologyOwner: "dev-b", apply: true, clock: systemClock });
    expect(other).toMatchObject({ ok: false, errors: [{ code: "target_conflict" }] });
    expect(readFileSync(target, "utf8")).toBe(catalogBytes);
  });

  it("returns no plugin skills, with a warning, when the plugin's skills path is not a readable folder", () => {
    const f = fixture([]);
    const plugin = join(f.root, "plugins", "core");
    mkdirSync(join(plugin, ".claude-plugin"), { recursive: true });
    writeFileSync(join(plugin, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "core", skills: "./skills.md" }));
    writeFileSync(join(plugin, "skills.md"), "not a folder\n");

    const result = resolvePluginSkills({ tree: NODE_CATALOG_TREE_READS, pluginId: "core", pluginRoot: plugin, runtime: "claude-code" });
    expect(result.entries).toEqual([]);
    expect(result.warnings).toEqual([expect.stringMatching(/^plugin_skill_skipped: plugin core skills at .*skills\.md/)]);
  });
});

// workspaces-727: the replacement itself, behind planning's refusal (a link that appears after planning, and the rollback's restore),
// written through the credential rule's write half (verify-sec2). The temp-name swap has its own file (skill-catalog-gitignore-temp-swap).
describe("writeGitIgnoreWith replaces only a regular file, keeping its mode (workspaces-727)", () => {
  const dir = () => { const d = mkdtempSync(join(tmpdir(), "openrig-727-")); roots.push(d); return d; };
  const ops = () => ({ ...guardedFileOpsFrom(nodeFs, () => process.getuid?.() ?? 0, () => "s727", () => 727), makeDirectories: (path: string) => { nodeFs.mkdirSync(path, { recursive: true }); } });
  it("refuses a symbolic link at the path: the link and the file it names are left as they are", () => {
    const d = dir();
    const real = join(d, "real");
    writeFileSync(real, "keep\n");
    chmodSync(real, 0o644);
    const link = join(d, ".gitignore");
    symlinkSync(real, link);
    expect(() => { writeGitIgnoreWith(ops(), link, "new\n"); }).toThrow(/managed Git ignore file .* is a symbolic link/);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readFileSync(real, "utf8")).toBe("keep\n");
    expect(lstatSync(real).mode & 0o777).toBe(0o644);
    expect(readdirSync(d).sort()).toEqual([".gitignore", "real"]);
  });
  it("replaces a regular file with its own mode (0640 stays 0640), and leaves no temp file", () => {
    const d = dir();
    const file = join(d, ".gitignore");
    writeFileSync(file, "old\n");
    chmodSync(file, 0o640);
    writeGitIgnoreWith(ops(), file, "new\n");
    expect(readFileSync(file, "utf8")).toBe("new\n");
    expect(lstatSync(file).mode & 0o777).toBe(0o640);
    expect(readdirSync(d)).toEqual([".gitignore"]);
  });
  it("creates a new managed .gitignore 0644 (what a plain write gave it under the usual umask), pinned on the descriptor", () => {
    const d = dir();
    const file = join(d, "sub", ".gitignore");
    writeGitIgnoreWith(ops(), file, "new\n");
    expect(readFileSync(file, "utf8")).toBe("new\n");
    expect((lstatSync(file).mode & 0o777).toString(8)).toBe("644");
    expect(readdirSync(join(d, "sub"))).toEqual([".gitignore"]);
  });
  // verify-sec2 (ct2 F2): through writeGitIgnoreWith, a second name hard-linked to the temp file fails the write; the alias is kept.
  it("a second name hard-linked to the temp file fails the write, and the alias is never deleted", () => {
    const d = dir();
    const file = join(d, ".gitignore");
    writeFileSync(file, "old\n");
    chmodSync(file, 0o644);
    const alias = join(d, "alias");
    const real = ops();
    const linking = { ...real, createExclusive: (p: string, mode: number) => { const fd = real.createExclusive(p, mode); nodeFs.linkSync(p, alias); return fd; } };
    expect(() => { writeGitIgnoreWith(linking, file, "new\n"); }).toThrow(/the managed Git ignore file .*\.gitignore was replaced while it was written/);
    expect(lstatSync(alias).isFile()).toBe(true);
  });
  it("a link swapped in at the temp name after it is created: its target keeps its mode and bytes, and the write fails", () => {
    const d = dir();
    const file = join(d, ".gitignore");
    writeFileSync(file, "old\n");
    chmodSync(file, 0o644);
    const victim = join(d, "victim.txt");
    writeFileSync(victim, "keep me\n");
    chmodSync(victim, 0o600);
    const real = ops();
    let swapped = 0;
    const swapping = {
      ...real,
      createExclusive: (p: string, mode: number) => {
        const fd = real.createExclusive(p, mode);
        nodeFs.unlinkSync(p);
        symlinkSync(victim, p);
        swapped += 1;
        return fd;
      },
    };
    // workspaces-ct2: the shared writer's own refusal (swapped_during_write), not a check of skill-catalog's.
    expect(() => { writeGitIgnoreWith(swapping, file, "new\n"); }).toThrow(/the managed Git ignore file .*\.gitignore was replaced while it was written/);
    expect(swapped).toBe(1);
    expect(lstatSync(victim).mode & 0o777).toBe(0o600);
    expect(readFileSync(victim, "utf8")).toBe("keep me\n");
  });
});
