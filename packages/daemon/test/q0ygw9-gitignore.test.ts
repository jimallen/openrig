import { requirePresent } from "./helpers/require-present.js";
// workspaces-q0ygw.9: differential oracle & unit tests for pure in-process gitignore.ts.
// Compares parseIgnore() + isIgnored() against real `git check-ignore --no-index -v` across
// comments, escapes, trailing spaces, negation, dir-only "/", anchoring, "**", character classes,
// POSIX classes, excluded-parent non-re-inclusion, nested .gitignore + .git/info/exclude stacks,
// CRLF/BOM/UTF-8, and ReDoS resilience.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { makeOwnedTemp, removeOwnedTemp } from "../src/adapters/owned-temp.js";
import { isIgnored, parseIgnore, type IgnoreRules } from "../src/domain/code-mode-exec/git-read/gitignore.js";

let scratchDir = "";
let privateHome = "";

beforeAll(() => {
  scratchDir = makeOwnedTemp(path.join(os.tmpdir(), "q0ygw9-gitignore-"));
  privateHome = path.join(scratchDir, "home");
  fs.mkdirSync(privateHome, { recursive: true });
});

afterAll(() => {
  if (scratchDir) removeOwnedTemp(scratchDir);
});

function gitEnv(): NodeJS.ProcessEnv {
  return {
    PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
    HOME: privateHome,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
    LC_ALL: "C",
  };
}

function runGitInit(cwd: string): void {
  // Literal "git" resolved via gitEnv()'s PATH so scoped-delete census can prove the spawned command.
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd, env: gitEnv(), encoding: "utf8" });
}

interface OracleCase {
  readonly relPath: string;
  readonly isDir: boolean;
}

/**
 * Query real `git check-ignore --no-index -v -n -z --stdin` for a batch of paths in `repo`.
 * Runs file cases before creating leaf directories for dir cases so Git's `lstat` sees the exact
 * directory/non-directory kind without passing a synthetic trailing `/` (which alters `dir/*` and `dir/**`).
 * Sets `core.ignoreCase=false` so macOS APFS and Linux match identically, and `core.excludesFile=/dev/null`.
 */
function runCheckIgnoreBatch(repo: string, batch: readonly OracleCase[], out: Map<string, boolean>): void {
  if (batch.length === 0) return;
  const stdinPayload = `${batch.map((c) => c.relPath).join("\0")}\0`;
  let stdout: string;
  try {
    stdout = execFileSync(
      "git",
      ["-c", "core.ignoreCase=false", "-c", "core.excludesFile=/dev/null", "check-ignore", "--no-index", "-v", "-n", "-z", "--stdin"],
      { cwd: repo, env: gitEnv(), input: stdinPayload, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] },
    );
  } catch (err) {
    // Exit code 1 means none of the paths matched any ignore rule.
    const maybeErr = err as { status?: unknown; stdout?: unknown };
    if (maybeErr.status === 1 && typeof maybeErr.stdout === "string") {
      stdout = maybeErr.stdout;
    } else {
      throw err;
    }
  }
  // With `-v -n -z`, git outputs 4 NUL-separated fields per input path: <source>\0<linenum>\0<pattern>\0<pathname>\0
  const parts = stdout.split("\0");
  for (let i = 0; i < batch.length; i++) {
    const c = requirePresent(batch[i]);
    const matchedPattern = parts[i * 4 + 2] ?? "";
    const ignored = matchedPattern.length > 0 && !matchedPattern.startsWith("!");
    out.set(`${c.relPath}|${c.isDir ? "D" : "F"}`, ignored);
  }
}

function oracleCheckIgnore(repo: string, cases: readonly OracleCase[]): Map<string, boolean> {
  const result: Map<string, boolean> = new Map();
  const fileCases = cases.filter((c) => !c.isDir);
  const dirCases = cases.filter((c) => c.isDir);
  runCheckIgnoreBatch(repo, fileCases, result);
  for (const d of dirCases) {
    fs.mkdirSync(path.join(repo, d.relPath), { recursive: true });
  }
  runCheckIgnoreBatch(repo, dirCases, result);
  return result;
}

function assertMatchesGitOracle(repo: string, stack: readonly IgnoreRules[], cases: readonly OracleCase[]): void {
  const expected = oracleCheckIgnore(repo, cases);
  const mismatches: string[] = [];
  for (const c of cases) {
    const key = `${c.relPath}|${c.isDir ? "D" : "F"}`;
    const gitVerdict = expected.get(key);
    const ourVerdict = isIgnored(stack, c.relPath, c.isDir);
    if (ourVerdict !== gitVerdict) {
      mismatches.push(`${c.relPath} (${c.isDir ? "dir" : "file"}): ours=${String(ourVerdict)} git=${String(gitVerdict)}`);
    }
  }
  expect(mismatches).toEqual([]);
}

describe("workspaces-q0ygw.9 gitignore.ts — differential oracle against git check-ignore --no-index -v", () => {
  it("matches git on comments, blank lines, trailing spaces, backslash escapes, negation, and CRLF/BOM/UTF-8", () => {
    const repo = fs.mkdtempSync(path.join(scratchDir, "repo-syntax-"));
    runGitInit(repo);

    const rootIgnore = [
      "\uFEFF# top comment",
      "   ",
      "*.log   ",
      "!important.log",
      "\\#hash.txt",
      "\\!bang.txt",
      "  #indented-not-comment.txt",
      "trail\\   ",
      "trail2\\ \\   ",
      "esc\\*star.txt",
      "esc\\?q.txt",
      "esc\\[bracket.txt",
      "dblslash\\\\   ",
      "unclosed-[abc.txt",
      "lone-backslash\\",
      "caf\u00e9-*.tmp",
      "re-ignore.txt",
      "!re-ignore.txt",
      "re-ignore.txt",
      "!",
      "/",
    ].join("\r\n") + "\r\n";

    fs.writeFileSync(path.join(repo, ".gitignore"), rootIgnore);
    const stack = [parseIgnore(rootIgnore, "")];

    const cases: OracleCase[] = [
      { relPath: "app.log", isDir: false },
      { relPath: "sub/app.log", isDir: false },
      { relPath: "important.log", isDir: false },
      { relPath: "sub/important.log", isDir: false },
      { relPath: "#top comment", isDir: false },
      { relPath: "#hash.txt", isDir: false },
      { relPath: "sub/#hash.txt", isDir: false },
      { relPath: "!bang.txt", isDir: false },
      { relPath: "bang.txt", isDir: false },
      { relPath: "  #indented-not-comment.txt", isDir: false },
      { relPath: "trail ", isDir: false },
      { relPath: "trail", isDir: false },
      { relPath: "trail  ", isDir: false },
      { relPath: "trail2  ", isDir: false },
      { relPath: "trail2 ", isDir: false },
      { relPath: "esc*star.txt", isDir: false },
      { relPath: "escXstar.txt", isDir: false },
      { relPath: "esc?q.txt", isDir: false },
      { relPath: "escAq.txt", isDir: false },
      { relPath: "esc[bracket.txt", isDir: false },
      { relPath: "dblslash\\", isDir: false },
      { relPath: "dblslash\\ ", isDir: false },
      { relPath: "unclosed-[abc.txt", isDir: false },
      { relPath: "unclosed-a.txt", isDir: false },
      { relPath: "lone-backslash\\", isDir: false },
      { relPath: "caf\u00e9-1.tmp", isDir: false },
      { relPath: "caf\u00e9-1.txt", isDir: false },
      { relPath: "re-ignore.txt", isDir: false },
    ];

    assertMatchesGitOracle(repo, stack, cases);
  });

  it("matches git on anchoring, dir-only '/', '**', wildcards, character classes, and POSIX classes", () => {
    const repo = fs.mkdtempSync(path.join(scratchDir, "repo-globs-"));
    runGitInit(repo);

    const rootIgnore = [
      "/top-only.txt",
      "sub/anchored.txt",
      "unanchored.txt",
      "build/",
      "/top-dir/",
      "nested/dir/",
      "**/deep-target.txt",
      "**/deep-dir/",
      "docs/**",
      "a/**/z.txt",
      "a/**/mid/**/end.txt",
      "foo**bar.txt",
      "triple/***",
      "dir-star/**/",
      "file-[0-9].dat",
      "file-[!a-z].bin",
      "file-[^0-9].txt",
      "close-[]a].txt",
      "posix-[[:digit:]][[:upper:]].out",
      "one-?.txt",
    ].join("\n") + "\n";

    fs.writeFileSync(path.join(repo, ".gitignore"), rootIgnore);
    const stack = [parseIgnore(rootIgnore, "")];

    const cases: OracleCase[] = [
      // Anchoring
      { relPath: "top-only.txt", isDir: false },
      { relPath: "sub/top-only.txt", isDir: false },
      { relPath: "sub/anchored.txt", isDir: false },
      { relPath: "x/sub/anchored.txt", isDir: false },
      { relPath: "unanchored.txt", isDir: false },
      { relPath: "x/y/unanchored.txt", isDir: false },
      // Dir-only
      { relPath: "build", isDir: false },
      { relPath: "build", isDir: true },
      { relPath: "pkg/build", isDir: false },
      { relPath: "pkg/build", isDir: true },
      { relPath: "pkg/build/out.js", isDir: false },
      { relPath: "top-dir", isDir: true },
      { relPath: "top-dir", isDir: false },
      { relPath: "pkg/top-dir", isDir: true },
      { relPath: "nested/dir", isDir: true },
      { relPath: "nested/dir", isDir: false },
      { relPath: "x/nested/dir", isDir: true },
      // Double-star **
      { relPath: "deep-target.txt", isDir: false },
      { relPath: "x/deep-target.txt", isDir: false },
      { relPath: "x/y/z/deep-target.txt", isDir: false },
      { relPath: "deep-dir", isDir: true },
      { relPath: "deep-dir", isDir: false },
      { relPath: "x/deep-dir", isDir: true },
      { relPath: "x/deep-dir/inner.txt", isDir: false },
      { relPath: "docs", isDir: true },
      { relPath: "docs/a.md", isDir: false },
      { relPath: "docs/sub/b.md", isDir: false },
      { relPath: "a/z.txt", isDir: false },
      { relPath: "a/b/z.txt", isDir: false },
      { relPath: "a/b/c/d/z.txt", isDir: false },
      { relPath: "x/a/z.txt", isDir: false },
      { relPath: "a/mid/end.txt", isDir: false },
      { relPath: "a/1/mid/2/3/end.txt", isDir: false },
      // Non-segment ** and *** behave like * (must NOT cross /)
      { relPath: "foobar.txt", isDir: false },
      { relPath: "fooXXbar.txt", isDir: false },
      { relPath: "foo/bar.txt", isDir: false },
      { relPath: "fooX/Ybar.txt", isDir: false },
      { relPath: "triple/one.txt", isDir: false },
      { relPath: "triple/sub/two.txt", isDir: false },
      { relPath: "dir-star", isDir: true },
      { relPath: "dir-star/file.txt", isDir: false },
      { relPath: "dir-star/nested", isDir: true },
      { relPath: "dir-star/nested/file.txt", isDir: false },
      // Character classes & ?
      { relPath: "file-5.dat", isDir: false },
      { relPath: "file-a.dat", isDir: false },
      { relPath: "file-9.bin", isDir: false },
      { relPath: "file-m.bin", isDir: false },
      { relPath: "file-a.txt", isDir: false },
      { relPath: "file-3.txt", isDir: false },
      { relPath: "close-].txt", isDir: false },
      { relPath: "close-a.txt", isDir: false },
      { relPath: "close-b.txt", isDir: false },
      { relPath: "posix-7Z.out", isDir: false },
      { relPath: "posix-7z.out", isDir: false },
      { relPath: "posix-aZ.out", isDir: false },
      { relPath: "one-x.txt", isDir: false },
      { relPath: "one-/.txt", isDir: false },
      { relPath: "one-xy.txt", isDir: false },
    ];

    assertMatchesGitOracle(repo, stack, cases);
  });

  it("enforces excluded-directory non-re-inclusion while allowing explicit directory un-ignore", () => {
    const repo = fs.mkdtempSync(path.join(scratchDir, "repo-reincl-"));
    runGitInit(repo);

    const rootIgnore = [
      // Excluded directory: child cannot be re-included
      "blocked-dir/",
      "!blocked-dir/keep.txt",
      // Excluded by plain name (matches dir too): child cannot be re-included
      "blocked-plain",
      "!blocked-plain/keep.txt",
      // Wildcard excludes direct children: sub is excluded so sub/file cannot be re-included
      "wild/*",
      "!wild/sub/keep.txt",
      // Proper step-by-step un-ignore: directory IS un-ignored, so child CAN be re-included
      "allow/*",
      "!allow/sub/",
      "allow/sub/*",
      "!allow/sub/keep.txt",
      // Re-ignoring after un-ignoring
      "flip/",
      "!flip/",
      "flip/drop.txt",
    ].join("\n") + "\n";

    fs.writeFileSync(path.join(repo, ".gitignore"), rootIgnore);
    const stack = [parseIgnore(rootIgnore, "")];

    const cases: OracleCase[] = [
      { relPath: "blocked-dir", isDir: true },
      { relPath: "blocked-dir/keep.txt", isDir: false },
      { relPath: "blocked-dir/other.txt", isDir: false },
      { relPath: "blocked-plain", isDir: true },
      { relPath: "blocked-plain/keep.txt", isDir: false },
      { relPath: "wild", isDir: true },
      { relPath: "wild/other.txt", isDir: false },
      { relPath: "wild/sub", isDir: true },
      { relPath: "wild/sub/keep.txt", isDir: false },
      { relPath: "allow", isDir: true },
      { relPath: "allow/other.txt", isDir: false },
      { relPath: "allow/sub", isDir: true },
      { relPath: "allow/sub/keep.txt", isDir: false },
      { relPath: "allow/sub/drop.txt", isDir: false },
      { relPath: "flip", isDir: true },
      { relPath: "flip/ok.txt", isDir: false },
      { relPath: "flip/drop.txt", isDir: false },
    ];

    assertMatchesGitOracle(repo, stack, cases);
  });

  it("matches git across .git/info/exclude + root .gitignore + nested subdir .gitignore stacks", () => {
    const repo = fs.mkdtempSync(path.join(scratchDir, "repo-stack-"));
    runGitInit(repo);

    const infoExclude = [
      "*.bak",
      "secret.env",
      "info-only.txt",
    ].join("\n") + "\n";

    const rootIgnore = [
      "!secret.env",
      "*.tmp",
      "cut-off/",
    ].join("\n") + "\n";

    const subIgnore = [
      "!keep.tmp",
      "/local-only.txt",
      "sub-rule.dat",
    ].join("\n") + "\n";

    const deepIgnore = [
      "!sub-rule.dat",
      "*.deep",
    ].join("\n") + "\n";

    const cutOffIgnore = [
      "!never-reachable.txt",
    ].join("\n") + "\n";

    const otherIgnore = [
      "*.other",
    ].join("\n") + "\n";

    fs.mkdirSync(path.join(repo, "sub", "deep"), { recursive: true });
    fs.mkdirSync(path.join(repo, "cut-off"), { recursive: true });
    fs.mkdirSync(path.join(repo, "other"), { recursive: true });

    fs.writeFileSync(path.join(repo, ".git", "info", "exclude"), infoExclude);
    fs.writeFileSync(path.join(repo, ".gitignore"), rootIgnore);
    fs.writeFileSync(path.join(repo, "sub", ".gitignore"), subIgnore);
    fs.writeFileSync(path.join(repo, "sub", "deep", ".gitignore"), deepIgnore);
    fs.writeFileSync(path.join(repo, "cut-off", ".gitignore"), cutOffIgnore);
    fs.writeFileSync(path.join(repo, "other", ".gitignore"), otherIgnore);

    const stack: IgnoreRules[] = [
      parseIgnore(infoExclude, ""),
      parseIgnore(rootIgnore, ""),
      parseIgnore(subIgnore, "sub"),
      parseIgnore(deepIgnore, "sub/deep"),
      parseIgnore(cutOffIgnore, "cut-off"),
      parseIgnore(otherIgnore, "other"),
    ];

    const cases: OracleCase[] = [
      // info/exclude vs root .gitignore
      { relPath: "old.bak", isDir: false },
      { relPath: "sub/old.bak", isDir: false },
      { relPath: "info-only.txt", isDir: false },
      { relPath: "secret.env", isDir: false },
      { relPath: "sub/secret.env", isDir: false },
      // root vs sub vs sub/deep
      { relPath: "keep.tmp", isDir: false },
      { relPath: "sub/keep.tmp", isDir: false },
      { relPath: "sub/drop.tmp", isDir: false },
      { relPath: "sub/deep/keep.tmp", isDir: false },
      { relPath: "sub/local-only.txt", isDir: false },
      { relPath: "sub/deep/local-only.txt", isDir: false },
      { relPath: "local-only.txt", isDir: false },
      { relPath: "sub/sub-rule.dat", isDir: false },
      { relPath: "sub/deep/sub-rule.dat", isDir: false },
      { relPath: "sub/deep/x.deep", isDir: false },
      { relPath: "sub/x.deep", isDir: false },
      // sibling isolation
      { relPath: "other/a.other", isDir: false },
      { relPath: "sub/a.other", isDir: false },
      // excluded parent directory blocks subdir .gitignore re-inclusion
      { relPath: "cut-off", isDir: true },
      { relPath: "cut-off/never-reachable.txt", isDir: false },
    ];

    assertMatchesGitOracle(repo, stack, cases);
  });

  it("handles pathological wildcard inputs in linear/polynomial time without backtracking and keeps module pure", () => {
    const evil = parseIgnore("*a*a*a*a*a*a*a*a*a*a*a*a*b\n**/**/**/**/**/**/needle.txt\n", "");
    const start = Date.now();
    expect(isIgnored([evil], `${"a".repeat(80)}c`, false)).toBe(false);
    expect(isIgnored([evil], `${"a".repeat(80)}b`, false)).toBe(true);
    expect(isIgnored([evil], `${"d/".repeat(40)}miss.txt`, false)).toBe(false);
    expect(isIgnored([evil], `${"d/".repeat(40)}needle.txt`, false)).toBe(true);
    expect(Date.now() - start).toBeLessThan(200);

    // Purity check: zero imports, zero child_process, zero RegExp#exec.
    const moduleSource = fs.readFileSync(
      path.resolve(import.meta.dirname, "../src/domain/code-mode-exec/git-read/gitignore.ts"),
      "utf8",
    );
    const imports = [...moduleSource.matchAll(/^\s*import\s+.*?from\s+["']([^"']+)["']/gm)].map((m) => m[1]);
    expect(imports).toEqual([]);
    expect(moduleSource).not.toMatch(/child_process/);
    expect(moduleSource).not.toMatch(/\.exec\(/);
  });
});
