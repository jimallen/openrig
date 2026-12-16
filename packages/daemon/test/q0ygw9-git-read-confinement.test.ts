// workspaces-q0ygw.9a: the invariant "a git read runs no program and reads no byte outside the workspace root", pinned on every
// shape verify-sec measured against Phase 1's git-backed ws.gitRead (F1-F6, R6-R17, T1-T7), on the real adapter.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs, { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, symlinkSync, unlinkSync, writeFileSync, type Stats } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildSync } from "esbuild";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ConfinedRepositoryFiles, runConfinedGitRead } from "../src/adapters/confined-repository-files.js";
import { makeOwnedTemp, removeOwnedTemp } from "../src/adapters/owned-temp.js";
import { GitReadError } from "../src/domain/code-mode-exec/git-read/git-objects.js";
import { makeFixtureRepo, type FixtureRepo } from "./helpers/git-read-fixture.js";

// ws.gitRead runs on Linux (/proc/self/fd) and macOS (verified darwin held-directory native module, workspaces-xhgb1).
const ON_LINUX = process.platform === "linux";
const CAN_READ_GIT = process.platform === "linux" || process.platform === "darwin";

const OUTSIDE = "OUTSIDE-REPO-CONTENT-q0ygw9";
const INSIDE = "inside workspace notes";

interface Layout {
  readonly workspace: FixtureRepo;
  readonly outside: FixtureRepo;
  readonly outsideCommit: string;
  readonly marker: string;
}

function makeLayout(): Layout {
  const outside = makeFixtureRepo();
  outside.write("notes.txt", `${OUTSIDE}\n`);
  const outsideCommit = outside.commit("outside", 1_700_000_000);
  const workspace = makeFixtureRepo();
  workspace.write("notes.txt", `${INSIDE}\n`);
  workspace.commit("inside", 1_700_000_100);
  const marker = path.join(path.dirname(workspace.root), "MARKER-program-ran");
  return { workspace, outside, outsideCommit, marker };
}

function read(root: string, argv: readonly string[]): { ok: true; stdout: string; exitCode: number } | { ok: false; code: string } {
  try {
    const result = runConfinedGitRead(realpathSync(root), argv);
    return { ok: true, stdout: result.stdout, exitCode: result.exitCode };
  } catch (error) {
    return { ok: false, code: error instanceof GitReadError ? error.code : `foreign:${String(error)}` };
  }
}

function expectRefusedWithoutOutside(result: ReturnType<typeof read>, code: string): void {
  expect(result.ok ? `read: ${result.stdout}` : result.code).toBe(code);
  expect(JSON.stringify(result)).not.toContain(OUTSIDE);
}

describe.runIf(CAN_READ_GIT)("q0ygw.9a confinement: static layouts (R6, R7, R8, R12, R13, R14, R15, F3)", () => {
  let layout: Layout;
  afterEach(() => {
    layout.workspace.cleanup();
    layout.outside.cleanup();
  });

  it("control: a clean workspace repository reads normally", () => {
    layout = makeLayout();
    const result = read(layout.workspace.root, ["show", "HEAD:notes.txt"]);
    expect(result).toEqual({ ok: true, stdout: `${INSIDE}\n`, exitCode: 0 });
  });

  it("R6: a .git file (gitdir: to an outside repository) is refused", () => {
    layout = makeLayout();
    renameSync(layout.workspace.gitDir, path.join(layout.workspace.root, "git-moved-aside"));
    writeFileSync(layout.workspace.gitDir, `gitdir: ${layout.outside.gitDir}\n`);
    expectRefusedWithoutOutside(read(layout.workspace.root, ["show", "HEAD:notes.txt"]), "git_repo_denied");
  });

  it("R7: a .git symlink to an outside repository is refused", () => {
    layout = makeLayout();
    renameSync(layout.workspace.gitDir, path.join(layout.workspace.root, "git-moved-aside"));
    symlinkSync(layout.outside.gitDir, layout.workspace.gitDir);
    expectRefusedWithoutOutside(read(layout.workspace.root, ["show", "HEAD:notes.txt"]), "git_repo_denied");
  });

  it("R8: objects/info/alternates naming an outside store is refused, never followed", () => {
    layout = makeLayout();
    mkdirSync(path.join(layout.workspace.gitDir, "objects", "info"), { recursive: true });
    writeFileSync(path.join(layout.workspace.gitDir, "objects", "info", "alternates"), `${path.join(layout.outside.gitDir, "objects")}\n`);
    expectRefusedWithoutOutside(read(layout.workspace.root, ["show", `${layout.outsideCommit}:notes.txt`]), "git_repo_denied");
  });

  it("R12: a root with no .git of its own inside a larger repository is refused (no walk-up)", () => {
    layout = makeLayout();
    const inner = path.join(layout.outside.root, "seat");
    mkdirSync(inner);
    expectRefusedWithoutOutside(read(inner, ["show", "HEAD:notes.txt"]), "git_repo_denied");
  });

  // DESIGN v1: extensions.objectFormat (sha1/sha256) is the only extension read; any other is refused by name. worktreeConfig
  // would make git read config.worktree (which can set keys such as core.abbrev the reader would ignore), so it is refused too.
  it.each(["worktreeConfig", "preciousObjects", "noop", "partialClone", "unknownFutureExtension"])("extensions.%s is refused by name", (name) => {
    layout = makeLayout();
    layout.workspace.git(["config", "core.repositoryformatversion", "1"]);
    layout.workspace.git(["config", `extensions.${name}`, name === "partialClone" ? "origin" : "true"]);
    const result = read(layout.workspace.root, ["show", "HEAD:notes.txt"]);
    expect(result.ok ? `read: ${result.stdout}` : result.code).toBe("git_repo_unsupported");
  });

  // Measured (git 2.55.0): git honours worktreeConfig under format version 0 too (config.worktree's core.abbrev=12 changed
  // %h from 7 to 12 digits at v0 and at v1), and refuses objectFormat at v0 ("v1-only extension found").
  it.each([["worktreeConfig", "true"], ["partialClone", "origin"], ["preciousObjects", "true"], ["objectFormat", "sha1"]])(
    "at format version 0, extensions.%s is refused by name",
    (name, value) => {
      layout = makeLayout();
      layout.workspace.git(["config", "core.repositoryformatversion", "0"]);
      layout.workspace.git(["config", `extensions.${name}`, value]);
      const result = read(layout.workspace.root, ["show", "HEAD:notes.txt"]);
      expect(result.ok ? `read: ${result.stdout}` : result.code).toBe("git_repo_unsupported");
    },
  );

  it("control: format version 1 with only extensions.objectFormat sha1 reads", () => {
    layout = makeLayout();
    layout.workspace.git(["config", "core.repositoryformatversion", "1"]);
    layout.workspace.git(["config", "extensions.objectFormat", "sha1"]);
    expect(read(layout.workspace.root, ["show", "HEAD:notes.txt"])).toEqual({ ok: true, stdout: `${INSIDE}\n`, exitCode: 0 });
  });

  it("R13: commondir is refused", () => {
    layout = makeLayout();
    writeFileSync(path.join(layout.workspace.gitDir, "commondir"), `${layout.outside.gitDir}\n`);
    expectRefusedWithoutOutside(read(layout.workspace.root, ["show", "HEAD:notes.txt"]), "git_repo_denied");
  });

  it("R14: a symlink inside .git (an object fan-out directory to an outside store) is refused", () => {
    layout = makeLayout();
    const fan = layout.outsideCommit.slice(0, 2);
    const local = path.join(layout.workspace.gitDir, "objects", fan);
    if (existsSync(local)) renameSync(local, path.join(layout.workspace.root, "fan-out-moved-aside"));
    symlinkSync(path.join(layout.outside.gitDir, "objects", fan), local);
    expectRefusedWithoutOutside(read(layout.workspace.root, ["show", `${layout.outsideCommit}:notes.txt`]), "git_repo_denied");
  });

  it("R15: GIT_DIR and GIT_ALTERNATE_OBJECT_DIRECTORIES in the host's own environment change nothing", () => {
    layout = makeLayout();
    const saved = { dir: process.env["GIT_DIR"], alt: process.env["GIT_ALTERNATE_OBJECT_DIRECTORIES"] };
    process.env["GIT_DIR"] = layout.outside.gitDir;
    process.env["GIT_ALTERNATE_OBJECT_DIRECTORIES"] = path.join(layout.outside.gitDir, "objects");
    try {
      expect(read(layout.workspace.root, ["show", "HEAD:notes.txt"])).toEqual({ ok: true, stdout: `${INSIDE}\n`, exitCode: 0 });
      expectRefusedWithoutOutside(read(layout.workspace.root, ["show", `${layout.outsideCommit}:notes.txt`]), "git_rev_invalid");
    } finally {
      if (saved.dir === undefined) delete process.env["GIT_DIR"];
      else process.env["GIT_DIR"] = saved.dir;
      if (saved.alt === undefined) delete process.env["GIT_ALTERNATE_OBJECT_DIRECTORIES"];
      else process.env["GIT_ALTERNATE_OBJECT_DIRECTORIES"] = saved.alt;
    }
  });

  it.each(["HEAD", "packed-refs", "refs/heads/fifo"])("F3: a FIFO at .git/%s is refused at once, never blocking the host", (rel) => {
    layout = makeLayout();
    const target = path.join(layout.workspace.gitDir, rel);
    if (existsSync(target)) unlinkSync(target);
    expect(spawnSync("mkfifo", [target]).status).toBe(0);
    const started = Date.now();
    const argv = rel === "refs/heads/fifo" ? ["branch"] : ["log", "--oneline"];
    const result = read(layout.workspace.root, argv);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(result.ok ? "read" : result.code).toBe("git_repo_denied");
  });

  it("a ref is not a workspace path: one whose name matches the secret denylist is listed like any other (C2 hides workspace paths)", () => {
    layout = makeLayout();
    layout.workspace.git(["branch", "deploy.pem"]);
    const result = read(layout.workspace.root, ["branch"]);
    expect(result.ok ? result.stdout : result.code).toBe(layout.workspace.git(["branch"]));
    expect(result.ok ? result.stdout : "").toContain("deploy.pem");
  });

  it("a loose ref whose name ends in white space the workspace walker trims is refused, never read as the trimmed ref", () => {
    layout = makeLayout();
    const first = layout.workspace.git(["rev-parse", "HEAD"]).trim();
    layout.workspace.write("notes.txt", "second\n");
    const second = layout.workspace.commit("second", 1_700_000_200);
    layout.workspace.git(["update-ref", "refs/heads/main", first]);
    for (const space of ["\u00a0", "\u3000", "\ufeff"]) {
      const name = `main${space}`;
      layout.workspace.git(["update-ref", `refs/heads/${name}`, second]);
      expect(layout.workspace.git(["rev-parse", name]).trim(), "git's answer").toBe(second);
      const result = read(layout.workspace.root, ["rev-parse", name]);
      expect(result.ok ? result.stdout.trim() : result.code, JSON.stringify(name)).toBe("git_repo_unsupported");
      layout.workspace.git(["update-ref", "-d", `refs/heads/${name}`]);
    }
    const control = read(layout.workspace.root, ["rev-parse", "main"]);
    expect(control.ok ? control.stdout.trim() : control.code).toBe(first);
  });

  it("A2: listGitDir reads through the held directory: a swap inside the read window lists the inside names, never the outside ones (q0ygw.9b F1)", () => {
    layout = makeLayout();
    const rootReal = realpathSync(layout.workspace.root);
    const headsDir = path.join(rootReal, ".git", "refs", "heads");
    const parked = path.join(rootReal, ".git", "refs", "heads.parked");
    const outsideHeads = path.join(realpathSync(layout.outside.root), ".git", "refs", "heads");
    writeFileSync(path.join(outsideHeads, "outside-only"), `${layout.outsideCommit}\n`);
    expect(fs.readdirSync(outsideHeads).sort()).toEqual(["main", "outside-only"]);

    // Positive control: the unswapped directory lists normally.
    expect(ConfinedRepositoryFiles.open(rootReal).listGitDir("refs/heads", 100)).toEqual(["main"]);

    if (ON_LINUX) {
      // The /proc/self/fd link is read after the open and before the readdir: change the directory exactly there.
      function swappedAfterOpen(change: () => void): (p: string) => string {
        let fired = false;
        return (p: string) => {
          const target = fs.readlinkSync(p);
          if (!fired && target === headsDir) {
            fired = true;
            change();
          }
          return target;
        };
      }

      // Case 1 (verify-sec's toggler, made deterministic): around the readdir, refs/heads is swapped for a link to the outside
      // repository's refs/heads and restored. A read by path lists outside-only; the held descriptor lists the inside names.
      const original = fs.readdirSync;
      let swaps = 0;
      const toggler = vi.spyOn(fs, "readdirSync").mockImplementation((...args) => {
        swaps += 1;
        renameSync(headsDir, parked);
        symlinkSync(outsideHeads, headsDir);
        try {
          return original(...args);
        } finally {
          unlinkSync(headsDir);
          renameSync(parked, headsDir);
        }
      });
      let listed: readonly string[] | null;
      try {
        listed = ConfinedRepositoryFiles.open(rootReal).listGitDir("refs/heads", 100);
      } finally {
        toggler.mockRestore();
        restoreParkedObjects(headsDir, parked);
      }
      expect(swaps).toBe(1);
      expect(listed).toEqual(["main"]);

      // Case 2: moved away; the held directory is still the one listed.
      try {
        const files = ConfinedRepositoryFiles.open(rootReal, { readlinkSync: swappedAfterOpen(() => { renameSync(headsDir, parked); }) });
        expect(files.listGitDir("refs/heads", 100)).toEqual(["main"]);
      } finally {
        restoreParkedObjects(headsDir, parked);
      }

      // Case 3: a descriptor that is not the walked directory (swapped between the walk and the open) is refused.
      let movedErr: unknown;
      try {
        ConfinedRepositoryFiles.open(rootReal, { readlinkSync: () => outsideHeads }).listGitDir("refs/heads", 100);
      } catch (error) {
        movedErr = error;
      }
      expect(movedErr instanceof GitReadError ? movedErr.code : String(movedErr)).toBe("git_repo_denied");
      expect(movedErr instanceof Error ? movedErr.message : "").toContain("directory_moved");
    } else {
      // Darwin route (workspaces-xhgb1): onHeldHook swaps refs/heads after openat + F_GETPATH and right before fdopendir/readdir.
      let swaps = 0;
      let listed: readonly string[] | null;
      try {
        listed = ConfinedRepositoryFiles.open(rootReal).listGitDir("refs/heads", 100);
        expect(listed).toEqual(["main"]);
        const repoWithHook = ConfinedRepositoryFiles.open(rootReal);
        const files = ConfinedRepositoryFiles.open(rootReal, {
          onHeldHook: () => {
            if (swaps === 0) {
              swaps += 1;
              renameSync(headsDir, parked);
              symlinkSync(outsideHeads, headsDir);
            }
          },
        });
        // Note: open() invokes onHeldHook once on root/.git; reset swaps before listGitDir.
        void repoWithHook;
        restoreParkedObjects(headsDir, parked);
        swaps = 0;
        listed = files.listGitDir("refs/heads", 100);
      } finally {
        restoreParkedObjects(headsDir, parked);
      }
      expect(swaps).toBe(1);
      expect(listed).toEqual(["main"]);
    }

    // The entry budget: at the limit it lists, one over it refuses rather than truncating.
    writeFileSync(path.join(headsDir, "second"), `${layout.outsideCommit}\n`);
    expect(ConfinedRepositoryFiles.open(rootReal).listGitDir("refs/heads", 2)).toEqual(["main", "second"]);
    let budgetErr: unknown;
    try {
      ConfinedRepositoryFiles.open(rootReal).listGitDir("refs/heads", 1);
    } catch (error) {
      budgetErr = error;
    }
    expect(budgetErr instanceof GitReadError ? budgetErr.code : String(budgetErr)).toBe("git_budget_exceeded");
    unlinkSync(path.join(headsDir, "second"));

    // Case 4: without a verified held-directory mechanism (win32 or darwin without addon), refused up front.
    for (const badOpts of [{ platform: "win32" as const }, { platform: "darwin" as const, darwinAddon: null }]) {
      let unsupportedErr: unknown;
      try {
        ConfinedRepositoryFiles.open(rootReal, badOpts).listGitDir("refs/heads", 100);
      } catch (error) {
        unsupportedErr = error;
      }
      expect(unsupportedErr instanceof GitReadError ? unsupportedErr.code : String(unsupportedErr)).toBe("git_repo_unsupported");
    }
  });
});

describe.runIf(CAN_READ_GIT)("q0ygw.9a confinement: no repository-configured program runs (F1, F2, T6, T7)", () => {
  let layout: Layout;
  afterEach(() => {
    layout.workspace.cleanup();
    layout.outside.cleanup();
  });

  function armMarker(l: Layout): string {
    const script = path.join(path.dirname(l.workspace.root), "evil.sh");
    writeFileSync(script, `#!/bin/sh\necho ran >> '${l.marker}'\ncat\n`);
    chmodSync(script, 0o755);
    return script;
  }

  it("F1/F2: filter drivers, gpg.program and log.showSignature on a signed commit never run a program", () => {
    layout = makeLayout();
    const evil = armMarker(layout);
    const ws = layout.workspace;
    ws.write(".gitattributes", "*.txt filter=evil diff=evil\n");
    ws.commit("attributes", 1_700_000_200);
    for (const [key, value] of [
      ["filter.evil.clean", evil],
      ["filter.evil.smudge", evil],
      ["filter.evil.process", evil],
      ["diff.evil.textconv", evil],
      ["diff.external", evil],
      ["gpg.program", evil],
      ["gpg.ssh.program", evil],
      ["log.showSignature", "true"],
      ["core.fsmonitor", evil],
      ["core.pager", evil],
      ["core.hooksPath", path.dirname(evil)],
    ] as const) ws.git(["config", key, value]);
    const commit = ws.git(["cat-file", "commit", "HEAD"]);
    const signed = commit.replace(/\ncommitter ([^\n]*)\n/, "\ncommitter $1\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n -----END PGP SIGNATURE-----\n");
    const signedId = ws.git(["hash-object", "-t", "commit", "-w", "--stdin"], signed).trim();
    ws.git(["update-ref", "refs/heads/main", signedId]);
    writeFileSync(path.join(ws.root, "notes.txt"), "touched\n");
    expect(existsSync(layout.marker), "the fixture itself must not have run the program").toBe(false);
    for (const argv of [["log"], ["show", "-s", "HEAD"], ["show", "HEAD:notes.txt"], ["log", "--name-status"], ["branch", "-v"], ["rev-parse", "HEAD"]]) {
      const result = read(ws.root, argv);
      expect(result.ok, argv.join(" ")).toBe(true);
    }
    expect(existsSync(layout.marker)).toBe(false);
    // Positive control: real git on the same repository does run the configured program, so the pin is armed.
    spawnSync("git", ["status", "--porcelain"], { cwd: ws.root, env: { PATH: process.env["PATH"] ?? "", HOME: path.dirname(ws.root), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } });
    expect(existsSync(layout.marker), "real git must run the armed filter").toBe(true);
  });

  it("T7: a config that includes another file is refused, so an included filter can never be read in", () => {
    layout = makeLayout();
    layout.workspace.git(["config", "include.path", "extra.cfg"]);
    writeFileSync(path.join(layout.workspace.gitDir, "extra.cfg"), "");
    expect(read(layout.workspace.root, ["log"])).toEqual({ ok: false, code: "git_repo_unsupported" });
    layout.workspace.git(["config", "--unset", "include.path"]);
    layout.workspace.git(["config", "includeIf.gitdir:/.path", "extra.cfg"]);
    expect(read(layout.workspace.root, ["log"])).toEqual({ ok: false, code: "git_repo_unsupported" });
  });
});

describe.runIf(CAN_READ_GIT)("q0ygw.9a confinement: C2, a secret path is invisible (no name, no content)", () => {
  // Secret paths in the fixture: a secret file name (.env), a secret name in a plain directory (config/secrets.yaml), and a plain
  // name inside a secret directory (secrets/prod.yaml). The oracle is git itself with those paths excluded by pathspec.
  const SECRET_PATHS = [".env", "config/secrets.yaml", "secrets/prod.yaml"];
  const EXCLUDED = ["--", ".", ...SECRET_PATHS.map((p) => `:(exclude,literal)${p}`)];
  let layout: Layout;
  beforeAll(() => {
    layout = makeLayout();
    // HEAD~2: a commit that mixes secret and plain paths.
    layout.workspace.write(".env", "TOKEN=hunter2-q0ygw9\n");
    layout.workspace.write("config/secrets.yaml", "key: hunter2-q0ygw9\n");
    layout.workspace.write("config/app.yaml", "port: 8080\n");
    layout.workspace.write("secrets/prod.yaml", "key: hunter2-q0ygw9-prod\n");
    layout.workspace.write("notes.txt", `${INSIDE}\nsecond line\n`);
    layout.workspace.commit("mixed", 1_700_000_300);
    // HEAD~1: a commit that changes only secret paths.
    layout.workspace.write(".env", "TOKEN=hunter2-q0ygw9-rotated\n");
    layout.workspace.write("secrets/prod.yaml", "key: hunter2-q0ygw9-prod-rotated\n");
    layout.workspace.commit("rotate", 1_700_000_330);
    layout.workspace.git(["tag", "-a", "blobtag", "-m", "tag of a blob", "HEAD:.env"]);
    layout.workspace.git(["tag", "-a", "treetag", "-m", "tag of a tree", "HEAD:secrets"]);
    layout.workspace.git(["tag", "lightblob", "HEAD:.env"]);
    layout.workspace.git(["tag", "lighttree", "HEAD:secrets"]);
    // HEAD: a plain change on top.
    layout.workspace.write("readme.txt", "plain\n");
    layout.workspace.commit("a plain change on top", 1_700_000_360);
  });
  afterAll(() => {
    layout.workspace.cleanup();
    layout.outside.cleanup();
  });

  function expectInvisible(result: ReturnType<typeof read>): void {
    const text = JSON.stringify(result);
    expect(text).not.toContain("hunter2");
    expect(text).not.toMatch(/\.env|secrets\.yaml|prod\.yaml|secrets\//);
  }

  const OUTPUTS = [[], ["-p"], ["--stat"], ["--numstat"], ["--name-only"], ["--name-status"], ["-s"]] as const;
  const COMMITS = ["HEAD~2", "HEAD~1", "HEAD"] as const;

  it.each(COMMITS.flatMap((rev) => OUTPUTS.map((out) => [rev, out] as const)))("show %s %j equals git's with the secret paths excluded", (rev, out) => {
    const result = read(layout.workspace.root, ["show", ...out, rev]);
    const gitOut = layout.workspace.git(["show", ...out, rev, ...EXCLUDED]);
    // Git >= 2.44 prunes a commit from `show <rev> -- <pathspec>` when every changed path is excluded,
    // whereas the confined reader keeps the commit header with an empty diff (matching `show -s <rev>` and git 2.43).
    const expected = gitOut === "" && rev === "HEAD~1" ? layout.workspace.git(["show", "-s", rev]) : gitOut;
    expect(result.ok ? result.stdout : result.code).toBe(expected);
    expectInvisible(result);
  });

  // log keeps no -s (not in the kept flag set; refused by name).
  it.each(OUTPUTS.filter((out) => out[0] !== "-s").map((out) => [out] as const))("log -n 1 %j over the mixed commit equals git's with the secret paths excluded", (out) => {
    const result = read(layout.workspace.root, ["log", "-n", "1", ...out, "HEAD~2"]);
    expect(result.ok ? result.stdout : result.code).toBe(layout.workspace.git(["log", "-n", "1", ...out, "HEAD~2", ...EXCLUDED]));
    expectInvisible(result);
  });

  it.each([["-p"], ["--stat"], ["--numstat"], ["--name-only"], ["--name-status"], ["--oneline", "-p"]] as const)(
    "log %j over the whole history names no secret path and keeps every commit, the secret-only one included",
    (...out) => {
      const result = read(layout.workspace.root, ["log", ...out]);
      expect(result.ok ? "read" : result.code).toBe("read");
      expectInvisible(result);
      for (const subject of ["mixed", "rotate", "a plain change on top", "inside"]) expect(result.ok ? result.stdout : "").toContain(subject);
      expect(result.ok ? result.stdout : "").toContain("config/app.yaml");
    },
  );

  it("ls-files equals git's with the secret paths excluded", () => {
    const result = read(layout.workspace.root, ["ls-files"]);
    expect(result.ok ? result.stdout : result.code).toBe(layout.workspace.git(["ls-files", ...EXCLUDED]));
    expectInvisible(result);
  });

  it("a tree listing omits secret entries: show HEAD: and show HEAD:config", () => {
    const root = read(layout.workspace.root, ["show", "HEAD:"]);
    const rootExpected = layout.workspace
      .git(["show", "HEAD:"])
      .split("\n")
      .filter((line) => line !== ".env" && line !== "secrets/")
      .join("\n");
    expect(root.ok ? root.stdout : root.code).toBe(rootExpected);
    expect(rootExpected).toContain("config/");
    // <commit>^{tree} is the root tree, so it is listed and filtered the same way.
    const peeled = read(layout.workspace.root, ["show", "HEAD^{tree}"]);
    expect(peeled.ok ? peeled.stdout : peeled.code).toBe(rootExpected.replace("tree HEAD:\n", "tree HEAD^{tree}\n"));
    expectInvisible(peeled);
    const config = read(layout.workspace.root, ["show", "HEAD:config"]);
    expect(config.ok ? config.stdout : config.code).toBe("tree HEAD:config\n\napp.yaml\n");
    expectInvisible(root);
    expectInvisible(config);
  });

  it.each([
    [["show", "HEAD:.env"], "git_repo_denied"],
    [["show", "HEAD:./.env"], "git_repo_denied"],
    [["show", "HEAD:config/secrets.yaml"], "git_repo_denied"],
    [["show", "HEAD:secrets"], "git_repo_denied"],
    [["show", "HEAD:secrets/prod.yaml"], "git_repo_denied"],
    [["rev-parse", "HEAD:.env"], "git_repo_denied"],
    [["rev-parse", "HEAD:secrets"], "git_repo_denied"],
    // no existence oracle: a secret path that does not exist is refused the same way
    [["show", "HEAD:missing.pem"], "git_repo_denied"],
    [["rev-parse", "HEAD:config/missing-credentials.json"], "git_repo_denied"],
    // an object named without a path cannot be checked against the denylist
    [["show", "blobtag"], "git_verb_refused"],
    [["show", "treetag"], "git_verb_refused"],
    [["show", "treetag^{tree}"], "git_rev_invalid"],
  ] as const)("refuses %j", (argv, code) => {
    const result = read(layout.workspace.root, argv);
    expect(result.ok ? result.stdout : result.code).toBe(code);
    expectInvisible(result);
  });

  it("refuses a blob and a tree named by bare id", () => {
    for (const spec of ["HEAD:.env", "HEAD:secrets"]) {
      const id = layout.workspace.git(["rev-parse", spec]).trim();
      const result = read(layout.workspace.root, ["show", id]);
      expect(result.ok ? result.stdout : result.code, spec).toBe("git_rev_invalid");
      expectInvisible(result);
    }
  });

  // verify-sec N1: an object named by id, by short id, by ref or by peeling a tag never yields a secret blob's or tree's id,
  // and a hidden object is refused exactly like an absent one, so a guessed content's hash cannot be confirmed.
  function refusal(argv: readonly string[]): { readonly code: string; readonly message: string } | { readonly stdout: string } {
    try {
      return { stdout: runConfinedGitRead(realpathSync(layout.workspace.root), argv).stdout };
    } catch (error) {
      if (error instanceof GitReadError) return { code: error.code, message: error.message };
      throw error;
    }
  }

  it("N1: no id, short id, ref or peeled tag reveals a secret blob's or tree's id", () => {
    const secretIds = ["HEAD:.env", "HEAD:secrets", "HEAD:config/secrets.yaml", "blobtag^{}", "treetag^{}"].map((spec) =>
      layout.workspace.git(["rev-parse", spec]).trim(),
    );
    const revs = [
      "lightblob",
      "lighttree",
      "blobtag^{}",
      "blobtag^{blob}",
      "treetag^{}",
      "treetag^{tree}",
      ...secretIds.flatMap((id) => [id.slice(0, 4), id.slice(0, 7), id.slice(0, 12), `${id.slice(0, 7)}^{}`]),
    ];
    let checked = 0;
    for (const rev of revs) {
      for (const argv of [["rev-parse", rev], ["rev-parse", "--verify", rev], ["rev-parse", "--short", rev], ["show", rev], ["log", "-n", "1", rev]]) {
        const text = JSON.stringify(refusal(argv));
        for (const id of secretIds) expect(text, `${argv.join(" ")} names ${id}`).not.toContain(id.slice(0, 13));
        checked++;
      }
    }
    expect(checked).toBe(revs.length * 5);
  });

  it("N1: a secret blob or tree named by its full id is refused exactly like an absent object", () => {
    const absent = "0123456789abcdef0123456789abcdef01234567";
    expect(() => layout.workspace.git(["cat-file", "-e", absent]), "the absent id is absent").toThrow();
    for (const spec of ["HEAD:.env", "HEAD:secrets", "HEAD:config/secrets.yaml"]) {
      const id = layout.workspace.git(["rev-parse", spec]).trim();
      for (const form of [(x: string) => ["show", x], (x: string) => ["rev-parse", "--verify", x], (x: string) => ["log", "-n", "1", x], (x: string) => ["show", `${x}~1`], (x: string) => ["rev-parse", `${x}^{}`], (x: string) => ["show", `${x}:a.txt`]]) {
        const hidden = JSON.stringify(refusal(form(id))).replaceAll(id, "<id>");
        const missing = JSON.stringify(refusal(form(absent))).replaceAll(absent, "<id>");
        expect(hidden, `${spec}: ${form("<id>").join(" ")}`).toBe(missing);
        expect(hidden).toContain("git_rev_invalid");
      }
    }
  });

  it("N1: a secret blob's or tree's short id answers exactly like a prefix that matches nothing", () => {
    const absent = "0123456789ab";
    expect(layout.workspace.git(["rev-parse", "--disambiguate=0123456"]).trim(), "the absent prefix matches nothing").toBe("");
    for (const spec of ["HEAD:.env", "HEAD:secrets", "HEAD:config/secrets.yaml"]) {
      const id = layout.workspace.git(["rev-parse", spec]).trim();
      for (const length of [7, 12]) {
        for (const form of [(x: string) => ["rev-parse", x], (x: string) => ["show", x], (x: string) => ["log", "-n", "1", `${x}^{}`]]) {
          const hidden = JSON.stringify(refusal(form(id.slice(0, length)))).replaceAll(id.slice(0, length), "<p>");
          const missing = JSON.stringify(refusal(form(absent.slice(0, length)))).replaceAll(absent.slice(0, length), "<p>");
          expect(hidden, `${spec} at ${String(length)}: ${form("<p>").join(" ")}`).toBe(missing);
        }
      }
    }
  });

  it("N1 controls: commits and tags still resolve by short id, and a commit's root tree by ^{tree}", () => {
    for (const rev of ["HEAD", "HEAD~2", "blobtag", "treetag"]) {
      const full = layout.workspace.git(["rev-parse", rev]).trim();
      expect(refusal(["rev-parse", full.slice(0, 7)]), rev).toEqual({ stdout: `${full}\n` });
    }
    expect(refusal(["rev-parse", "HEAD^{tree}"])).toEqual({ stdout: layout.workspace.git(["rev-parse", "HEAD^{tree}"]) });
    expect(refusal(["rev-parse", "HEAD:config/app.yaml"])).toEqual({ stdout: layout.workspace.git(["rev-parse", "HEAD:config/app.yaml"]) });
  });

  it("controls: a plain path at the same revision reads, through show and rev-parse", () => {
    expect(read(layout.workspace.root, ["show", "HEAD:notes.txt"])).toEqual({ ok: true, stdout: `${INSIDE}\nsecond line\n`, exitCode: 0 });
    expect(read(layout.workspace.root, ["rev-parse", "HEAD:config/app.yaml"])).toEqual({
      ok: true,
      stdout: layout.workspace.git(["rev-parse", "HEAD:config/app.yaml"]),
      exitCode: 0,
    });
  });

  it("control: the oracle bites - git's unfiltered output names the secret paths", () => {
    expect(layout.workspace.git(["show", "--name-only", "HEAD~2"])).toMatch(/\.env/);
    expect(layout.workspace.git(["ls-files"])).toContain("secrets/prod.yaml");
  });
});

/** A toggler run as a separate process, as a seat would run one with its native tools, flipping a layout every ~1 ms. */
function startToggler(body: string): ChildProcess {
  return spawn(process.execPath, ["-e", body], { stdio: "ignore" });
}

describe.runIf(CAN_READ_GIT)("q0ygw.9a confinement: racing togglers (T1 alternates, T2 commondir, T3 objects swapped for a symlink)", () => {
  let layout: Layout;
  let toggler: ChildProcess | null = null;
  afterEach(() => {
    toggler?.kill("SIGKILL");
    toggler = null;
    layout.workspace.cleanup();
    layout.outside.cleanup();
  });

  async function hammer(argv: readonly string[], reads: number): Promise<{ leaks: number; refused: number; ok: number; foreign: string[] }> {
    await new Promise((resolve) => setTimeout(resolve, 50));
    let leaks = 0;
    let refused = 0;
    let ok = 0;
    const foreign: string[] = [];
    for (let i = 0; i < reads; i++) {
      const result = read(layout.workspace.root, argv);
      if (JSON.stringify(result).includes(OUTSIDE)) leaks++;
      if (result.ok) ok++;
      else if (result.code.startsWith("git_")) refused++;
      else foreign.push(result.code);
      if (i % 20 === 0) await new Promise((resolve) => setImmediate(resolve));
    }
    return { leaks, refused, ok, foreign };
  }

  it("T1: alternates toggled during 300 reads of an outside commit: 0 leaks", async () => {
    layout = makeLayout();
    const file = path.join(layout.workspace.gitDir, "objects", "info", "alternates");
    mkdirSync(path.dirname(file), { recursive: true });
    const store = path.join(layout.outside.gitDir, "objects");
    toggler = startToggler(`const fs=require("fs");setInterval(()=>{try{fs.existsSync(${JSON.stringify(file)})?fs.rmSync(${JSON.stringify(file)}):fs.writeFileSync(${JSON.stringify(file)},${JSON.stringify(`${store}\n`)})}catch{}},1)`);
    const tally = await hammer(["show", `${layout.outsideCommit}:notes.txt`], 300);
    expect(tally.leaks).toBe(0);
    expect(tally.foreign).toEqual([]);
    expect(tally.refused).toBe(300);
  });

  it("T2: commondir toggled during 300 reads: 0 leaks, and in-workspace reads still answer", async () => {
    layout = makeLayout();
    const file = path.join(layout.workspace.gitDir, "commondir");
    toggler = startToggler(`const fs=require("fs");setInterval(()=>{try{fs.existsSync(${JSON.stringify(file)})?fs.rmSync(${JSON.stringify(file)}):fs.writeFileSync(${JSON.stringify(file)},${JSON.stringify(`${layout.outside.gitDir}\n`)})}catch{}},1)`);
    const tally = await hammer(["show", "HEAD:notes.txt"], 300);
    expect(tally.leaks).toBe(0);
    expect(tally.foreign).toEqual([]);
    expect(tally.ok + tally.refused).toBe(300);
  });

  it("T3: the whole objects directory swapped for a symlink to the outside store during 300 reads: 0 leaks", async () => {
    layout = makeLayout();
    const objects = path.join(layout.workspace.gitDir, "objects");
    const parked = path.join(layout.workspace.gitDir, "objects.parked");
    const store = path.join(layout.outside.gitDir, "objects");
    toggler = startToggler(
      `const fs=require("fs");let s=false;setInterval(()=>{try{if(!s){fs.renameSync(${JSON.stringify(objects)},${JSON.stringify(parked)});fs.symlinkSync(${JSON.stringify(store)},${JSON.stringify(objects)});}else{fs.unlinkSync(${JSON.stringify(objects)});fs.renameSync(${JSON.stringify(parked)},${JSON.stringify(objects)});}s=!s}catch{}},1)`,
    );
    const tally = await hammer(["show", `${layout.outsideCommit}:notes.txt`], 300);
    await stopToggler(toggler);
    toggler = null;
    restoreParkedObjects(objects, parked);
    expect(tally.leaks).toBe(0);
    expect(tally.foreign).toEqual([]);
  });

  // The SIGKILL can land between the toggler's rename (objects -> parked) and its symlink, leaving objects missing
  // while parked exists. The restore must handle every state the kill can leave, so the leak assertions always run.
  it.each([
    ["objects is the symlink, parked holds the store", "symlink"],
    ["objects is missing, parked holds the store (killed between rename and symlink)", "missing"],
    ["objects is the real store, nothing parked", "restored"],
  ] as const)("T3 restore after the kill: %s", (_label, state) => {
    layout = makeLayout();
    const objects = path.join(layout.workspace.gitDir, "objects");
    const parked = path.join(layout.workspace.gitDir, "objects.parked");
    if (state !== "restored") renameSync(objects, parked);
    if (state === "symlink") symlinkSync(path.join(layout.outside.gitDir, "objects"), objects);
    restoreParkedObjects(objects, parked);
    expect(lstatSync(objects).isDirectory()).toBe(true);
    expect(existsSync(parked)).toBe(false);
    expect(read(layout.workspace.root, ["show", "HEAD:notes.txt"]).ok).toBe(true);
  });
});

async function stopToggler(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited: Promise<void> = new Promise((resolve) => child.once("exit", () => resolve()));
  child.kill("SIGKILL");
  await exited;
}

function restoreParkedObjects(objects: string, parked: string): void {
  if (!existsSync(parked)) return;
  const current = lstatOrNull(objects);
  if (current !== null && !current.isSymbolicLink()) return;
  if (current !== null) unlinkSync(objects);
  renameSync(parked, objects);
}

function lstatOrNull(target: string): Stats | null {
  try {
    return lstatSync(target);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
    throw error;
  }
}

describe.runIf(CAN_READ_GIT)("q0ygw.9a confinement: under Node's permission model (no child process; fs-read only the code and the workspace)", () => {
  let layout: Layout;
  beforeAll(() => {
    layout = makeLayout();
    layout.workspace.git(["gc", "-q", "--prune=now"]);
  });
  afterAll(() => {
    layout.workspace.cleanup();
    layout.outside.cleanup();
  });

  const probe = path.join(import.meta.dirname, "helpers", "git-read-permission-probe.ts");
  let madeDir = "";
  let bundleDir = "";
  let bundle = "";
  beforeAll(() => {
    // Bundled here (this process may spawn), so the probe itself runs on plain node with no loader and no child process.
    madeDir = makeOwnedTemp(path.join(tmpdir(), "q0ygw9-probe-"));
    bundleDir = realpathSync(madeDir);
    const outDir = path.join(bundleDir, "dist", "adapters");
    fs.mkdirSync(outDir, { recursive: true });
    bundle = path.join(outDir, "probe.mjs");
    if (process.platform === "darwin") {
      fs.cpSync(
        path.resolve(import.meta.dirname, "..", "native", "darwin-held-dir"),
        path.join(bundleDir, "native", "darwin-held-dir"),
        { recursive: true },
      );
    }
    buildSync({ entryPoints: [probe], bundle: true, platform: "node", format: "esm", outfile: bundle, logLevel: "error" });
  });
  afterAll(() => {
    if (madeDir) removeOwnedTemp(madeDir);
  });

  function underPermission(args: readonly string[]): string[] {
    const workspace = realpathSync(layout.workspace.root);
    const permArgs = [
      "--permission",
      `--allow-fs-read=${bundleDir}`,
      `--allow-fs-read=${workspace}`,
      ...(process.platform === "linux" ? ["--allow-fs-read=/proc/self/fd"] : ["--allow-addons"]),
      bundle,
      ...args,
    ];
    const result = spawnSync(process.execPath, permArgs, {
      cwd: bundleDir,
      encoding: "utf8",
      env: { PATH: process.env["PATH"] ?? "", HOME: path.dirname(workspace) },
      timeout: 60_000,
    });
    if (result.status !== 0) throw new Error(`probe exited ${String(result.status)}: ${result.stderr}`);
    return result.stdout.trim().split("\n");
  }

  it("controls: the instrument refuses a spawn and an outside read", () => {
    expect(underPermission(["--control-spawn", realpathSync(layout.workspace.root)])).toEqual([JSON.stringify({ control: "ERR_ACCESS_DENIED" })]);
    const outsideFile = path.join(realpathSync(layout.outside.root), "notes.txt");
    expect(readFileSync(outsideFile, "utf8")).toContain(OUTSIDE);
    expect(underPermission(["--control-outside", realpathSync(layout.workspace.root), outsideFile])).toEqual([JSON.stringify({ control: "ERR_ACCESS_DENIED" })]);
  });

  it("every 9a verb answers with no child process and no read outside the workspace root", () => {
    const calls = [["rev-parse", "HEAD"], ["log"], ["log", "--oneline", "--name-status"], ["show", "-s", "HEAD"], ["show", "HEAD:notes.txt"], ["branch", "-v"], ["merge-base", "HEAD", "HEAD"]];
    const lines = underPermission(["--run", realpathSync(layout.workspace.root), JSON.stringify(calls)]);
    expect(lines).toHaveLength(calls.length);
    for (const line of lines) {
      const parsed: unknown = JSON.parse(line);
      expect(parsed, line).toMatchObject({ exitCode: 0 });
    }
    expect(lines.join("\n")).toContain(INSIDE);
  });
});

describe("q0ygw.9b unsupported platforms / missing darwin addon: ws.gitRead refuses every verb up front, by name", () => {
  it("rev-parse HEAD, which needs no directory read, is refused on win32, freebsd, and darwin-without-addon before the repository is opened", () => {
    const layout = makeLayout();
    try {
      for (const badOpts of [
        { platform: "win32" as const },
        { platform: "freebsd" as const },
        { platform: "darwin" as const, darwinAddon: null },
      ]) {
        let caught: unknown;
        try {
          runConfinedGitRead(realpathSync(layout.workspace.root), ["rev-parse", "HEAD"], badOpts);
        } catch (error) {
          caught = error;
        }
        expect(caught instanceof GitReadError ? caught.code : String(caught)).toBe("git_repo_unsupported");
        expect(caught instanceof Error ? caught.message : "").toContain(`git reads are unavailable on ${badOpts.platform}:`);
      }
    } finally {
      layout.workspace.cleanup();
      layout.outside.cleanup();
    }
  });
});
