// workspaces-q0ygw.9a: the object store, refs and revisions against real git as the oracle, over loose objects, packs with OFS and
// REF deltas, and sha256 repositories.
import { randomBytes } from "node:crypto";
import { readdirSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GitReadError, ObjectId } from "../src/domain/code-mode-exec/git-read/git-objects.js";
import { defaultAbbrevLength } from "../src/domain/code-mode-exec/git-read/history.js";
import { RefStore } from "../src/domain/code-mode-exec/git-read/refs.js";
import { Repository } from "../src/domain/code-mode-exec/git-read/repository.js";
import { resolveRev, resolveRevPath } from "../src/domain/code-mode-exec/git-read/revs.js";
import type { RepositoryFiles } from "../src/domain/code-mode-exec/git-read/repository-files.js";
import { dirRepositoryFiles, makeFixtureRepo, testBudget, versionedText, type FixtureRepo } from "./helpers/git-read-fixture.js";
import { nodeZlibInflater } from "../src/adapters/node-zlib-inflater.js";

/** History with branches, an annotated and a lightweight tag, a merge, a binary file and a nested tree. */
function buildHistory(repo: FixtureRepo): void {
  let when = 1_700_000_000;
  for (let v = 0; v < 6; v++) {
    repo.write("big.txt", versionedText(300, v));
    repo.write(`dir/sub/file${String(v % 3)}.txt`, `content ${String(v)}\n`);
    repo.commit(`commit ${String(v)}\n\nbody of ${String(v)}`, (when += 60));
  }
  repo.write("bin.dat", Buffer.from([0, 1, 2, 255, 0, 3]));
  repo.commit("binary", (when += 60));
  repo.git(["tag", "-a", "v1", "-m", "release one"]);
  repo.git(["tag", "light"]);
  repo.git(["checkout", "-q", "-b", "side", "HEAD~2"]);
  repo.write("side.txt", "side\n");
  repo.commit("side work", (when += 60));
  repo.git(["checkout", "-q", "main"]);
  repo.git(["merge", "-q", "--no-ff", "--no-edit", "side"]);
  repo.write("after.txt", "after\n");
  repo.commit("after merge", when + 60);
}

const REVS = ["HEAD", "@", "main", "side", "v1", "light", "HEAD~1", "HEAD^", "HEAD^1", "HEAD^2", "HEAD~1^2", "HEAD~3", "v1^{}", "v1^{commit}", "v1^{tree}", "HEAD^{tree}", "main~2^0", "refs/heads/side", "heads/main", "tags/v1"];

function allObjects(repo: FixtureRepo): { id: string; type: string }[] {
  return repo
    .git(["cat-file", "--batch-all-objects", "--batch-check=%(objectname) %(objecttype)"])
    .trim()
    .split("\n")
    .map((line) => {
      const [id = "", type = ""] = line.split(" ");
      return { id, type };
    });
}

function expectReaderMatchesGit(repo: FixtureRepo, format: "sha1" | "sha256"): void {
  const reader = Repository.open(dirRepositoryFiles(repo.gitDir), testBudget(), nodeZlibInflater);
  const objects = allObjects(repo);
  expect(objects.length).toBeGreaterThan(20);
  for (const { id, type } of objects) {
    const parsed = ObjectId.parse(id, format);
    if (!parsed) throw new Error(`git printed a malformed id ${id}`);
    const object = reader.read(parsed);
    expect(object.type, id).toBe(type);
    expect(object.body.equals(repo.gitBytes(["cat-file", type, id])), `${type} ${id} differs from git cat-file`).toBe(true);
  }
  // verify-sec N4: the header-only type agrees with git for every object, on a reader with nothing cached.
  const typed = Repository.open(dirRepositoryFiles(repo.gitDir), testBudget(), nodeZlibInflater);
  for (const { id, type } of objects) {
    const parsed = ObjectId.parse(id, format);
    if (!parsed) throw new Error(`git printed a malformed id ${id}`);
    expect(typed.objects.typeOf(parsed), id).toBe(type);
  }
  let refused = 0;
  for (const rev of REVS) {
    let expected: string | null;
    try {
      expected = repo.git(["rev-parse", "--verify", "-q", rev]).trim();
    } catch {
      expected = null;
    }
    if (expected === null) {
      refused++;
      expect(() => resolveRev(reader, rev), rev).toThrow(GitReadError);
    } else expect(resolveRev(reader, rev).hex, rev).toBe(expected);
  }
  expect(refused, "exactly HEAD^2 has no answer in git (HEAD is the commit after the merge)").toBe(1);
  expect(resolveRevPath(reader, "HEAD:dir/sub/file1.txt").id.hex).toBe(repo.git(["rev-parse", "HEAD:dir/sub/file1.txt"]).trim());
  const short = repo.git(["rev-parse", "--short=6", "HEAD~2"]).trim();
  expect(resolveRev(reader, short).hex).toBe(repo.git(["rev-parse", "HEAD~2"]).trim());
}

describe.each(["sha1", "sha256"] as const)("q0ygw.9a object store and revisions (%s)", (format) => {
  let repo: FixtureRepo;
  beforeAll(() => {
    repo = makeFixtureRepo({ format });
    buildHistory(repo);
  });
  afterAll(() => { repo.cleanup(); });

  it("reads every loose object and resolves every revision as git does", () => {
    expect(repo.git(["count-objects", "-v"])).toMatch(/^packs: 0$/m);
    expectReaderMatchesGit(repo, format);
  });

  it("reads every packed object with OFS deltas, and packed refs", () => {
    repo.git(["gc", "-q", "--aggressive", "--prune=now"]);
    expect(repo.git(["count-objects", "-v"])).toMatch(/^count: 0$/m);
    expect(repo.git(["verify-pack", "-v", ...packIdx(repo)])).toMatch(/chain length = [1-9]/);
    expectReaderMatchesGit(repo, format);
  });

  it("reads every packed object with REF deltas", () => {
    repo.git(["-c", "repack.useDeltaBaseOffset=false", "repack", "-q", "-a", "-d", "-f"]);
    const verify = repo.git(["verify-pack", "-v", ...packIdx(repo)]);
    expect(verify).toMatch(/chain length = [1-9]/);
    expectReaderMatchesGit(repo, format);
  });
});

function packIdx(repo: FixtureRepo): string[] {
  const dir = path.join(repo.gitDir, "objects", "pack");
  return readdirSync(dir).filter((name) => name.endsWith(".idx")).map((name) => path.join(dir, name));
}

describe("q0ygw.9a revisions the reader refuses", () => {
  let repo: FixtureRepo;
  beforeAll(() => {
    repo = makeFixtureRepo();
    buildHistory(repo);
  });
  afterAll(() => { repo.cleanup(); });

  it.each(["HEAD@{1}", ":/commit", "-n", "HEAD..main", ":big.txt", "nosuchref", "HEAD~99", "HEAD^3", "abc"])("refuses %s with a named error", (rev) => {
    const reader = Repository.open(dirRepositoryFiles(repo.gitDir), testBudget(), nodeZlibInflater);
    const call = (): unknown => (rev.includes(":") && !rev.startsWith(":/") ? resolveRevPath(reader, rev) : resolveRev(reader, rev));
    expect(call).toThrow(GitReadError);
    try {
      call();
    } catch (error) {
      expect(error instanceof GitReadError ? error.code : "").toBe("git_rev_invalid");
    }
  });
});

describe("q0ygw.9a default abbreviation length", () => {
  // git's rule: ceil((msb(count) + 1) / 2) digits, at least 7, where count is the number of PACKED objects. Measured on
  // git 2.55.0 (2026-12-15): 16,403 reachable objects gave 7 digits while loose and 8 once packed.
  it.each([
    [0, 7],
    [3, 7],
    [16_383, 7],
    [16_384, 8],
    [65_535, 8],
    [65_536, 9],
    [16_403, 8],
  ])("gives %i packed objects %i digits", (count, digits) => {
    expect(defaultAbbrevLength(count)).toBe(digits);
  });
});

/** A RepositoryFiles that counts, per file, the bytes it returned and how often the whole file was read. */
function countingFiles(inner: RepositoryFiles): { files: RepositoryFiles; bytes: Map<string, number>; wholeReads: Map<string, number> } {
  const bytes: Map<string, number> = new Map();
  const wholeReads: Map<string, number> = new Map();
  const add = (rel: string, n: number): void => {
    bytes.set(rel, (bytes.get(rel) ?? 0) + n);
  };
  const files: RepositoryFiles = {
    readGitFile(rel, maxBytes) {
      const out = inner.readGitFile(rel, maxBytes);
      wholeReads.set(rel, (wholeReads.get(rel) ?? 0) + 1);
      if (out) add(rel, out.length);
      return out;
    },
    readGitRange(rel, offset, length) {
      const out = inner.readGitRange(rel, offset, length);
      add(rel, out.length);
      return out;
    },
    gitFileSize: (rel) => inner.gitFileSize(rel),
    gitFileMtime: (rel) => inner.gitFileMtime(rel),
    listGitDir: (rel, maxEntries) => inner.listGitDir(rel, maxEntries),
  };
  return { files, bytes, wholeReads };
}

// verify-sec N4: resolving a revision that names a blob by id reads the object's header, not the object. Pinned by the bytes
// read, not by time: a 512 KiB incompressible blob, refused by full id and by short id, loose and packed.
describe("q0ygw.9a N4: refusing a blob named by id reads only its header", () => {
  let repo: FixtureRepo;
  let blob: ObjectId;
  const BIG = 512 * 1024;
  beforeAll(() => {
    repo = makeFixtureRepo();
    repo.write("big.bin", randomBytes(BIG));
    repo.commit("a big incompressible blob", 1_700_000_000);
    const parsed = ObjectId.parse(repo.git(["rev-parse", "HEAD:big.bin"]).trim(), "sha1");
    if (!parsed) throw new Error("no blob id");
    blob = parsed;
  });
  afterAll(() => { repo.cleanup(); });

  function refuse(rev: string): { bytes: Map<string, number>; wholeReads: Map<string, number> } {
    const counted = countingFiles(dirRepositoryFiles(repo.gitDir));
    const reader = Repository.open(counted.files, testBudget(), nodeZlibInflater);
    expect(() => resolveRev(reader, rev)).toThrow(GitReadError);
    return counted;
  }

  function control(): Map<string, number> {
    const counted = countingFiles(dirRepositoryFiles(repo.gitDir));
    expect(Repository.open(counted.files, testBudget(), nodeZlibInflater).read(blob).body.length).toBe(BIG);
    return counted.bytes;
  }

  it("loose: at most the header windows of the object file, never the whole file", () => {
    const rel = `objects/${blob.hex.slice(0, 2)}/${blob.hex.slice(2)}`;
    expect(control().get(rel) ?? 0, "control: a full read is seen by the instrument").toBeGreaterThan(BIG);
    for (const rev of [blob.hex, blob.hex.slice(0, 12)]) {
      const { bytes, wholeReads } = refuse(rev);
      expect(wholeReads.get(rel) ?? 0, rev).toBe(0);
      expect(bytes.get(rel) ?? 0, rev).toBeLessThanOrEqual(32 + 128 + 512);
      expect(bytes.get(rel) ?? 0, `${rev}: the header was read`).toBeGreaterThan(0);
    }
  });

  it("packed: at most a pack entry header of the pack, never the entry", () => {
    repo.git(["repack", "-q", "-a", "-d"]);
    expect(repo.git(["count-objects", "-v"])).toMatch(/^count: 0$/m);
    const full = control();
    const pack = [...full.keys()].find((rel) => rel.endsWith(".pack"));
    expect(pack, "control: the pack is read").toBeDefined();
    expect(full.get(pack ?? "") ?? 0, "control: a full read is seen by the instrument").toBeGreaterThan(BIG);
    for (const rev of [blob.hex, blob.hex.slice(0, 12)]) {
      const { bytes, wholeReads } = refuse(rev);
      expect(wholeReads.get(pack ?? "") ?? 0, rev).toBe(0);
      expect(bytes.get(pack ?? "") ?? 0, rev).toBeLessThanOrEqual(12 + 48);
    }
  });
});

// workspaces-39r49 L716 (q0ygw.9a verify-sec survivor A13): exact symref depth boundary (MAX_SYMREF_DEPTH = 5) and cycle refusal.
describe("q0ygw.9a A13: RefStore symref depth cap and loop refusal (L716)", () => {
  it("follows chains up to depth 5 and refuses depth 6 and cycles on both resolve and symbolicTarget", () => {
    const targetHex = "a".repeat(40);
    const refFiles: Readonly<Record<string, string>> = {
      "refs/heads/target": `${targetHex}\n`,
      "refs/heads/d1": "ref: refs/heads/target\n",
      "refs/heads/d2": "ref: refs/heads/d1\n",
      "refs/heads/d3": "ref: refs/heads/d2\n",
      "refs/heads/d4": "ref: refs/heads/d3\n",
      "refs/heads/d5": "ref: refs/heads/d4\n",
      "refs/heads/d6": "ref: refs/heads/d5\n",
      "refs/heads/loop-a": "ref: refs/heads/loop-b\n",
      "refs/heads/loop-b": "ref: refs/heads/loop-a\n",
    };
    const fakeFiles: RepositoryFiles = {
      readGitFile(rel) {
        const content = refFiles[rel];
        return content === undefined ? null : Buffer.from(content, "utf8");
      },
      readGitRange() {
        throw new Error("unused in RefStore test");
      },
      gitFileSize(rel) {
        const content = refFiles[rel];
        return content === undefined ? null : Buffer.byteLength(content, "utf8");
      },
      gitFileMtime() {
        return null;
      },
      listGitDir() {
        return null;
      },
    };

    const refs = new RefStore(fakeFiles, "sha1");

    // Positive control at exact cap (depth 5): both resolve and symbolicTarget succeed.
    expect(refs.resolve("refs/heads/d5")?.hex).toBe(targetHex);
    expect(refs.symbolicTarget("refs/heads/d5")).toBe("refs/heads/target");

    // Just over cap (depth 6) and a 2-node cycle: both resolve and symbolicTarget refuse with git_read_failed.
    for (const ref of ["refs/heads/d6", "refs/heads/loop-a"]) {
      for (const fn of [() => refs.resolve(ref), () => refs.symbolicTarget(ref)]) {
        let caught: unknown;
        try {
          fn();
        } catch (error) {
          caught = error;
        }
        expect(caught, ref).toBeInstanceOf(GitReadError);
        expect(caught instanceof GitReadError ? caught.code : "", ref).toBe("git_read_failed");
        expect(caught instanceof Error ? caught.message : "", ref).toContain("deeper than 5");
      }
    }
  });
});
