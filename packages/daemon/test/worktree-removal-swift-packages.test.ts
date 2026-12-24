import { hermeticGitEnv } from "./helpers/hermetic-git-env.js";
// workspaces-z95ks: a merged tree that built a Swift package with dependencies can be removed. SwiftPM's own dependency checkouts do not hold
// it when they carry nothing but the revision Package.resolved pins, and neither do the products of those dependencies' sources.
// Threat line (the bead's):
//   in scope: an ignored file a person or tool put in the tree that may hold a secret still keeps it, and so does a nested repository
//     somebody works in;
//   out of scope: an adversary who names a secret after a tracked or dependency source file, and same-uid swaps during the check.
// Real adapter, real repositories, laid out as SwiftPM 6.2 lays them out: a bare mirror, and a detached shared clone of it.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readTreeFacts, type WorktreeRemovalFactsOptions } from "../src/adapters/node-worktree-removal-facts.js";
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
const INDEX_CHECKOUT = ".build/index-build/checkouts/" + SYNTAX;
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
let older: string;
let pinned: string;

function put(dir: string, rel: string, content: string | Buffer): void {
  const file = path.join(dir, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}
const resolved = (revision: string, location = ADDRESS): string =>
  JSON.stringify({ originHash: "0", pins: [{ identity: SYNTAX, kind: "remoteSourceControl", location, state: { revision, version: "602.0.0" } }], version: 3 }, null, 2) + "\n";

/** A version 3 file with these addresses and revisions. */
const pins = (...entries: (readonly [string, string])[]): string =>
  JSON.stringify({ pins: entries.map(([location, revision]) => ({ identity: SYNTAX, kind: "remoteSourceControl", location, state: { revision } })), version: 3 });

/** SwiftPM's shared cache of the user, outside every tree. */
const cache = (): string => path.join(root, "cache/repositories");
/** What SwiftPM leaves for one dependency: a copy of the cached mirror, and a detached checkout of that copy at a revision. */
function checkOut(at = CHECKOUT, revision = pinned): string {
  const mirror = path.join(tree, MIRROR);
  if (!fs.existsSync(path.join(cache(), STORE))) clone(path.join(root, "upstream"), path.join(cache(), STORE), "--mirror");
  if (!fs.existsSync(mirror)) fs.cpSync(path.join(cache(), STORE), mirror, { recursive: true });
  const dir = path.join(tree, at);
  clone(mirror, dir, "--shared", "--no-checkout");
  switchTo(dir, "-f", revision);
  return dir;
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "z95ks-"));
  const upstream = path.join(root, "upstream");
  init(upstream, "main");
  put(upstream, ".gitignore", ".env\n.cache/\n");
  for (const name of ["TokenConsumer", "TokenPrecedence", "TokenDiagnostic"]) put(upstream, "Sources/SwiftParser/" + name + ".swift", "struct " + name + " {}\n");
  stage(upstream);
  older = commit(upstream, "-m", "one");
  put(upstream, "README.md", "two\n");
  stage(upstream);
  pinned = commit(upstream, "-m", "two");
  put(upstream, "README.md", "three\n");
  commit(upstream, "-am", "three");
  // A release beside the main line that only a tag holds, as upstream repositories have them.
  switchTo(upstream, "-b", "release", older);
  commit(upstream, "--allow-empty", "-m", "patch");
  run(upstream, "tag", "601.0.1");
  switchTo(upstream, "main");
  run(upstream, "branch", "-q", "-D", "release");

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

/** Commit what the tree holds now, so that only ignored paths are left to judge. */
function commitTree(): void {
  stage(tree);
  sha = commit(tree, "-m", "change");
}

async function reasons(opts: WorktreeRemovalFactsOptions = {}): Promise<readonly { code: string; detail: string }[]> {
  const facts = await readTreeFacts(
    { path: tree, head: sha, branch: "refs/heads/unit", bare: false, locked: null, prunable: null },
    fs.realpathSync(tree), [], fs.realpathSync(path.join(root, "repo")), { result: { cwds: [], unreadable: 0 }, error: null }, { swiftPackageCache: cache(), ...opts }, sha,
  );
  return removalKeepReasons(facts, { mergeTarget: "master", olderThanMs: 0, nowMs: 1_900_000_000_000 });
}
const nested = (...repos: string[]): { code: string; detail: string } => ({ code: "nested-repo-in-ignored-path", detail: repos.map((repo) => (repo.includes("/repositories/") ? repo : repo + "/.git")).join(", ") + "; its files are invisible to git here" });
const secret = (...files: string[]): { code: string; detail: string } => ({ code: "secret-looking-ignored-file", detail: files.join(", ") });

describe("workspaces-z95ks: a dependency checkout at its pinned revision does not hold the tree", () => {
  it("the reported tree: checkouts under .build and .build/index-build", async () => {
    checkOut(CHECKOUT);
    checkOut(INDEX_CHECKOUT);
    expect(await reasons()).toEqual([]);
  });

  it("a package below the root is judged by its own Package.resolved, not the root's", async () => {
    put(tree, "Package.resolved", resolved(older));
    put(tree, "Tools/Lint/Package.resolved", resolved(pinned));
    commitTree();
    checkOut("Tools/Lint/" + CHECKOUT);
    expect(await reasons()).toEqual([]);
    checkOut(CHECKOUT);
    expect(await reasons()).toEqual([nested(CHECKOUT)]);
  });

  it.each([
    ["version 1", (revision: string): object => ({ object: { pins: [{ package: "SwiftSyntax", repositoryURL: ADDRESS, state: { branch: null, revision, version: "602.0.0" } }] }, version: 1 })],
    ["version 2, and an address with a slash for an ending", (revision: string): object => ({ pins: [{ identity: SYNTAX, kind: "remoteSourceControl", location: ADDRESS.slice(0, -4) + "/", state: { branch: "main", revision } }], version: 2 })],
  ])("reads Package.resolved %s", async (_format, file) => {
    put(tree, "Package.resolved", JSON.stringify(file(pinned)));
    commitTree();
    checkOut();
    expect(await reasons()).toEqual([]);
  });

  it("files that SwiftPM made read-only, and an ignored file with a plain name, change nothing", async () => {
    const dir = checkOut();
    fs.chmodSync(path.join(dir, "README.md"), 0o444);
    put(dir, ".cache/notes.txt", "x\n");
    expect(await reasons()).toEqual([]);
  });

  it("a checkout that SwiftPM moved on to a later release holds nothing of its own", async () => {
    const dir = checkOut(CHECKOUT, older);
    const upstream = path.join(root, "upstream");
    run(upstream, "tag", "-a", "603.0.0", "-m", "release");
    put(tree, "Package.resolved", resolved(run(upstream, "rev-parse", "HEAD")));
    commitTree();
    run(path.join(cache(), STORE), "remote", "update", "-p");
    run(path.join(tree, MIRROR), "remote", "update", "-p");
    run(dir, "remote", "update", "-p");
    switchTo(dir, "-f", run(upstream, "rev-parse", "HEAD"));
    expect(await reasons()).toEqual([]);
  });

  it("a pinned revision that the remote branch no longer holds is still the pinned revision", async () => {
    const dir = checkOut();
    run(dir, "update-ref", "refs/remotes/origin/main", older);
    run(dir, "branch", "-q", "-f", "main", older);
    expect(await reasons()).toEqual([]);
  });
});

describe("workspaces-z95ks: every other nested repository still holds the tree", () => {
  it.each<[string, (dir: string) => void]>([
    ["a tracked file is changed", (dir) => { put(dir, "README.md", "mine\n"); }],
    ["a file is added", (dir) => { put(dir, "notes.txt", "mine\n"); }],
    ["a file is staged", (dir) => { put(dir, "notes.txt", "mine\n"); stage(dir); }],
    ["an ignored file in it looks secret", (dir) => { put(dir, ".env", "API_KEY=live\n"); }],
    ["a change is hidden from status", (dir) => { run(dir, "update-index", "--assume-unchanged", "README.md"); put(dir, "README.md", "mine\n"); }],
    ["it is at another revision", (dir) => { switchTo(dir, "-f", older); }],
    ["a commit was made on top", (dir) => { commit(dir, "--allow-empty", "-m", "mine"); }],
    ["a local branch holds a commit nobody else has", (dir) => { switchTo(dir, "-b", "mine"); commit(dir, "--allow-empty", "-m", "mine"); switchTo(dir, "-f", "--detach", pinned); }],
    ["only a tag holds a commit made in it", (dir) => { commit(dir, "--allow-empty", "-m", "mine"); run(dir, "tag", "local-work"); switchTo(dir, "-f", pinned); }],
    ["only an annotated tag was made in it", (dir) => { run(dir, "tag", "-a", "local-note", "-m", "mine"); }],
    ["only the reflog holds a commit made in it", (dir) => { commit(dir, "--allow-empty", "-m", "mine"); switchTo(dir, "-f", pinned); }],
    ["only a ref of another kind holds a commit made in it", (dir) => { commit(dir, "--allow-empty", "-m", "mine"); run(dir, "update-ref", "refs/keep/mine", "HEAD"); switchTo(dir, "-f", pinned); run(dir, "reflog", "expire", "--expire=now", "--all"); }],
    ["a commit made in it is packed", (dir) => { commit(dir, "--allow-empty", "-m", "mine"); run(dir, "tag", "local-work"); switchTo(dir, "-f", pinned); run(dir, "gc", "-q"); }],
    ["work is stashed in it", (dir) => { put(dir, "README.md", "mine\n"); run(dir, "stash", "-q"); }],
    ["its index cannot be read", (dir) => { fs.writeFileSync(path.join(dir, ".git/index"), "broken\n"); }],
    ["its .git is a file that points elsewhere", (dir) => { fs.renameSync(path.join(dir, ".git"), path.join(root, "moved")); fs.writeFileSync(path.join(dir, ".git"), "gitdir: " + path.join(root, "moved") + "\n"); }],
  ])("when %s", async (_why, change) => {
    change(checkOut());
    expect(await reasons()).toEqual([nested(CHECKOUT)]);
  });

  // The outer listing then sees a plain folder, so it names the files in it as well.
  it("when its HEAD cannot be read", async () => {
    fs.writeFileSync(path.join(checkOut(), ".git/HEAD"), "broken\n");
    expect(await reasons()).toEqual([secret(...["Consumer", "Diagnostic", "Precedence"].map((name) => CHECKOUT + "/Sources/SwiftParser/Token" + name + ".swift")), nested(CHECKOUT)]);
  });

  it("its own settings cannot point the check at another folder", async () => {
    const dir = checkOut();
    const clean = path.join(root, "clean");
    clone(path.join(root, "upstream"), clean);
    switchTo(clean, "-f", pinned);
    put(dir, "README.md", "mine\n");
    run(dir, "config", "core.worktree", clean);
    expect(await reasons()).toEqual([nested(CHECKOUT)]);
  });

  it("its own settings cannot run a program", async () => {
    const dir = checkOut();
    const ran = path.join(root, "ran");
    fs.writeFileSync(path.join(root, "monitor"), "#!/bin/sh\ntouch " + ran + "\n", { mode: 0o755 });
    run(dir, "config", "core.fsmonitor", path.join(root, "monitor"));
    await reasons();
    expect(fs.existsSync(ran)).toBe(false);
  });

  it.each<[string, () => string | null]>([
    ["there is no Package.resolved", () => null],
    ["Package.resolved is not JSON", () => "pins\n"],
    ["its version is not known", () => resolved(pinned).replace("\"version\": 3", "\"version\": 4")],
    ["it pins another package", () => resolved(pinned, "https://example.invalid/other.git")],
    ["the pin has no full revision", () => resolved(pinned.slice(0, 12))],
    ["two pins of that name disagree", () => pins([ADDRESS, pinned], [ADDRESS, older])],
    ["one pin is there twice", () => pins([ADDRESS, pinned], [ADDRESS, pinned])],
    ["two addresses give the same name and revision", () => pins([ADDRESS, pinned], ["https://example.invalid/fork/swift-syntax", pinned])],
    ["two names differ only in case, which one folder can hold on macOS", () => pins([ADDRESS, pinned], ["https://example.invalid/fork/Swift-Syntax.git", pinned])],
    ["the pin's identity is that of another package", () => resolved(pinned).replace("\"identity\": \"swift-syntax\"", "\"identity\": \"other\"")],
    ["two names differ only in case in format 1, which has no identities", () => JSON.stringify({ object: { pins: [ADDRESS, "https://example.invalid/fork/Swift-Syntax.git"].map((repositoryURL) => ({ package: "SwiftSyntax", repositoryURL, state: { revision: pinned } })) }, version: 1 })],
    ["another address claims the same identity", () => pins([ADDRESS, pinned], ["https://example.invalid/other.git", pinned])],
    ["the pin's name and the folder's differ in case", () => pins(["https://example.invalid/Swift-Syntax.git", pinned])],
    ["the pin has no identity", () => resolved(pinned).replace("\"identity\"", "\"name\"")],
  ])("when %s", async (_why, content) => {
    const text = content();
    if (text === null) fs.rmSync(path.join(tree, "Package.resolved"));
    else put(tree, "Package.resolved", text);
    commitTree();
    checkOut();
    expect(await reasons()).toEqual([nested(CHECKOUT)]);
  });

  it("when Package.resolved is a link", async () => {
    fs.renameSync(path.join(tree, "Package.resolved"), path.join(root, "Package.resolved"));
    fs.symlinkSync(path.join(root, "Package.resolved"), path.join(tree, "Package.resolved"));
    commitTree();
    checkOut();
    expect(await reasons()).toEqual([nested(CHECKOUT)]);
  });

  it.each([
    "local/checkouts/" + SYNTAX,
    ".build/other/checkouts/" + SYNTAX,
    ".build/checkouts/group/" + SYNTAX,
    ".build/" + SYNTAX,
  ])("when it is a clean clone at the pinned revision in %s", async (at) => {
    checkOut(at);
    expect(await reasons()).toEqual([nested(at)]);
  });

  it("a repository inside a checkout holds the tree by itself", async () => {
    init(path.join(checkOut(), ".cache/inner"), "main");
    expect(await reasons()).toEqual([nested(CHECKOUT + "/.cache/inner")]);
  });

  it("one changed checkout is named, and the one beside it is not", async () => {
    checkOut();
    put(checkOut(INDEX_CHECKOUT), "README.md", "mine\n");
    expect(await reasons()).toEqual([nested(INDEX_CHECKOUT)]);
  });

  it.each([["mirrors", "--batch-all-objects", [CHECKOUT, MIRROR]], ["checkouts", "--work-tree=", [CHECKOUT]]] as const)("a CLI call of the proof of %s that hangs is ended at the deadline, and the tree is kept with the reason", async (what, argument, held) => {
    checkOut();
    const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    const bin = path.join(root, "bin");
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, "git"), "#!/bin/sh\ncase \"$*\" in *" + argument + "*) exec sleep 20;; esac\nexec " + real + " \"$@\"\n", { mode: 0o755 });
    const saved = process.env["PATH"];
    process.env["PATH"] = bin + path.delimiter + (saved ?? "");
    const started = Date.now();
    try {
      expect(await reasons({ derivation: { ms: 500 } })).toEqual([{ code: "ignored-files-unreadable", detail: "dependency " + what + " not checked: over 500 ms" }, nested(...held)]);
    } finally {
      process.env["PATH"] = saved;
    }
    expect(Date.now() - started).toBeLessThan(10_000);
  }, 30_000);
});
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

  it("the reported tree: the products of swift-syntax's own sources", async () => {
    checkOut();
    putProducts();
    expect(await reasons()).toEqual([]);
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
    expect(await reasons()).toEqual([secret(".build/.env", PRODUCTS + "/TokenConsumer.txt", PRODUCTS + "/TokenPrecedence.o", PRODUCTS + "/TokenUnknown.o")]);
  });

  it("a checkout somebody changed vouches for nothing", async () => {
    put(checkOut(), "notes.txt", "mine\n");
    put(tree, consumer(".o"), MACHO);
    expect(await reasons()).toEqual([secret(consumer(".o")), nested(CHECKOUT)]);
  });

  it("a dependency vouches only for files under its own package's .build", async () => {
    checkOut();
    put(tree, consumer(".o"), MACHO);
    put(tree, "local/TokenConsumer.o", MACHO);
    put(tree, "Tools/.build/TokenConsumer.o", MACHO);
    put(tree, ".buildcache/TokenConsumer.o", MACHO);
    expect(await reasons()).toEqual([secret(".buildcache/TokenConsumer.o", "Tools/.build/TokenConsumer.o", "local/TokenConsumer.o")]);
  });
});

describe("workspaces-z95ks (review-367 F3): the proofs of one tree share one budget", () => {
  const PRODUCT = PRODUCTS + "/TokenConsumer.o";
  const stopped = (why: string): { code: string; detail: string }[] => [{ code: "ignored-files-unreadable", detail: "secret-looking files not checked: " + why }, secret(PRODUCT)];
  const together = (): number => fs.statSync(path.join(tree, "Package.resolved")).size + MACHO.length;
  beforeEach(() => {
    checkOut();
    put(tree, PRODUCT, MACHO);
  });

  it("bytes: what the checkout proof read counts for the product proof", async () => {
    expect(await reasons({ derivation: { bytes: together() } })).toEqual([]);
    expect(await reasons({ derivation: { bytes: together() - 1 } })).toEqual(stopped("more than " + String(together() - 1) + " bytes"));
  });

  it("time: both proofs run against one deadline", async () => {
    let reads = 0;
    const clock = { nowMs: (): number => (reads += 1) * 1_000 };
    expect(await reasons({ derivation: { ms: 1_000_000, clock } })).toEqual([]);
    const all = reads * 1_000;
    reads = 0;
    expect(await reasons({ derivation: { ms: all, clock } })).toEqual([]);
    reads = 0;
    expect(await reasons({ derivation: { ms: all - 1_000, clock } })).toEqual(stopped("over " + String(all - 1_000) + " ms"));
  });
});

describe("workspaces-z95ks (review-367b F2): a mirror in the tree holds it unless the shared cache has all of it", () => {
  /** Make a commit in the checkout, push it to the mirror, and prune every trace of it from the checkout. */
  function pushAndPrune(): string {
    const dir = checkOut();
    const mine = commit(dir, "--allow-empty", "-m", "mine");
    run(dir, "push", "-q", "origin", mine + ":refs/tags/local-work");
    switchTo(dir, "-f", pinned);
    run(dir, "reflog", "expire", "--expire=now", "--all");
    run(dir, "gc", "-q", "--prune=now");
    expect(run(dir, "count-objects", "-v")).toMatch(/^count: 0\n[^]*^in-pack: 0$/m);
    return mine;
  }

  it("the review's case: the mirror alone holds a commit made in the checkout", async () => {
    const mine = pushAndPrune();
    expect(run(path.join(tree, MIRROR), "rev-parse", "local-work")).toBe(mine);
    expect(await reasons()).toEqual([nested(CHECKOUT, MIRROR)]);
  });

  it("the mirror alone holds it, and no ref there names it any more", async () => {
    pushAndPrune();
    run(path.join(tree, MIRROR), "tag", "-d", "local-work");
    expect(await reasons()).toEqual([nested(CHECKOUT, MIRROR)]);
  });

  it("the same commit in the cache as well holds nothing", async () => {
    pushAndPrune();
    run(path.join(tree, MIRROR), "push", "-q", path.join(cache(), STORE), "local-work");
    expect(await reasons()).toEqual([]);
  });

  it("a mirror whose checkout is gone is judged too", async () => {
    pushAndPrune();
    fs.renameSync(path.join(tree, CHECKOUT), path.join(root, "checkout"));
    expect(await reasons()).toEqual([nested(MIRROR)]);
  });

  it("a mirror of the index build is judged too", async () => {
    pushAndPrune();
    const moved = ".build/index-build/repositories/" + STORE;
    fs.mkdirSync(path.join(tree, ".build/index-build/repositories"), { recursive: true });
    fs.renameSync(path.join(tree, MIRROR), path.join(tree, moved));
    fs.renameSync(path.join(tree, CHECKOUT), path.join(root, "checkout"));
    expect(await reasons()).toEqual([nested(moved)]);
  });

  it.each<[string, () => void]>([
    ["there is no cache", () => { fs.renameSync(cache(), path.join(root, "gone")); }],
    ["the cache has the dependency under another name", () => { fs.renameSync(path.join(cache(), STORE), path.join(cache(), "swift-syntax-ffffff")); }],
    ["the cache lacks what the mirror fetched later", () => { commit(path.join(root, "upstream"), "--allow-empty", "-m", "four"); run(path.join(tree, MIRROR), "remote", "update", "-p"); }],
    ["the cache cannot be read as a repository", () => { fs.writeFileSync(path.join(cache(), STORE, "HEAD"), "broken\n"); }],
    ["the mirror cannot be read as a repository", () => { fs.writeFileSync(path.join(tree, MIRROR, "HEAD"), "broken\n"); }],
    ["the cache borrows its objects from the mirror", () => {
      const objects = path.join(cache(), STORE, "objects");
      fs.renameSync(objects, path.join(root, "objects"));
      put(objects, "info/alternates", path.join(tree, MIRROR, "objects") + "\n");
    }],
    ["the cache is a link into the tree", () => {
      fs.renameSync(cache(), path.join(tree, ".build/cache"));
      fs.symlinkSync(path.join(tree, ".build/cache"), cache());
    }],
  ])("a clean mirror and checkout are kept when %s", async (_why, change) => {
    checkOut();
    change();
    expect(await reasons()).toEqual([nested(CHECKOUT, MIRROR)]);
  });

  it("a checkout that borrows from another store in the tree is kept", async () => {
    const dir = checkOut();
    fs.cpSync(path.join(tree, MIRROR), path.join(tree, ".build/other/store"), { recursive: true });
    put(dir, ".git/objects/info/alternates", path.join(tree, ".build/other/store/objects") + "\n");
    expect(await reasons()).toEqual([nested(CHECKOUT)]);
  });

  it("object stores named in the caller's environment prove nothing", async () => {
    pushAndPrune();
    process.env["GIT_ALTERNATE_OBJECT_DIRECTORIES"] = path.join(tree, MIRROR, "objects");
    try {
      expect(await reasons()).toEqual([nested(CHECKOUT, MIRROR)]);
    } finally {
      delete process.env["GIT_ALTERNATE_OBJECT_DIRECTORIES"];
    }
  });
});
