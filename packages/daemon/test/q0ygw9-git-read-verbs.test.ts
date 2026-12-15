// workspaces-q0ygw.9a: every kept verb and flag of 9a gives git's own stdout and exit code (git is the oracle, run with
// --no-renames where renames would apply, since the reader does not detect renames), and every dropped verb or flag is refused
// with git_verb_refused.
import { spawnSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GitReadError } from "../src/domain/code-mode-exec/git-read/git-objects.js";
import { Repository } from "../src/domain/code-mode-exec/git-read/repository.js";
import { runGitRead } from "../src/domain/code-mode-exec/git-read/verbs.js";
import { dirRepositoryFiles, fixtureEnv, makeFixtureRepo, testBudget, versionedText, type FixtureRepo } from "./helpers/git-read-fixture.js";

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
  repo.git(["update-index", "--chmod=+x", "tool.sh"]);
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
  const repository = Repository.open(dirRepositoryFiles(repo.gitDir), testBudget());
  return (argv) => runGitRead({ repo: repository, workTree: repo.root }, argv);
}

describe("q0ygw.9a kept verbs match git", () => {
  let repo: FixtureRepo;
  beforeAll(() => {
    repo = makeFixtureRepo();
    buildHistory(repo);
  });
  afterAll(() => repo.cleanup());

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
  ["ls-files"],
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
  afterAll(() => repo.cleanup());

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
