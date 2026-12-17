// workspaces-q0ygw.9a: every kept verb and flag of 9a gives git's own stdout and exit code (git is the oracle, run with
// --no-renames where renames would apply, since the reader does not detect renames), and every dropped verb or flag is refused
// with git_verb_refused.
import { spawnSync } from "node:child_process";
import { chmodSync, symlinkSync, unlinkSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GitReadError } from "../src/domain/code-mode-exec/git-read/git-objects.js";
import { Repository } from "../src/domain/code-mode-exec/git-read/repository.js";
import { runGitRead } from "../src/domain/code-mode-exec/git-read/verbs.js";
import { dirRepositoryFiles, fixtureEnv, makeFixtureRepo, testBudget, versionedText, type FixtureRepo } from "./helpers/git-read-fixture.js";
import { nodeZlibInflater } from "../src/adapters/node-zlib-inflater.js";

function buildHistory(repo: FixtureRepo): void {
  let when = 1_700_000_000;
  for (let v = 0; v < 4; v++) {
    repo.write("big.txt", versionedText(120, v));
    repo.write(`dir/sub/file${String(v % 3)}.txt`, `content ${String(v)}\n`);
    repo.commit(`commit ${String(v)}\n\nbody of ${String(v)}\n    indented line   \n\n\nafter two blanks\n\n`, (when += 60));
  }
  repo.write("tool.sh", "#!/bin/sh\necho hi\n");
  repo.write("gone.txt", "gone\n");
  repo.commit("a multi-line\nsubject that wraps\n\nand a body", (when += 60));
  repo.git(["mv", "dir/sub/file0.txt", "dir/renamed.txt"]);
  chmodSync(path.join(repo.root, "tool.sh"), 0o755); // in the work tree: commit() re-adds it, so an index-only chmod would be undone
  repo.git(["rm", "-q", "gone.txt"]);
  repo.commit("rename, chmod and delete", (when += 60));
  repo.git(["rm", "-q", "big.txt"]);
  repo.write("big.txt/inner.txt", "now a directory\n");
  repo.commit("file becomes a directory", (when += 60));
  repo.git(["tag", "-a", "v1", "-m", "release one\n\nwith notes"]);
  repo.git(["tag", "light", "HEAD~2"]);
  repo.git(["checkout", "-q", "-b", "side", "HEAD~3"]);
  repo.write("side.txt", "side\n");
  repo.commit("side work", when + 60);
  repo.git(["checkout", "-q", "main"]);
  repo.git(["merge", "-q", "--no-ff", "--no-edit", "side"]);
  repo.git(["update-ref", "refs/remotes/origin/main", "HEAD~1"]);
  repo.git(["update-ref", "refs/remotes/origin/side", "side"]);
  repo.git(["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
  repo.git(["update-index", "--add", "--cacheinfo", `120000,${repo.git(["hash-object", "-w", "--stdin"], "dir/renamed.txt").trim()},link`]);
  repo.git(["commit", "-q", "-m", "add a symlink"]);
}

const KEPT: readonly (readonly string[])[] = [
  ["rev-parse", "HEAD"],
  ["rev-parse", "--verify", "HEAD~2"],
  ["rev-parse", "--short", "HEAD"],
  ["rev-parse", "--short=10", "HEAD"],
  ["rev-parse", "HEAD", "side", "v1"],
  ["rev-parse", "--abbrev-ref", "HEAD"],
  ["rev-parse", "--abbrev-ref", "side"],
  ["rev-parse", "--abbrev-ref", "origin/side"],
  ["rev-parse", "--symbolic-full-name", "HEAD"],
  ["rev-parse", "--symbolic-full-name", "main"],
  ["rev-parse", "--symbolic-full-name", "v1"],
  ["rev-parse", "--symbolic-full-name", "origin"],
  ["rev-parse", "--verify", "-q", "nosuchref"],
  ["rev-parse", "--show-prefix"],
  ["rev-parse", "--is-inside-work-tree"],
  ["rev-parse", "HEAD:dir/renamed.txt"],
  ["merge-base", "main", "side"],
  ["merge-base", "--all", "main", "side"],
  ["merge-base", "--is-ancestor", "side", "main"],
  ["merge-base", "--is-ancestor", "main", "side"],
  ["branch"],
  ["branch", "--list"],
  ["branch", "-v"],
  ["branch", "--show-current"],
  ["branch", "--contains", "side"],
  ["branch", "--contains", "HEAD"],
  ["branch", "--merged", "main"],
  ["branch", "--merged", "side"],
  ["branch", "-a"],
  ["branch", "-r"],
  ["branch", "-a", "-v"],
  ["log"],
  ["log", "--oneline"],
  ["log", "-n", "3"],
  ["log", "-3", "--oneline"],
  ["log", "-n2", "--oneline"],
  ["log", "--max-count=2"],
  ["log", "--reverse", "--oneline"],
  ["log", "--reverse", "-n", "2", "--oneline"],
  ["log", "--first-parent", "--oneline"],
  ["log", "--merges"],
  ["log", "--no-merges", "--oneline"],
  ["log", "--name-only"],
  ["log", "--name-status"],
  ["log", "--oneline", "--name-only"],
  ["log", "--oneline", "--name-status"],
  ["log", "side..main", "--oneline"],
  ["log", "^side", "main", "--oneline"],
  ["log", "main", "side", "--oneline"],
  ["log", "--author=Fixture", "--oneline"],
  ["log", "--author=nobody", "--oneline"],
  ["log", "--grep=body", "--oneline"],
  ["log", "--since=2023-11-14T22:16:00Z", "--oneline"],
  ["log", "--until=2023-11-14T22:16:00Z", "--oneline"],
  ["log", "v1", "--oneline"],
  ["log", "light"],
  ["show", "-s", "HEAD"],
  ["show", "-s", "HEAD~1"],
  ["show", "-s", "v1"],
  ["show", "-s", "--oneline", "HEAD~2"],
  ["show", "HEAD:dir/renamed.txt"],
  ["show", "HEAD:dir"],
  ["show", "HEAD^{tree}"],
  ["show", "--name-only", "HEAD~2"],
  ["show", "--name-status", "HEAD~2"],
  ["show", "--name-status", "HEAD~3"],
  ["show", "--name-status", "HEAD"],
  ["show", "--oneline", "--name-only", "HEAD~2"],
  ["show", "-s", "HEAD~1", "HEAD~2"],
  ["show", "HEAD~2"],
  ["show", "-p", "HEAD~3"],
  ["show", "--stat", "HEAD~2"],
  ["show", "--numstat", "HEAD~2"],
  ["show", "HEAD"],
  ["show", "HEAD~2", "HEAD~3"],
  ["log", "-p"],
  ["log", "--stat"],
  ["log", "--numstat"],
  ["log", "--oneline", "-p", "-n", "3"],
  ["log", "--oneline", "--stat"],
  ["log", "--oneline", "--numstat"],
  ["ls-files"],
  ["ls-files", "-c"],
  ["ls-files", "--cached"],
];

/** A history built for the diff renderers: binary, mode-only, type change, quoting, empty files, scaling and truncation. */
function buildDiffHistory(repo: FixtureRepo): void {
  let when = 1_700_100_000;
  const lines = (n: number, tag: string): string => Array.from({ length: n }, (_, i) => `${tag} line ${String(i)}\n`).join("");
  const indented = (n: number, tag: string): string => Array.from({ length: n }, (_, i) => `\t${tag} line ${String(i)};\n`).join("");
  repo.write("m.txt", "a\nb\n");
  repo.write("gone.txt", "x");
  repo.write("empty.txt", "");
  repo.write("t.txt", "l\n");
  repo.write("b.bin", Buffer.from("bin\0x"));
  repo.write("big.bin", Buffer.concat([Buffer.from([0]), Buffer.alloc(4999, 0x61)]));
  repo.write("sp ace.txt", "q\n");
  repo.write("tab\there.txt", "q\n");
  repo.write("quo\"te.txt", "q\n");
  repo.write("\u00fc.txt", "q\n");
  repo.write("src/fn.c", `int main(void)\n{\n${indented(20, "body")}}\n\nstatic int helper(int x)\n{\n${indented(20, "helper")}}\n`);
  repo.write("many.txt", lines(300, "many"));
  repo.write("a/very/long/directory/path/that/goes/on/and/on/for/quite/a/while/before/it/ends/file.txt", "one\n");
  repo.commit("diff fixture: one", (when += 60));
  repo.write("m.txt", "a\nB\n");
  repo.git(["rm", "-q", "gone.txt"]);
  chmodSync(path.join(repo.root, "empty.txt"), 0o755);
  unlinkSync(path.join(repo.root, "t.txt"));
  symlinkSync("m.txt", path.join(repo.root, "t.txt"));
  repo.write("b.bin", Buffer.from("bin\0y"));
  repo.git(["rm", "-q", "big.bin"]);
  repo.write("new-empty.txt", "");
  repo.write("n.txt", "z");
  repo.write("\u00fc.txt", "r\n");
  repo.write("src/fn.c", `int main(void)\n{\n${indented(20, "body").replace("body line 3", "BODY line 3")}}\n\nstatic int helper(int x)\n{\n${indented(20, "helper").replace("helper line 15", "HELPER line 15")}}\n`);
  repo.write("many.txt", lines(300, "many").replace(/many line (\d*5)\n/g, "changed $1\n"));
  repo.write("a/very/long/directory/path/that/goes/on/and/on/for/quite/a/while/before/it/ends/file.txt", "two\n");
  repo.commit("diff fixture: two", when + 60);
}

const DIFF_KEPT: readonly (readonly string[])[] = [
  ["show"],
  ["show", "HEAD~1"],
  ["show", "--stat"],
  ["show", "--stat", "HEAD~1"],
  ["show", "--numstat"],
  ["show", "--numstat", "HEAD~1"],
  ["show", "--name-only"],
  ["show", "--name-status"],
  ["log", "-p"],
  ["log", "--stat"],
  ["log", "--oneline", "--stat"],
  ["log", "--numstat"],
  ["ls-files"],
];

const RENAMING: ReadonlySet<string> = new Set(["log", "show"]);

function oracle(repo: FixtureRepo, argv: readonly string[]): { stdout: string; exitCode: number } {
  const extra = RENAMING.has(argv[0] ?? "") ? ["--no-renames"] : [];
  const result = spawnSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.pager=cat", argv[0] ?? "", ...extra, ...argv.slice(1)], {
    cwd: repo.root,
    env: fixtureEnv(repo.root),
    encoding: "utf8",
  });
  return { stdout: result.stdout, exitCode: result.status ?? -1 };
}

/** The first differing lines, so a mismatch report is short. */
function lineDiff(expected: string, actual: string): string {
  const a = expected.split("\n");
  const b = actual.split("\n");
  const out: string[] = [];
  for (let i = 0; i < Math.max(a.length, b.length) && out.length < 12; i++) {
    if (a[i] !== b[i]) out.push(`  line ${String(i + 1)}\n    git:    ${JSON.stringify(a[i])}\n    reader: ${JSON.stringify(b[i])}`);
  }
  return out.join("\n");
}

function reader(repo: FixtureRepo): (argv: readonly string[]) => { stdout: string; exitCode: number } {
  const repository = Repository.open(dirRepositoryFiles(repo.gitDir), testBudget(), nodeZlibInflater);
  return (argv) => runGitRead({ repo: repository, workTree: repo.root, workTreeFiles: null }, argv);
}

describe("q0ygw.9a kept verbs match git", () => {
  let repo: FixtureRepo;
  beforeAll(() => {
    repo = makeFixtureRepo();
    buildHistory(repo);
  });
  afterAll(() => { repo.cleanup(); });

  for (const store of ["loose", "packed"] as const) {
    it(`gives git's stdout and exit code for every kept form (${store} objects)`, () => {
      if (store === "packed") repo.git(["gc", "-q", "--prune=now"]);
      const run = reader(repo);
      const mismatches: string[] = [];
      for (const argv of KEPT) {
        const expected = oracle(repo, argv);
        let actual: { stdout: string; exitCode: number };
        try {
          actual = run(argv);
        } catch (error) {
          actual = { stdout: `THREW ${error instanceof Error ? error.message : String(error)}`, exitCode: -2 };
        }
        if (actual.stdout !== expected.stdout || actual.exitCode !== expected.exitCode) {
          mismatches.push(`git ${argv.join(" ")} (exit git ${String(expected.exitCode)}, reader ${String(actual.exitCode)})\n${lineDiff(expected.stdout, actual.stdout)}`);
        }
      }
      expect(mismatches.join("\n=====\n")).toBe("");
    });
  }

  it("prints the work tree for --show-toplevel", () => {
    expect(reader(repo)(["rev-parse", "--show-toplevel"]).stdout).toBe(`${repo.root}\n`);
  });
});

const REFUSED: readonly (readonly string[])[] = [
  ["grep", "x"],
  ["status"],
  ["diff"],
  ["ls-files", "-m"],
  ["ls-files", "-o"],
  ["ls-files", "--others", "--exclude-standard"],
  ["ls-files", "big.txt"],
  ["ls-files", "-s"],
  ["commit", "-m", "x"],
  ["checkout", "side"],
  ["config", "core.pager"],
  ["fetch"],
  ["log", "--follow", "big.txt"],
  ["log", "--ancestry-path", "side..main"],
  ["log", "--since=2.weeks"],
  ["log", "--grep=b.dy"],
  ["log", "--author=^Fix"],
  ["log", "main...side"],
  ["log", "--", "big.txt"],
  ["log", "--format=%H"],
  ["log", "--pretty=raw"],
  ["log", "--ext-diff"],
  ["log", "--output=/tmp/x"],
  ["show", "--textconv", "HEAD"],
  ["show", "--ext-diff", "HEAD"],
  ["rev-parse", "--git-common-dir"],
  ["rev-parse", "--git-dir"],
  ["rev-parse", "side..main"],
  ["branch", "-vv"],
  ["branch", "--sort=-committerdate"],
  ["branch", "-D", "side"],
  ["branch", "newbranch"],
  ["merge-base", "--fork-point", "main"],
  ["merge-base", "--octopus", "main", "side", "v1"],
  ["-c", "core.pager=sh", "log"],
  ["--exec-path=/tmp", "log"],
];

describe("q0ygw.9a dropped verbs and flags are refused by name", () => {
  let repo: FixtureRepo;
  beforeAll(() => {
    repo = makeFixtureRepo();
    buildHistory(repo);
  });
  afterAll(() => { repo.cleanup(); });

  it.each(REFUSED.map((argv) => [argv.join(" "), argv] as const))("refuses git %s", (_label, argv) => {
    let code: string | null = null;
    try {
      reader(repo)(argv);
    } catch (error) {
      code = error instanceof GitReadError ? error.code : `foreign ${String(error)}`;
    }
    expect(code).toBe("git_verb_refused");
  });
});

describe("q0ygw.9a diff renderers match git (-p, --stat, --numstat, quoted names)", () => {
  let repo: FixtureRepo;
  beforeAll(() => {
    repo = makeFixtureRepo();
    buildDiffHistory(repo);
  });
  afterAll(() => { repo.cleanup(); });

  for (const store of ["loose", "packed"] as const) {
    it(`gives git's stdout for every diff form (${store} objects)`, () => {
      if (store === "packed") repo.git(["gc", "-q", "--prune=now"]);
      const run = reader(repo);
      const mismatches: string[] = [];
      for (const argv of DIFF_KEPT) {
        const expected = oracle(repo, argv);
        let actual: { stdout: string; exitCode: number };
        try {
          actual = run(argv);
        } catch (error) {
          actual = { stdout: `THREW ${error instanceof Error ? error.message : String(error)}`, exitCode: -2 };
        }
        if (actual.stdout !== expected.stdout || actual.exitCode !== expected.exitCode) {
          mismatches.push(`git ${argv.join(" ")} (exit git ${String(expected.exitCode)}, reader ${String(actual.exitCode)})\n${lineDiff(expected.stdout, actual.stdout)}`);
        }
      }
      expect(mismatches.join("\n=====\n")).toBe("");
    });
  }

  it("the fixture exercises every shape it names (controls on git's own output)", () => {
    const patch = oracle(repo, ["show"]).stdout;
    for (const shape of ["Binary files", "old mode 100644", "deleted file mode", "new file mode 120000", "\\ No newline at end of file", '"a/\\303\\274.txt"', "@@ static int helper(int x)"]) {
      expect(patch, shape).toContain(shape);
    }
    const stat = oracle(repo, ["show", "--stat", "--format="]).stdout;
    expect(stat).toContain("...");
    expect(stat).toContain("Bin 5000 -> 0 bytes");
    expect(stat).toMatch(/many\.txt +\| +60 \+{5,}-{5,}\n/); // 60 changed lines drawn in fewer columns: the graph is scaled
    expect(stat).toMatch(/many\.txt +\| +60 [+-]{1,59}\n/);
  });
});

describe("q0ygw.9a ls-files -c matches git on the index's harder shapes", () => {
  it("lists nothing for a repository with no index yet", () => {
    const repo = makeFixtureRepo();
    try {
      expect(repo.git(["rev-parse", "--git-path", "index"]).trim()).toBe(".git/index");
      expect(oracle(repo, ["ls-files"])).toEqual({ stdout: "", exitCode: 0 });
      expect(reader(repo)(["ls-files"])).toEqual({ stdout: "", exitCode: 0 });
    } finally {
      repo.cleanup();
    }
  });

  for (const version of [2, 3, 4] as const) {
    it(`lists a conflicted, intent-to-add, quoted-name index (version ${String(version)}) as git does`, () => {
      const repo = makeFixtureRepo();
      try {
        repo.write("c.txt", "base\n");
        repo.write("dir/\u00fc ber.txt", "q\n");
        repo.commit("base", 1_700_300_000);
        repo.git(["checkout", "-q", "-b", "other"]);
        repo.write("c.txt", "other\n");
        repo.commit("other", 1_700_300_060);
        repo.git(["checkout", "-q", "main"]);
        repo.write("c.txt", "main\n");
        repo.commit("main", 1_700_300_120);
        const merge = spawnSync("git", ["-c", "core.hooksPath=/dev/null", "merge", "-q", "other"], { cwd: repo.root, env: fixtureEnv(repo.root), encoding: "utf8" });
        expect(merge.status).toBe(1);
        repo.write("later.txt", "later\n");
        repo.git(["add", "-N", "later.txt"]);
        repo.git(["update-index", "--index-version", String(version)]);
        const expected = oracle(repo, ["ls-files", "-c"]);
        // controls on git's own listing: each conflict stage is a line, the intent-to-add entry is listed, the name is quoted
        expect(expected.stdout.split("\n").filter((line) => line === "c.txt")).toHaveLength(3);
        expect(expected.stdout).toContain("later.txt\n");
        expect(expected.stdout).toContain('"dir/\\303\\274 ber.txt"');
        expect(reader(repo)(["ls-files", "-c"])).toEqual(expected);
      } finally {
        repo.cleanup();
      }
    });
  }
});
