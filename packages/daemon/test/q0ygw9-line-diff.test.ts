// workspaces-q0ygw.9: differential oracle & unit tests for pure in-process line-diff.ts.
// Compares diffHunks() byte-for-byte against `git diff --no-index -U<n>` (from the first "@@" on)
// and lineCounts() against `git diff --no-index --numstat` under a clean env -i / private HOME / GIT_CONFIG_NOSYSTEM=1.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GitReadError } from "../src/domain/code-mode-exec/git-read/git-objects.js";
import {
  BINARY_SNIFF_BYTES,
  diffHunks,
  isBinaryContent,
  lineCounts,
  type Hunk,
} from "../src/domain/code-mode-exec/git-read/line-diff.js";

let scratchDir = "";
let privateHome = "";
let gitBin = "git";

function resolveGitBinary(): string {
  for (const candidate of ["/opt/homebrew/bin/git", "/usr/local/bin/git", "/usr/bin/git"]) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return "git";
}

beforeAll(() => {
  scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), "q0ygw9-line-diff-"));
  privateHome = path.join(scratchDir, "home");
  fs.mkdirSync(privateHome, { recursive: true });
  gitBin = resolveGitBinary();
});

afterAll(() => {
  fs.rmSync(scratchDir, { recursive: true, force: true });
});

function gitEnv(): NodeJS.ProcessEnv {
  return {
    PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
    HOME: privateHome,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    LC_ALL: "C",
  };
}

function runGitDiffNoIndex(oldBytes: Buffer, newBytes: Buffer, extraArgs: readonly string[]): string {
  const caseDir = fs.mkdtempSync(path.join(scratchDir, "case-"));
  const oldPath = path.join(caseDir, "a.txt");
  const newPath = path.join(caseDir, "b.txt");
  fs.writeFileSync(oldPath, oldBytes);
  fs.writeFileSync(newPath, newBytes);
  try {
    try {
      const out = execFileSync(gitBin, ["diff", "--no-index", "--no-color", "--no-ext-diff", ...extraArgs, "--", oldPath, newPath], {
        env: gitEnv(),
        encoding: "utf8",
        maxBuffer: 32 * 1024 * 1024,
      });
      return out;
    } catch (err: unknown) {
      // `git diff --no-index` exits 1 whenever files differ.
      const execErr = err as { status?: number; stdout?: string | Buffer };
      if (execErr.status === 1 && execErr.stdout !== undefined) {
        return typeof execErr.stdout === "string" ? execErr.stdout : execErr.stdout.toString("utf8");
      }
      throw err;
    }
  } finally {
    fs.rmSync(caseDir, { recursive: true, force: true });
  }
}

function gitHunksPortion(oldBytes: Buffer, newBytes: Buffer, context: number): string {
  const full = runGitDiffNoIndex(oldBytes, newBytes, [`-U${String(context)}`]);
  const idx = full.indexOf("@@");
  return idx === -1 ? "" : full.slice(idx);
}

function gitNumstat(oldBytes: Buffer, newBytes: Buffer): { added: number; deleted: number } {
  const out = runGitDiffNoIndex(oldBytes, newBytes, ["--numstat"]).trim();
  if (!out) return { added: 0, deleted: 0 };
  const parts = out.split("\t");
  return { added: Number(parts[0]), deleted: Number(parts[1]) };
}

function fmtRange(start: number, count: number): string {
  return count === 1 ? String(start) : `${String(start)},${String(count)}`;
}

function renderHunks(hunks: readonly Hunk[]): string {
  if (hunks.length === 0) return "";
  const out: string[] = [];
  for (const h of hunks) {
    const fnSuffix = h.funcname.length > 0 ? ` ${h.funcname}` : "";
    out.push(`@@ -${fmtRange(h.oldStart, h.oldLines)} +${fmtRange(h.newStart, h.newLines)} @@${fnSuffix}`);
    for (const line of h.lines) out.push(line);
  }
  return `${out.join("\n")}\n`;
}

function assertMatchesGit(oldStr: string | Buffer, newStr: string | Buffer, contexts: readonly number[] = [3]): void {
  const oldBuf = Buffer.isBuffer(oldStr) ? oldStr : Buffer.from(oldStr, "utf8");
  const newBuf = Buffer.isBuffer(newStr) ? newStr : Buffer.from(newStr, "utf8");

  for (const context of contexts) {
    const expected = gitHunksPortion(oldBuf, newBuf, context);
    const actual = renderHunks(diffHunks(oldBuf, newBuf, { context }));
    expect(actual, `context=-U${String(context)}`).toBe(expected);
  }

  const expectedCounts = gitNumstat(oldBuf, newBuf);
  expect(lineCounts(oldBuf, newBuf)).toEqual(expectedCounts);
}

describe("workspaces-q0ygw.9 line-diff.ts — isBinaryContent", () => {
  it("matches git's 8000-byte NUL sniff boundary exactly", () => {
    expect(isBinaryContent(Buffer.alloc(0))).toBe(false);
    expect(isBinaryContent(Buffer.from("plain utf-8 text\nwith lines\n"))).toBe(false);
    expect(isBinaryContent(Buffer.from([0x00]))).toBe(true);

    const nulAt7999 = Buffer.alloc(BINARY_SNIFF_BYTES + 20, 0x61);
    nulAt7999[BINARY_SNIFF_BYTES - 1] = 0x00;
    expect(isBinaryContent(nulAt7999)).toBe(true);

    const nulAt8000 = Buffer.alloc(BINARY_SNIFF_BYTES + 20, 0x61);
    nulAt8000[BINARY_SNIFF_BYTES] = 0x00;
    expect(isBinaryContent(nulAt8000)).toBe(false);
  });
});

describe("workspaces-q0ygw.9 line-diff.ts — differential oracle against git diff --no-index", () => {
  it("matches git on empty, identical, and single-line files across U0/U3/U10", () => {
    assertMatchesGit("", "", [0, 3, 10]);
    assertMatchesGit("hello\n", "hello\n", [0, 3, 10]);
    assertMatchesGit("", "a\n", [0, 3, 10]);
    assertMatchesGit("a\n", "", [0, 3, 10]);
    assertMatchesGit("", "a\nb\nc\n", [0, 3, 10]);
    assertMatchesGit("a\nb\nc\n", "", [0, 3, 10]);
    assertMatchesGit("", "no-nl", [0, 3, 10]);
    assertMatchesGit("no-nl", "", [0, 3, 10]);
  });

  it("matches git on missing trailing newlines in every combination", () => {
    assertMatchesGit("a\nb\n", "a\nb", [0, 3, 10]);
    assertMatchesGit("a\nb", "a\nb\n", [0, 3, 10]);
    assertMatchesGit("a\nb", "a\nB", [0, 3, 10]);
    assertMatchesGit("a\nb\nc\nd\ne", "a\nB\nc\nd\ne", [0, 3, 10]);
    assertMatchesGit("a\nb\nc\nd\ne\n", "a\nB\nc\nd\ne", [0, 3, 10]);
    assertMatchesGit("x", "y", [0, 3, 10]);
    assertMatchesGit("x\n", "y", [0, 3, 10]);
    assertMatchesGit("x", "y\n", [0, 3, 10]);
  });

  it("matches git on CRLF files and CRLF-to-LF conversions", () => {
    assertMatchesGit(
      "fn_hdr   \r\n  line1\r\n  line2\r\n  line3\r\n  line4\r\n  old\r\n",
      "fn_hdr   \r\n  line1\r\n  line2\r\n  line3\r\n  line4\r\n  new\r\n",
      [0, 3, 10],
    );
    assertMatchesGit("a\r\nb\r\nc\r\n", "a\nb\r\nc\n", [0, 3, 10]);
  });

  it("matches git's indent heuristic on ambiguous slides (functions, braces, Python blocks, blanks, SOF/EOF)", () => {
    // Classic git indent-heuristic test: inserting a new function between two functions sharing blank + "}".
    const cOld = [
      "void first() {",
      "    do_a();",
      "}",
      "",
      "void third() {",
      "    do_c();",
      "}",
      "",
    ].join("\n");
    const cNew = [
      "void first() {",
      "    do_a();",
      "}",
      "",
      "void second() {",
      "    do_b();",
      "}",
      "",
      "void third() {",
      "    do_c();",
      "}",
      "",
    ].join("\n");
    assertMatchesGit(cOld, cNew, [0, 3, 10]);
    assertMatchesGit(cNew, cOld, [0, 3, 10]);

    // Nested if/else block with identical closing braces.
    const nestedOld = [
      "function check(x: number) {",
      "  if (x > 0) {",
      "    log('pos');",
      "  }",
      "  return x;",
      "}",
      "",
    ].join("\n");
    const nestedNew = [
      "function check(x: number) {",
      "  if (x > 0) {",
      "    log('pos');",
      "  }",
      "  if (x < 0) {",
      "    log('neg');",
      "  }",
      "  return x;",
      "}",
      "",
    ].join("\n");
    assertMatchesGit(nestedOld, nestedNew, [0, 3, 10]);
    assertMatchesGit(nestedNew, nestedOld, [0, 3, 10]);

    // Python indentation blocks with blank lines and outdent/dedent.
    const pyOld = [
      "class Worker:",
      "    def step_one(self):",
      "        return 1",
      "",
      "    def step_three(self):",
      "        return 3",
      "",
    ].join("\n");
    const pyNew = [
      "class Worker:",
      "    def step_one(self):",
      "        return 1",
      "",
      "    def step_two(self):",
      "        return 2",
      "",
      "    def step_three(self):",
      "        return 3",
      "",
    ].join("\n");
    assertMatchesGit(pyOld, pyNew, [0, 3, 10]);
    assertMatchesGit(pyNew, pyOld, [0, 3, 10]);

    // Repeated lines at SOF / EOF and mid-file with multiple blank separators.
    const repOld = "\n\n  a\n  b\n\n  a\n  b\n\n";
    const repNew = "\n\n  a\n  b\n\n  a\n  b\n\n  a\n  b\n\n";
    assertMatchesGit(repOld, repNew, [0, 3, 10]);
    assertMatchesGit(repNew, repOld, [0, 3, 10]);

    // Tab-indented ambiguous block.
    const tabOld = "fn()\n{\n\tif (a) {\n\t\tfoo();\n\t}\n\treturn 0;\n}\n";
    const tabNew = "fn()\n{\n\tif (a) {\n\t\tfoo();\n\t}\n\tif (b) {\n\t\tbar();\n\t}\n\treturn 0;\n}\n";
    assertMatchesGit(tabOld, tabNew, [0, 3, 10]);
  });

  it("matches git on paired delete/insert alignment and multi-hunk merging across U0/U3/U10", () => {
    const oldLines: string[] = [];
    const newLines: string[] = [];
    for (let i = 1; i <= 40; i++) {
      const header = i % 10 === 1 ? `func_${String(i)}() {` : `  line_${String(i)}`;
      oldLines.push(header);
      if (i === 5) {
        newLines.push("  line_5_modified");
      } else if (i === 12) {
        newLines.push(header);
        newLines.push("  inserted_after_12");
      } else if (i === 17) {
        // deleted
      } else if (i === 35) {
        newLines.push("  line_35_a");
        newLines.push("  line_35_b");
      } else {
        newLines.push(header);
      }
    }
    assertMatchesGit(`${oldLines.join("\n")}\n`, `${newLines.join("\n")}\n`, [0, 1, 3, 10]);
  });

  it("matches git's default funcname rule (letter, '_', '$', skipping indented/symbol lines, 80-byte cap)", () => {
    const oldText = [
      "123_not_a_funcname",
      "  indented_not_a_funcname",
      "# comment_not_a_funcname",
      "_underscore_func(a, b)   ",
      "  1",
      "  2",
      "  3",
      "  4",
      "  old_a",
      "$dollar_func() {",
      "  1",
      "  2",
      "  3",
      "  4",
      "  old_b",
      `function ${"x".repeat(100)}   `,
      "  1",
      "  2",
      "  3",
      "  4",
      "  old_c",
      "",
    ].join("\n");
    const newText = oldText
      .replace("  old_a", "  new_a")
      .replace("  old_b", "  new_b")
      .replace("  old_c", "  new_c");
    assertMatchesGit(oldText, newText, [0, 3]);
  });

  it("matches git on long ambiguous slides (>100 identical lines) and large files (5,000 lines)", () => {
    // Slide distance > 100 identical lines.
    const repeated = Array.from({ length: 130 }, () => "  same").join("\n") + "\n";
    assertMatchesGit(repeated, `${repeated}  same\n  same\n`, [0, 3]);

    // Large 5,000-line file with scattered edits, insertions, and deletions.
    const bigOld: string[] = [];
    const bigNew: string[] = [];
    for (let i = 0; i < 5000; i++) {
      const line = i % 250 === 0 ? `section_${String(i)}()` : `  item ${String(i)} value=${String(i * 7)}`;
      bigOld.push(line);
      if (i === 120 || i === 2500 || i === 4980) {
        bigNew.push(`  item ${String(i)} CHANGED`);
      } else if (i === 1000) {
        bigNew.push(line, "  extra_a", "  extra_b");
      } else if (i === 3333) {
        // deleted
      } else {
        bigNew.push(line);
      }
    }
    assertMatchesGit(`${bigOld.join("\n")}\n`, `${bigNew.join("\n")}\n`, [0, 3, 10]);
  });

  it("matches git byte-for-byte across a 50-case seeded fuzz corpus of indented blocks, blanks, and edits", () => {
    // Deterministic xorshift32 PRNG so failures are reproducible.
    let state = 0x9e3779b9;
    const nextU32 = (): number => {
      state ^= state << 13;
      state ^= state >>> 17;
      state ^= state << 5;
      return state >>> 0;
    };
    const pick = <T>(arr: readonly T[]): T => arr[nextU32() % arr.length]!;

    const vocab = [
      "",
      "  ",
      "fn_a() {",
      "fn_b() {",
      "  if (x) {",
      "    do_work();",
      "    return 1;",
      "  }",
      "\t\tinner();",
      "\t}",
      "}",
      "  # note",
      "_helper()",
      "$entry",
    ];

    for (let c = 0; c < 50; c++) {
      const len = 6 + (nextU32() % 25);
      const oldLines = Array.from({ length: len }, () => pick(vocab));
      const newLines = [...oldLines];
      const edits = 1 + (nextU32() % 5);
      for (let e = 0; e < edits; e++) {
        const op = nextU32() % 3;
        const pos = newLines.length === 0 ? 0 : nextU32() % newLines.length;
        if (op === 0) {
          // insert 1..3 lines
          const k = 1 + (nextU32() % 3);
          const ins = Array.from({ length: k }, () => pick(vocab));
          newLines.splice(pos, 0, ...ins);
        } else if (op === 1 && newLines.length > 0) {
          // delete 1..3 lines
          const k = 1 + (nextU32() % Math.min(3, newLines.length - pos));
          newLines.splice(pos, k);
        } else if (newLines.length > 0) {
          // replace 1 line
          newLines[pos] = pick(vocab);
        }
      }
      const oldNl = (nextU32() & 7) !== 0 ? "\n" : "";
      const newNl = (nextU32() & 7) !== 0 ? "\n" : "";
      const oldStr = oldLines.length === 0 ? "" : `${oldLines.join("\n")}${oldNl}`;
      const newStr = newLines.length === 0 ? "" : `${newLines.join("\n")}${newNl}`;
      assertMatchesGit(oldStr, newStr, [0, 3]);
    }
  });
});

describe("workspaces-q0ygw.9 line-diff.ts — budget cap & purity", () => {
  it("throws GitReadError(git_budget_exceeded) when input exceeds maxLines", () => {
    const big = Buffer.from("a\n".repeat(101), "utf8");
    const small = Buffer.from("a\n", "utf8");
    try {
      diffHunks(big, small, { context: 3, maxLines: 100 });
      expect.unreachable("expected git_budget_exceeded");
    } catch (err) {
      expect(err).toBeInstanceOf(GitReadError);
      expect((err as GitReadError).code).toBe("git_budget_exceeded");
    }
    try {
      lineCounts(small, big, 100);
      expect.unreachable("expected git_budget_exceeded");
    } catch (err) {
      expect(err).toBeInstanceOf(GitReadError);
      expect((err as GitReadError).code).toBe("git_budget_exceeded");
    }
  });

  it("product module imports only ./git-objects.js and spawns nothing", () => {
    const src = fs.readFileSync(
      path.resolve(import.meta.dirname, "../src/domain/code-mode-exec/git-read/line-diff.ts"),
      "utf8",
    );
    const imports = [...src.matchAll(/^\s*import\s+.*?from\s+["']([^"']+)["']/gm)].map((m) => m[1]);
    expect(imports).toEqual(["./git-objects.js"]);
    expect(src).not.toMatch(/child_process/);
  });
});
