// workspaces-wm5tu: a seat in <repo>/.workspaces/<seat> reads its own repository and its .rig-worktrees trees through Code Mode, and
// nothing outside that repository. Real executor, real worker, real worktrees; the git CLI is the oracle for ws.gitRead.
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NodeCodeModeExecutor } from "../src/adapters/code-mode-executor.js";
import type { CodeModeExecResult } from "../src/domain/code-mode-exec/ports.js";
import { makeFixtureRepo, type FixtureRepo } from "./helpers/git-read-fixture.js";

const CAN_READ_GIT = process.platform === "linux" || process.platform === "darwin";
const OUTSIDE = "OUTSIDE-REPO-CONTENT-wm5tu";

let repo: FixtureRepo;
let sibling: FixtureRepo;
let root: string;
let seat: string;
let tree: string;
let outside: string;

beforeEach(() => {
  sibling = makeFixtureRepo();
  sibling.write("notes.txt", OUTSIDE + "\n");
  sibling.commit("outside", 1_700_000_000);
  outside = fs.realpathSync(sibling.root);
  repo = makeFixtureRepo();
  root = fs.realpathSync(repo.root);
  repo.write(".gitignore", "/.workspaces/\n/.rig-worktrees/\n");
  repo.write("lib/app.txt", "needle in main\n");
  repo.write("notes.txt", "main notes\n");
  repo.commit("one", 1_700_000_100);
  seat = path.join(root, ".workspaces", "build-impl2");
  fs.mkdirSync(seat, { recursive: true });
  fs.writeFileSync(path.join(seat, "seat.txt"), "seat\n");
  tree = path.join(root, ".rig-worktrees", "unit");
  repo.git(["-c", "core.hooksPath=/dev/null", "worktree", "add", "-q", "-b", "feature", tree]);
  fs.writeFileSync(path.join(tree, "tree.txt"), "needle in tree\n");
  repo.git(["-C", tree, "-c", "core.hooksPath=/dev/null", "add", "tree.txt"]);
  repo.git(["-C", tree, "-c", "core.hooksPath=/dev/null", "commit", "-q", "-m", "tree commit"]);
  fs.writeFileSync(path.join(tree, "notes.txt"), "edited in tree\n");
  fs.writeFileSync(path.join(root, "notes.txt"), "edited in main\n");
});

afterEach(() => {
  vi.unstubAllEnvs();
  repo.cleanup();
  sibling.cleanup();
});

function run(expression: string, workspaceRoot: string = seat): Promise<CodeModeExecResult> {
  return new NodeCodeModeExecutor().execute({ workspaceRoot, code: "return await " + expression + ";" });
}

const readText = (file: string, from?: string): Promise<CodeModeExecResult> => run("ws.readText(" + JSON.stringify(file) + ")", from);
const listFiles = (dir: string, from?: string): Promise<CodeModeExecResult> => run("ws.listFiles(" + JSON.stringify(dir) + ")", from);
const grep = (pattern: string, dir: string): Promise<CodeModeExecResult> => run("ws.grep(" + JSON.stringify(pattern) + ", " + JSON.stringify(dir) + ")");
const gitRead = (args: readonly string[], from?: string): Promise<CodeModeExecResult> => run("ws.gitRead(" + JSON.stringify(args) + ")", from);

function expectRefused(result: CodeModeExecResult, reason: string): void {
  expect(result.ok ? "read: " + JSON.stringify(result.value) : result.error).toContain(reason);
  expect(JSON.stringify(result)).not.toContain(OUTSIDE);
}

/** Replace a linked worktree's .git file. */
function pointTreeAt(pointer: string): void {
  fs.writeFileSync(path.join(tree, ".git"), pointer);
}

const adminDir = (): string => path.join(root, ".git", "worktrees", "unit");

describe("a .workspaces seat reads its enclosing repository", () => {
  it("readText reads the repository root and a .rig-worktrees tree, by absolute and by relative path", async () => {
    expect(await readText(path.join(root, "lib", "app.txt"))).toMatchObject({ ok: true, value: "needle in main\n" });
    expect(await readText("../../lib/app.txt")).toMatchObject({ ok: true, value: "needle in main\n" });
    expect(await readText(path.join(tree, "tree.txt"))).toMatchObject({ ok: true, value: "needle in tree\n" });
    expect(await readText("seat.txt")).toMatchObject({ ok: true, value: "seat\n" });
  });

  it("listFiles lists the repository without the copies under .rig-worktrees and .workspaces, and a tree when it is named", async () => {
    expect(await listFiles(root)).toMatchObject({ ok: true, value: ["../../.gitignore", "../../lib/app.txt", "../../notes.txt"] });
    expect(await listFiles(path.join(root, ".rig-worktrees"))).toMatchObject({
      ok: true,
      value: [".gitignore", "lib/app.txt", "notes.txt", "tree.txt"].map((file) => "../../.rig-worktrees/unit/" + file),
    });
    expect(await listFiles(".")).toMatchObject({ ok: true, value: ["seat.txt"] });
  });

  it("grep searches the repository and a tree, and its paths read back", async () => {
    expect(await grep("needle", root)).toMatchObject({ ok: true, value: [{ file: "../../lib/app.txt", line: 1, text: "needle in main" }] });
    expect(await grep("needle in tree", tree)).toMatchObject({ ok: true, value: [{ file: "../../.rig-worktrees/unit/tree.txt", line: 1, text: "needle in tree" }] });
    expect(await readText("../../.rig-worktrees/unit/tree.txt")).toMatchObject({ ok: true, value: "needle in tree\n" });
  });

  it("the shipped Pi extension reads the repository from a seat's cwd", async () => {
    const load = createRequire(import.meta.url);
    const extension = load("../assets/plugins/openrig-core/pi/code-mode-extension.cjs") as (pi: unknown) => void;
    type Execute = (id: string, params: unknown, signal: undefined, onUpdate: undefined, ctx: { cwd: string }) => Promise<{ isError: boolean; content: { text: string }[] }>;
    const tools: { execute: Execute }[] = [];
    extension({ registerTool: (tool: { execute: Execute }) => { tools.push(tool); } });
    const code = "return await ws.readText(" + JSON.stringify(path.join(root, "lib", "app.txt")) + ");";
    const answer = await tools[0]?.execute("1", { code }, undefined, undefined, { cwd: seat });
    expect(JSON.parse(answer?.content[0]?.text ?? "{}")).toMatchObject({ ok: true, value: "needle in main\n" });
  });
});

describe.runIf(CAN_READ_GIT)("ws.gitRead from a .workspaces seat", () => {
  const VERBS: readonly (readonly string[])[] = [
    ["rev-parse", "HEAD"],
    ["rev-parse", "--show-toplevel"],
    ["branch", "--show-current"],
    ["status", "--porcelain"],
    ["log", "--oneline"],
    ["show", "HEAD:notes.txt"],
    ["diff"],
    ["ls-files"],
  ];

  it.each(VERBS.map((argv) => [argv.join(" "), argv] as const))("%s answers as the CLI does at the repository root", async (_name, argv) => {
    const expected = repo.git(argv);
    expect(expected).not.toBe("");
    expect(await gitRead(argv)).toMatchObject({ ok: true, value: { exitCode: 0, stdout: expected } });
    expect(await gitRead(["-C", root, ...argv])).toMatchObject({ ok: true, value: { exitCode: 0, stdout: expected } });
  });

  it.each(VERBS.map((argv) => [argv.join(" "), argv] as const))("-C <tree> %s answers as the CLI does in the linked worktree", async (_name, argv) => {
    const expected = repo.git(["-C", tree, ...argv]);
    expect(expected).not.toBe("");
    expect(await gitRead(["-C", tree, ...argv])).toMatchObject({ ok: true, value: { exitCode: 0, stdout: expected } });
    expect(await gitRead(["-C", "../../.rig-worktrees/unit", ...argv])).toMatchObject({ ok: true, value: { exitCode: 0, stdout: expected } });
  });

  it("reads a linked worktree whose pointers are relative (worktree.useRelativePaths)", async () => {
    pointTreeAt("gitdir: ../../.git/worktrees/unit\n");
    fs.writeFileSync(path.join(adminDir(), "gitdir"), "../../../.rig-worktrees/unit/.git\n");
    expect(await gitRead(["-C", tree, "branch", "--show-current"])).toMatchObject({ ok: true, value: { stdout: "feature\n" } });
  });

  it("a seat that is its own repository keeps it", async () => {
    repo.git(["-c", "core.hooksPath=/dev/null", "init", "-q", "-b", "seat-branch", seat]);
    expect(await gitRead(["branch", "--show-current"])).toMatchObject({ ok: true, value: { stdout: "seat-branch\n" } });
    expect(await gitRead(["-C", ".", "branch", "--show-current"])).toMatchObject({ ok: true, value: { stdout: "seat-branch\n" } });
    expect(await gitRead(["-C", root, "branch", "--show-current"])).toMatchObject({ ok: true, value: { stdout: "main\n" } });
  });

  it("refuses a .git file that points outside the enclosing repository", async () => {
    const outsideAdmin = path.join(outside, ".git", "worktrees", "unit");
    fs.cpSync(adminDir(), outsideAdmin, { recursive: true });
    for (const pointer of [path.join(outside, ".git"), outsideAdmin, path.relative(tree, outsideAdmin)]) {
      pointTreeAt("gitdir: " + pointer + "\n");
      expectRefused(await gitRead(["-C", tree, "show", "HEAD:notes.txt"]), "git_repo_denied: the linked worktree's .git file");
    }
  });

  it("refuses a .git file that names anything but this tree's own registration", async () => {
    const second = path.join(root, ".rig-worktrees", "second");
    repo.git(["-c", "core.hooksPath=/dev/null", "worktree", "add", "-q", "--detach", second]);
    for (const pointer of ["gitdir: " + path.join(root, ".git"), "gitdir: " + path.join(root, ".git", "worktrees"), "gitdir: " + adminDir() + "/logs", "nonsense", ""]) {
      pointTreeAt(pointer + "\n");
      expectRefused(await gitRead(["-C", tree, "rev-parse", "HEAD"]), "git_repo_denied: the linked worktree's .git file");
    }
    pointTreeAt("gitdir: " + path.join(root, ".git", "worktrees", "second") + "\n");
    expectRefused(await gitRead(["-C", tree, "rev-parse", "HEAD"]), "git_repo_denied: the worktree registration");
  });

  it("refuses a .git file over the pointer size limit", async () => {
    pointTreeAt("gitdir: " + adminDir() + "\n".repeat(8_192));
    expectRefused(await gitRead(["-C", tree, "rev-parse", "HEAD"]), "git_repo_denied: the linked worktree's .git file is too large");
  });

  it("refuses a registration whose commondir leaves the repository", async () => {
    fs.writeFileSync(path.join(adminDir(), "commondir"), path.join(outside, ".git") + "\n");
    expectRefused(await gitRead(["-C", tree, "show", "HEAD:notes.txt"]), "git_repo_denied: the worktree registration");
  });

  it("refuses a registration, a .git file or a tree that is a symbolic link", async () => {
    const parked = path.join(root, ".git", "parked");
    fs.renameSync(adminDir(), parked);
    fs.symlinkSync(parked, adminDir());
    expectRefused(await gitRead(["-C", tree, "rev-parse", "HEAD"]), "git_repo_denied");
    fs.unlinkSync(adminDir());
    fs.renameSync(parked, adminDir());
    expect(await gitRead(["-C", tree, "branch", "--show-current"])).toMatchObject({ ok: true, value: { stdout: "feature\n" } });

    fs.renameSync(path.join(tree, ".git"), path.join(tree, "pointer"));
    fs.symlinkSync("pointer", path.join(tree, ".git"));
    expectRefused(await gitRead(["-C", tree, "rev-parse", "HEAD"]), "git_repo_denied");

    const alias = path.join(root, ".rig-worktrees", "alias");
    fs.symlinkSync(outside, alias);
    expectRefused(await gitRead(["-C", alias, "show", "HEAD:notes.txt"]), "git_repo_denied");
  });

  it("-C names only the repository root or a tree under .rig-worktrees", async () => {
    for (const dir of [outside, path.join(root, "lib"), path.dirname(root), "../../..", path.join(root, ".rig-worktrees"), path.join(root, ".rig-worktrees-evil")]) {
      expectRefused(await gitRead(["-C", dir, "show", "HEAD:notes.txt"]), "git_repo_denied");
    }
    expectRefused(await gitRead(["-C"]), "git_verb_refused");
    expectRefused(await gitRead(["-C", root, "-C", tree, "rev-parse", "HEAD"]), "git_verb_refused");
    expectRefused(await gitRead(["-C", path.join(root, ".git"), "rev-parse", "HEAD"]), "matches the secret-file denylist");
  });
});

describe("the enclosing repository is the only new root", () => {
  it("refuses a sibling project, a .. path and the parent directory", async () => {
    for (const file of [path.join(outside, "notes.txt"), path.relative(seat, path.join(outside, "notes.txt")), root + "-evil/notes.txt", path.join(root, "..", "home", "x")]) {
      expectRefused(await readText(file), "outside_workspace");
    }
    expectRefused(await listFiles(path.dirname(root)), "outside_workspace");
    expectRefused(await grep("OUTSIDE", outside), "outside_workspace");
  });

  it("refuses symbolic links that leave the repository, from its root and from a tree", async () => {
    for (const base of [root, tree]) {
      fs.symlinkSync(outside, path.join(base, "linked-dir"));
      fs.symlinkSync(path.join(outside, "notes.txt"), path.join(base, "linked-file"));
      expectRefused(await readText(path.join(base, "linked-dir", "notes.txt")), "symlink_denied");
      expectRefused(await readText(path.join(base, "linked-file")), "symlink_denied");
      expectRefused(await listFiles(path.join(base, "linked-dir")), "symlink_denied");
      expect(JSON.stringify(await listFiles(base))).not.toContain("linked-");
      expect(await grep(OUTSIDE, base)).toMatchObject({ ok: true, value: [] });
    }
  });

  it("refuses secret paths in the repository and in a tree", async () => {
    for (const base of [root, tree]) {
      fs.writeFileSync(path.join(base, ".env"), OUTSIDE);
      expectRefused(await readText(path.join(base, ".env")), "secret_path_denied");
      expectRefused(await readText(path.join(base, ".git", "config")), "secret_path_denied");
      expect(await grep(OUTSIDE, base)).toMatchObject({ ok: true, value: [] });
    }
  });

  it("a seat outside the layout keeps its own root only", async () => {
    const file = path.join(root, "lib", "app.txt");
    const deeper = path.join(seat, "deeper");
    const plain = path.join(root, "workspaces", "seat");
    for (const dir of [deeper, plain]) {
      fs.mkdirSync(dir, { recursive: true });
      expectRefused(await readText(file, dir), "outside_workspace");
      expect(await gitRead(["rev-parse", "HEAD"], dir)).toMatchObject({ ok: false });
      expect(await gitRead(["-C", root, "rev-parse", "HEAD"], dir)).toMatchObject({ ok: false });
    }
    expectRefused(await readText(file, tree), "outside_workspace");
  });

  it("a .git that is missing, a link, a file or no repository grants nothing", async () => {
    const dot = path.join(root, ".git");
    const parked = path.join(root, "parked");
    const file = path.join(root, "lib", "app.txt");
    fs.renameSync(dot, parked);
    expectRefused(await readText(file), "outside_workspace");
    fs.symlinkSync(parked, dot);
    expectRefused(await readText(file), "outside_workspace");
    fs.unlinkSync(dot);
    fs.writeFileSync(dot, "gitdir: " + parked + "\n");
    expectRefused(await readText(file), "outside_workspace");
    fs.unlinkSync(dot);
    fs.mkdirSync(dot);
    expectRefused(await readText(file), "outside_workspace");
    fs.rmdirSync(dot);
    fs.renameSync(parked, dot);
    expect(await readText(file)).toMatchObject({ ok: true });
  });

  it("a repository that is, or holds, the home directory grants nothing", async () => {
    const file = path.join(root, "lib", "app.txt");
    for (const home of [root, path.join(root, "lib")]) {
      vi.stubEnv("HOME", home);
      expectRefused(await readText(file), "outside_workspace");
    }
    vi.stubEnv("HOME", path.dirname(root));
    expect(await readText(file)).toMatchObject({ ok: true });
  });
});
