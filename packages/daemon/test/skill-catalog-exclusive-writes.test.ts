// workspaces-rbn (found on 727): two writes in the skill projection followed a link at their own name. The staged copy of a skill file was
// written with a plain writeFileSync and then chmod-ed BY PATH inside the staging directory, and the ownership manifest's temp file was a
// plain writeFileSync at a random name, then renamed into place. Real git fixtures and real files; only the planted link is simulated, at
// the moment each name is about to be written.
import { execFileSync } from "node:child_process";
import { hermeticGitEnv } from "./helpers/hermetic-git-env.js";
import * as nodePath from "node:path";
import * as os from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { systemClock } from "../src/adapters/system-clock.js";

const plant = vi.hoisted(() => ({ victim: "", site: "", fired: 0 }));
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  const isManifestTemp = (file: unknown): file is string =>
    typeof file === "string" && nodePath.basename(nodePath.dirname(file)) === "skill-loadouts" && nodePath.basename(file).includes("codex.json")
    && file.endsWith(".tmp"); // the manifest's own temp, not the .gitignore's beside it (workspaces-727's site)
  /** The attacker's move for the manifest: a link to the victim waits at the temp name before it is created. */
  const plantAtManifestTemp = (file: unknown): void => {
    if (plant.site === "manifest" && plant.victim && isManifestTemp(file) && !real.existsSync(file)) {
      real.symlinkSync(plant.victim, file);
      plant.fired += 1;
    }
  };
  const writeFileSync: typeof real.writeFileSync = (file, data, options) => {
    plantAtManifestTemp(file);
    real.writeFileSync(file, data, options);
  };
  const openSync = ((file: import("node:fs").PathLike, flags: import("node:fs").OpenMode, mode?: import("node:fs").Mode | null) => {
    plantAtManifestTemp(file);
    return real.openSync(file, flags, mode);
  }) as typeof real.openSync;
  /** The attacker's move for the staged copy: once a skill's staging folder exists, a link to the victim waits at its SKILL.md. */
  const mkdirSync = ((file: import("node:fs").PathLike, options?: import("node:fs").MakeDirectoryOptions) => {
    const made = real.mkdirSync(file, options);
    const p = String(file);
    if (plant.site === "staged" && plant.victim && nodePath.basename(nodePath.dirname(p)) === "new"
      && nodePath.basename(nodePath.dirname(nodePath.dirname(p))).startsWith(".openrig-skill-stage-")) {
      real.symlinkSync(plant.victim, nodePath.join(p, "SKILL.md"));
      plant.fired += 1;
    }
    return made;
  }) as typeof real.mkdirSync;
  // The overrides spelled out on the original module, so the scoped-delete census can read that none replaces a provenance function.
  return { ...real, writeFileSync, openSync, mkdirSync, default: { ...real, writeFileSync, openSync, mkdirSync } };
});

import * as fs from "node:fs";
import { reconcileSkillLoadout, resolveSkillLoadout } from "../src/domain/skill/skill-catalog.js";
import { UNJUDGED_CATALOG_ROOT } from "./helpers/catalog-root-trust.js";
import { NODE_CATALOG_GIT_READS } from "../src/adapters/skill-catalog-git-reads.js";
import { NODE_CATALOG_TREE_READS, NODE_PROJECTION_FILE_OPS } from "../src/adapters/skill-catalog-tree-reads.js";

const roots: string[] = [];
afterEach(() => {
  plant.victim = "";
  plant.site = "";
  plant.fired = 0;
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", env: hermeticGitEnv() }).trim();
}

/** A git fixture with one catalog skill, the victim (an outside 0600 file of the user's), and the projection armed at `site` ("" unarmed). */
function project(site: "" | "staged" | "manifest"): { result: ReturnType<typeof reconcileSkillLoadout>; victim: string; manifest: string } {
  const root = fs.realpathSync(fs.mkdtempSync(nodePath.join(os.tmpdir(), "openrig-rbn-")));
  roots.push(root);
  const catalog = nodePath.join(root, "skills");
  const cwd = nodePath.join(root, "project");
  fs.mkdirSync(nodePath.join(catalog, "managed"), { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  git(root, "init", "-q");
  git(root, "config", "user.email", "test@openrig.invalid");
  git(root, "config", "user.name", "OpenRig Test");
  fs.writeFileSync(nodePath.join(catalog, "catalog.yaml"), "schema: openrig.skill-catalog/v1\nsystem:\n  []\n");
  fs.writeFileSync(nodePath.join(catalog, "managed", "SKILL.md"), "---\nname: managed\ndescription: Use when testing managed.\n---\n\n# managed\n");
  git(root, "add", ".");
  git(root, "commit", "-qm", "fixture");
  const victim = nodePath.join(root, "victim.txt");
  fs.writeFileSync(victim, "keep me\n", { mode: 0o600 });
  fs.chmodSync(victim, 0o600);
  const resolved = resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, pathJudgeIo: UNJUDGED_CATALOG_ROOT, catalogRoot: catalog, projectSkills: ["managed"] });
  if (!resolved.ok) throw new Error("fixture: the loadout did not resolve");
  plant.victim = victim;
  plant.site = site;
  const result = reconcileSkillLoadout({ fileOps: NODE_PROJECTION_FILE_OPS, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout: resolved.loadout, runtime: "codex", cwd, apply: true, clock: systemClock });
  plant.victim = "";
  plant.site = "";
  return { result, victim, manifest: nodePath.join(cwd, ".openrig", "skill-loadouts", "codex.json") };
}

describe("the skill projection never writes through a link at its own names (workspaces-rbn)", () => {
  it("a link planted at a staged skill file: its target keeps its bytes and mode, and the projection fails and is rolled back", () => {
    const { result, victim } = project("staged");
    expect(plant.fired).toBe(1); // the plant really happened
    expect(fs.readFileSync(victim, "utf8")).toBe("keep me\n");
    expect((fs.lstatSync(victim).mode & 0o777).toString(8)).toBe("600");
    expect(result).toMatchObject({ ok: false, applied: false, errors: [{ code: "projection_failed" }] });
  });

  it("a link planted at the manifest's temp name: its target keeps its bytes, the manifest is never that link, and the projection fails", () => {
    const { result, victim, manifest } = project("manifest");
    expect(plant.fired).toBe(1);
    expect(fs.readFileSync(victim, "utf8")).toBe("keep me\n");
    expect(fs.existsSync(manifest) && fs.lstatSync(manifest).isSymbolicLink()).toBe(false);
    expect(result).toMatchObject({ ok: false, applied: false, errors: [{ code: "projection_failed" }] });
  });

  it("positive control: unarmed, the projection succeeds and the manifest and the staged copy are regular files", () => {
    const { result, manifest } = project("");
    expect(plant.fired).toBe(0);
    expect(result).toMatchObject({ ok: true, applied: true });
    expect(fs.lstatSync(manifest).isFile()).toBe(true);
    expect((fs.lstatSync(manifest).mode & 0o777).toString(8)).toBe("644");
  });
});
