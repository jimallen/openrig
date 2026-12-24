import { hermeticGitEnv } from "./helpers/hermetic-git-env.js";
// workspaces-5k4o4: an ignored file whose name looks secret does not keep a merged tree when it is a byte copy of a tracked file, or a
// compiler's product of one. Threat line (the bead's):
//   in scope: an ignored file a person or tool put in the tree that may hold a secret (env files, keys, tokens, credential files not
//     derived from tracked content) still keeps it, and so does anything the check cannot classify;
//   out of scope: an adversary who names a secret after a tracked source file, and same-uid swaps during the check.
// Real adapter, real repositories.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readTreeFacts, type WorktreeRemovalFactsOptions } from "../src/adapters/node-worktree-removal-facts.js";
import { DerivationWork } from "../src/adapters/node-derivation-work.js";
import { derivedFromTracked } from "../src/adapters/node-tracked-derivation.js";
import { removalKeepReasons } from "../src/domain/worktree/worktree-removal.js";

const GIT_ENV = {
  GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid",
};
const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], { env: { ...hermeticGitEnv(), ...GIT_ENV }, cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

const SWIFT = "struct CredentialSourcePolicy {}\n";
const TRACKED: Readonly<Record<string, string>> = {
  ".gitignore": ".build/\n.env*\n*.pem\nlocal/\n",
  "Sources/CredentialsPolicy.swift": SWIFT,
  "lib/token_store.c": "int token_store(void) { return 1; }\n",
  "docs/credentials.md": "# How credentials are read\n",
  "config/env.template": "API_KEY=\n",
  "lib/id_rsa.c": "int id_rsa;\n",
  "config/token.txt": "",
};
/** The first bytes of a 64-bit little-endian Mach-O object and of an ELF object. */
const MACHO = Buffer.from("cffaedfe0c00000100000000010000000400000000000000", "hex");
const ELF = Buffer.from("7f454c4602010100000000000000000001003e0001000000", "hex");
const SWIFT_PRODUCTS = [[".dia", "DIAG"], [".swiftdeps", "DEPS"], [".swift-22J3UTK7WFYP0", "IDXR"], [".o-8CKGJFQL3BS5", "IDXU"]] as const;
const OBJ = ".build/out/Intermediates/Objects-normal/arm64";

let root: string;
let tree: string;
let sha: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "of5k4o4-"));
  const repo = path.join(root, "repo");
  git(root, "init", "-q", "-b", "master", repo);
  for (const [rel, text] of Object.entries(TRACKED)) put(repo, rel, text);
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "seed");
  sha = git(repo, "rev-parse", "HEAD");
  tree = path.join(root, "unit");
  git(repo, "worktree", "add", "-q", "-b", "unit", tree);
});
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

function put(dir: string, rel: string, content: string | Buffer): void {
  const file = path.join(dir, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

async function reasons(opts: WorktreeRemovalFactsOptions = {}): Promise<readonly { code: string; detail: string }[]> {
  const facts = await readTreeFacts(
    { path: tree, head: sha, branch: "refs/heads/unit", bare: false, locked: null, prunable: null },
    fs.realpathSync(tree), [], fs.realpathSync(path.join(root, "repo")), { result: { cwds: [], unreadable: 0 }, error: null }, opts, sha,
  );
  return removalKeepReasons(facts, { mergeTarget: "master", olderThanMs: 0, nowMs: 1_900_000_000_000 });
}
const kept = (...files: string[]): { code: string; detail: string }[] => [{ code: "secret-looking-ignored-file", detail: files.join(", ") }];

describe("workspaces-5k4o4: ignored files derived from tracked ones do not keep a merged tree", () => {
  it("the reported tree: compiled products and copies of a tracked source, and nothing else, may be removed", async () => {
    put(tree, OBJ + "/CredentialsPolicy.o", MACHO);
    put(tree, OBJ + "/CredentialsPolicy.d", "/w/CredentialsPolicy.o : /w/Sources/App.swift /w/Sources/CredentialsPolicy.swift /sdk/Swift.swiftmodule\n");
    put(tree, ".build/ui-run/gates/Sources/CredentialsPolicy.swift", SWIFT);
    expect(await reasons()).toEqual([]);
  });

  // The names and first bytes read from eztrack's trees on stu (2026-12-23, .workspaces/handoffs/5k4o4-eztrack-samples.md).
  it("every product the Swift build left in the reported trees is recognised", async () => {
    for (const [suffix, magic] of SWIFT_PRODUCTS) put(tree, OBJ + "/CredentialsPolicy" + suffix, magic + "\u0001\u0008rest");
    put(tree, OBJ + "/CredentialsPolicy.swiftconstvalues", "[]");
    expect(await reasons()).toEqual([]);
  });

  it.each(SWIFT_PRODUCTS)("a %s file without its magic word still keeps the tree", async (suffix) => {
    put(tree, OBJ + "/CredentialsPolicy" + suffix, "password=live\n");
    expect(await reasons()).toEqual(kept(OBJ + "/CredentialsPolicy" + suffix));
  });

  it("a copy of an earlier committed version of a source is exempt under that source's name only", async () => {
    put(tree, "Sources/CredentialsPolicy.swift", SWIFT + "// changed\n");
    git(tree, "commit", "-q", "-am", "change");
    sha = git(tree, "rev-parse", "HEAD");
    put(tree, ".build/ui-run/gates/r1/base-tree/Sources/CredentialsPolicy.swift", SWIFT);
    expect(await reasons()).toEqual([]);
    put(tree, "local/credentials.txt", SWIFT);
    expect(await reasons()).toEqual(kept("local/credentials.txt"));
  });

  it("a version committed only on another branch is not this tree's history", async () => {
    git(tree, "checkout", "-q", "-b", "other");
    put(tree, "Sources/CredentialsPolicy.swift", SWIFT + "// other\n");
    git(tree, "commit", "-q", "-am", "other");
    git(tree, "checkout", "-q", "unit");
    put(tree, ".build/CredentialsPolicy.swift", SWIFT + "// other\n");
    expect(await reasons()).toEqual(kept(".build/CredentialsPolicy.swift"));
  });

  it("a real secret beside them still keeps the tree, and only it is named", async () => {
    put(tree, OBJ + "/CredentialsPolicy.o", MACHO);
    put(tree, ".env.local", "API_KEY=live\n");
    put(tree, ".build/key.pem", ["-----BEGIN", "PRIVATE KEY-----\n"].join(" "));  // joined at run time: no test source holds a credential-shaped literal
    put(tree, "local/credentials.json", "{\"token\":\"live\"}\n");
    expect(await reasons()).toEqual(kept(".build/key.pem", ".env.local", "local/credentials.json"));
  });

  it("a byte copy is exempt under its source's name; the same bytes under another name, or one byte more, are not", async () => {
    put(tree, "local/credentials.md", "# How credentials are read\n");
    expect(await reasons()).toEqual([]);
    put(tree, ".env", "API_KEY=\n");
    put(tree, "local/credentials.md", "# How credentials are read\n\n");
    expect(await reasons()).toEqual(kept(".env", "local/credentials.md"));
  });

  it("a copy is judged by what the commit holds: a blob that was only ever staged is no tracked file", async () => {
    put(tree, ".env.local", "API_KEY=live\n");
    git(tree, "add", "-f", ".env.local");
    git(tree, "rm", "-q", "--cached", ".env.local");
    expect(await reasons()).toEqual(kept(".env.local"));
  });

  it.each([
    ["no tracked source has the name", OBJ + "/CredentialsOther.o", MACHO],
    ["the source's name differs in case", OBJ + "/credentialspolicy.o", MACHO],
    ["the tracked file of that name is not compiled", ".build/credentials.o", MACHO],
    ["the bytes are not an object file", OBJ + "/CredentialsPolicy.o", "password=live\n"],
    ["the file is empty", OBJ + "/CredentialsPolicy.o", ""],
    ["the dependency file does not name the source", OBJ + "/CredentialsPolicy.d", "password: live\n"],
    ["the dependency file names another source that ends the same", OBJ + "/CredentialsPolicy.d", "x.o : /w/OtherCredentialsPolicy.swift\n"],
    ["the source is named only as a target", OBJ + "/CredentialsPolicy.d", "CredentialsPolicy.swift : x\n"],
    ["the name is that of a key, whatever source shares it", ".build/id_rsa.o", ELF],
    ["the type is not a compiler product", ".build/CredentialsPolicy.json", "{}\n"],
    ["the constant values are not empty", OBJ + "/CredentialsPolicy.swiftconstvalues", "[{\"key\":\"live\"}]"],
    ["an index file's suffix is not one the index writes", OBJ + "/CredentialsPolicy.swift-notes.txt", "IDXR"],
    ["it lies under a folder named secrets", ".build/secrets/CredentialsPolicy.o", MACHO],
  ])("still keeps the tree when %s", async (_why, rel, content) => {
    put(tree, rel, content);
    expect(await reasons()).toEqual(kept(rel));
  });

  it("a link is never followed: one to a tracked file, or to an object file, still keeps the tree", async () => {
    fs.mkdirSync(path.join(tree, OBJ), { recursive: true });
    fs.writeFileSync(path.join(root, "outside.o"), MACHO);
    fs.symlinkSync(path.join(tree, "docs/credentials.md"), path.join(tree, ".build/credentials.md"));
    fs.symlinkSync(path.join(root, "outside.o"), path.join(tree, OBJ, "CredentialsPolicy.o"));
    expect(await reasons()).toEqual(kept(".build/credentials.md", OBJ + "/CredentialsPolicy.o"));
  });

  it.runIf(process.getuid?.() !== 0)("a file it cannot read still keeps the tree", async () => {
    put(tree, OBJ + "/CredentialsPolicy.o", MACHO);
    fs.chmodSync(path.join(tree, OBJ, "CredentialsPolicy.o"), 0o000);
    // The tracked file of this name is empty, so taking "unreadable" for "empty" would call this one a copy.
    put(tree, ".build/token.txt", "live\n");
    fs.chmodSync(path.join(tree, ".build/token.txt"), 0o000);
    expect(await reasons()).toEqual(kept(OBJ + "/CredentialsPolicy.o", ".build/token.txt"));
  });

  it("a C product is known by both of its usual names", async () => {
    put(tree, ".build/token_store.o", ELF);
    put(tree, ".build/token_store.c.o", ELF);
    put(tree, ".build/token_store.c.d", "token_store.c.o: /usr/include/stdio.h \\\n  ../lib/token_store.c\n");
    expect(await reasons()).toEqual([]);
  });

  it.runIf(spawnSync("gcc", ["--version"]).status === 0)("what gcc really writes is recognised", async () => {
    fs.mkdirSync(path.join(tree, ".build"));
    execFileSync("gcc", ["-MMD", "-c", "lib/token_store.c", "-o", ".build/token_store.o"], { cwd: tree });
    expect(fs.readdirSync(path.join(tree, ".build")).sort()).toEqual(["token_store.d", "token_store.o"]);
    expect(await reasons()).toEqual([]);
  });
});

describe("workspaces-5k4o4 (review-364 F1): the proof has a budget, and a tree whose budget runs out is kept with the reason", () => {
  const COPY = "local/credentials.md";
  const copies = (count: number): string[] => Array.from({ length: count }, (_value, i) => ".build/c" + String(i) + "/credentials.md");
  const putCopies = (count: number): void => { for (const file of copies(count)) put(tree, file, TRACKED["docs/credentials.md"] ?? ""); };
  const stopped = (why: string, ...files: string[]): { code: string; detail: string }[] => [{ code: "ignored-files-unreadable", detail: "secret-looking files not checked: " + why }, ...kept(...files)];

  it("files: at the limit all are proved; one more and none is, and no file is read", async () => {
    putCopies(3);
    expect(await reasons({ derivation: { files: 3 } })).toEqual([]);
    expect(await reasons({ derivation: { files: 2 } })).toEqual(stopped("more than 2 files", ...copies(3)));
  });

  it("bytes: the total over all files counts, not each file", async () => {
    putCopies(3);
    const each = Buffer.byteLength(TRACKED["docs/credentials.md"] ?? "");
    expect(await reasons({ derivation: { bytes: 3 * each } })).toEqual([]);
    expect(await reasons({ derivation: { bytes: 3 * each - 1 } })).toEqual(stopped("more than " + String(3 * each - 1) + " bytes", ...copies(3)));
  });

  it("one file over the single-file limit is not read, and keeps the tree by itself", async () => {
    putCopies(1);
    const each = Buffer.byteLength(TRACKED["docs/credentials.md"] ?? "");
    expect(await reasons({ derivation: { fileBytes: each } })).toEqual([]);
    expect(await reasons({ derivation: { fileBytes: each - 1 } })).toEqual(kept(...copies(1)));
  });

  it("time: the deadline is checked between files", async () => {
    putCopies(3);
    // The clock moves by a step each time it is read: at the start, for the listing, and for each of the three files.
    const clock = (step: number): { nowMs: () => number } => {
      let now = 0;
      return { nowMs: () => (now += step) };
    };
    expect(await reasons({ derivation: { ms: 5_000, clock: clock(1_000) } })).toEqual([]);
    expect(await reasons({ derivation: { ms: 4_000, clock: clock(1_000) } })).toEqual(stopped("over 4000 ms", ...copies(3)));
  });

  it.each([["the listing of HEAD", "ls-tree"], ["the history", "log"]])("time: a CLI call that hangs on %s is ended at the deadline", async (_what, verb) => {
    put(tree, COPY, "not a committed version\n");
    const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    const bin = path.join(root, "bin");
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, "git"), "#!/bin/sh\n[ \"$1\" = " + verb + " ] && exec sleep 20\nexec " + real + " \"$@\"\n", { mode: 0o755 });
    const saved = process.env["PATH"];
    process.env["PATH"] = bin + path.delimiter + (saved ?? "");
    const started = Date.now();
    try {
      expect(await reasons({ derivation: { ms: 500 } })).toEqual(stopped("over 500 ms", COPY));
    } finally {
      process.env["PATH"] = saved;
    }
    expect(Date.now() - started).toBeLessThan(10_000);
  }, 30_000);

  it("many names cost one history call, not one each", async () => {
    for (let i = 0; i < 5; i++) put(tree, "local/credentials" + String(i) + ".txt", "x" + String(i) + "\n");
    const calls: string[] = [];
    const run = (args: string[]): Promise<{ code: number; stdout: string; stderr: string }> => {
      calls.push(args[0] ?? "");
      return Promise.resolve({ code: 0, stdout: "", stderr: "" });
    };
    await derivedFromTracked(tree, Array.from({ length: 5 }, (_value, i) => "local/credentials" + String(i) + ".txt"), new DerivationWork(run));
    expect(calls).toEqual(["ls-tree", "log"]);
  });
});
