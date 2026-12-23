// workspaces-q0ygw.9b: the work-tree verbs (status, diff, ls-files -m/-o) against real git as the oracle, through the real
// confined work-tree adapter, plus every 9b refusal pinned by name (D2, D3, D5 and the kept-set limits). Renames are compared
// against git's --no-renames and status.renames=false (D4). The differential runs git with an empty HOME (D1).
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { chmodSync, mkdirSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import fs from "node:fs";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ConfinedWorkTreeFiles } from "../src/adapters/confined-work-tree-files.js";
import { GitReadError } from "../src/domain/code-mode-exec/git-read/git-objects.js";
import { Repository } from "../src/domain/code-mode-exec/git-read/repository.js";
import { runGitRead, type GitReadResult } from "../src/domain/code-mode-exec/git-read/verbs.js";
import type { WorkTreeFiles } from "../src/domain/code-mode-exec/git-read/work-tree-files.js";
import { dirRepositoryFiles, fixtureEnv, makeFixtureRepo, testBudget, type FixtureRepo } from "./helpers/git-read-fixture.js";
import { nodeZlibInflater } from "../src/adapters/node-zlib-inflater.js";

// ws.gitRead runs on Linux (/proc/self/fd) and macOS (verified darwin held-directory native module, workspaces-xhgb1).
const ON_LINUX = process.platform === "linux";
const CAN_READ_GIT = process.platform === "linux" || process.platform === "darwin";

const KEPT: readonly (readonly string[])[] = [
  ["status", "--porcelain"],
  ["status", "--porcelain", "-b"],
  ["status", "--porcelain=v1", "-unormal"],
  ["status", "--porcelain", "-uno"],
  ["status", "-s"],
  ["status", "-s", "-b"],
  ["diff"],
  ["diff", "--stat"],
  ["diff", "--numstat"],
  ["diff", "--name-only"],
  ["diff", "--name-status"],
  ["diff", "-U1"],
  ["diff", "--unified=0"],
  ["diff", "--cached"],
  ["diff", "--cached", "--name-status"],
  ["diff", "--cached", "HEAD~1"],
  ["diff", "HEAD"],
  ["diff", "HEAD", "--stat"],
  ["diff", "HEAD~1"],
  ["diff", "HEAD~1", "HEAD"],
  ["diff", "HEAD~1..HEAD", "--name-status"],
  ["ls-files", "-m"],
  ["ls-files", "-o", "--exclude-standard"],
  ["ls-files", "-c"],
];

/** git as the oracle: no optional index writes, no renames (D4), an empty HOME and no global config (D1). */
function oracle(repo: FixtureRepo, argv: readonly string[]): GitReadResult {
  const verb = argv[0] ?? "";
  const rest = argv.slice(1);
  const args = verb === "diff" ? ["diff", "--no-renames", ...rest] : verb === "status" ? ["-c", "status.renames=false", "status", ...rest] : [...argv];
  const home = path.join(path.dirname(repo.root), "home");
  const stdout = execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
    cwd: repo.root,
    env: { ...fixtureEnv(home), GIT_OPTIONAL_LOCKS: "0" },
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  return { stdout, exitCode: 0 };
}

function workTreeOf(repo: FixtureRepo, opened: string[] = []): WorkTreeFiles {
  const inner = new ConfinedWorkTreeFiles(realpathSync(repo.root));
  return {
    stat: (rel) => {
      opened.push(`stat ${rel}`);
      return inner.stat(rel);
    },
    readFile: (rel, max) => {
      opened.push(`read ${rel}`);
      return inner.readFile(rel, max);
    },
    readFileInPieces: (rel, sink) => {
      opened.push(`read ${rel}`);
      return inner.readFileInPieces(rel, sink);
    },
    readLink: (rel) => {
      opened.push(`link ${rel}`);
      return inner.readLink(rel);
    },
    listDir: (rel, max) => {
      opened.push(`list ${rel}`);
      return inner.listDir(rel, max);
    },
  };
}

function reader(repo: FixtureRepo, opened: string[] = []): (argv: readonly string[]) => GitReadResult {
  return (argv) => {
    const repository = Repository.open(dirRepositoryFiles(repo.gitDir), testBudget(), nodeZlibInflater);
    return runGitRead({ repo: repository, workTree: repo.root, workTreeFiles: workTreeOf(repo, opened) }, argv);
  };
}

function refusal(run: (argv: readonly string[]) => GitReadResult, argv: readonly string[]): { code: string; message: string } {
  try {
    run(argv);
  } catch (error) {
    if (error instanceof GitReadError) return { code: error.code, message: error.message };
    throw error;
  }
  return { code: "none", message: "no refusal" };
}

function lineDiff(expected: string, actual: string): string {
  const a = expected.split("\n");
  const b = actual.split("\n");
  const out: string[] = [];
  for (let i = 0; i < Math.max(a.length, b.length) && out.length < 12; i++) {
    if (a[i] !== b[i]) out.push(`  line ${String(i + 1)}\n    git:    ${JSON.stringify(a[i])}\n    reader: ${JSON.stringify(b[i])}`);
  }
  return out.join("\n");
}

function expectMatchesGit(repo: FixtureRepo, forms: readonly (readonly string[])[]): void {
  const run = reader(repo);
  const mismatches: string[] = [];
  for (const argv of forms) {
    const expected = oracle(repo, argv);
    let actual: GitReadResult;
    try {
      actual = run(argv);
    } catch (error) {
      actual = { stdout: `THREW ${error instanceof Error ? error.message : String(error)}`, exitCode: -2 };
    }
    if (actual.stdout !== expected.stdout || actual.exitCode !== expected.exitCode) {
      mismatches.push(`git ${argv.join(" ")}\n${lineDiff(expected.stdout, actual.stdout)}`);
    }
  }
  expect(mismatches.join("\n=====\n")).toBe("");
}

/** A committed history, then a dirty work tree with every change shape 9b reads. No secret path: the C2 pins are separate. */
function buildDirtyTree(repo: FixtureRepo): void {
  repo.write("a.txt", "alpha\nbeta\ngamma\n");
  repo.write("dir/b.txt", "bee\n");
  repo.write("dir/sub/c.txt", "one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\n");
  repo.write("exec.sh", "#!/bin/sh\necho hi\n");
  chmodSync(path.join(repo.root, "exec.sh"), 0o755);
  repo.write("bin.dat", Buffer.from([0, 1, 2, 3, 0, 255]));
  repo.write("sp ace.txt", "space\n");
  repo.write("café.txt", "accent\n");
  repo.write("to-link.txt", "becomes a link\n");
  repo.write("to-dir", "becomes a directory\n");
  repo.write("same.txt", "unchanged content\n");
  repo.write(".gitignore", "*.log\nbuild/\n!keep.log\n");
  repo.write("dir/.gitignore", "local.tmp\n");
  symlinkSync("a.txt", path.join(repo.root, "link"));
  repo.commit("first", 1_700_000_000);
  repo.write("a.txt", "alpha\nbeta\ngamma\ndelta\n");
  repo.commit("second", 1_700_000_100);

  // staged changes
  repo.write("dir/sub/c.txt", "one\ntwo\nTHREE\nfour\nfive\nsix\nseven\neight\n");
  repo.write("staged.txt", "staged new file\n");
  repo.git(["add", "dir/sub/c.txt", "staged.txt"]);
  repo.write("ita.txt", "intent to add\n");
  repo.git(["add", "-N", "ita.txt"]);
  // unstaged changes on top
  repo.write("dir/sub/c.txt", "one\ntwo\nTHREE\nfour\nfive\nsix\nSEVEN\neight\n");
  repo.write("a.txt", "alpha\nBETA\ngamma\ndelta\n");
  rmSync(path.join(repo.root, "dir/b.txt"));
  chmodSync(path.join(repo.root, "exec.sh"), 0o644);
  unlinkSync(path.join(repo.root, "link"));
  symlinkSync("dir/b.txt", path.join(repo.root, "link"));
  repo.write("bin.dat", Buffer.from([0, 9, 9, 9, 0, 255, 7]));
  unlinkSync(path.join(repo.root, "to-link.txt"));
  symlinkSync("a.txt", path.join(repo.root, "to-link.txt"));
  unlinkSync(path.join(repo.root, "to-dir"));
  repo.write("to-dir/inside.txt", "inside\n");
  utimesSync(path.join(repo.root, "same.txt"), new Date(1_600_000_000_000), new Date(1_600_000_000_000));
  // untracked, ignored and nested
  repo.write("u.txt", "untracked\n");
  repo.write("newdir/x.txt", "x\n");
  repo.write("newdir/y.log", "ignored\n");
  repo.write("onlyignored/z.log", "ignored\n");
  repo.write("build/out.o", "ignored dir\n");
  repo.write("keep.log", "negated\n");
  repo.write("dir/local.tmp", "ignored by dir/.gitignore\n");
  repo.write("sp dir/f.txt", "space dir\n");
  mkdirSync(path.join(repo.root, "emptydir"));
  mkdirSync(path.join(repo.root, "nested"));
  execFileSync("git", ["-c", "core.hooksPath=/dev/null", "init", "-q"], { cwd: path.join(repo.root, "nested"), env: fixtureEnv(path.join(path.dirname(repo.root), "home")) });
  repo.write("nested/n.txt", "nested\n");
}

describe.runIf(CAN_READ_GIT)("q0ygw.9b work-tree verbs match git", () => {
  for (const format of ["sha1", "sha256"] as const) {
    for (const indexVersion of ["2", "4"] as const) {
      it(`gives git's output for every kept form (${format}, index v${indexVersion})`, () => {
        const repo = makeFixtureRepo({ format });
        try {
          buildDirtyTree(repo);
          repo.git(["update-index", "--index-version", indexVersion]);
          expectMatchesGit(repo, KEPT);
        } finally {
          repo.cleanup();
        }
      });
    }
  }

  it("status -b names the upstream, ahead and behind, and a gone upstream", () => {
    const repo = makeFixtureRepo();
    try {
      repo.write("a.txt", "1\n");
      const first = repo.commit("one", 1_700_000_000);
      repo.write("a.txt", "2\n");
      repo.commit("two", 1_700_000_100);
      repo.git(["update-ref", "refs/remotes/origin/main", first]);
      repo.git(["config", "remote.origin.url", "/nonexistent"]);
      repo.git(["config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"]);
      repo.git(["config", "branch.main.remote", "origin"]);
      repo.git(["config", "branch.main.merge", "refs/heads/main"]);
      expectMatchesGit(repo, [["status", "--porcelain", "-b"], ["status", "-s", "-b"]]);
      repo.git(["update-ref", "-d", "refs/remotes/origin/main"]);
      expectMatchesGit(repo, [["status", "--porcelain", "-b"]]);
      repo.git(["checkout", "-q", "--detach"]);
      expectMatchesGit(repo, [["status", "--porcelain", "-b"]]);
    } finally {
      repo.cleanup();
    }
  });

  it("status -b on an unborn branch, and status.showUntrackedFiles / status.branch from config", () => {
    const repo = makeFixtureRepo();
    try {
      repo.write("u.txt", "u\n");
      expectMatchesGit(repo, [["status", "--porcelain", "-b"], ["status", "-s"]]);
      repo.git(["config", "status.showUntrackedFiles", "no"]);
      repo.git(["config", "status.branch", "true"]);
      expectMatchesGit(repo, [["status", "--porcelain"], ["status", "-s"], ["status", "-s", "-unormal"]]);
    } finally {
      repo.cleanup();
    }
  });

  it("D5: core.ignoreCase folds index lookup and ignore rules as git does", () => {
    const repo = makeFixtureRepo();
    try {
      repo.write("Docs/Readme.md", "r\n");
      repo.write(".gitignore", "*.LOG\n");
      repo.commit("one", 1_700_000_000);
      repo.git(["config", "core.ignorecase", "true"]);
      repo.write("q.log", "ignored by case-folded rule\n");
      repo.write("docs/new.md", "untracked under a case-folded tracked directory\n");
      repo.write("other.txt", "untracked\n");
      expectMatchesGit(repo, [["status", "--porcelain"], ["ls-files", "-o", "--exclude-standard"]]);
    } finally {
      repo.cleanup();
    }
  });

  it("an unmerged index: status codes match git; every index-side diff and ls-files -m refuse by name", () => {
    const repo = makeFixtureRepo();
    try {
      repo.write("c.txt", "base\n");
      repo.commit("base", 1_700_000_000);
      repo.git(["checkout", "-q", "-b", "side"]);
      repo.write("c.txt", "side\n");
      repo.commit("side", 1_700_000_100);
      repo.git(["checkout", "-q", "main"]);
      repo.write("c.txt", "main\n");
      repo.commit("main", 1_700_000_200);
      try {
        repo.git(["merge", "-q", "side"]);
      } catch {
        // the conflict is the point
      }
      expectMatchesGit(repo, [["status", "--porcelain"], ["status", "-s"], ["diff", "HEAD~1", "HEAD", "--name-status"]]);
      for (const argv of [["diff"], ["diff", "--cached"], ["diff", "HEAD"]]) expect(refusal(reader(repo), argv).code, argv.join(" ")).toBe("git_verb_refused");
      expect(refusal(reader(repo), ["ls-files", "-m"]).code).toBe("git_verb_refused");
    } finally {
      repo.cleanup();
    }
  });
});

describe.runIf(CAN_READ_GIT)("q0ygw.9b refusals, each by name", () => {
  let repo: FixtureRepo;
  beforeAll(() => {
    repo = makeFixtureRepo();
    repo.write("a.txt", "a\n");
    repo.write("dir/b.txt", "b\n");
    repo.commit("one", 1_700_000_000);
  });
  afterAll(() => { repo.cleanup(); });

  function withChange<T>(apply: () => void, undo: () => void, check: () => T): T {
    apply();
    try {
      return check();
    } finally {
      undo();
    }
  }

  it.each([
    ["core.autocrlf", "autocrlf", "true"],
    ["core.eol", "eol", "crlf"],
  ])("D2: %s in .git/config refuses every work-tree verb", (_name, key, value) => {
    withChange(
      () => repo.git(["config", `core.${key}`, value]),
      () => repo.git(["config", "--unset", `core.${key}`]),
      () => {
        for (const argv of [["status", "--porcelain"], ["diff"], ["ls-files", "-m"], ["ls-files", "-o", "--exclude-standard"]]) {
          const result = refusal(reader(repo), argv);
          expect(result.code, argv.join(" ")).toBe("git_repo_unsupported");
          expect(result.message).toContain("D2");
        }
        expect(reader(repo)(["log", "--oneline"]).stdout).toContain("one");
      },
    );
  });

  it.each([
    [".gitattributes", "*.txt text\n", "text"],
    ["dir/.gitattributes", "*.txt eol=crlf\n", "eol"],
    [".gitattributes", "* filter=lfs\n", "filter"],
    [".gitattributes", "*.c ident\n", "ident"],
    [".gitattributes", "*.txt working-tree-encoding=UTF-16\n", "working-tree-encoding"],
    [".gitattributes", "[attr]mine text\n", "text"],
  ])("D2: %s setting %j refuses the work-tree verbs", (file, text, attribute) => {
    withChange(
      () => { repo.write(file, text); },
      () => { rmSync(path.join(repo.root, file)); },
      () => {
        const result = refusal(reader(repo), ["status", "--porcelain"]);
        expect(result.code).toBe("git_repo_unsupported");
        expect(result.message).toContain(`sets ${attribute}`);
      },
    );
  });

  it("D2: unset or unspecified attributes (-text, !eol, binary) do not refuse", () => {
    withChange(
      () => { repo.write(".gitattributes", "*.png binary\n*.txt -text !eol -crlf\n"); },
      () => { rmSync(path.join(repo.root, ".gitattributes")); },
      () => { expectMatchesGit(repo, [["status", "--porcelain"]]); },
    );
  });

  it("D2: .git/info/attributes and a .gitattributes in the index refuse too", () => {
    withChange(
      () => { repo.write(".git/info/attributes", "* text=auto\n"); },
      () => { rmSync(path.join(repo.gitDir, "info/attributes")); },
      () => { expect(refusal(reader(repo), ["diff"]).message).toContain(".git/info/attributes sets text"); },
    );
    withChange(
      () => {
        repo.write(".gitattributes", "* eol=lf\n");
        repo.git(["add", ".gitattributes"]);
        rmSync(path.join(repo.root, ".gitattributes"));
      },
      () => repo.git(["rm", "-q", "--cached", ".gitattributes"]),
      () => { expect(refusal(reader(repo), ["diff"]).message).toContain(".gitattributes (index) sets eol"); },
    );
  });

  it("D2: a symlinked .gitattributes is refused, not followed", () => {
    withChange(
      () => { symlinkSync("/etc/hostname", path.join(repo.root, ".gitattributes")); },
      () => { unlinkSync(path.join(repo.root, ".gitattributes")); },
      () => {
        const result = refusal(reader(repo), ["status", "--porcelain"]);
        expect(result.code).toBe("git_repo_unsupported");
        expect(result.message).toContain("symbolic link");
      },
    );
  });

  it("D3: a gitlink in the index refuses the work-tree verbs", () => {
    const sub = makeFixtureRepo();
    try {
      sub.write("s.txt", "s\n");
      const id = sub.commit("sub", 1_700_000_000);
      withChange(
        () => repo.git(["update-index", "--add", "--cacheinfo", `160000,${id},vendored`]),
        () => repo.git(["rm", "-q", "--cached", "vendored"]),
        () => {
          const result = refusal(reader(repo), ["status", "--porcelain"]);
          expect(result.code).toBe("git_repo_unsupported");
          expect(result.message).toContain("D3");
        },
      );
    } finally {
      sub.cleanup();
    }
  });

  it("D5: core.symlinks=false is refused", () => {
    withChange(
      () => repo.git(["config", "core.symlinks", "false"]),
      () => repo.git(["config", "--unset", "core.symlinks"]),
      () => {
        const result = refusal(reader(repo), ["status", "--porcelain"]);
        expect(result.code).toBe("git_repo_unsupported");
        expect(result.message).toContain("core.symlinks");
      },
    );
  });

  it("D5: core.precomposeUnicode refuses only when a work-tree name is not NFC", () => {
    withChange(
      () => repo.git(["config", "core.precomposeunicode", "true"]),
      () => repo.git(["config", "--unset", "core.precomposeunicode"]),
      () => {
        expect(reader(repo)(["status", "--porcelain"]).exitCode).toBe(0);
        const nfd = "café.txt";
        withChange(
          () => { repo.write(nfd, "decomposed\n"); },
          () => { rmSync(path.join(repo.root, nfd)); },
          () => { expect(refusal(reader(repo), ["status", "--porcelain"]).message).toContain("D5"); },
        );
      },
    );
  });

  it("D5: -s with color always is refused; --porcelain is not coloured by git and is read", () => {
    withChange(
      () => repo.git(["config", "color.status", "always"]),
      () => repo.git(["config", "--unset", "color.status"]),
      () => {
        expect(refusal(reader(repo), ["status", "-s"]).code).toBe("git_verb_refused");
        expectMatchesGit(repo, [["status", "--porcelain"]]);
      },
    );
  });

  it.each([
    [["status"], "long format"],
    [["status", "--porcelain=v2"], "v2"],
    [["status", "--porcelain", "-uall"], "-uall"],
    [["status", "--porcelain", "-u"], "-u alone is all"],
    [["status", "--porcelain", "--ignored"], "--ignored"],
    [["status", "--porcelain", "a.txt"], "pathspec"],
    [["ls-files", "-o"], "-o without --exclude-standard"],
    [["ls-files", "-m", "-o", "--exclude-standard"], "two lists"],
    [["diff", "-w"], "-w"],
    [["diff", "--find-renames"], "rename detection (D4)"],
    [["diff", "HEAD...HEAD"], "symmetric range"],
    [["diff", "--cached", "HEAD", "HEAD"], "--cached with two revisions"],
  ])("refuses %j (%s) with git_verb_refused", (argv) => {
    expect(refusal(reader(repo), argv).code).toBe("git_verb_refused");
  });

  it("refuses the work-tree verbs when there is no work tree", () => {
    const repository = Repository.open(dirRepositoryFiles(repo.gitDir), testBudget(), nodeZlibInflater);
    for (const argv of [["status", "--porcelain"], ["diff"], ["ls-files", "-m"]]) {
      expect(() => runGitRead({ repo: repository, workTree: repo.root, workTreeFiles: null }, argv)).toThrow(/no work tree/);
    }
  });
});

describe.runIf(CAN_READ_GIT)("q0ygw.9b confinement and secrets", () => {
  it("never follows a symlink out of the root: a linked directory is one untracked entry, a tracked link diffs as its target text", () => {
    const outside = mkdtempSync(path.join(tmpdir(), "q0ygw9b-outside-"));
    const repo = makeFixtureRepo();
    try {
      execFileSync("sh", ["-c", 'printf "outside secret\\n" > "$1/leak.txt"', "sh", outside]);
      repo.write("a.txt", "a\n");
      symlinkSync(outside, path.join(repo.root, "tracked-link"));
      repo.commit("one", 1_700_000_000);
      unlinkSync(path.join(repo.root, "tracked-link"));
      symlinkSync(path.join(outside, "leak.txt"), path.join(repo.root, "tracked-link"));
      symlinkSync(outside, path.join(repo.root, "outdir"));
      const opened: string[] = [];
      const run = reader(repo, opened);
      expectMatchesGit(repo, [["status", "--porcelain"], ["diff"], ["ls-files", "-o", "--exclude-standard"], ["ls-files", "-m"]]);
      const everything = ["status --porcelain", "diff", "diff HEAD", "ls-files -o --exclude-standard"].map((form) => run(form.split(" ")).stdout).join("");
      expect(everything).not.toContain("outside secret");
      expect(opened.filter((op) => op.includes("outdir/"))).toEqual([]);
    } finally {
      repo.cleanup();
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("an untracked FIFO is skipped as git skips it; a FIFO in place of a tracked file is refused, never opened", () => {
    const repo = makeFixtureRepo();
    try {
      repo.write("a.txt", "a\n");
      repo.write("b.txt", "b\n");
      repo.commit("one", 1_700_000_000);
      execFileSync("mkfifo", [path.join(repo.root, "pipe")]);
      expectMatchesGit(repo, [["status", "--porcelain"], ["ls-files", "-o", "--exclude-standard"]]);
      unlinkSync(path.join(repo.root, "b.txt"));
      execFileSync("mkfifo", [path.join(repo.root, "b.txt")]);
      const opened: string[] = [];
      const result = refusal(reader(repo, opened), ["status", "--porcelain"]);
      expect(result.code).toBe("git_repo_unsupported");
      expect(opened).not.toContain("read b.txt");
    } finally {
      repo.cleanup();
    }
  });

  it("a tracked path with a component that starts or ends in white space is refused, never stat'ed as the trimmed path", () => {
    for (const dirName of ["dir ", " dir", "dir\u00a0", "dir\u3000"]) {
      const repo = makeFixtureRepo();
      try {
        repo.write(`${dirName}/x.txt`, "spaced\n");
        repo.write("dir/x.txt", "plain\n");
        repo.commit("one", 1_700_000_000);
        repo.write("dir/x.txt", "plain, changed\n");
        expect(oracle(repo, ["diff", "--name-only"]).stdout, "git's answer").toBe("dir/x.txt\n");
        for (const argv of [["diff", "--name-only"], ["ls-files", "-m"]]) {
          const opened: string[] = [];
          const result = refusal(reader(repo, opened), argv);
          expect(`${result.code} ${JSON.stringify(dirName)} ${argv.join(" ")}`).toBe(`git_repo_unsupported ${JSON.stringify(dirName)} ${argv.join(" ")}`);
          expect(opened.filter((line) => line.startsWith("read "))).toEqual([]);
        }
      } finally {
        repo.cleanup();
      }
    }
  });

  it("C2: a secret path is invisible to status, diff and ls-files, tracked or untracked, and its bytes are never read", () => {
    const repo = makeFixtureRepo();
    try {
      repo.write("a.txt", "a\n");
      repo.write(".env", "TOKEN=committed\n");
      repo.write("conf/credentials.json", "{}\n");
      repo.commit("one", 1_700_000_000);
      repo.write(".env", "TOKEN=changed-in-work-tree\n");
      repo.write("conf/credentials.json", "{\"k\":\"changed\"}\n");
      repo.git(["add", "conf/credentials.json"]);
      repo.write("id_rsa", "PRIVATE\n");
      repo.write("keys/server.pem", "PEM\n");
      repo.write("visible.txt", "v\n");
      const opened: string[] = [];
      const run = reader(repo, opened);
      const outputs = [
        ["status", "--porcelain"],
        ["status", "-s"],
        ["diff"],
        ["diff", "--cached"],
        ["diff", "HEAD", "--stat"],
        ["diff", "HEAD", "--name-only"],
        ["ls-files", "-m"],
        ["ls-files", "-o", "--exclude-standard"],
      ].map((argv) => run(argv).stdout);
      const all = outputs.join("");
      expect(all).toContain("visible.txt");
      for (const secret of [".env", "credentials", "id_rsa", "server.pem", "keys/", "changed-in-work-tree", "TOKEN"]) expect(all, secret).not.toContain(secret);
      expect(opened.filter((op) => /\.env|credentials|id_rsa|\.pem/.test(op))).toEqual([]);
    } finally {
      repo.cleanup();
    }
  });

  // workspaces-43k2.72 (E1, DDD-003): the D2 attribute pre-check walked the directories of every index entry, secret ones included,
  // so a repo tracking a file under a secret-named directory (openrig tracks .claude/settings.json) failed every work-tree verb with
  // a refusal naming that directory. Both D2 sites take visible entries only: a secret directory's attributes reach only secret paths.
  const WORK_TREE_FORMS: readonly (readonly string[])[] = [
    ["status", "--porcelain"], ["status", "-s"], ["diff"], ["diff", "--cached"], ["diff", "HEAD", "--stat"],
    ["ls-files", "-m"], ["ls-files", "-o", "--exclude-standard"],
  ];
  const SECRET_DIR_NAMES = /\.claude|secrets-manager/;

  function runEvery(run: (argv: readonly string[]) => GitReadResult): string {
    return WORK_TREE_FORMS.map((argv) => {
      try {
        return run(argv).stdout;
      } catch (error) {
        return `REFUSED ${argv.join(" ")}: ${error instanceof Error ? error.message : String(error)}\n`;
      }
    }).join("");
  }

  it("C2: files tracked under secret-named directories leave every work-tree verb working, and no output or refusal names them", () => {
    const repo = makeFixtureRepo();
    try {
      repo.write("a.txt", "a\n");
      repo.write(".claude/settings.json", "{}\n");
      repo.write("deep/.claude/skills/s.md", "s\n");
      repo.write("specs/secrets-manager/run.sh", "run\n");
      repo.commit("one", 1_700_000_000);
      repo.write("a.txt", "a changed\n");
      repo.write(".claude/settings.json", "{\"changed\": true}\n");
      const opened: string[] = [];
      const all = runEvery(reader(repo, opened));
      expect(all).not.toContain("REFUSED");
      expect(all).toContain("a.txt");
      expect(all).not.toMatch(SECRET_DIR_NAMES);
      expect(opened.filter((op) => SECRET_DIR_NAMES.test(op))).toEqual([]);
    } finally {
      repo.cleanup();
    }
  });

  it("C2: a conversion attribute committed inside a secret directory neither refuses the work tree nor is read from the index", () => {
    const repo = makeFixtureRepo();
    try {
      repo.write("a.txt", "a\n");
      repo.write(".claude/.gitattributes", "* text=auto\n");
      repo.write(".claude/settings.json", "{}\n");
      repo.commit("one", 1_700_000_000);
      repo.write("a.txt", "a changed\n");
      const opened: string[] = [];
      const all = runEvery(reader(repo, opened));
      expect(all).not.toContain("REFUSED");
      expect(all).toContain("a.txt");
      expect(all).not.toMatch(SECRET_DIR_NAMES);
      expect(opened.filter((op) => SECRET_DIR_NAMES.test(op))).toEqual([]);
    } finally {
      repo.cleanup();
    }
  });
});

describe.runIf(ON_LINUX)("q0ygw.9b F1: a work-tree directory is read through a held descriptor, so a swap inside the read window is never followed", () => {
  interface Swap { readonly repo: FixtureRepo; readonly rootReal: string; readonly dir: string; readonly parked: string; readonly outside: string; cleanup(): void }

  /** d/ holds f.txt (3 bytes), a link lnk -> inside-target and an untracked new.txt; the outside directory has other names and bytes. */
  function makeSwap(): Swap {
    const outside = realpathSync(mkdtempSync(path.join(tmpdir(), "q0ygw9b-f1-outside-")));
    writeFileSync(path.join(outside, "OUTSIDE_NAME"), "x\n");
    writeFileSync(path.join(outside, "f.txt"), "OUTSIDE bytes, longer than the inside file\n");
    symlinkSync("OUTSIDE_TARGET", path.join(outside, "lnk"));
    const repo = makeFixtureRepo();
    repo.write("d/f.txt", "in\n");
    symlinkSync("inside-target", path.join(repo.root, "d", "lnk"));
    repo.commit("one", 1_700_000_000);
    repo.write("d/new.txt", "new\n");
    const rootReal = realpathSync(repo.root);
    const dir = path.join(rootReal, "d");
    const parked = path.join(rootReal, "d.parked");
    return {
      repo, rootReal, dir, parked, outside,
      cleanup() {
        repo.cleanup();
        rmSync(outside, { recursive: true, force: true });
      },
    };
  }

  /**
   * verify-sec's toggler, made deterministic: around the one read under test, d is renamed away, replaced by a link to the outside
   * directory, and restored. A read by path lands outside; a read through the held descriptor still reaches d. Returns how many
   * times the swap ran, so a pin cannot pass without it.
   */
  function toggled<T>(sw: Swap, read: () => T): T {
    renameSync(sw.dir, sw.parked);
    symlinkSync(sw.outside, sw.dir);
    try {
      return read();
    } finally {
      unlinkSync(sw.dir);
      renameSync(sw.parked, sw.dir);
    }
  }

  function swapAround(sw: Swap, method: "readdirSync" | "lstatSync" | "readlinkSync", when: (p: string) => boolean): { swaps: () => number; restore: () => void } {
    let swaps = 0;
    const hit = (arg: unknown): boolean => {
      if (typeof arg !== "string" || !when(arg)) return false;
      swaps += 1;
      return true;
    };
    let restore: () => void;
    if (method === "readdirSync") {
      const original = fs.readdirSync;
      const spy = vi.spyOn(fs, "readdirSync").mockImplementation((...args) => (hit(args[0]) ? toggled(sw, () => original(...args)) : original(...args)));
      restore = () => { spy.mockRestore(); };
    } else if (method === "lstatSync") {
      const original = fs.lstatSync;
      const spy = vi.spyOn(fs, "lstatSync").mockImplementation((...args) => (hit(args[0]) ? toggled(sw, () => original(...args)) : original(...args)));
      restore = () => { spy.mockRestore(); };
    } else {
      const original = fs.readlinkSync;
      const spy = vi.spyOn(fs, "readlinkSync").mockImplementation((...args) => (hit(args[0]) ? toggled(sw, () => original(...args)) : original(...args)));
      restore = () => { spy.mockRestore(); };
    }
    return { swaps: () => swaps, restore };
  }

  it("listDir lists the inside names, never the outside directory's", () => {
    const sw = makeSwap();
    try {
      expect(new ConfinedWorkTreeFiles(sw.rootReal).listDir("d", 100)?.map((e) => e.name)).toEqual(["f.txt", "lnk", "new.txt"]);
      const toggler = swapAround(sw, "readdirSync", () => true);
      let listed: ReturnType<ConfinedWorkTreeFiles["listDir"]>;
      try {
        listed = new ConfinedWorkTreeFiles(sw.rootReal).listDir("d", 100);
      } finally {
        toggler.restore();
      }
      expect(toggler.swaps()).toBe(1);
      expect(listed).toEqual([{ name: "f.txt", kind: "file" }, { name: "lnk", kind: "symlink" }, { name: "new.txt", kind: "file" }]);
    } finally {
      sw.cleanup();
    }
  });

  it("stat reads the inside entry, never the outside file of the same name", () => {
    const sw = makeSwap();
    try {
      const toggler = swapAround(sw, "lstatSync", (p) => p.endsWith("/f.txt"));
      let st: ReturnType<ConfinedWorkTreeFiles["stat"]>;
      try {
        st = new ConfinedWorkTreeFiles(sw.rootReal).stat("d/f.txt");
      } finally {
        toggler.restore();
      }
      expect(toggler.swaps()).toBe(1);
      expect(st?.kind).toBe("file");
      expect(st?.size).toBe(3);
    } finally {
      sw.cleanup();
    }
  });

  it("readLink reads the inside link's target, never the outside link's", () => {
    const sw = makeSwap();
    try {
      const toggler = swapAround(sw, "readlinkSync", (p) => p.endsWith("/lnk"));
      let target: Buffer | null;
      try {
        target = new ConfinedWorkTreeFiles(sw.rootReal).readLink("d/lnk");
      } finally {
        toggler.restore();
      }
      expect(toggler.swaps()).toBe(1);
      expect(target?.toString("utf8")).toBe("inside-target");
    } finally {
      sw.cleanup();
    }
  });

  it("a descriptor that is not the walked directory (swapped between the walk and the open) is refused by name", () => {
    const sw = makeSwap();
    try {
      const files = new ConfinedWorkTreeFiles(sw.rootReal, { readlinkSync: () => sw.outside });
      for (const read of [() => files.listDir("d", 100), () => files.stat("d/f.txt"), () => files.readLink("d/lnk")]) {
        let caught: unknown;
        try {
          read();
        } catch (error) {
          caught = error;
        }
        expect(caught instanceof GitReadError ? caught.code : String(caught)).toBe("git_repo_denied");
        expect(caught instanceof Error ? caught.message : "").toContain("directory_moved");
      }
    } finally {
      sw.cleanup();
    }
  });

  it("every held descriptor is closed: 200 reads of each kind, refused ones included, leave the process's descriptor count as it was", () => {
    const sw = makeSwap();
    try {
      const files = new ConfinedWorkTreeFiles(sw.rootReal);
      const moved = new ConfinedWorkTreeFiles(sw.rootReal, { readlinkSync: () => sw.outside });
      const before = fs.readdirSync("/proc/self/fd").length;
      for (let i = 0; i < 200; i++) {
        files.listDir("d", 100);
        files.stat("d/f.txt");
        files.readLink("d/lnk");
        expect(() => moved.listDir("d", 100)).toThrow(GitReadError);
      }
      expect(fs.readdirSync("/proc/self/fd").length).toBe(before);
    } finally {
      sw.cleanup();
    }
  });

  it("a directory with more entries than the budget allows is refused, not truncated", () => {
    const sw = makeSwap();
    try {
      const files = new ConfinedWorkTreeFiles(sw.rootReal);
      expect(files.listDir("d", 3)?.length).toBe(3);
      let caught: unknown;
      try {
        files.listDir("d", 2);
      } catch (error) {
        caught = error;
      }
      expect(caught instanceof GitReadError ? caught.code : String(caught)).toBe("git_budget_exceeded");
    } finally {
      sw.cleanup();
    }
  });
});

describe("q0ygw.9b off Linux: every work-tree directory read is refused", () => {
  /** A plain directory d/ with a file and a link; built with fs only, so it runs on any platform. */
  function makeSwapOffLinux(): { readonly rootReal: string; cleanup(): void } {
    const rootReal = realpathSync(mkdtempSync(path.join(tmpdir(), "q0ygw9b-offlinux-")));
    mkdirSync(path.join(rootReal, "d"));
    writeFileSync(path.join(rootReal, "d", "f.txt"), "in\n");
    symlinkSync("inside-target", path.join(rootReal, "d", "lnk"));
    return { rootReal, cleanup: () => { rmSync(rootReal, { recursive: true, force: true }); } };
  }

  it("without a verified held-directory route (win32 or darwin without addon) every directory read is refused, never done by path", () => {
    const sw = makeSwapOffLinux();
    try {
      for (const badOpts of [{ platform: "win32" as const }, { platform: "darwin" as const, darwinAddon: null }]) {
        const files = new ConfinedWorkTreeFiles(sw.rootReal, badOpts);
        for (const read of [() => files.listDir("", 100), () => files.stat("d/f.txt"), () => files.readLink("d/lnk")]) {
          let caught: unknown;
          try {
            read();
          } catch (error) {
            caught = error;
          }
          expect(caught instanceof GitReadError ? caught.code : String(caught)).toBe("git_repo_unsupported");
        }
      }
    } finally {
      sw.cleanup();
    }
  });
});
