// workspaces-ov8jm: git packs refs and repacks objects while a reader is open. Before the reader calls something missing or unknown it
// looks at the current state on disk, whatever it listed earlier in the call. Each move happens at a fixed point of the read.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfinedRepositoryFiles } from "../src/adapters/confined-repository-files.js";
import { nodeZlibInflater } from "../src/adapters/node-zlib-inflater.js";
import { GitReadError, ObjectId } from "../src/domain/code-mode-exec/git-read/git-objects.js";
import { abbreviate } from "../src/domain/code-mode-exec/git-read/history.js";
import type { GitReadBudget, RepositoryFiles } from "../src/domain/code-mode-exec/git-read/repository-files.js";
import { Repository } from "../src/domain/code-mode-exec/git-read/repository.js";
import { resolveRev } from "../src/domain/code-mode-exec/git-read/revs.js";
import { runGitRead } from "../src/domain/code-mode-exec/git-read/verbs.js";
import { fixtureEnv, makeFixtureRepo, testBudget, versionedText, type FixtureRepo } from "./helpers/git-read-fixture.js";

const PACK_DIR = "objects/pack";
const START = 1_700_000_000;

/** The adapter the product reads through, with a chance to act at each file access: `before` runs first, `after` once it has answered. */
function watchedFiles(repo: FixtureRepo, on: { readonly before?: (access: string) => void; readonly after?: (access: string) => void }): RepositoryFiles {
  const inner = ConfinedRepositoryFiles.open(repo.root);
  const watch = <T>(access: string, read: () => T): T => {
    on.before?.(access);
    const answer = read();
    on.after?.(access);
    return answer;
  };
  return {
    readGitFile: (rel, maxBytes) => watch(`read ${rel}`, () => inner.readGitFile(rel, maxBytes)),
    readGitRange: (rel, offset, length) => watch(`range ${rel}`, () => inner.readGitRange(rel, offset, length)),
    gitFileSize: (rel) => watch(`size ${rel}`, () => inner.gitFileSize(rel)),
    gitFileMtime: (rel) => watch(`mtime ${rel}`, () => inner.gitFileMtime(rel)),
    listGitDir: (rel, maxEntries) => watch(`list ${rel}`, () => inner.listGitDir(rel, maxEntries)),
  };
}

/** Runs `act` at the first access `at` matches, once it is armed; a test then checks that it ran. */
function once(at: RegExp, act: () => void): { readonly hook: (access: string) => void; arm(): void; readonly state: () => "idle" | "armed" | "done" } {
  let state: "idle" | "armed" | "done" = "idle";
  return {
    hook(access) {
      if (state !== "armed" || !at.test(access)) return;
      state = "done";
      act();
    },
    arm() { state = "armed"; },
    state: () => state,
  };
}

function open(files: RepositoryFiles, budget: GitReadBudget = testBudget()): Repository {
  return Repository.open(files, budget, nodeZlibInflater);
}

function idOf(repo: FixtureRepo, rev: string): ObjectId {
  const id = ObjectId.parse(repo.git(["rev-parse", rev]).trim(), "sha1");
  if (!id) throw new Error(`git printed a malformed id for ${rev}`);
  return id;
}

function packNames(repo: FixtureRepo): string[] {
  return readdirSync(path.join(repo.gitDir, PACK_DIR)).filter((name) => name.endsWith(".pack")).map((name) => name.slice(0, -5)).sort();
}

/** A new object, then every object in one new pack: the packs that were there are deleted. */
function repackAway(repo: FixtureRepo): void {
  const before = packNames(repo);
  repo.git(["hash-object", "-w", "--stdin"], `made for a new pack after ${before.join(" ")}\n`);
  repo.git(["repack", "-q", "-a", "-d", "-k"]);
  const after = packNames(repo);
  expect(after, "control: one new pack").toHaveLength(1);
  expect(before, "control: the packs of before are gone").not.toContain(after[0]);
}

/** Every packed object becomes a loose file, and the packs are deleted. */
function unpackAll(repo: FixtureRepo): void {
  const dir = path.join(repo.gitDir, PACK_DIR);
  const packs = packNames(repo).map((name) => readFileSync(path.join(dir, `${name}.pack`)));
  expect(packs.length, "control: there is a pack to take apart").toBeGreaterThan(0);
  // git skips an object it already has, so the packs leave the store before their objects are written as files
  for (const file of readdirSync(dir)) rmSync(path.join(dir, file));
  const env = fixtureEnv(path.join(repo.root, "..", "home"));
  for (const input of packs) execFileSync("git", ["unpack-objects", "-q"], { cwd: repo.root, env, input });
  expect(packNames(repo)).toEqual([]);
}


function outcome(read: () => string): string {
  try {
    return read();
  } catch (error) {
    return error instanceof GitReadError ? `${error.code}: ${error.message}` : String(error);
  }
}

/** The text of a blob whose sha1 name starts with `prefix`. */
function blobWithPrefix(prefix: string): string {
  for (let i = 0; ; i++) {
    const text = `twin ${String(i)}\n`;
    if (createHash("sha1").update(`blob ${String(text.length)}\0${text}`).digest("hex").startsWith(prefix)) return text;
  }
}

let repo: FixtureRepo;
beforeEach(() => {
  repo = makeFixtureRepo();
  for (let v = 0; v < 4; v++) {
    repo.write("big.txt", versionedText(300, v));
    repo.commit(`commit ${String(v)}`, START + v * 60);
  }
  repo.git(["branch", "side", "HEAD^"]);
});
afterEach(() => { repo.cleanup(); });

describe("workspaces-ov8jm: git packs the refs while a reader is open", () => {
  const packRefs = (): void => {
    repo.git(["pack-refs", "--all", "--prune"]);
    expect(readdirSync(path.join(repo.gitDir, "refs", "heads")), "control: no branch is a loose file").toEqual([]);
  };

  it("finds a branch that moved into packed-refs", () => {
    const side = idOf(repo, "side");
    const reader = open(ConfinedRepositoryFiles.open(repo.root));
    packRefs();
    expect(outcome(() => resolveRev(reader, "side").hex)).toBe(side.hex);
  });

  it("gives a branch its new commit, not the one packed-refs held when the reader opened", () => {
    packRefs();
    const reader = open(ConfinedRepositoryFiles.open(repo.root));
    const old = idOf(repo, "main");
    expect(outcome(() => resolveRev(reader, "main").hex), "control: the reader has read the first packed-refs").toBe(old.hex);
    const tip = repo.commit("after the first pack", START + 600);
    packRefs();
    expect(outcome(() => resolveRev(reader, "main").hex)).toBe(tip);
  });

  it("still sees the commit HEAD names, so status and diff do not take the branch for an unborn one", () => {
    const tip = idOf(repo, "HEAD");
    const reader = open(ConfinedRepositoryFiles.open(repo.root));
    packRefs();
    expect(reader.refs.head()).toEqual({ kind: "symbolic", target: "refs/heads/main", id: tip });
  });

  it("gives HEAD the new commit of its branch, not the one packed-refs held when the reader opened", () => {
    packRefs();
    const reader = open(ConfinedRepositoryFiles.open(repo.root));
    const tip = repo.commit("after the first pack", START + 600);
    packRefs();
    expect(reader.refs.head()).toEqual({ kind: "symbolic", target: "refs/heads/main", id: ObjectId.parse(tip, "sha1") });
  });

  it("lists every branch when they were packed after the reader opened", () => {
    const reader = open(ConfinedRepositoryFiles.open(repo.root));
    packRefs();
    expect(runGitRead({ repo: reader, workTree: repo.root, workTreeFiles: null }, ["branch"]).stdout).toBe(repo.git(["branch"]));
  });

  it("lists every branch when they are packed between the look at packed-refs and the look at the loose files", () => {
    const move = once(/^list refs\/heads$/, packRefs);
    const reader = open(watchedFiles(repo, { before: move.hook }));
    move.arm();
    expect(reader.refs.list("refs/heads/").map((ref) => ref.name)).toEqual(["refs/heads/main", "refs/heads/side"]);
    expect(move.state()).toBe("done");
  });

  it("lists a branch once, with the commit of its loose file, when packed-refs still holds an older one", () => {
    packRefs();
    const tip = repo.commit("loose over packed", START + 600);
    const reader = open(ConfinedRepositoryFiles.open(repo.root));
    expect(reader.refs.list("refs/heads/").map((ref) => [ref.name, ref.id.hex])).toEqual([["refs/heads/main", tip], ["refs/heads/side", idOf(repo, "side").hex]]);
  });

  it("still calls a deleted branch unknown", () => {
    packRefs();
    const reader = open(ConfinedRepositoryFiles.open(repo.root));
    expect(reader.refs.exists("refs/heads/side")).toBe(true);
    repo.git(["branch", "-q", "-D", "side"]);
    expect(outcome(() => resolveRev(reader, "side").hex)).toBe("git_rev_invalid: unknown revision side");
  });

  it("keeps to the time budget when many symbolic refs each make it read packed-refs again", () => {
    packRefs();
    for (let i = 0; i < 20; i++) repo.git(["symbolic-ref", `refs/heads/link${String(i)}`, "refs/heads/main"]);
    let reads = 0;
    const files = watchedFiles(repo, { before: (access) => { if (access === "read packed-refs") reads++; } });
    const reader = open(files, testBudget({ deadlineMs: 5, clock: { nowMs: () => reads } }));
    expect(outcome(() => String(reader.refs.list("refs/heads/").length))).toBe("git_budget_exceeded: the read ran past its time budget");
    expect(reads).toBe(6);
  });
});

describe("workspaces-ov8jm: git deletes a pack while a reader is open", () => {
  /** A reader that has listed the one pack that holds everything. */
  function readerOfPacked(files: RepositoryFiles = ConfinedRepositoryFiles.open(repo.root)): Repository {
    const reader = open(files);
    expect(reader.objects.packedObjectCount(), "control: the reader has listed a pack").toBeGreaterThan(0);
    return reader;
  }
  const bodyOf = (reader: Repository, id: ObjectId): string => outcome(() => reader.objects.read(id).body.toString("utf8"));
  const textOf = (id: ObjectId): string => repo.git(["cat-file", "blob", id.hex]);
  const deltaBlob = (): ObjectId => {
    // A blob stored as a delta, so reading it takes more than one read of its pack.
    const pack = packNames(repo)[0] ?? "";
    const line = repo.git(["verify-pack", "-v", path.join(repo.gitDir, PACK_DIR, `${pack}.idx`)]).split("\n").find((row) => row.includes(" blob ") && row.trim().split(/\s+/).length === 7);
    const id = ObjectId.parse(line?.split(" ")[0] ?? "", "sha1");
    if (!id) throw new Error("control: the pack holds no blob stored as a delta");
    return id;
  };
  beforeEach(() => { repo.git(["repack", "-q", "-a", "-d"]); });

  it("reads an object from the new pack", () => {
    const blob = idOf(repo, "HEAD:big.txt");
    const reader = readerOfPacked();
    repackAway(repo);
    expect(bodyOf(reader, blob)).toBe(textOf(blob));
  });

  it("tells the type of an object in the new pack, so a branch still names a commit", () => {
    const side = idOf(repo, "side");
    const reader = readerOfPacked();
    repackAway(repo);
    expect(outcome(() => resolveRev(reader, "side").hex)).toBe(side.hex);
  });

  it("resolves a short id of an object in the new pack", () => {
    const tip = idOf(repo, "HEAD");
    const reader = readerOfPacked();
    repackAway(repo);
    expect(outcome(() => resolveRev(reader, tip.hex.slice(0, 12)).hex)).toBe(tip.hex);
  });

  it("reads a delta whose pack goes after its first part was read", () => {
    const blob = deltaBlob();
    const move = once(/^range objects\/pack\//, () => { repackAway(repo); });
    const reader = readerOfPacked(watchedFiles(repo, { after: move.hook }));
    move.arm();
    expect(bodyOf(reader, blob)).toBe(textOf(blob));
    expect(move.state()).toBe("done");
  });

  it("reads a delta whose pack goes after the delta was read and before its base is", () => {
    const blob = deltaBlob();
    const move = once(/^range objects\/pack\//, () => { repackAway(repo); });
    const reader = readerOfPacked(watchedFiles(repo, { after: move.hook }));
    expect(reader.objects.typeOf(idOf(repo, "HEAD")), "control: the header of the pack is read, so the next read is the delta").toBe("commit");
    move.arm();
    expect(bodyOf(reader, blob)).toBe(textOf(blob));
    expect(move.state()).toBe("done");
  });

  it("tells the type of a delta whose pack goes after its first part was read", () => {
    const blob = deltaBlob();
    const move = once(/^range objects\/pack\//, () => { repackAway(repo); });
    const reader = readerOfPacked(watchedFiles(repo, { after: move.hook }));
    move.arm();
    expect(outcome(() => String(reader.objects.typeOf(blob)))).toBe("blob");
    expect(move.state()).toBe("done");
  });

  it("reads an object that moved from the pack to a loose file", () => {
    const blob = idOf(repo, "HEAD:big.txt");
    const text = textOf(blob);
    const reader = readerOfPacked();
    unpackAll(repo);
    expect(bodyOf(reader, blob)).toBe(text);
  });

  it("reads an object that becomes a loose file after the reader looked for one, before it listed any pack", () => {
    const blob = idOf(repo, "HEAD:big.txt");
    const text = textOf(blob);
    const move = once(new RegExp(`^read objects/${blob.hex.slice(0, 2)}/${blob.hex.slice(2)}$`), () => { unpackAll(repo); });
    const reader = open(watchedFiles(repo, { after: move.hook }));
    move.arm();
    expect(bodyOf(reader, blob)).toBe(text);
    expect(move.state()).toBe("done");
  });

  it("lists again when a pack goes while the packs are being listed", () => {
    unpackAll(repo);
    const blob = idOf(repo, "HEAD:big.txt");
    const text = textOf(blob);
    const move = once(/^size objects\/pack\//, () => { repackAway(repo); });
    const reader = open(watchedFiles(repo, { before: move.hook }));
    expect(reader.objects.packedObjectCount(), "control: the reader has listed no pack").toBe(0);
    repo.git(["repack", "-q", "-a", "-d"]);
    move.arm();
    expect(bodyOf(reader, blob)).toBe(text);
    expect(move.state()).toBe("done");
  });

  it("reads a loose object that is packed between the look at its size and the look at its header", () => {
    unpackAll(repo);
    const tip = idOf(repo, "HEAD");
    const move = once(new RegExp(`^size objects/${tip.hex.slice(0, 2)}/${tip.hex.slice(2)}$`), () => { repo.git(["repack", "-q", "-a", "-d"]); });
    const reader = open(watchedFiles(repo, { after: move.hook }));
    move.arm();
    expect(outcome(() => String(reader.objects.typeOf(tip)))).toBe("commit");
    expect(move.state()).toBe("done");
  });

  describe("while a pack the reader has listed holds a loose object too, as git leaves it until it deletes the loose copy", () => {
    /** The reader has listed the pack; git deletes the loose copy at the first look for it, before or after that look is answered. */
    function readerOfBoth(id: ObjectId, when: "before" | "after"): { readonly reader: Repository; readonly state: () => string } {
      unpackAll(repo);
      repo.git(["repack", "-q", "-a"]);
      const loose = path.join(repo.gitDir, "objects", id.hex.slice(0, 2), id.hex.slice(2));
      expect(existsSync(loose), "control: the loose copy is there").toBe(true);
      const move = once(new RegExp(`^(size|read) objects/${id.hex.slice(0, 2)}/${id.hex.slice(2)}$`), () => {
        repo.git(["prune-packed", "-q"]);
        expect(existsSync(loose), "control: git has deleted the loose copy").toBe(false);
      });
      const reader = readerOfPacked(watchedFiles(repo, when === "before" ? { before: move.hook } : { after: move.hook }));
      move.arm();
      return { reader, state: move.state };
    }
    const asks: readonly (readonly [string, (reader: Repository, id: ObjectId) => string, string])[] = [
      ["tells its type", (reader, id) => String(reader.objects.typeOf(id)), "commit"],
      ["reads it", (reader, id) => reader.objects.read(id).type, "commit"],
      ["knows that it exists", (reader, id) => String(reader.objects.has(id)), "true"],
      ["resolves its full id", (reader, id) => String(resolveRev(reader, id.hex).hex === id.hex), "true"],
      ["resolves its short id", (reader, id) => String(resolveRev(reader, id.hex.slice(0, 12)).hex === id.hex), "true"],
    ];
    for (const when of ["before", "after"] as const) {
      it.each(asks)(`%s when the loose copy goes ${when} the first look for it`, (_name, ask, answer) => {
        const id = idOf(repo, "HEAD");
        const { reader, state } = readerOfBoth(id, when);
        expect(outcome(() => ask(reader, id))).toBe(answer);
        expect(state()).toBe("done");
      });
    }
  });

  it("finds the commit a short id names after a repack, when an object of another kind shares the short id", () => {
    // Four digits are soon shared: the test looks for a blob that shares them, and leaves that blob a loose file.
    const tip = idOf(repo, "HEAD");
    const short = tip.hex.slice(0, 4);
    const twin = blobWithPrefix(short);
    unpackAll(repo);
    repo.git(["hash-object", "-w", "--stdin"], twin);
    const twinId = repo.git(["hash-object", "--stdin"], twin).trim();
    expect(twinId.slice(0, 4), "control: the blob shares the short id").toBe(short);
    const reader = open(ConfinedRepositoryFiles.open(repo.root));
    expect(reader.objects.packedObjectCount(), "control: the reader has listed no pack").toBe(0);
    repo.git(["pack-objects", "-q", path.join(repo.gitDir, PACK_DIR, "pack")], `${tip.hex}\n`);
    repo.git(["prune-packed", "-q"]);
    expect(outcome(() => resolveRev(reader, short).hex)).toBe(tip.hex);
  });

  it("abbreviates an id as git does when the object and another that shares its first digits were packed after the reader opened", () => {
    const tip = idOf(repo, "HEAD");
    const twin = blobWithPrefix(tip.hex.slice(0, 4));
    unpackAll(repo);
    const reader = open(ConfinedRepositoryFiles.open(repo.root));
    expect(reader.objects.packedObjectCount(), "control: the reader has listed no pack").toBe(0);
    repo.git(["hash-object", "-w", "--stdin"], twin);
    repo.git(["repack", "-q", "-a", "-d", "-k"]);
    expect(packNames(repo), "control: both are packed").toHaveLength(1);
    expect(abbreviate(reader, tip, 4)).toBe(repo.git(["rev-parse", "--short=4", "HEAD"]).trim());
    expect(abbreviate(reader, tip, 4).length, "control: four digits do not name it").toBeGreaterThan(4);
  });

  it("calls an object missing once git has deleted it, not disappeared", () => {
    const id = ObjectId.parse(repo.git(["hash-object", "-w", "--stdin"], "to be deleted\n").trim(), "sha1");
    if (!id) throw new Error("git printed a malformed id");
    repo.git(["repack", "-q", "-a", "-d", "-k"]);
    const reader = readerOfPacked();
    expect(reader.objects.has(id), "control: the pack holds it").toBe(true);
    repo.git(["repack", "-q", "-a", "-d"]);
    repo.git(["prune", "--expire=now"]);
    expect(bodyOf(reader, id)).toBe(`git_object_missing: object ${id.hex} is not in the repository`);
    expect(reader.objects.typeOf(id)).toBeNull();
    expect(reader.objects.has(id)).toBe(false);
  });

  it("stops looking for an absent object while an index without a pack lies there", () => {
    const absent = ObjectId.parse("0123456789".repeat(4), "sha1");
    if (!absent) throw new Error("the absent id is malformed");
    const dir = path.join(repo.gitDir, PACK_DIR);
    copyFileSync(path.join(dir, `${packNames(repo)[0] ?? ""}.idx`), path.join(dir, `pack-${"ab".repeat(20)}.idx`));
    let lists = 0;
    const reader = readerOfPacked(watchedFiles(repo, { before: (access) => { if (access === `list ${PACK_DIR}`) lists++; } }));
    lists = 0;
    expect(reader.objects.typeOf(absent)).toBeNull();
    expect(lists).toBe(1);
  });

  it("keeps to the time budget when the packs change at every look", () => {
    const absent = ObjectId.parse("0123456789".repeat(4), "sha1");
    if (!absent) throw new Error("the absent id is malformed");
    const inner = ConfinedRepositoryFiles.open(repo.root);
    let lists = 0;
    const files: RepositoryFiles = {
      readGitFile: (rel, maxBytes) => inner.readGitFile(rel, maxBytes),
      readGitRange: (rel, offset, length) => inner.readGitRange(rel, offset, length),
      gitFileSize: (rel) => inner.gitFileSize(rel),
      gitFileMtime: (rel) => inner.gitFileMtime(rel),
      listGitDir: (rel, maxEntries) => (rel === PACK_DIR ? [`pack-${String(lists++).padStart(40, "0")}.idx`] : inner.listGitDir(rel, maxEntries)),
    };
    const reader = open(files, testBudget({ deadlineMs: 10, clock: { nowMs: () => lists } }));
    expect(outcome(() => String(reader.objects.has(absent)))).toBe("git_budget_exceeded: the read ran past its time budget");
  });
});
