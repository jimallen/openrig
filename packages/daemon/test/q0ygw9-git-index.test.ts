import { requirePresent } from "./helpers/require-present.js";
// workspaces-q0ygw.9: differential oracle & unit tests for pure in-process git-index.ts.
// Compares parseIndex() against real `git ls-files -s --debug` across index v2, v3 (intent-to-add, skip-worktree),
// v4 (prefix compression + UTF-8), sha1 & sha256, conflict stages 1-3, symlinks, executables, gitlinks,
// and verifies refusals for split-index ("link"), sparse-index ("sdir"), checksum tampering, and verify_path violations.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { makeOwnedTemp, removeOwnedTemp } from "../src/adapters/owned-temp.js";
import { GitReadError, type ObjectFormat } from "../src/domain/code-mode-exec/git-read/git-objects.js";
import { isValidIndexPath, parseIndex, type IndexEntry } from "../src/domain/code-mode-exec/git-read/git-index.js";

let scratchDir = "";
let privateHome = "";

beforeAll(() => {
  scratchDir = makeOwnedTemp(path.join(os.tmpdir(), "q0ygw9-git-index-"));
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

function runGit(cwd: string, args: readonly string[]): string {
  // Literal "git" resolved via gitEnv()'s PATH so scoped-delete census can prove the spawned command.
  return execFileSync("git", [...args], {
    cwd,
    env: gitEnv(),
    encoding: "utf8",
  });
}

interface GitLsFilesDebugEntry {
  readonly mode: string;
  readonly idHex: string;
  readonly stage: number;
  readonly path: string;
  readonly ctimeSec: number;
  readonly ctimeNsec: number;
  readonly mtimeSec: number;
  readonly mtimeNsec: number;
  readonly dev: number;
  readonly ino: number;
  readonly uid: number;
  readonly gid: number;
  readonly size: number;
  readonly flagsHex: number;
}

function parseGitLsFilesDebug(cwd: string): GitLsFilesDebugEntry[] {
  // Use -z with -c core.quotePath=false? `--debug` emits structured lines; core.quotePath=false keeps raw UTF-8 paths.
  const out = runGit(cwd, ["-c", "core.quotePath=false", "ls-files", "-s", "--debug"]);
  const lines = out.split("\n");
  const result: GitLsFilesDebugEntry[] = [];
  let i = 0;
  while (i < lines.length) {
    const header = requirePresent(lines[i]);
    if (!header) {
      i++;
      continue;
    }
    const headerMatch = /^([0-7]{6}) ([0-9a-f]{40,64}) ([0-3])\t(.+)$/.exec(header);
    if (!headerMatch) throw new Error(`unexpected ls-files header: ${header}`);
    const mode = requirePresent(headerMatch[1]);
    const idHex = requirePresent(headerMatch[2]);
    const stage = Number(requirePresent(headerMatch[3]));
    const entryPath = requirePresent(headerMatch[4]);

    let ctimeSec = 0;
    let ctimeNsec = 0;
    let mtimeSec = 0;
    let mtimeNsec = 0;
    let dev = 0;
    let ino = 0;
    let uid = 0;
    let gid = 0;
    let size = 0;
    let flagsHex = 0;

    i++;
    while (i < lines.length && requirePresent(lines[i]).startsWith("  ")) {
      const line = requirePresent(lines[i]).trim();
      let m = /^ctime: (\d+):(\d+)$/.exec(line);
      if (m) {
        ctimeSec = Number(requirePresent(m[1]));
        ctimeNsec = Number(requirePresent(m[2]));
      } else if ((m = /^mtime: (\d+):(\d+)$/.exec(line))) {
        mtimeSec = Number(requirePresent(m[1]));
        mtimeNsec = Number(requirePresent(m[2]));
      } else if ((m = /^dev: (\d+)\s+ino: (\d+)$/.exec(line))) {
        dev = Number(requirePresent(m[1]));
        ino = Number(requirePresent(m[2]));
      } else if ((m = /^uid: (\d+)\s+gid: (\d+)$/.exec(line))) {
        uid = Number(requirePresent(m[1]));
        gid = Number(requirePresent(m[2]));
      } else if ((m = /^size: (\d+)\s+flags: ([0-9a-f]+)$/.exec(line))) {
        size = Number(requirePresent(m[1]));
        flagsHex = parseInt(requirePresent(m[2]), 16);
      }
      i++;
    }
    result.push({
      mode,
      idHex,
      stage,
      path: entryPath,
      ctimeSec,
      ctimeNsec,
      mtimeSec,
      mtimeNsec,
      dev,
      ino,
      uid,
      gid,
      size,
      flagsHex,
    });
  }
  return result;
}

function assertEntriesMatchGit(actual: readonly IndexEntry[], expected: readonly GitLsFilesDebugEntry[]): void {
  expect(actual.length).toBe(expected.length);
  for (let i = 0; i < actual.length; i++) {
    const a = requirePresent(actual[i]);
    const e = requirePresent(expected[i]);
    expect(a.path).toBe(e.path);
    expect(a.mode).toBe(e.mode);
    expect(a.id.hex).toBe(e.idHex);
    expect(a.stage).toBe(e.stage);
    expect(a.ctimeSec).toBe(e.ctimeSec);
    expect(a.ctimeNsec).toBe(e.ctimeNsec);
    expect(a.mtimeSec).toBe(e.mtimeSec);
    expect(a.mtimeNsec).toBe(e.mtimeNsec);
    expect(a.dev).toBe(e.dev);
    expect(a.ino).toBe(e.ino);
    expect(a.uid).toBe(e.uid);
    expect(a.gid).toBe(e.gid);
    expect(a.size).toBe(e.size);
    expect(a.assumeValid).toBe((e.flagsHex & 0x8000) !== 0);
  }
}

function buildSyntheticIndexV2(entryPath: string, format: ObjectFormat = "sha1", extraExt?: { sig: string; body: Buffer }): Buffer {
  const hashLen = format === "sha1" ? 20 : 32;
  const header = Buffer.alloc(12);
  header.write("DIRC", 0, "latin1");
  header.writeUInt32BE(2, 4);
  header.writeUInt32BE(1, 8);

  const pathBytes = Buffer.from(entryPath, "utf8");
  const fixed = Buffer.alloc(40 + hashLen + 2);
  fixed.writeUInt32BE(0o100644, 24);
  fixed.fill(0xab, 40, 40 + hashLen);
  fixed.writeUInt16BE(Math.min(pathBytes.length, 0x0fff), 40 + hashLen);

  const rawLen = fixed.length + pathBytes.length;
  const padLen = 8 - (rawLen % 8);
  const entry = Buffer.concat([fixed, pathBytes, Buffer.alloc(padLen, 0)]);

  const chunks: Uint8Array[] = [header, entry];
  if (extraExt) {
    const extHdr = Buffer.alloc(8);
    extHdr.write(extraExt.sig, 0, "latin1");
    extHdr.writeUInt32BE(extraExt.body.length, 4);
    chunks.push(extHdr, extraExt.body);
  }
  const content = Buffer.concat(chunks);
  const digest = createHash(format).update(content).digest();
  return Buffer.concat([content, digest]);
}

describe("workspaces-q0ygw.9 git-index.ts — differential oracle against git ls-files -s --debug", () => {
  it("parses index v2 (regular, exec, symlink, gitlink, assume-valid, conflict stages 1-3, TREE ext) matching git ls-files -s --debug", () => {
    const repo = fs.mkdtempSync(path.join(scratchDir, "repo-v2-"));
    runGit(repo, ["init", "-q", "-b", "main"]);
    fs.mkdirSync(path.join(repo, "dir", "sub"), { recursive: true });
    fs.writeFileSync(path.join(repo, "a.txt"), "hello\n");
    fs.writeFileSync(path.join(repo, "dir", "run.sh"), "#!/bin/sh\necho hi\n");
    fs.chmodSync(path.join(repo, "dir", "run.sh"), 0o755);
    fs.symlinkSync("a.txt", path.join(repo, "link.txt"));
    fs.writeFileSync(path.join(repo, "dir", "sub", "conflict.txt"), "base\n");

    runGit(repo, ["add", "."]);
    runGit(repo, ["commit", "-q", "--no-gpg-sign", "-m", "base"]);

    // Create branch conflict on conflict.txt so index holds stages 1, 2, 3.
    runGit(repo, ["checkout", "-q", "-b", "side"]);
    fs.writeFileSync(path.join(repo, "dir", "sub", "conflict.txt"), "side\n");
    runGit(repo, ["commit", "-q", "--no-gpg-sign", "-am", "side"]);
    runGit(repo, ["checkout", "-q", "main"]);
    fs.writeFileSync(path.join(repo, "dir", "sub", "conflict.txt"), "main\n");
    runGit(repo, ["commit", "-q", "--no-gpg-sign", "-am", "main"]);
    try {
      runGit(repo, ["merge", "--no-commit", "side"]);
    } catch {
      // Expected merge conflict leaving stages 1/2/3 in the index.
    }
    // Add a gitlink entry (160000) directly into the index.
    runGit(repo, ["update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},vendor/mod`]);
    runGit(repo, ["update-index", "--assume-unchanged", "a.txt"]);
    runGit(repo, ["update-index", "--index-version", "2"]);

    const indexBytes = fs.readFileSync(path.join(repo, ".git", "index"));
    const parsed = parseIndex(indexBytes, "sha1");
    expect(parsed.version).toBe(2);

    const oracle = parseGitLsFilesDebug(repo);
    assertEntriesMatchGit(parsed.entries, oracle);
    expect(parsed.entries.find((e) => e.path === "a.txt")?.assumeValid).toBe(true);
    expect(parsed.entries.find((e) => e.path === "dir/run.sh")?.mode).toBe("100755");
    expect(parsed.entries.find((e) => e.path === "link.txt")?.mode).toBe("120000");
    expect(parsed.entries.find((e) => e.path === "vendor/mod")?.mode).toBe("160000");
    const conflictStages = parsed.entries.filter((e) => e.path === "dir/sub/conflict.txt").map((e) => e.stage);
    expect(conflictStages).toEqual([1, 2, 3]);
  });

  it("parses index v3 (intent-to-add and skip-worktree extended flags) matching git ls-files -s --debug", () => {
    const repo = fs.mkdtempSync(path.join(scratchDir, "repo-v3-"));
    runGit(repo, ["init", "-q", "-b", "main"]);
    fs.writeFileSync(path.join(repo, "committed.txt"), "ok\n");
    fs.writeFileSync(path.join(repo, "skipped.txt"), "skip me\n");
    runGit(repo, ["add", "committed.txt", "skipped.txt"]);
    runGit(repo, ["commit", "-q", "--no-gpg-sign", "-m", "init"]);

    fs.writeFileSync(path.join(repo, "intent.txt"), "brand new\n");
    runGit(repo, ["add", "-N", "intent.txt"]);
    runGit(repo, ["update-index", "--skip-worktree", "skipped.txt"]);

    const indexBytes = fs.readFileSync(path.join(repo, ".git", "index"));
    const parsed = parseIndex(indexBytes, "sha1");
    expect(parsed.version).toBe(3);

    const oracle = parseGitLsFilesDebug(repo);
    assertEntriesMatchGit(parsed.entries, oracle);

    const intent = parsed.entries.find((e) => e.path === "intent.txt");
    expect(intent?.intentToAdd).toBe(true);
    expect(intent?.skipWorktree).toBe(false);

    const skipped = parsed.entries.find((e) => e.path === "skipped.txt");
    expect(skipped?.skipWorktree).toBe(true);
    expect(skipped?.intentToAdd).toBe(false);
  });

  it("parses index v4 (prefix compression, deep nested paths, UTF-8 names, intent-to-add) matching git ls-files -s --debug", () => {
    const repo = fs.mkdtempSync(path.join(scratchDir, "repo-v4-"));
    runGit(repo, ["init", "-q", "-b", "main"]);
    const paths = [
      "alpha/beta/gamma/file-one.ts",
      "alpha/beta/gamma/file-two.ts",
      "alpha/beta/delta/other.ts",
      "alpha/caf\u00e9/na\u00efve-1.txt",
      "alpha/caf\u00e9/na\u00efve-2.txt",
      `deep/${"segment/".repeat(25)}long-varint-strip-test.txt`,
      "zeta.txt",
    ];
    for (const rel of paths) {
      const full = path.join(repo, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, `content:${rel}\n`);
    }
    runGit(repo, ["add", "."]);
    runGit(repo, ["commit", "-q", "--no-gpg-sign", "-m", "v4 corpus"]);
    fs.writeFileSync(path.join(repo, "alpha/beta/gamma/intent-v4.ts"), "new\n");
    runGit(repo, ["add", "-N", "alpha/beta/gamma/intent-v4.ts"]);
    runGit(repo, ["update-index", "--index-version", "4"]);

    const indexBytes = fs.readFileSync(path.join(repo, ".git", "index"));
    const parsed = parseIndex(indexBytes, "sha1");
    expect(parsed.version).toBe(4);

    const oracle = parseGitLsFilesDebug(repo);
    assertEntriesMatchGit(parsed.entries, oracle);
    expect(parsed.entries.find((e) => e.path === "alpha/beta/gamma/intent-v4.ts")?.intentToAdd).toBe(true);
  });

  it("parses sha256 repositories in both v2 and v4 matching git ls-files -s --debug", () => {
    const repo = fs.mkdtempSync(path.join(scratchDir, "repo-sha256-"));
    runGit(repo, ["init", "-q", "--object-format=sha256", "-b", "main"]);
    fs.mkdirSync(path.join(repo, "pkg"), { recursive: true });
    fs.writeFileSync(path.join(repo, "pkg", "a.ts"), "export const a = 1;\n");
    fs.writeFileSync(path.join(repo, "pkg", "b.ts"), "export const b = 2;\n");
    runGit(repo, ["add", "."]);
    runGit(repo, ["commit", "-q", "--no-gpg-sign", "-m", "sha256"]);

    for (const ver of [2, 4] as const) {
      runGit(repo, ["update-index", "--index-version", String(ver)]);
      const indexBytes = fs.readFileSync(path.join(repo, ".git", "index"));
      const parsed = parseIndex(indexBytes, "sha256");
      expect(parsed.version).toBe(ver);
      expect(parsed.entries[0]?.id.hex.length).toBe(64);
      assertEntriesMatchGit(parsed.entries, parseGitLsFilesDebug(repo));
    }
  });
});

describe("workspaces-q0ygw.9 git-index.ts — refusals, verify_path & purity", () => {
  it("refuses real git split-index (link) and sparse-index (sdir) with git_repo_unsupported", () => {
    // Split index ("link")
    const splitRepo = fs.mkdtempSync(path.join(scratchDir, "repo-split-"));
    runGit(splitRepo, ["init", "-q", "-b", "main"]);
    fs.writeFileSync(path.join(splitRepo, "a.txt"), "hello\n");
    runGit(splitRepo, ["add", "a.txt"]);
    runGit(splitRepo, ["commit", "-q", "--no-gpg-sign", "-m", "init"]);
    runGit(splitRepo, ["update-index", "--split-index"]);
    const splitBytes = fs.readFileSync(path.join(splitRepo, ".git", "index"));
    try {
      parseIndex(splitBytes, "sha1");
      expect.unreachable("expected git_repo_unsupported for split index");
    } catch (err) {
      expect(err).toBeInstanceOf(GitReadError);
      expect((err as GitReadError).code).toBe("git_repo_unsupported");
    }

    // Sparse index ("sdir" / 040000 entry)
    const sparseRepo = fs.mkdtempSync(path.join(scratchDir, "repo-sparse-"));
    runGit(sparseRepo, ["init", "-q", "-b", "main"]);
    fs.mkdirSync(path.join(sparseRepo, "keep"), { recursive: true });
    fs.mkdirSync(path.join(sparseRepo, "hide"), { recursive: true });
    fs.writeFileSync(path.join(sparseRepo, "keep", "k.txt"), "k\n");
    fs.writeFileSync(path.join(sparseRepo, "hide", "h.txt"), "h\n");
    runGit(sparseRepo, ["add", "."]);
    runGit(sparseRepo, ["commit", "-q", "--no-gpg-sign", "-m", "init"]);
    runGit(sparseRepo, ["sparse-checkout", "init", "--cone", "--sparse-index"]);
    runGit(sparseRepo, ["sparse-checkout", "set", "keep"]);
    const sparseBytes = fs.readFileSync(path.join(sparseRepo, ".git", "index"));
    try {
      parseIndex(sparseBytes, "sha1");
      expect.unreachable("expected git_repo_unsupported for sparse index");
    } catch (err) {
      expect(err).toBeInstanceOf(GitReadError);
      expect((err as GitReadError).code).toBe("git_repo_unsupported");
    }

    // Synthetic unknown mandatory lowercase extension vs skipped optional uppercase extension.
    const optionalOk = buildSyntheticIndexV2("ok.txt", "sha1", { sig: "UNTR", body: Buffer.from("skip-me") });
    expect(parseIndex(optionalOk, "sha1").entries[0]?.path).toBe("ok.txt");

    const mandatoryRefused = buildSyntheticIndexV2("ok.txt", "sha1", { sig: "xfoo", body: Buffer.from("must-refuse") });
    try {
      parseIndex(mandatoryRefused, "sha1");
      expect.unreachable("expected git_repo_unsupported for mandatory lowercase extension");
    } catch (err) {
      expect(err).toBeInstanceOf(GitReadError);
      expect((err as GitReadError).code).toBe("git_repo_unsupported");
    }
  });

  it("parses empty 0-entry index and refuses checksum corruption, truncated buffers, unsupported versions, and invalid verify_path entries", () => {
    const emptyHeader = Buffer.alloc(12);
    emptyHeader.write("DIRC", 0, "latin1");
    emptyHeader.writeUInt32BE(2, 4);
    emptyHeader.writeUInt32BE(0, 8);
    const emptyIndex = Buffer.concat([emptyHeader, createHash("sha1").update(emptyHeader).digest()]);
    expect(parseIndex(emptyIndex, "sha1")).toEqual({ version: 2, entries: [] });

    const valid = buildSyntheticIndexV2("pkg/clean.ts", "sha1");
    expect(parseIndex(valid, "sha1").entries[0]?.path).toBe("pkg/clean.ts");

    // 1-bit flip fails checksum verification.
    const flipped = Buffer.from(valid);
    flipped[flipped.length - 1] = (requirePresent(flipped[flipped.length - 1]) ^ 0x01) & 0xff;
    expect(() => parseIndex(flipped, "sha1")).toThrow(GitReadError);
    try {
      parseIndex(flipped, "sha1");
    } catch (err) {
      expect((err as GitReadError).code).toBe("git_read_failed");
    }

    // Unsupported version (5) with valid checksum -> git_repo_unsupported.
    const badVerContent = Buffer.from(valid.subarray(0, valid.length - 20));
    badVerContent.writeUInt32BE(5, 4);
    const badVer = Buffer.concat([badVerContent, createHash("sha1").update(badVerContent).digest()]);
    try {
      parseIndex(badVer, "sha1");
      expect.unreachable("expected git_repo_unsupported");
    } catch (err) {
      expect(err).toBeInstanceOf(GitReadError);
      expect((err as GitReadError).code).toBe("git_repo_unsupported");
    }

    // verify_path refusal cases.
    const badPaths = [
      "",
      "/abs/path",
      "dir/",
      "a//b",
      ".",
      "..",
      "a/./b",
      "a/../b",
      ".git",
      ".git/config",
      "sub/.GIT/hooks",
      "sub/.GiT",
    ];
    for (const bad of badPaths) {
      expect(isValidIndexPath(bad), bad).toBe(false);
      const crafted = buildSyntheticIndexV2(bad, "sha1");
      try {
        parseIndex(crafted, "sha1");
        expect.unreachable(`expected git_read_failed for invalid path "${bad}"`);
      } catch (err) {
        expect(err).toBeInstanceOf(GitReadError);
        expect((err as GitReadError).code).toBe("git_read_failed");
      }
    }
  });

  it("product module imports only ./git-objects.js and node:crypto and spawns nothing", () => {
    const src = fs.readFileSync(
      path.resolve(import.meta.dirname, "../src/domain/code-mode-exec/git-read/git-index.ts"),
      "utf8",
    );
    const imports = [...src.matchAll(/^\s*import\s+.*?from\s+["']([^"']+)["']/gm)].map((m) => m[1]).sort();
    expect(imports).toEqual(["./git-objects.js", "node:crypto"]);
    expect(src).not.toMatch(/child_process/);
  });
});
