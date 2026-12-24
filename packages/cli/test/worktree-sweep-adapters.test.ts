import { hermeticGitEnv } from "./helpers/hermetic-git-env.js";
// workspaces-o2ic.2: `rig worktree sweep` through its real facts adapters, with no injected probe, feeding the domain rule
// (domain/worktree/worktree-removal.ts). The other sweep tests (worktree-sweep.test.ts, unedited) pin the rest.
// - The Linux in-use adapter (/proc/<pid>/cwd, readlink only): a process this test spawned, standing in a merged worktree, keeps it; once
//   that process has exited, the same tree is removed. Linux only: on macOS the adapter is lsof, pinned with an injected runner there.
// - The ignored-path walk does not descend into a real dependency tree (isUnderDependencyTree, the rule's exemption): a nested `.git`
//   inside a node_modules beside a package.json keeps nothing; the same under a node_modules with no package.json beside it keeps the tree.
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { restoreGitFixtureEnv } from "./helpers/restore-git-fixture-env.js";
import { must } from "./helpers/must.js";
import { sweepWorktrees } from "../src/worktree-sweep.js";

vi.mock("@openrig/daemon/worktree-removal-facts", async (importOriginal) => {
  const { withoutHiddenProcesses } = await import("./helpers/without-hidden-processes.js");
  return withoutHiddenProcesses(await importOriginal<typeof import("@openrig/daemon/worktree-removal-facts")>());
});
vi.mock("../src/worktree-seat-inventory.js", () => ({ localWorktreeSeatInventory: { read: () => Promise.resolve({ ok: true, value: { sessions: [], nodeIds: [] } }) } }));

const LINUX = process.platform === "linux";
const ENV = {
  GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid",
};
const saved: Record<string, string | undefined> = {};
beforeAll(() => { for (const [k, v] of Object.entries(ENV)) { saved[k] = process.env[k]; process.env[k] = v; } });
afterAll(() => { restoreGitFixtureEnv(saved); });

const git = (cwd: string, ...args: string[]): string => execFileSync("git", args, { env: { ...hermeticGitEnv(), ...ENV }, cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const roots: string[] = [];
/** A repo with an origin whose HEAD is main, `package.json` committed and pushed, `node_modules/` ignored, and one merged linked worktree per name. */
function fixture(...names: string[]): { repo: string; trees: string[] } {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "o2ic2-adapters-")));
  roots.push(root);
  const origin = path.join(root, "origin.git");
  const repo = path.join(root, "repo");
  git(root, "init", "--bare", "-b", "main", origin);
  git(root, "init", "-b", "main", repo);
  fs.writeFileSync(path.join(repo, "README.md"), "seed\n");
  fs.writeFileSync(path.join(repo, "package.json"), "{}\n");
  fs.mkdirSync(path.join(repo, "config"));
  fs.writeFileSync(path.join(repo, "config", "settings.txt"), "x\n");
  git(repo, "add", ".");
  git(repo, "commit", "-m", "seed");
  git(repo, "remote", "add", "origin", origin);
  git(repo, "push", "-u", "origin", "main");
  git(repo, "remote", "set-head", "origin", "main");
  fs.mkdirSync(path.join(repo, ".git", "info"), { recursive: true });
  fs.appendFileSync(path.join(repo, ".git", "info", "exclude"), "node_modules/\n");
  const trees = names.map((n) => {
    const t = path.join(root, n);
    git(repo, "worktree", "add", "-b", n, t);
    fs.writeFileSync(path.join(git(t, "rev-parse", "--path-format=absolute", "--git-dir"), "openrig-owner"), "session=fixture@rig\n");
    return t;
  });
  return { repo, trees };
}
afterEach(() => { for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true }); });

describe.skipIf(!LINUX)("z3 worktree sweep: the real /proc in-use adapter (Linux only; NOT RUN elsewhere)", () => {
  it("keeps a merged worktree while a process stands in it, and removes it once that process has exited", async () => {
    const { repo, trees } = fixture("unit-a");
    const tree = must(trees[0], "unit-a worktree");
    fs.mkdirSync(path.join(tree, "src"));

    const sweep = async () => {
      const rep = must((await sweepWorktrees({ repos: [repo], olderThanMs: 0, apply: true, now: () => Date.now() + 10 * 86_400_000 })).repos[0], "repo report");
      return must(rep.worktrees[0], "worktree report");
    };

    const child = spawn("sleep", ["60"], { cwd: path.join(tree, "src"), stdio: "ignore" });
    const exited: Promise<void> = new Promise((resolve) => child.once("exit", () => { resolve(); }));
    try {
      await new Promise<void>((resolve, reject) => { child.once("spawn", () => { resolve(); }); child.once("error", reject); });
      const held = await sweep();
      expect(held.outcome).toBe("kept");
      expect(held.reasons).toEqual([{ code: "in-use", detail: "a running process has its working directory inside this worktree" }]);
      expect(fs.existsSync(tree)).toBe(true);
    } finally {
      if (child.pid !== undefined) { // it spawned: stop this test's own child, by its handle, and wait for it to go
        child.kill("SIGTERM");
        await exited;
      }
    }

    const freed = await sweep();
    expect(freed.outcome).toBe("removed");
    expect(fs.existsSync(tree)).toBe(false);
  });
});

describe("z3 worktree sweep: the ignored-path walk and the dependency-tree exemption (real adapters)", () => {
  it("a nested .git inside node_modules beside a package.json keeps nothing; under config/node_modules (no package.json) it keeps the tree", async () => {
    const { repo, trees } = fixture("unit-real", "unit-plain");
    const real = must(trees[0], "unit-real worktree");
    const plain = must(trees[1], "unit-plain worktree");
    fs.mkdirSync(path.join(real, "node_modules", "pkg", ".git"), { recursive: true });
    fs.writeFileSync(path.join(real, "node_modules", "pkg", ".git", "HEAD"), "ref: refs/heads/main\n");
    fs.mkdirSync(path.join(plain, "config", "node_modules", "pkg", ".git"), { recursive: true });
    fs.writeFileSync(path.join(plain, "config", "node_modules", "pkg", ".git", "HEAD"), "ref: refs/heads/main\n");
    const rep = must((await sweepWorktrees({ repos: [repo], olderThanMs: 0, apply: false, cwdProbe: () => Promise.resolve({ cwds: [], unreadable: 0 }), now: () => Date.now() + 10 * 86_400_000 })).repos[0], "repo report");
    const of = (t: string) => must(rep.worktrees.find((w) => w.path === t), `worktree ${t}`);
    expect(of(real).outcome).toBe("would-remove");
    expect(of(real).reasons).toEqual([]);
    expect(of(plain).outcome).toBe("kept");
    expect(of(plain).reasons).toEqual([{ code: "nested-repo-in-ignored-path", detail: "config/node_modules/pkg/.git; its files are invisible to git here" }]);
  });

  // The walk's own exemption: a node_modules found INSIDE an ignored directory (git lists only the outer directory, so the directory loop's
  // skip never sees it). build/ holds a package.json, so build/node_modules is a dependency tree; out/ holds none, so its .git is a repo.
  it("inside an ignored directory, a node_modules beside its package.json is not walked; one without a package.json is", async () => {
    const { repo, trees } = fixture("unit-walk");
    const tree = must(trees[0], "unit-walk worktree");
    fs.appendFileSync(path.join(repo, ".git", "info", "exclude"), "build/\nout/\n");
    for (const dir of ["build", "out"]) {
      fs.mkdirSync(path.join(tree, dir, "node_modules", "pkg", ".git"), { recursive: true });
      fs.writeFileSync(path.join(tree, dir, "node_modules", "pkg", ".git", "HEAD"), "ref: refs/heads/main\n");
    }
    fs.writeFileSync(path.join(tree, "build", "package.json"), "{}\n");
    const rep = must((await sweepWorktrees({ repos: [repo], olderThanMs: 0, apply: false, cwdProbe: () => Promise.resolve({ cwds: [], unreadable: 0 }), now: () => Date.now() + 10 * 86_400_000 })).repos[0], "repo report");
    const v = must(rep.worktrees.find((w) => w.path === tree), "unit-walk report");
    expect(v.outcome).toBe("kept");
    expect(v.reasons).toEqual([{ code: "nested-repo-in-ignored-path", detail: "out/node_modules/pkg/.git; its files are invisible to git here" }]);
  });
});

// o2ic.2 review N1 (verify-screen): a package.json stat that fails with anything but ENOENT is not "no package.json": the scan stops and
// the tree is kept as ignored-files-unreadable, and the secret whose exemption it could not decide is not listed (the stat runs before the
// push, as z3 did). sub/package.json is a symlink to itself, so its stat fails with ELOOP.
describe("o2ic.2 worktree sweep: a non-ENOENT package.json stat keeps the tree (real adapters)", () => {
  it("keeps it as ignored-files-unreadable, lists no secret, and --apply removes nothing", async () => {
    const { repo, trees } = fixture("unit-eloop");
    const tree = must(trees[0], "unit-eloop worktree");
    fs.appendFileSync(path.join(repo, ".git", "info", "exclude"), "sub/\n");
    fs.mkdirSync(path.join(tree, "sub", "node_modules", "p"), { recursive: true });
    fs.writeFileSync(path.join(tree, "sub", "node_modules", "p", "k.pem"), "x\n");
    fs.symlinkSync("package.json", path.join(tree, "sub", "package.json"));
    expect(() => fs.statSync(path.join(tree, "sub", "package.json"))).toThrow(expect.objectContaining({ code: "ELOOP" }) as Error);
    const rep = must((await sweepWorktrees({ repos: [repo], olderThanMs: 0, apply: true, cwdProbe: () => Promise.resolve({ cwds: [], unreadable: 0 }), now: () => Date.now() + 10 * 86_400_000 })).repos[0], "repo report");
    const v = must(rep.worktrees.find((w) => w.path === tree), "unit-eloop report");
    expect(v.outcome).toBe("kept");
    expect(v.reasons).toEqual([{ code: "ignored-files-unreadable", detail: expect.stringContaining("ELOOP") as string }]);
    expect(fs.existsSync(path.join(tree, "sub", "node_modules", "p", "k.pem"))).toBe(true);
  });
});

describe("z3 worktree sweep: an ignored-path scan that fails partway still names what it found (base behaviour)", () => {
  it("prints ignored-files-unreadable AND the secret-looking file and nested repo it had already found", async () => {
    const { repo, trees } = fixture("unit-a");
    const tree = must(trees[0], "unit-a worktree");
    fs.appendFileSync(path.join(repo, ".git", "info", "exclude"), ".env\na/\nbuild/\n");
    fs.writeFileSync(path.join(tree, ".env"), "x\n");
    fs.mkdirSync(path.join(tree, "a", ".git"), { recursive: true }); // walked first: git lists ignored dirs sorted
    fs.writeFileSync(path.join(tree, "a", ".git", "HEAD"), "ref: refs/heads/main\n");
    fs.mkdirSync(path.join(tree, "build"));
    for (let i = 0; i < 5; i++) fs.writeFileSync(path.join(tree, "build", `o${String(i)}.js`), "x\n");
    const rep = must((await sweepWorktrees({ repos: [repo], olderThanMs: 0, apply: false, walkEntryCap: 3, cwdProbe: () => Promise.resolve({ cwds: [], unreadable: 0 }), now: () => Date.now() + 10 * 86_400_000 })).repos[0], "repo report");
    const v = must(rep.worktrees.find((w) => w.path === tree), "unit-a report");
    expect(v.outcome).toBe("kept");
    expect(v.reasons).toEqual([
      { code: "ignored-files-unreadable", detail: "more than 3 entries under ignored paths" },
      { code: "secret-looking-ignored-file", detail: ".env" },
      { code: "nested-repo-in-ignored-path", detail: "a/.git; its files are invisible to git here" },
    ]);
  });
});
