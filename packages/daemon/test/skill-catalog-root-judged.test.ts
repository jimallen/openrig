// workspaces-n31: a skill loadout judges its catalog root before it reads anything from it, by the owner and mode half of the spec
// folder rule (every folder of the written and the resolved path, up to `/`, owned by you or root and not writable by group or others).
// The default root sits under the OpenRig home, which instance-privacy narrows to 0700; a root configured anywhere else (skills.root,
// OPENRIG_SKILLS_ROOT) was judged by nothing. Real git fixtures throughout. The first row uses the real judge on a real fixture under the
// temp root; the rest present owners and modes on the fixture's real folders (the real Stats of each, with uid and mode set).
import { execFileSync } from "node:child_process";
import { hermeticGitEnv } from "./helpers/hermetic-git-env.js";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync, type Stats } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readResultOf } from "../src/adapters/node-file-io.js";
import { type PathJudgeIo } from "../src/domain/provider/codex/codex-mcp-servers.js";
import { NODE_PATH_JUDGE_IO } from "./helpers/node-path-judge-io.js";
import { CATALOG_ROOT_FIX, catalogRootVerdict, resolveSkillLoadout } from "../src/domain/skill/skill-catalog.js";
import { NODE_CATALOG_GIT_READS } from "../src/adapters/skill-catalog-git-reads.js";
import { NODE_CATALOG_TREE_READS } from "../src/adapters/skill-catalog-tree-reads.js";
import { must } from "./helpers/must.js";

const ME = process.getuid?.() ?? 0;
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A committed catalog with one skill, `s1`, at <root>/skills; `catalogYaml` replaces catalog.yaml's text. */
function fixture(catalogYaml = "schema: openrig.skill-catalog/v1\nsystem: []\n"): { root: string; catalog: string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "openrig-n31-")));
  roots.push(root);
  // macOS os.tmpdir() is 0700 (protected), unlike Linux /tmp (1777); mark the temp fixture root 0777 so real-judge tests
  // consistently exercise unprotected-ancestor refusal across both OSes.
  chmodSync(root, 0o777);
  const catalog = join(root, "skills");
  mkdirSync(join(catalog, "s1"), { recursive: true });
  writeFileSync(join(catalog, "catalog.yaml"), catalogYaml);
  writeFileSync(join(catalog, "s1", "SKILL.md"), "---\nname: s1\ndescription: Use when testing s1.\n---\n\n# s1\n");
  const gitEnv = hermeticGitEnv();
  execFileSync("git", ["-C", root, "init", "-q"], { env: gitEnv });
  execFileSync("git", ["-C", root, "add", "."], { env: gitEnv });
  execFileSync("git", ["-C", root, "-c", "user.name=T", "-c", "user.email=t@openrig.invalid", "commit", "-qm", "fixture"], { env: gitEnv });
  return { root, catalog };
}

/** The real filesystem, presented as protected (each folder yours, with no group or other write) except `over`, on the chain `on`. */
function presented(over: Record<string, { mode?: number; uid?: number }> = {}, on: "lstat" | "stat" | "both" = "both"): PathJudgeIo {
  const shown = (read: (p: string) => Stats, chain: "lstat" | "stat") => (p: string): Stats => {
    const st = read(p);
    const o = on === "both" || on === chain ? over[p] : undefined;
    st.uid = o?.uid ?? ME;
    st.mode = (st.mode & ~0o7777) | (o?.mode ?? (st.mode & 0o7777 & ~0o022));
    return st;
  };
  return { ...NODE_PATH_JUDGE_IO, lstat: shown(lstatSync, "lstat"), stat: shown(statSync, "stat"), uid: () => ME };
}

/** The first folder, from `p` up, that the real filesystem leaves writable by group or others or owned by someone else: what the real
 *  judge must name. */
function firstUnprotected(p: string): string {
  for (let at = p; ; at = dirname(at)) {
    const st = lstatSync(at);
    if ((st.uid !== ME && st.uid !== 0) || (!st.isSymbolicLink() && (st.mode & 0o022) !== 0)) return at;
    if (dirname(at) === at) throw new Error(`nothing above ${p} is unprotected: this host's temp root is not what the row assumes`);
  }
}

describe("the managed skill catalog root is judged before anything is read from it (workspaces-n31)", () => {
  it("with no path judge given, the real one refuses a catalog under the temp root and names the first unprotected folder", () => {
    const { catalog } = fixture();
    const result = resolveSkillLoadout({ pathJudgeIo: NODE_PATH_JUDGE_IO, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, catalogRoot: catalog, projectSkills: ["s1"] });
    expect(result).toMatchObject({ ok: false, errors: [{ code: "catalog_root_unprotected", path: catalog }] });
    if (result.ok) return;
    const message = must(result.errors[0]).message;
    expect(message).toContain(`the managed skill catalog root ${catalog} is not protected: ${firstUnprotected(catalog)} is writable by group or others`);
    expect(message).toContain(CATALOG_ROOT_FIX);
  });

  it("positive control: the same catalog presented as protected all the way up is read and resolved", () => {
    const { catalog } = fixture();
    const result = resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, catalogRoot: catalog, projectSkills: ["s1"], pathJudgeIo: presented() });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.loadout.entries.map((e) => e.id)).toEqual(["s1"]);
  });

  it("the root itself writable by its group is refused, naming the root", () => {
    const { catalog } = fixture();
    const result = resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, catalogRoot: catalog, projectSkills: ["s1"], pathJudgeIo: presented({ [catalog]: { mode: 0o775 } }) });
    expect(result).toMatchObject({ ok: false, errors: [{ code: "catalog_root_unprotected" }] });
    expect(JSON.stringify(result)).toContain(`${catalog} is not protected: ${catalog} is writable by group or others`);
  });

  it("a folder above the root writable by others is refused, naming that folder", () => {
    const { root, catalog } = fixture();
    const result = resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, catalogRoot: catalog, projectSkills: ["s1"], pathJudgeIo: presented({ [root]: { mode: 0o707 } }) });
    expect(JSON.stringify(result)).toContain(`${catalog} is not protected: ${root} is writable by group or others`);
  });

  it("a root owned by another user is refused, naming the owner", () => {
    const { catalog } = fixture();
    const result = resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, catalogRoot: catalog, projectSkills: ["s1"], pathJudgeIo: presented({ [catalog]: { uid: 4242 } }) });
    expect(JSON.stringify(result)).toContain(`${catalog} is not protected: ${catalog} is owned by uid 4242, not by you or root`);
  });

  it("a folder above it owned by root is fine (a system folder such as /srv)", () => {
    const { root, catalog } = fixture();
    const result = resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, catalogRoot: catalog, projectSkills: ["s1"], pathJudgeIo: presented({ [dirname(root)]: { uid: 0, mode: 0o755 } }) });
    expect(result.ok).toBe(true);
  });

  it("nothing is read first: an unprotected root with a malformed catalog.yaml is refused for the root, not for the file", () => {
    const { catalog } = fixture("system: [\n");
    expect(resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, catalogRoot: catalog, pathJudgeIo: presented({ [catalog]: { mode: 0o777 } }) }))
      .toMatchObject({ ok: false, errors: [{ code: "catalog_root_unprotected" }] });
    // Control: protected, the same file is read and found malformed, so the row above really turned on the order.
    expect(resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, catalogRoot: catalog, pathJudgeIo: presented() })).toMatchObject({ ok: false, errors: [{ code: "selector_invalid" }] });
  });

  it("a root that does not exist is not judged: nothing is read from it, as before", () => {
    const { root } = fixture();
    const absent = join(root, "no-such-catalog");
    expect(catalogRootVerdict(absent, NODE_PATH_JUDGE_IO)).toEqual({ kind: "absent" });
    expect(resolveSkillLoadout({ pathJudgeIo: NODE_PATH_JUDGE_IO, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, catalogRoot: absent })).toMatchObject({ ok: true, loadout: { entries: [] } });
  });

  it("CoS ruling (A): a root that resolves inside the OpenRig home is not judged, even under the temp root (instance-privacy covers it)", () => {
    const { root, catalog } = fixture();
    // The real judge, as in the first row, but with the fixture's own folder as the OpenRig home: the catalog lies inside it.
    const result = resolveSkillLoadout({ pathJudgeIo: NODE_PATH_JUDGE_IO, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, catalogRoot: catalog, projectSkills: ["s1"], openrigHome: root });
    expect(result.ok).toBe(true);
    // Control: the same catalog with no home given is judged, and refused (so the pass above is the home's doing).
    expect(resolveSkillLoadout({ pathJudgeIo: NODE_PATH_JUDGE_IO, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, catalogRoot: catalog, projectSkills: ["s1"] })).toMatchObject({ ok: false, errors: [{ code: "catalog_root_unprotected" }] });
  });

  it("CoS ruling (A): a link inside the OpenRig home that points to a catalog outside it counts as outside, and is judged and refused", () => {
    const { root, catalog } = fixture();
    const home = join(root, "openrig-home");
    mkdirSync(home);
    const linked = join(home, "skills");
    symlinkSync(catalog, linked); // written inside the home, resolved outside it (root/skills)
    const result = resolveSkillLoadout({ pathJudgeIo: NODE_PATH_JUDGE_IO, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, catalogRoot: linked, projectSkills: ["s1"], openrigHome: home });
    expect(result).toMatchObject({ ok: false, errors: [{ code: "catalog_root_unprotected", path: linked }] });
    expect(JSON.stringify(result)).toContain(`the managed skill catalog root ${linked} is not protected`);
  });

  it("an OpenRig home that does not resolve holds nothing: every root is judged (fail closed)", () => {
    const { root, catalog } = fixture();
    const verdict = catalogRootVerdict(catalog, NODE_PATH_JUDGE_IO, join(root, "no-such-home"));
    expect(verdict.kind).toBe("refused");
    expect(verdict.kind === "refused" ? verdict.why : "").toContain(`the managed skill catalog root ${catalog} is not protected`);
  });

  /** verify-sec2's race: the catalog root does not exist when it is judged, and a catalog appears there right after the judgement. */
  function racingIo(catalog: string, staged: string): { io: PathJudgeIo; raced: () => boolean } {
    let raced = false;
    const realpath = (p: string): string => {
      if (p === catalog && !raced) {
        try { return NODE_PATH_JUDGE_IO.realpath(p); } catch (err) {
          renameSync(staged, catalog); // the catalog lands at the root's path the moment after it was found absent
          raced = true;
          throw err;
        }
      }
      return NODE_PATH_JUDGE_IO.realpath(p);
    };
    return {
      io: { ...NODE_PATH_JUDGE_IO, realpath, resolve: (p: string) => readResultOf(() => realpath(p)) },
      raced: () => raced,
    };
  }

  it("verify-sec2 F1: a root decided absent is never read in that run, even when a catalog appears there right after the judgement", () => {
    const { root, catalog } = fixture();
    const staged = join(root, "staged-skills");
    renameSync(catalog, staged); // absent at the judgement
    const { io, raced } = racingIo(catalog, staged);
    const result = resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, catalogRoot: catalog, projectSkills: ["s1"], pathJudgeIo: io });
    expect(raced()).toBe(true); // the catalog really is there now
    expect(result).toMatchObject({ ok: false, errors: [{ code: "catalog_unavailable", message: `managed skill catalog root does not exist: ${catalog}` }] });
    expect(JSON.stringify(result)).not.toContain('"id":"s1"');
  });

  it("a root that cannot be resolved for any reason but its absence is refused, named (never read as absent)", () => {
    const { catalog } = fixture();
    const realpath = (p: string): string => {
      if (p === catalog) throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
      return NODE_PATH_JUDGE_IO.realpath(p);
    };
    const io: PathJudgeIo = { ...NODE_PATH_JUDGE_IO, realpath, resolve: (p: string) => readResultOf(() => realpath(p)) };
    const result = resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, catalogRoot: catalog, projectSkills: ["s1"], pathJudgeIo: io });
    expect(result).toMatchObject({ ok: false, errors: [{ code: "catalog_root_unprotected", path: catalog }] });
    expect(JSON.stringify(result)).toContain(`the managed skill catalog root ${catalog} cannot be resolved (EACCES)`);
  });

  it("a root reached through a link is judged on the resolved path too: an unprotected folder above the real catalog is refused", () => {
    const { root, catalog } = fixture();
    const links = join(root, "links");
    mkdirSync(links);
    const linked = join(links, "catalog");
    symlinkSync(catalog, linked);
    // Only the resolved chain (stat) sees the real catalog's parent as writable; the written chain (lstat) runs root/links/catalog.
    const viaStat = resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, catalogRoot: linked, projectSkills: ["s1"], pathJudgeIo: presented({ [catalog]: { mode: 0o777 } }, "stat") });
    expect(JSON.stringify(viaStat)).toContain(`${linked} is not protected: ${catalog} is writable by group or others`);
    // And the written chain: the folder holding the link, writable by others, is refused even when the real catalog is protected.
    const viaLstat = resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, catalogRoot: linked, projectSkills: ["s1"], pathJudgeIo: presented({ [links]: { mode: 0o777 } }, "lstat") });
    expect(JSON.stringify(viaLstat)).toContain(`${linked} is not protected: ${links} is writable by group or others`);
    // Control: a fully protected chain passes the judge, and the catalog's own rule then refuses a linked root, as it always has.
    expect(resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, catalogRoot: linked, projectSkills: ["s1"], pathJudgeIo: presented() }))
      .toMatchObject({ ok: false, errors: [{ code: "catalog_unavailable" }] });
  });
});
