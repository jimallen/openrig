import { hermeticGitEnv } from "./helpers/hermetic-git-env.js";
// workspaces-z95ks: the build products of a Swift package's dependencies, and partial modules, do not count as secrets. SwiftPM's checkouts and
// mirrors of those dependencies always keep the tree: nothing proves that the work in one exists elsewhere (workspaces-8t5oa).
// Threat line (the bead's):
//   in scope: an ignored file a person or tool put in the tree that may hold a secret still keeps it, and so does a nested repository
//     somebody works in;
//   out of scope: an adversary who names a secret after a tracked or dependency source file, and same-uid swaps during the check.
// Real adapter, real repositories.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readTreeFacts } from "../src/adapters/node-worktree-removal-facts.js";
import { removalKeepReasons } from "../src/domain/worktree/worktree-removal.js";

const GIT_ENV = {
  GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid",
};
const run = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], { env: { ...hermeticGitEnv(), ...GIT_ENV }, cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const stage = (cwd: string): string => run(cwd, "add", "-A");
const init = (dir: string, branch: string): string => run(root, "init", "-q", "-b", branch, dir);
const clone = (from: string, to: string, ...flags: string[]): string => run(root, "clone", "-q", ...flags, from, to);
const switchTo = (cwd: string, ...args: string[]): string => run(cwd, "checkout", "-q", ...args);
/** Commit and give the new revision. */
function commit(cwd: string, ...args: string[]): string {
  run(cwd, "commit", "-q", ...args);
  return run(cwd, "rev-parse", "HEAD");
}

const SYNTAX = "swift-syntax";
const ADDRESS = "https://example.invalid/swiftlang/swift-syntax.git";
const CHECKOUT = ".build/checkouts/" + SYNTAX;
/** SwiftPM's folder name for one address: its last part and a hash. */
const STORE = "swift-syntax-1a2b3c";
const MIRROR = ".build/repositories/" + STORE;
const PRODUCTS = ".build/out/Intermediates.noindex/swift-syntax.build/Debug/SwiftParser.build/Objects-normal/arm64";
const PARTIALS = ".build/index-build/arm64-apple-macosx/debug/EZTrackCore.build";
const MACHO = Buffer.from("cffaedfe0c00000100000000010000000400000000000000", "hex");
/** The start of a Swift module file: its magic word (swift 6.2, ModuleFormat.h), then more. */
const SWIFTMODULE = Buffer.from("e29ca80e01000000", "hex");

let root: string;
let tree: string;
let sha: string;
let pinned: string;

function put(dir: string, rel: string, content: string | Buffer): void {
  const file = path.join(dir, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}
const resolved = (revision: string): string =>
  JSON.stringify({ originHash: "0", pins: [{ identity: SYNTAX, kind: "remoteSourceControl", location: ADDRESS, state: { revision, version: "602.0.0" } }], version: 3 }, null, 2) + "\n";

/** A dependency's checkout that stores all its objects itself, and only those its revision reaches: the best case for freeing one. */
function checkOut(at = CHECKOUT): string {
  const dir = path.join(tree, at);
  run(path.join(root, "upstream"), "branch", "-q", "-f", "pinned", pinned);
  clone(path.join(root, "upstream"), dir, "--no-local", "--single-branch", "--no-tags", "--branch", "pinned");
  switchTo(dir, "-f", "--detach", pinned);
  return dir;
}
/** What SwiftPM 6.2 really leaves: a bare mirror, and a detached checkout that borrows the mirror's objects. */
function swiftPmCheckOut(): string {
  clone(path.join(root, "upstream"), path.join(tree, MIRROR), "--mirror");
  const dir = path.join(tree, CHECKOUT);
  clone(path.join(tree, MIRROR), dir, "--shared", "--no-checkout");
  switchTo(dir, "-f", pinned);
  return dir;
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "z95ks-"));
  const upstream = path.join(root, "upstream");
  init(upstream, "main");
  put(upstream, ".gitignore", ".env\n.cache/\n");
  for (const name of ["TokenConsumer", "TokenPrecedence", "TokenDiagnostic"]) put(upstream, "Sources/SwiftParser/" + name + ".swift", "struct " + name + " {}\n");
  stage(upstream);
  commit(upstream, "-m", "one");
  put(upstream, "README.md", "two\n");
  stage(upstream);
  pinned = commit(upstream, "-m", "two");
  put(upstream, "README.md", "three\n");
  commit(upstream, "-am", "three");

  const repo = path.join(root, "repo");
  init(repo, "master");
  put(repo, ".gitignore", ".build/\n.buildcache/\nlocal/\n");
  put(repo, "Package.resolved", resolved(pinned));
  put(repo, "Sources/EZTrackCore/CredentialSourcePolicy.swift", "struct CredentialSourcePolicy {}\n");
  put(repo, "Tests/EZTrackCoreTests/CredentialSourcePolicyTests.swift", "struct CredentialSourcePolicyTests {}\n");
  stage(repo);
  sha = commit(repo, "-m", "seed");
  tree = path.join(root, "unit");
  run(repo, "worktree", "add", "-q", "-b", "unit", tree);
});
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

async function reasons(): Promise<readonly { code: string; detail: string }[]> {
  const facts = await readTreeFacts(
    { path: tree, head: sha, branch: "refs/heads/unit", bare: false, locked: null, prunable: null },
    fs.realpathSync(tree), [], fs.realpathSync(path.join(root, "repo")), { result: { cwds: [], unreadable: 0 }, error: null }, {}, sha,
  );
  return removalKeepReasons(facts, { mergeTarget: "master", olderThanMs: 0, nowMs: 1_900_000_000_000 });
}
const held = (...paths: string[]): { code: string; detail: string } => ({ code: "nested-repo-in-ignored-path", detail: paths.join(", ") + "; its files are invisible to git here" });
const nested = (...repos: string[]): { code: string; detail: string } => held(...repos.map((repo) => (repo.includes("/repositories/") ? repo : repo + "/.git")));
const secret = (...files: string[]): { code: string; detail: string } => ({ code: "secret-looking-ignored-file", detail: files.join(", ") });

describe("workspaces-z95ks: products of a dependency's sources, and partial modules, are derived", () => {
  const consumer = (suffix: string): string => PRODUCTS + "/TokenConsumer" + suffix;
  function putProducts(): void {
    put(tree, consumer(".o"), MACHO);
    put(tree, consumer(".d"), "/w/TokenConsumer.o : /w/" + CHECKOUT + "/Sources/SwiftParser/TokenConsumer.swift /w/x.swift\n");
    put(tree, consumer(".dia"), "DIAG\u0001\u0008rest");
    put(tree, consumer(".swiftdeps"), "DEPS\u0001\u0008rest");
    put(tree, consumer(".swiftconstvalues"), "[]");
    put(tree, PRODUCTS + "/TokenPrecedence.d", "/w/TokenPrecedence.o : /w/" + CHECKOUT + "/Sources/SwiftParser/TokenPrecedence.swift\n");
    put(tree, PRODUCTS + "/TokenDiagnostic.dia", "DIAG\u0001\u0008rest");
  }

  it("the reported tree: the products of swift-syntax's own sources are no secrets, and its checkout and mirror keep the tree", async () => {
    swiftPmCheckOut();
    putProducts();
    expect(await reasons()).toEqual([nested(CHECKOUT, MIRROR)]);
  });

  it("the reported tree: the partial modules of a tracked source and of its tests", async () => {
    for (const name of ["CredentialSourcePolicy", "CredentialSourcePolicyTests"]) put(tree, PARTIALS + "/" + name + "~partial.swiftmodule", SWIFTMODULE);
    expect(await reasons()).toEqual([]);
  });

  it("a partial module without its magic word, or of no known source, still keeps the tree", async () => {
    const files = [PARTIALS + "/CredentialSourcePolicy~partial.swiftmodule", PARTIALS + "/CredentialsOther~partial.swiftmodule"] as const;
    put(tree, files[0], "password=live\n");
    put(tree, files[1], SWIFTMODULE);
    expect(await reasons()).toEqual([secret(...files)]);
  });

  it("a real secret among them still keeps the tree, and only it is named", async () => {
    checkOut();
    putProducts();
    put(tree, ".build/.env", "API_KEY=live\n");
    put(tree, PRODUCTS + "/TokenConsumer.txt", "live\n");
    put(tree, PRODUCTS + "/TokenPrecedence.o", "password=live\n");
    put(tree, PRODUCTS + "/TokenUnknown.o", MACHO);
    expect(await reasons()).toEqual([secret(".build/.env", PRODUCTS + "/TokenConsumer.txt", PRODUCTS + "/TokenPrecedence.o", PRODUCTS + "/TokenUnknown.o"), nested(CHECKOUT)]);
  });

  it("a dependency vouches by what its HEAD holds, not by a file somebody added to the checkout", async () => {
    put(checkOut(), "Sources/TokenLocal.swift", "let token = 1\n");
    put(tree, consumer(".o"), MACHO);
    put(tree, PRODUCTS + "/TokenLocal.o", MACHO);
    expect(await reasons()).toEqual([secret(PRODUCTS + "/TokenLocal.o"), nested(CHECKOUT)]);
  });

  it("a checkout of the index build vouches as well", async () => {
    const at = ".build/index-build/checkouts/" + SYNTAX;
    checkOut(at);
    put(tree, ".build/index-build/debug/SwiftParser.build/TokenConsumer.o", MACHO);
    expect(await reasons()).toEqual([nested(at)]);
  });

  it("without its checkout a dependency vouches for nothing", async () => {
    put(tree, consumer(".o"), MACHO);
    expect(await reasons()).toEqual([secret(consumer(".o"))]);
  });

  it("a dependency vouches only for files under its own package's .build", async () => {
    checkOut();
    put(tree, consumer(".o"), MACHO);
    put(tree, "local/TokenConsumer.o", MACHO);
    put(tree, "Tools/.build/TokenConsumer.o", MACHO);
    put(tree, ".buildcache/TokenConsumer.o", MACHO);
    expect(await reasons()).toEqual([secret(".buildcache/TokenConsumer.o", "Tools/.build/TokenConsumer.o", "local/TokenConsumer.o"), nested(CHECKOUT)]);
  });
});

describe("workspaces-z95ks (review-367 to 367d): every dependency repository of SwiftPM keeps the tree", () => {
  /** The commit is made in the checkout and pushed to the mirror, and every trace of it is pruned from the checkout. */
  function pushAndPrune(): void {
    const dir = swiftPmCheckOut();
    const mine = commit(dir, "--allow-empty", "-m", "mine");
    run(dir, "push", "-q", "origin", mine + ":refs/tags/local-work");
    switchTo(dir, "-f", pinned);
    run(dir, "reflog", "expire", "--expire=now", "--all");
    run(dir, "gc", "-q", "--prune=now");
    expect(run(dir, "count-objects", "-v")).toMatch(/^count: 0\n[^]*^in-pack: 0$/m);
    expect(run(path.join(tree, MIRROR), "rev-parse", "local-work")).toBe(mine);
  }

  it.each([
    CHECKOUT,
    ".build/index-build/checkouts/" + SYNTAX,
    "Tools/Lint/" + CHECKOUT,
  ])("a clean checkout at its pinned revision that stores its own objects, in %s", async (at) => {
    checkOut(at);
    expect(await reasons()).toEqual([nested(at)]);
  });

  it("a checkout whose pin is a commit made in it, and nowhere else (367d)", async () => {
    const mine = commit(checkOut(), "--allow-empty", "-m", "mine");
    put(tree, "Package.resolved", resolved(mine));
    stage(tree);
    sha = commit(tree, "-m", "pin");
    expect(await reasons()).toEqual([nested(CHECKOUT)]);
  });

  it("a clean checkout and mirror as SwiftPM leaves them", async () => {
    swiftPmCheckOut();
    expect(await reasons()).toEqual([nested(CHECKOUT, MIRROR)]);
  });

  it("a mirror that alone holds a commit made in the checkout (367b)", async () => {
    pushAndPrune();
    expect(await reasons()).toEqual([nested(CHECKOUT, MIRROR)]);
  });

  it.each([MIRROR, ".build/index-build/repositories/" + STORE, "Tools/Lint/" + MIRROR])("a mirror without a checkout, in %s", async (at) => {
    clone(path.join(root, "upstream"), path.join(tree, at), "--mirror");
    expect(await reasons()).toEqual([nested(at)]);
  });
});

describe("workspaces-z95ks (review-367e): a link where SwiftPM keeps repositories, and a bare repository anywhere in an ignored path, keep the tree", () => {
  const link = (target: string, at: string): void => {
    fs.mkdirSync(path.dirname(path.join(tree, at)), { recursive: true });
    fs.symlinkSync(target, path.join(tree, at));
  };
  const bare = (at: string): void => { clone(path.join(root, "upstream"), path.join(tree, at), "--mirror"); };

  it("the review's case: the mirror is a link to a bare repository elsewhere in the tree, which alone holds a commit", async () => {
    const store = ".buildcache/repositories/dep";
    bare(store);
    const scratch = path.join(root, "scratch");
    clone(path.join(tree, store), scratch);
    const mine = commit(scratch, "--allow-empty", "-m", "mine");
    run(scratch, "push", "-q", "origin", mine + ":refs/heads/local-work");
    link(path.join(tree, store), MIRROR);
    expect(run(path.join(tree, MIRROR), "rev-parse", "local-work")).toBe(mine);
    expect(await reasons()).toEqual([held(MIRROR, store)]);
  });

  it.each([
    MIRROR,
    CHECKOUT,
    ".build/repositories",
    ".build/checkouts",
    ".build/index-build",
    ".build/index-build/repositories/" + STORE,
    ".build/index-build/checkouts/" + SYNTAX,
    "Tools/Lint/" + MIRROR,
  ])("a link at %s, wherever it points", async (at) => {
    link(root, at);
    expect(await reasons()).toEqual([held(at)]);
    fs.unlinkSync(path.join(tree, at));
    link(path.join(root, "nothing"), at);
    expect(await reasons()).toEqual([held(at)]);
  });

  it("a link that the ignore rules name by itself is listed once", async () => {
    put(tree, ".gitignore", ".build/repositories/*\n");
    stage(tree);
    sha = commit(tree, "-m", "ignore");
    link(root, MIRROR);
    expect(await reasons()).toEqual([held(MIRROR)]);
  });

  it("a link or a mirror beside a tracked file", async () => {
    put(tree, ".gitignore", ".build/repositories/*\n");
    put(tree, ".build/repositories/notes.txt", "tracked\n");
    run(tree, "add", "-f", ".gitignore", ".build/repositories/notes.txt");
    sha = commit(tree, "-m", "ignore");
    put(tree, ".build/repositories/.DS_Store", "x");
    link(root, MIRROR);
    expect(await reasons()).toEqual([held(MIRROR)]);
    fs.unlinkSync(path.join(tree, MIRROR));
    bare(MIRROR);
    fs.renameSync(path.join(tree, MIRROR, "HEAD"), path.join(root, "HEAD"));
    expect(await reasons()).toEqual([held(MIRROR)]);
  });

  it.each(["local", "local/backup/dep.git", ".build/cache/dep"])("a bare repository in %s", async (at) => {
    bare(at);
    expect(await reasons()).toEqual([held(at)]);
  });

  it("a plain file or another link there, and a folder that only resembles a repository, keep nothing", async () => {
    put(tree, ".build/repositories/.DS_Store", "x");
    put(tree, ".build/checkouts/.lock", "");
    link(root, ".build/debug");
    link(root, "local/repositories/dep");
    for (const names of [["HEAD", "objects"], ["HEAD", "refs"], ["objects", "refs"]]) for (const name of names) put(tree, "local/" + names.join("-") + "/" + name + "/x", "x");
    expect(await reasons()).toEqual([]);
  });
});
