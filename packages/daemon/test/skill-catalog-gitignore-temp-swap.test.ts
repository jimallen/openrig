// workspaces-727, verify-sec2 FAIL: the managed .gitignore's temp file was created exclusively, then chmod-ed BY PATH, so a name swapped
// in between (a symbolic link to an outside file) had the outside file's mode changed, and the rename then left the .gitignore a link
// while apply reported ok. Real git fixtures and real files; only the swap itself is simulated, at the moment the temp file is created.
import { execFileSync } from "node:child_process";
import { hermeticGitEnv } from "./helpers/hermetic-git-env.js";
import * as nodePath from "node:path";
import * as os from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { systemClock } from "../src/adapters/system-clock.js";

const swap = vi.hoisted(() => ({ victim: "", fired: 0 }));
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  const isIgnoreTemp = (file: unknown): file is string =>
    typeof file === "string" && nodePath.basename(file).includes(".gitignore") && file.endsWith(".tmp");
  /** When armed: the temp file is created for real, then its name is replaced by a link to the victim (the attacker's swap). */
  const swapIn = (file: string): void => {
    real.unlinkSync(file);
    real.symlinkSync(swap.victim, file);
    swap.fired += 1;
  };
  const writeFileSync: typeof real.writeFileSync = (file, data, options) => {
    real.writeFileSync(file, data, options);
    if (swap.victim && isIgnoreTemp(file)) swapIn(file);
  };
  const openSync = ((file: import("node:fs").PathLike, flags: import("node:fs").OpenMode, mode?: import("node:fs").Mode | null) => {
    const fd = real.openSync(file, flags, mode);
    if (swap.victim && isIgnoreTemp(file) && typeof flags === "number" && (flags & real.constants.O_CREAT) !== 0) swapIn(file);
    return fd;
  }) as typeof real.openSync;
  return { ...real, default: { ...real, writeFileSync, openSync }, writeFileSync, openSync };
});

import * as fs from "node:fs";
import { reconcileSkillLoadout, resolveSkillLoadout } from "../src/domain/skill/skill-catalog.js";
import { UNJUDGED_CATALOG_ROOT } from "./helpers/catalog-root-trust.js";
import { NODE_CATALOG_GIT_READS } from "../src/adapters/skill-catalog-git-reads.js";
import { NODE_CATALOG_TREE_READS, NODE_PROJECTION_FILE_OPS } from "../src/adapters/skill-catalog-tree-reads.js";

const roots: string[] = [];
afterEach(() => {
  swap.victim = "";
  swap.fired = 0;
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", env: hermeticGitEnv() }).trim();
}

function writeSkill(catalog: string, id: string): void {
  fs.mkdirSync(nodePath.join(catalog, id), { recursive: true });
  fs.writeFileSync(nodePath.join(catalog, id, "SKILL.md"), `---\nname: ${id}\ndescription: Use when testing ${id}.\n---\n\n# ${id}\n`);
}

describe("the managed .gitignore's temp file cannot be swapped (workspaces-727, verify-sec2)", () => {
  it("a link swapped in at the temp name never has its target's mode changed, and apply never reports ok over it", () => {
    const root = fs.realpathSync(fs.mkdtempSync(nodePath.join(os.tmpdir(), "openrig-727-swap-")));
    roots.push(root);
    const catalog = nodePath.join(root, "skills");
    const project = nodePath.join(root, "project");
    fs.mkdirSync(project, { recursive: true });
    fs.mkdirSync(catalog, { recursive: true });
    git(root, "init", "-q");
    git(root, "config", "user.email", "test@openrig.invalid");
    git(root, "config", "user.name", "OpenRig Test");
    fs.writeFileSync(nodePath.join(catalog, "catalog.yaml"), "schema: openrig.skill-catalog/v1\nsystem:\n  []\n");
    writeSkill(catalog, "managed");
    writeSkill(catalog, "second");
    git(root, "add", ".");
    git(root, "commit", "-qm", "fixture");

    const first = resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, pathJudgeIo: UNJUDGED_CATALOG_ROOT, catalogRoot: catalog, projectSkills: ["managed"] });
    if (!first.ok) throw new Error("fixture: the first loadout did not resolve");
    expect(reconcileSkillLoadout({ fileOps: NODE_PROJECTION_FILE_OPS, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout: first.loadout, runtime: "codex", cwd: project, apply: true, clock: systemClock })).toMatchObject({ ok: true });
    const ignorePath = nodePath.join(project, ".agents", "skills", ".gitignore");
    fs.chmodSync(ignorePath, 0o644);
    // The outside file the attacker points the temp name at: the user's own, private.
    const victim = nodePath.join(root, "victim.txt");
    fs.writeFileSync(victim, "keep me\n", { mode: 0o600 });
    fs.chmodSync(victim, 0o600);

    const both = resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, pathJudgeIo: UNJUDGED_CATALOG_ROOT, catalogRoot: catalog, projectSkills: ["managed", "second"] });
    if (!both.ok) throw new Error("fixture: the second loadout did not resolve");
    swap.victim = victim;
    const result = reconcileSkillLoadout({ fileOps: NODE_PROJECTION_FILE_OPS, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout: both.loadout, runtime: "codex", cwd: project, apply: true, clock: systemClock });
    swap.victim = "";

    expect(swap.fired).toBeGreaterThan(0); // the swap really happened (not a row that passes because nothing was written)
    // The reported symptom first: the outside 0600 file keeps its mode and its bytes.
    expect((fs.lstatSync(victim).mode & 0o777).toString(8)).toBe("600");
    expect(fs.readFileSync(victim, "utf8")).toBe("keep me\n");
    // A link left at the .gitignore is never reported as a success.
    expect(fs.lstatSync(ignorePath).isSymbolicLink()).toBe(true);
    expect(result).toMatchObject({ ok: false, applied: false, errors: [{ code: "projection_failed" }] });
    // workspaces-ct2: the shared writer's own refusal (swapped_during_write), not a check of skill-catalog's.
    expect(JSON.stringify(result)).toMatch(/the managed Git ignore file .*\.gitignore was replaced while it was written/);
  });
});
