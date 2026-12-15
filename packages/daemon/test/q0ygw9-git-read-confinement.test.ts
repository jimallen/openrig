// workspaces-q0ygw.9a: the invariant "a git read runs no program and reads no byte outside the workspace root", pinned on every
// shape verify-sec measured against Phase 1's git-backed ws.gitRead (F1-F6, R6-R17, T1-T7), on the real adapter.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildSync } from "esbuild";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { runConfinedGitRead } from "../src/adapters/confined-repository-files.js";
import { makeOwnedTemp, removeOwnedTemp } from "../src/adapters/owned-temp.js";
import { GitReadError } from "../src/domain/code-mode-exec/git-read/git-objects.js";
import { makeFixtureRepo, type FixtureRepo } from "./helpers/git-read-fixture.js";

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

describe("q0ygw.9a confinement: static layouts (R6, R7, R8, R12, R13, R14, R15, F3)", () => {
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
      expectRefusedWithoutOutside(read(layout.workspace.root, ["show", `${layout.outsideCommit}:notes.txt`]), "git_object_missing");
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

  it("a ref is a name, not content: one whose name matches the secret denylist is listed like any other (C2 governs content)", () => {
    layout = makeLayout();
    layout.workspace.git(["branch", "deploy.pem"]);
    const result = read(layout.workspace.root, ["branch"]);
    expect(result.ok ? result.stdout : result.code).toBe(layout.workspace.git(["branch"]));
    expect(result.ok ? result.stdout : "").toContain("deploy.pem");
  });
});

describe("q0ygw.9a confinement: no repository-configured program runs (F1, F2, T6, T7)", () => {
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

describe("q0ygw.9a confinement: C2, the secret denylist over history", () => {
  let layout: Layout;
  beforeAll(() => {
    layout = makeLayout();
    layout.workspace.write(".env", "TOKEN=hunter2-q0ygw9\n");
    layout.workspace.write("config/secrets.yaml", "key: hunter2-q0ygw9\n");
    layout.workspace.commit("secrets", 1_700_000_300);
    layout.workspace.git(["tag", "-a", "blobtag", "-m", "tag of a blob", "HEAD:.env"]);
    layout.workspace.write("readme.txt", "plain\n");
    layout.workspace.commit("a plain change on top", 1_700_000_360);
  });
  afterAll(() => {
    layout.workspace.cleanup();
    layout.outside.cleanup();
  });

  it.each([
    [["show", "HEAD:.env"], "git_repo_denied"],
    [["show", "HEAD:config/secrets.yaml"], "git_repo_denied"],
    [["show", "HEAD:./.env"], "git_repo_denied"],
    [["show", "blobtag"], "git_verb_refused"],
    // F001: a diff renders blob content, so any content output over a commit that changes a secret path is refused too
    [["show", "HEAD~1"], "git_repo_denied"],
    [["show", "-p", "HEAD~1"], "git_repo_denied"],
    [["show", "--stat", "HEAD~1"], "git_repo_denied"],
    [["show", "--numstat", "HEAD~1"], "git_repo_denied"],
    [["log", "-p"], "git_repo_denied"],
    [["log", "--oneline", "-p"], "git_repo_denied"],
    [["log", "--stat"], "git_repo_denied"],
    [["log", "--numstat"], "git_repo_denied"],
  ] as const)("refuses %j", (argv, code) => {
    const result = read(layout.workspace.root, argv);
    expect(result.ok ? result.stdout : result.code).toBe(code);
    expect(JSON.stringify(result)).not.toContain("hunter2");
  });

  it("refuses a blob named by its bare id", () => {
    const id = layout.workspace.git(["rev-parse", "HEAD:.env"]).trim();
    const result = read(layout.workspace.root, ["show", id]);
    expect(result.ok ? result.stdout : result.code).toBe("git_verb_refused");
  });

  it("names are not content: --name-only and --name-status list a secret path's name", () => {
    const names = read(layout.workspace.root, ["show", "--name-only", "--oneline", "HEAD~1"]);
    expect(names.ok ? names.stdout : names.code).toMatch(/\n\.env\nconfig\/secrets\.yaml\n$/);
    const status = read(layout.workspace.root, ["log", "--name-status", "--oneline", "-n", "1", "HEAD~1"]);
    expect(status.ok ? status.stdout : status.code).toContain("A\t.env\n");
  });

  it("control: content output over a commit that changes no secret path reads", () => {
    for (const argv of [["show", "HEAD"], ["show", "--stat", "HEAD"], ["show", "--numstat", "HEAD"], ["log", "-p", "-n", "1"]]) {
      const result = read(layout.workspace.root, argv);
      expect(result.ok ? result.stdout : result.code, argv.join(" ")).toContain("readme.txt");
    }
  });

  it("control: a non-secret path at the same revision reads", () => {
    expect(read(layout.workspace.root, ["show", "HEAD:notes.txt"])).toEqual({ ok: true, stdout: `${INSIDE}\n`, exitCode: 0 });
  });
});

/** A toggler run as a separate process, as a seat would run one with its native tools, flipping a layout every ~1 ms. */
function startToggler(body: string): ChildProcess {
  return spawn(process.execPath, ["-e", body], { stdio: "ignore" });
}

describe("q0ygw.9a confinement: racing togglers (T1 alternates, T2 commondir, T3 objects swapped for a symlink)", () => {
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
    toggler.kill("SIGKILL");
    toggler = null;
    if (!existsSync(path.join(objects, "pack")) && existsSync(parked)) {
      unlinkSync(objects);
      renameSync(parked, objects);
    }
    expect(tally.leaks).toBe(0);
    expect(tally.foreign).toEqual([]);
  });
});

describe("q0ygw.9a confinement: under Node's permission model (no child process; fs-read only the code and the workspace)", () => {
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
    bundle = path.join(bundleDir, "probe.mjs");
    buildSync({ entryPoints: [probe], bundle: true, platform: "node", format: "esm", outfile: bundle, logLevel: "error" });
  });
  afterAll(() => {
    if (madeDir) removeOwnedTemp(madeDir);
  });

  function underPermission(args: readonly string[]): string[] {
    const workspace = realpathSync(layout.workspace.root);
    const result = spawnSync(process.execPath, ["--permission", `--allow-fs-read=${bundleDir}`, `--allow-fs-read=${workspace}`, "--allow-fs-read=/proc/self/fd", bundle, ...args], {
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
