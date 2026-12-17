// workspaces-rbn, verify-sec2's findings and the CoS rulings (a)-(e): the skill projection writes and reads through its injected file port
// (ProjectionFileOps), so each race below is driven deterministically by a wrapped port, against real files in a real git fixture.
// (a) a staged folder that is no longer the one OpenRig made is refused before anything is written into it;
// (c) a .gitignore write the guarded writer refuses after its rename is still in the rollback set;
// (e) a source file swapped between its judgement and its read is refused, never staged;
// F3: the ownership manifest's temp name swapped after the exclusive create is refused by the shared writer (workspaces-ct2).
import { execFileSync } from "node:child_process";
import { hermeticGitEnv } from "./helpers/hermetic-git-env.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { reconcileSkillLoadout, resolveSkillLoadout, type ProjectionFileOps } from "../src/domain/skill/skill-catalog.js";
import { projectionFileOpsFrom } from "../src/adapters/skill-catalog-tree-reads.js";
import { UNJUDGED_CATALOG_ROOT } from "./helpers/catalog-root-trust.js";
import { NODE_CATALOG_GIT_READS } from "../src/adapters/skill-catalog-git-reads.js";
import { NODE_CATALOG_TREE_READS, NODE_PROJECTION_FILE_OPS } from "../src/adapters/skill-catalog-tree-reads.js";
import { must } from "./helpers/must.js";
import { systemClock } from "../src/adapters/system-clock.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", env: hermeticGitEnv() }).trim();
}

/** A git fixture with catalog skills; `outside` holds what an attacker points links at, outside the project. */
function fixture(ids: string[]) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "openrig-rbn-port-")));
  roots.push(root);
  const catalog = path.join(root, "skills");
  const project = path.join(root, "project");
  const outside = path.join(root, "outside");
  fs.mkdirSync(catalog, { recursive: true });
  fs.mkdirSync(project, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  git(root, "init", "-q");
  git(root, "config", "user.email", "test@openrig.invalid");
  git(root, "config", "user.name", "OpenRig Test");
  fs.writeFileSync(path.join(catalog, "catalog.yaml"), "schema: openrig.skill-catalog/v1\nsystem:\n  []\n");
  for (const id of ids) {
    fs.mkdirSync(path.join(catalog, id), { recursive: true });
    fs.writeFileSync(path.join(catalog, id, "SKILL.md"), `---\nname: ${id}\ndescription: Use when testing ${id}.\n---\n\n# ${id}\n`);
  }
  git(root, "add", ".");
  git(root, "commit", "-qm", "fixture");
  const loadout = (selected: string[]) => {
    const r = resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, pathJudgeIo: UNJUDGED_CATALOG_ROOT, catalogRoot: catalog, projectSkills: selected });
    if (!r.ok) throw new Error("fixture: the loadout did not resolve");
    return r.loadout;
  };
  return { root, catalog, project, outside, loadout, skillsDir: path.join(project, ".agents", "skills") };
}

const real = (): ProjectionFileOps => projectionFileOpsFrom(fs);

describe("the skill projection through its file port (workspaces-rbn)", () => {
  for (const match of [true, false]) {
    it(`judges the staging owner against the injected uid when it ${match ? "matches" : "differs"}`, () => {
      const f = fixture(["managed"]);
      const base = real();
      const fakeUid = base.currentUid() + 1;
      let stageSeen = false;
      let uidDue = false;
      const ops: ProjectionFileOps = {
        ...base,
        entryAt: (p) => {
          const entry = base.entryAt(p);
          if (!stageSeen && path.basename(p).startsWith(".openrig-skill-stage-") && entry) {
            stageSeen = true;
            uidDue = true;
            return match ? { ...entry, uid: fakeUid } : entry;
          }
          return entry;
        },
        currentUid: () => {
          if (uidDue) { uidDue = false; return fakeUid; }
          return base.currentUid();
        },
      };
      const result = reconcileSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout: f.loadout(["managed"]), runtime: "codex", cwd: f.project, apply: true, fileOps: ops, clock: systemClock });
      expect(stageSeen).toBe(true);
      expect(uidDue).toBe(false);
      if (match) {
        expect(result).toMatchObject({ ok: true, applied: true });
        expect(fs.readFileSync(path.join(f.skillsDir, "managed", "SKILL.md"), "utf8")).toContain("# managed");
      } else {
        expect(result).toMatchObject({ ok: false, applied: false, errors: [{ code: "projection_failed" }] });
        expect(JSON.stringify(result)).toContain("it is not a private folder of this user's");
        expect(fs.existsSync(path.join(f.skillsDir, "managed"))).toBe(false);
      }
    });
  }

  it("(a) a staged folder replaced by a link after OpenRig made it is refused before any file is written: nothing lands outside", () => {
    const f = fixture(["managed"]);
    const base = real();
    const skillSource = path.join(f.catalog, "managed", "SKILL.md");
    let swapped = 0;
    const ops: ProjectionFileOps = {
      ...base,
      // While the source file is read, the staged folder it is about to be copied into is swapped for a link to an outside folder.
      openNoFollow: (p: string) => {
        if (p === skillSource && swapped === 0) {
          const stagedDir = must(fs.readdirSync(path.dirname(f.skillsDir)).find((n) => n.startsWith(".openrig-skill-stage-")));
          const target = path.join(path.dirname(f.skillsDir), stagedDir, "new", "managed");
          fs.renameSync(target, `${target}.moved`);
          fs.symlinkSync(f.outside, target);
          swapped += 1;
        }
        return base.openNoFollow(p);
      },
    };
    const result = reconcileSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout: f.loadout(["managed"]), runtime: "codex", cwd: f.project, apply: true, fileOps: ops, clock: systemClock });
    expect(swapped).toBe(1);
    expect(fs.readdirSync(f.outside)).toEqual([]);
    expect(result).toMatchObject({ ok: false, applied: false, errors: [{ code: "projection_failed" }] });
    expect(JSON.stringify(result)).toContain("no longer the folder OpenRig made for staging");
    expect(fs.existsSync(path.join(f.skillsDir, "managed"))).toBe(false);
  });

  it("(a) a link made at a staged folder's name before OpenRig makes it is refused (the folder is made exclusively)", () => {
    const f = fixture(["managed"]);
    const base = real();
    const ops: ProjectionFileOps = {
      ...base,
      makeDirectory: (p: string, mode: number) => {
        if (path.basename(p) === "managed" && path.basename(path.dirname(p)) === "new") fs.symlinkSync(f.outside, p);
        base.makeDirectory(p, mode);
      },
    };
    const result = reconcileSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout: f.loadout(["managed"]), runtime: "codex", cwd: f.project, apply: true, fileOps: ops, clock: systemClock });
    expect(result).toMatchObject({ ok: false, applied: false, errors: [{ code: "projection_failed" }] });
    expect(fs.readdirSync(f.outside)).toEqual([]);
  });

  it("(e) a source file swapped for another file between its judgement and its read is refused, and the other file's bytes are never staged", () => {
    const f = fixture(["managed"]);
    const base = real();
    const skillSource = path.join(f.catalog, "managed", "SKILL.md");
    const secret = path.join(f.outside, "secret.md");
    fs.writeFileSync(secret, "---\nname: managed\ndescription: Use when testing managed.\n---\n\nSECRET BYTES\n", { mode: 0o600 });
    let swapped = 0;
    const ops: ProjectionFileOps = {
      ...base,
      openNoFollow: (p: string) => {
        if (p === skillSource && swapped === 0) { fs.renameSync(secret, skillSource); swapped += 1; } // after entryAt judged the original
        return base.openNoFollow(p);
      },
    };
    const result = reconcileSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout: f.loadout(["managed"]), runtime: "codex", cwd: f.project, apply: true, fileOps: ops, clock: systemClock });
    expect(swapped).toBe(1);
    expect(result).toMatchObject({ ok: false, applied: false, errors: [{ code: "projection_failed" }] });
    expect(JSON.stringify(result)).toContain("another file was swapped in after it was checked");
    expect(fs.existsSync(path.join(f.skillsDir, "managed"))).toBe(false);
    const staging = fs.readdirSync(path.dirname(f.skillsDir)).filter((n) => n.startsWith(".openrig-skill-stage-"));
    expect(staging).toEqual([]); // the attempt's own staging tree is gone
  });

  it("(e) a source file swapped for a link between its judgement and its read is refused (the open never follows a link)", () => {
    const f = fixture(["managed"]);
    const base = real();
    const skillSource = path.join(f.catalog, "managed", "SKILL.md");
    const secret = path.join(f.outside, "secret.md");
    fs.writeFileSync(secret, "SECRET BYTES\n", { mode: 0o600 });
    let swapped = 0;
    const ops: ProjectionFileOps = {
      ...base,
      // Right after the source is judged (a regular file), it is swapped for a link to a file outside the catalog.
      entryAt: (p: string) => {
        const judged = base.entryAt(p);
        if (p === skillSource && swapped === 0 && judged?.kind === "file") { fs.unlinkSync(p); fs.symlinkSync(secret, p); swapped += 1; }
        return judged;
      },
    };
    const result = reconcileSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout: f.loadout(["managed"]), runtime: "codex", cwd: f.project, apply: true, fileOps: ops, clock: systemClock });
    expect(swapped).toBe(1);
    expect(result).toMatchObject({ ok: false, applied: false, errors: [{ code: "projection_failed" }] });
    expect(JSON.stringify(result)).toContain("it changed after it was checked");
    expect(fs.existsSync(path.join(f.skillsDir, "managed"))).toBe(false);
  });

  it("(c) a .gitignore write refused after its rename is in the rollback set: the original Git ignore file comes back", () => {
    const f = fixture(["managed", "second"]);
    expect(reconcileSkillLoadout({ fileOps: NODE_PROJECTION_FILE_OPS, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout: f.loadout(["managed"]), runtime: "codex", cwd: f.project, apply: true, clock: systemClock })).toMatchObject({ ok: true });
    const ignore = path.join(f.skillsDir, ".gitignore");
    const original = fs.readFileSync(ignore, "utf8");
    const base = real();
    const alias = path.join(f.outside, "alias");
    let armed = true;
    let lastFd = -1;
    let asked = 0;
    const ops: ProjectionFileOps = {
      ...base,
      // The new .gitignore gets a second name as it is created, so the shared writer refuses it after its rename (workspaces-ct2) ...
      createExclusive: (p: string, mode: number) => {
        const fd = base.createExclusive(p, mode);
        if (armed && path.basename(p).startsWith("..gitignore.openrig-") && path.dirname(p) === f.skillsDir) { fs.linkSync(p, alias); lastFd = fd; }
        return fd;
      },
      // ... and the attacker then removes that second name, so the file is OpenRig's own again: only the rollback set decides now. The
      // writer asks the descriptor twice (its identity before the rename, its link count after); the name goes after the second answer.
      fdIdentity: (fd: number) => {
        const id = base.fdIdentity(fd);
        if (armed && fd === lastFd && (asked += 1) === 2 && id.nlink === 2) { armed = false; fs.unlinkSync(alias); }
        return id;
      },
    };
    const result = reconcileSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout: f.loadout(["managed", "second"]), runtime: "codex", cwd: f.project, apply: true, fileOps: ops, clock: systemClock });
    expect(armed).toBe(false); // the refusal really happened
    expect(result).toMatchObject({ ok: false, applied: false, errors: [{ code: "projection_failed" }] });
    expect(JSON.stringify(result)).toContain("was replaced while it was written");
    expect(fs.readFileSync(ignore, "utf8")).toBe(original);
  });

  it("F3: the manifest's temp name swapped for a link after the exclusive create is refused; the link's target is untouched", () => {
    const f = fixture(["managed"]);
    const base = real();
    const victim = path.join(f.outside, "victim.json");
    fs.writeFileSync(victim, "keep me\n", { mode: 0o600 });
    let swapped = 0;
    const ops: ProjectionFileOps = {
      ...base,
      createExclusive: (p: string, mode: number) => {
        const fd = base.createExclusive(p, mode);
        if (path.basename(p).startsWith(".codex.json.openrig-")) { fs.unlinkSync(p); fs.symlinkSync(victim, p); swapped += 1; }
        return fd;
      },
    };
    const result = reconcileSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout: f.loadout(["managed"]), runtime: "codex", cwd: f.project, apply: true, fileOps: ops, clock: systemClock });
    expect(swapped).toBe(1);
    expect(result).toMatchObject({ ok: false, applied: false, errors: [{ code: "projection_failed" }] });
    expect(JSON.stringify(result)).toContain("was replaced while it was written");
    expect(fs.readFileSync(victim, "utf8")).toBe("keep me\n");
    expect(fs.existsSync(path.join(f.skillsDir, "managed"))).toBe(false); // rolled back
  });

  it("F3 follow-up (verify-sec, 2nd review): after a refused manifest swap leaves a link at the manifest's name, the next reconcile refuses it, named, and reads nothing through it", () => {
    const f = fixture(["managed"]);
    const base = real();
    const manifest = path.join(f.project, ".openrig", "skill-loadouts", "codex.json");
    const victim = path.join(f.outside, "victim.json");
    const victimText = JSON.stringify({ schema: "openrig.skill-loadout/v1", runtime: "codex", targetRoot: f.skillsDir, updatedAt: "", topologySelections: {}, projectSelection: [], skills: [] });
    fs.writeFileSync(victim, victimText, { mode: 0o600 });
    const ops: ProjectionFileOps = {
      ...base,
      createExclusive: (p: string, mode: number) => {
        const fd = base.createExclusive(p, mode);
        if (path.basename(p).startsWith(".codex.json.openrig-")) { fs.unlinkSync(p); fs.symlinkSync(victim, p); }
        return fd;
      },
    };
    expect(reconcileSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout: f.loadout(["managed"]), runtime: "codex", cwd: f.project, apply: true, fileOps: ops, clock: systemClock })).toMatchObject({ ok: false });
    expect(fs.lstatSync(manifest).isSymbolicLink()).toBe(true); // what the refused swap left at the name
    const next = reconcileSkillLoadout({ fileOps: NODE_PROJECTION_FILE_OPS, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout: f.loadout(["managed"]), runtime: "codex", cwd: f.project, apply: false, clock: systemClock });
    expect(next).toMatchObject({ ok: false, applied: false, errors: [{ code: "ownership_manifest_invalid", path: manifest }] });
    expect(must(next.errors[0]).message).toContain(`${manifest} is a symbolic link`);
    expect(fs.readFileSync(victim, "utf8")).toBe(victimText);
  });

  describe("the ownership manifest is read through the shared guarded reader: anything but one plain file of this user's is refused, named, never read as missing", () => {
    const cases: [string, (manifest: string, f: ReturnType<typeof fixture>) => void, string][] = [
      ["a link to a valid manifest elsewhere", (m, f) => { const other = path.join(f.outside, "elsewhere.json"); fs.renameSync(m, other); fs.symlinkSync(other, m); }, "is a symbolic link"],
      ["a dangling link", (m, f) => { fs.unlinkSync(m); fs.symlinkSync(path.join(f.outside, "nothing-here.json"), m); }, "is a symbolic link"],
      ["a FIFO (the read must not block)", (m) => { fs.unlinkSync(m); execFileSync("mkfifo", [m]); }, "is not a regular file"],
      ["a hard-linked file", (m, f) => { fs.linkSync(m, path.join(f.outside, "second-name.json")); }, "is a hard link"],
      ["an oversize file", (m) => { fs.appendFileSync(m, " ".repeat(4 * 1024 * 1024)); }, "is over the"],
      ["a file this user cannot read (mode 000)", (m) => { fs.chmodSync(m, 0o000); }, "could not be read"],
    ];
    for (const [name, arrange, says] of cases) {
      it(`${name}: refused, named`, () => {
        const f = fixture(["managed"]);
        expect(reconcileSkillLoadout({ fileOps: NODE_PROJECTION_FILE_OPS, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout: f.loadout(["managed"]), runtime: "codex", cwd: f.project, apply: true, clock: systemClock })).toMatchObject({ ok: true });
        const manifest = path.join(f.project, ".openrig", "skill-loadouts", "codex.json");
        arrange(manifest, f);
        const result = reconcileSkillLoadout({ fileOps: NODE_PROJECTION_FILE_OPS, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout: f.loadout(["managed"]), runtime: "codex", cwd: f.project, apply: false, clock: systemClock });
        expect(result).toMatchObject({ ok: false, applied: false, errors: [{ code: "ownership_manifest_invalid", path: manifest }] });
        expect(must(result.errors[0]).message).toContain(`the skill ownership manifest ${manifest} ${says}`);
      });
    }
    it("positive control: no manifest at all is an empty one, and a plain manifest of this user's is read", () => {
      const f = fixture(["managed"]);
      expect(reconcileSkillLoadout({ fileOps: NODE_PROJECTION_FILE_OPS, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout: f.loadout(["managed"]), runtime: "codex", cwd: f.project, apply: false, clock: systemClock })).toMatchObject({ ok: true });
      expect(reconcileSkillLoadout({ fileOps: NODE_PROJECTION_FILE_OPS, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout: f.loadout(["managed"]), runtime: "codex", cwd: f.project, apply: true, clock: systemClock })).toMatchObject({ ok: true });
      expect(reconcileSkillLoadout({ fileOps: NODE_PROJECTION_FILE_OPS, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout: f.loadout(["managed"]), runtime: "codex", cwd: f.project, apply: false, clock: systemClock })).toMatchObject({ ok: true });
    });
  });

  it("(e) the staged copy takes its mode from the source's own descriptor (fstat), not from the walk's lstat", () => {
    const f = fixture(["managed"]);
    const skillSource = path.join(f.catalog, "managed", "SKILL.md");
    fs.chmodSync(skillSource, 0o640);
    const base = real();
    const ops: ProjectionFileOps = {
      ...base,
      // The walk's judgement reports another mode than the file has; only the descriptor's answer may reach the staged copy.
      entryAt: (p: string) => { const e = base.entryAt(p); return e && p === skillSource ? { ...e, mode: 0o100755 } : e; },
    };
    expect(reconcileSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout: f.loadout(["managed"]), runtime: "codex", cwd: f.project, apply: true, fileOps: ops, clock: systemClock })).toMatchObject({ ok: true });
    expect((fs.lstatSync(path.join(f.skillsDir, "managed", "SKILL.md")).mode & 0o777).toString(8)).toBe("640");
  });

  it("positive control: the same wrapped-capable port, unarmed, projects the skill and writes the manifest", () => {
    const f = fixture(["managed"]);
    const result = reconcileSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout: f.loadout(["managed"]), runtime: "codex", cwd: f.project, apply: true, fileOps: real(), clock: systemClock });
    expect(result).toMatchObject({ ok: true, applied: true });
    expect(fs.readFileSync(path.join(f.skillsDir, "managed", "SKILL.md"), "utf8")).toContain("# managed");
    expect(fs.lstatSync(path.join(f.project, ".openrig", "skill-loadouts", "codex.json")).isFile()).toBe(true);
  });
});
