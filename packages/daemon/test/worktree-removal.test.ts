// workspaces-o2ic.2: the one worktree-removal rule (domain/worktree/worktree-removal.ts), driven through its facts port with an in-memory reader.
// A row per guard, a row per unreadable fact (every refusal stays a refusal), and the order the CLI prints. The CLI's own sweep tests
// (packages/cli/test/worktree-sweep.test.ts, unedited) pin parity through the real git and process adapters.
import { describe, expect, it } from "vitest";
import {
  OPERATION_MARKERS, assessWorktreeRemoval, dependencyTreeParents, dependencyTreeRootParent, isDependencyTreeRoot, isUnderDependencyTree, looksSecret, removalKeepReasons,
  type PresentTreeFacts, type RemovalPolicy, type WorktreeRemovalFacts, type WorktreeRemovalFactsReader,
} from "../src/domain/worktree/worktree-removal.js";
import { must } from "./helpers/must.js";

const TREE = "/repo/.rig-worktrees/unit-a";
const NOW = 1_800_000_000_000;
const DAY = 86_400_000;
const policy: RemovalPolicy = { mergeTarget: "origin/main", olderThanMs: DAY, nowMs: NOW };

const cleanPresent = (): PresentTreeFacts => ({
  processCwds: { ok: true, value: ["/", "/home/someone"] }, unplaced: { ok: true, value: [] },
  status: { changedPaths: 0, error: null },
  ignored: { files: [], packageJsonDirs: [], nestedRepos: [], error: null },
  indexEntries: { ok: true, value: [{ tag: "H", path: "src/a.ts" }] },
  gitDir: { ok: true, value: { operations: OPERATION_MARKERS.map((marker) => ({ marker, present: false })), activity: { ms: NOW - 2 * DAY, error: null } } },
  merge: "merged",
});
const facts = (present: Partial<PresentTreeFacts> = {}, top: Partial<WorktreeRemovalFacts> = {}): WorktreeRemovalFacts => ({
  realPath: TREE, locked: null, mainRealPath: "/repo", otherWorktreeRealPaths: ["/repo/.rig-worktrees/unit-b"],
  directory: { present: { ...cleanPresent(), ...present } }, ...top,
});
const codes = (f: WorktreeRemovalFacts, p: RemovalPolicy = policy) => removalKeepReasons(f, p).map((r) => r.code);

describe("the worktree removal rule (pure core)", () => {
  it("a merged, clean, unlocked, unused, old tree with no guard tripped may be removed: no reason", () => {
    expect(removalKeepReasons(facts(), policy)).toEqual([]);
  });

  it("locked: kept, with the lock's reason, or a stated one when it gave none", () => {
    expect(removalKeepReasons(facts({}, { locked: "pinned by a seat" }), policy)).toEqual([{ code: "locked", detail: "pinned by a seat" }]);
    expect(removalKeepReasons(facts({}, { locked: "" }), policy)).toEqual([{ code: "locked", detail: "locked without a reason" }]);
  });

  it("a missing directory is left to git worktree prune, and nothing inside it is judged", () => {
    expect(removalKeepReasons(facts({}, { directory: { missing: "gitdir file points to non-existent location" } }), policy)).toEqual([
      { code: "prunable-missing", detail: "gitdir file points to non-existent location; leave to 'git worktree prune'" },
    ]);
    expect(must(removalKeepReasons(facts({}, { directory: { missing: "" } }), policy)[0]).detail).toBe("directory is missing; leave to 'git worktree prune'");
  });

  it("the main checkout is never removable, whatever else holds", () => {
    expect(codes(facts({}, { mainRealPath: TREE }))).toEqual(["in-use", "contains-another-worktree"]);
  });

  describe("in use (the process table, read on Linux from /proc and on macOS from lsof)", () => {
    it("a process standing in the tree, or below it, keeps it", () => {
      expect(codes(facts({ processCwds: { ok: true, value: ["/", TREE] } }))).toEqual(["in-use"]);
      expect(codes(facts({ processCwds: { ok: true, value: [`${TREE}/src/deep`] } }))).toEqual(["in-use"]);
    });
    it("a look-alike sibling path is not inside it", () => {
      expect(codes(facts({ processCwds: { ok: true, value: [`${TREE}-old`, `${TREE}x/src`] } }))).toEqual([]);
    });
    it("a process table that could not be read keeps it (unreadable is not 'nothing in use')", () => {
      expect(removalKeepReasons(facts({ processCwds: { ok: false, error: "lsof unavailable" } }), policy)).toEqual([
        { code: "in-use-probe-failed", detail: "could not enumerate process working directories: lsof unavailable" },
      ]);
    });
  });

  it("a tree that holds another checkout is kept", () => {
    expect(codes(facts({}, { otherWorktreeRealPaths: [`${TREE}/nested-unit`] }))).toEqual(["contains-another-worktree"]);
    expect(codes(facts({}, { mainRealPath: `${TREE}/main` }))).toEqual(["contains-another-worktree"]);
  });

  it("uncommitted changes, and a status git could not fully read (even with paths listed), keep it", () => {
    expect(removalKeepReasons(facts({ status: { changedPaths: 3, error: null } }), policy)).toEqual([{ code: "uncommitted-changes", detail: "3 changed or untracked path(s)" }]);
    expect(codes(facts({ status: { changedPaths: 1, error: "could not open directory 'x/'" } }))).toEqual(["status-unreadable", "uncommitted-changes"]);
  });

  it.each([
    "packages/daemon/dist/domain/context-packs/token-estimate.d.ts",
    "packages/cli/dist/token-cache.js",
    "packages/cli/dist/token-cache.js.map",
    "packages/cli/dist/keyboard.d.ts",
    "packages/cli/dist/keyboard.js",
    "packages/cli/dist/keyboard.js.map",
  ])("does not mark generated output as a secret: %s", (file) => {
    expect(looksSecret(file)).toBe(false);
    expect(codes(facts({ ignored: { ...cleanPresent().ignored, files: [file] } }))).toEqual([]);
  });

  it.each([".env", "a/.env.local", "a/.env.production.js", "a/cert.pem", "a/token.key"])("keeps help-named secret at any depth: %s", (file) => {
    expect(looksSecret(file)).toBe(true);
    expect(codes(facts({ ignored: { ...cleanPresent().ignored, files: [file] } }))).toEqual(["secret-looking-ignored-file"]);
  });

  describe("guard: secret-looking ignored files", () => {
    it("keeps the tree, naming the first five", () => {
      const files = [".env", "config/.env.example", "deploy/key.pem", "id_rsa", "secrets/notes.txt", "a/.npmrc", "token.json"];
      expect(removalKeepReasons(facts({ ignored: { files, packageJsonDirs: [], nestedRepos: [], error: null } }), policy)).toEqual([
        { code: "secret-looking-ignored-file", detail: ".env, config/.env.example, deploy/key.pem, id_rsa, secrets/notes.txt (+2 more)" },
      ]);
    });
    it("an ignored file that does not look secret never keeps it", () => {
      expect(codes(facts({ ignored: { files: ["dist/app.js", "coverage/lcov.info", "envoy.yaml"], packageJsonDirs: [], nestedRepos: [], error: null } }))).toEqual([]);
    });
    it("the predicate: case-insensitive, strict on templates, any secrets/ directory", () => {
      for (const p of [".ENV", ".env.example", ".envrc", "prod.env", "a/b.KEY", "id_ed25519.pub", ".netrc", ".pgpass", "credentials.json", "x/secrets/y", "store.p12"]) {
        expect(looksSecret(p), p).toBe(true);
      }
      for (const p of ["environment.ts", "keyboard.ts", "src/tokenizer-notes/x.ts", "secret.md", "README"]) expect(looksSecret(p), p).toBe(false);
    });
  });

  describe("the dependency-tree exemption (a node_modules beside a package.json)", () => {
    const ignored = (files: string[], packageJsonDirs: string[]): Partial<PresentTreeFacts> => ({ ignored: { files, packageJsonDirs, nestedRepos: [], error: null } });
    it("a secret-looking file under a real dependency tree does not keep it", () => {
      expect(codes(facts(ignored(["node_modules/pkg/k.pem"], [""])))).toEqual([]);
      expect(codes(facts(ignored(["web/node_modules/a/node_modules/b/.npmrc"], ["web/node_modules/a"])))).toEqual([]);
    });
    it("one under a node_modules with no package.json beside it keeps it (just a directory name)", () => {
      expect(removalKeepReasons(facts(ignored(["config/node_modules/real.key"], [])), policy)).toEqual([
        { code: "secret-looking-ignored-file", detail: "config/node_modules/real.key" },
      ]);
      // a package.json somewhere else exempts nothing here
      expect(codes(facts(ignored(["config/node_modules/real.key"], ["", "web"])))).toEqual(["secret-looking-ignored-file"]);
    });
    it("the parents the rule reads, outermost first, and the predicate over them", () => {
      expect(dependencyTreeParents("a/node_modules/b/node_modules/c/.env")).toEqual(["a", "a/node_modules/b"]);
      expect(dependencyTreeParents("node_modules/x")).toEqual([""]);
      expect(dependencyTreeParents("src/node_modules")).toEqual([]);
      expect(dependencyTreeParents(".env")).toEqual([]);
      expect(isUnderDependencyTree("a/node_modules/b/node_modules/c/.env", (d) => d === "a/node_modules/b")).toBe(true);
      expect(isUnderDependencyTree("a/node_modules/b/.env", (d) => d === "b")).toBe(false);
      expect(dependencyTreeRootParent("a/node_modules")).toBe("a");
      expect(dependencyTreeRootParent("node_modules")).toBe("");
      expect(dependencyTreeRootParent("a/node_modules/b")).toBeNull();
      expect(dependencyTreeRootParent("my_node_modules")).toBeNull();
      expect(isDependencyTreeRoot("web/node_modules", (d) => d === "web")).toBe(true);
      expect(isDependencyTreeRoot("web/node_modules", (d) => d === "")).toBe(false);
      expect(isDependencyTreeRoot("web/vendor", () => true)).toBe(false);
    });
  });

  it("guard: a nested repo in an ignored path keeps it, its files being invisible to git", () => {
    expect(removalKeepReasons(facts({ ignored: { files: [], packageJsonDirs: [], nestedRepos: ["vendor/lib/.git"], error: null } }), policy)).toEqual([
      { code: "nested-repo-in-ignored-path", detail: "vendor/lib/.git; its files are invisible to git here" },
    ]);
  });

  it("ignored paths that could not be read keep it", () => {
    expect(removalKeepReasons(facts({ ignored: { files: [], packageJsonDirs: [], nestedRepos: [], error: "more than 10 entries under ignored paths" } }), policy)).toEqual([
      { code: "ignored-files-unreadable", detail: "more than 10 entries under ignored paths" },
    ]);
  });

  it("a scan that stopped partway keeps it for the stop AND for what it had already found (z3 printed all three)", () => {
    const ignored = { files: [".env", "node_modules/p/k.pem"], packageJsonDirs: [""], nestedRepos: ["a/.git"], error: "more than 3 entries under ignored paths" };
    expect(removalKeepReasons(facts({ ignored }), policy)).toEqual([
      { code: "ignored-files-unreadable", detail: "more than 3 entries under ignored paths" },
      { code: "secret-looking-ignored-file", detail: ".env" },
      { code: "nested-repo-in-ignored-path", detail: "a/.git; its files are invisible to git here" },
    ]);
  });

  describe("guard: hidden index flags", () => {
    it("assume-unchanged (h) and skip-worktree (S) entries keep it", () => {
      const value = [{ tag: "H", path: "a" }, { tag: "h", path: "b" }, { tag: "S", path: "c" }];
      expect(removalKeepReasons(facts({ indexEntries: { ok: true, value } }), policy)).toEqual([
        { code: "hidden-index-flags", detail: "b [h], c [S]: assume-unchanged/skip-worktree edits are invisible to git status" },
      ]);
    });
    it("an index that could not be listed keeps it", () => {
      expect(codes(facts({ indexEntries: { ok: false, error: "index file corrupt" } }))).toEqual(["index-flags-unreadable"]);
    });
  });

  describe("guard: an operation in progress", () => {
    it("each marker present keeps it, by name", () => {
      for (const marker of OPERATION_MARKERS) {
        const operations = OPERATION_MARKERS.map((m) => ({ marker: m, present: m === marker }));
        expect(removalKeepReasons(facts({ gitDir: { ok: true, value: { operations, activity: { ms: NOW - 2 * DAY, error: null } } } }), policy), marker).toEqual([
          { code: "operation-in-progress", detail: `${marker} present` },
        ]);
      }
    });
    it("a marker that could not be checked keeps it", () => {
      const operations = OPERATION_MARKERS.map((m) => ({ marker: m, present: m === "MERGE_HEAD" ? null : false }));
      expect(removalKeepReasons(facts({ gitDir: { ok: true, value: { operations, activity: { ms: NOW - 2 * DAY, error: null } } } }), policy)).toEqual([
        { code: "operation-in-progress", detail: "could not check MERGE_HEAD" },
      ]);
    });
    it("a git dir that could not be found keeps it", () => {
      expect(removalKeepReasons(facts({ gitDir: { ok: false, error: "fatal: not a git repository" } }), policy)).toEqual([
        { code: "age-unreadable", detail: "git-dir unreadable: fatal: not a git repository" },
      ]);
    });
  });

  describe("age", () => {
    const at = (ms: number | null, error: string | null = null): Partial<PresentTreeFacts> => ({
      gitDir: { ok: true, value: { operations: [], activity: { ms, error } } },
    });
    it("activity inside the floor keeps it; at or past the floor it does not; a zero floor disables the guard", () => {
      expect(removalKeepReasons(facts(at(NOW - 30 * 60_000)), policy)).toEqual([{ code: "too-recent", detail: "last git activity 30 minute(s) ago" }]);
      expect(codes(facts(at(NOW - DAY)))).toEqual([]);
      expect(codes(facts(at(NOW - 1)), { ...policy, olderThanMs: 0 })).toEqual([]);
    });
    it("activity that could not be read keeps it, even with the guard off", () => {
      expect(removalKeepReasons(facts(at(null, "no HEAD/index/reflog timestamps found")), { ...policy, olderThanMs: 0 })).toEqual([
        { code: "age-unreadable", detail: "no HEAD/index/reflog timestamps found" },
      ]);
      expect(removalKeepReasons(facts(at(null)), policy)).toEqual([{ code: "age-unreadable", detail: "unknown" }]);
    });
  });

  it("merged: not an ancestor, an unreadable HEAD and a failed check each keep it", () => {
    expect(removalKeepReasons(facts({ merge: "not-merged" }), policy)).toEqual([
      { code: "not-merged", detail: "HEAD is not an ancestor of origin/main (squash-merged branches cannot be proven merged by git alone)" },
    ]);
    expect(removalKeepReasons(facts({ merge: "head-unreadable" }), policy)).toEqual([{ code: "head-unreadable", detail: "HEAD does not resolve to a commit" }]);
    expect(removalKeepReasons(facts({ merge: { failed: "error: Could not read 1234" } }), policy)).toEqual([{ code: "merge-check-failed", detail: "error: Could not read 1234" }]);
  });

  it("every reason that holds is listed, in the order the CLI prints", () => {
    const all = facts({
      processCwds: { ok: true, value: [TREE] },
      status: { changedPaths: 1, error: "partial" },
      ignored: { files: [".env"], packageJsonDirs: [], nestedRepos: ["v/.git"], error: null },
      indexEntries: { ok: true, value: [{ tag: "S", path: "x" }] },
      gitDir: { ok: true, value: { operations: [{ marker: "rebase-merge", present: true }], activity: { ms: NOW, error: null } } },
      merge: "not-merged",
    }, { locked: "why", otherWorktreeRealPaths: [`${TREE}/in`] });
    expect(codes(all)).toEqual([
      "locked", "in-use", "contains-another-worktree", "status-unreadable", "uncommitted-changes", "secret-looking-ignored-file",
      "nested-repo-in-ignored-path", "hidden-index-flags", "operation-in-progress", "too-recent", "not-merged",
    ]);
  });
});

describe("assessWorktreeRemoval (the inbound use case, through the facts port)", () => {
  it("reads the named tree's facts through the port and returns the rule's reasons", async () => {
    const asked: string[] = [];
    const reader: WorktreeRemovalFactsReader = { read: (p) => { asked.push(p); return Promise.resolve(facts({ merge: "not-merged" })); } };
    expect((await assessWorktreeRemoval(reader, TREE, policy)).map((r) => r.code)).toEqual(["not-merged"]);
    expect(asked).toEqual([TREE]);
  });
});
