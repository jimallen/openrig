// workspaces-ca02.1 (nzmp F003 split A, HEX-002): the managed skill catalog's tree port answers what is at a path in the seat-folder
// rule's own words (PathKind), and the node adapter is the one place node's errno codes are read. The domain rows drive the two readers
// that used to compare ENOENT/ENOTDIR themselves (spec preflight's seat-folder look, the git-ignore planner's link check) with a port
// whose raw lstat and realpath fail with a plain error for the path in question: a reader that still asked them, and read a code, would
// answer from that error instead of from the port's words. The adapter rows pin the mapping, an unknown code and an error with no code
// included: neither is ever taken for "absent".
import fs from "node:fs";
import os from "node:os";
import nodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { catalogTreeKindsFrom, NODE_CATALOG_TREE_READS } from "../src/adapters/skill-catalog-tree-reads.js";
import { NODE_CATALOG_GIT_READS } from "../src/adapters/skill-catalog-git-reads.js";
import { getSeatCwdPresenceError, type PathKind, type PathKinds } from "../src/domain/cwd-resolution.js";
import { rigPreflight } from "../src/domain/rigspec-preflight.js";
import { RigSpecCodec } from "../src/domain/rigspec-codec.js";
import { planGitIgnores } from "../src/domain/skill/skill-catalog.js";
import type { CatalogTreeReads, TreeStat } from "../src/domain/skill/skill-catalog-tree-reads.js";
import type { AgentResolverFsOps } from "../src/domain/agent-resolver.js";
import type { RigSpec as PodRigSpec } from "../src/domain/rigspec-types.js";
import { catalogReadsOver } from "./helpers/catalog-repository-fake.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { NODE_PATH_JUDGE_IO } from "./helpers/node-path-judge-io.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { must } from "./helpers/must.js";

/** The node tree reads, except that the raw lstat and realpath of `path` fail with an error that carries no code, and the two looks
 *  at `path` answer as given. */
function treeAnswering(path: string, looks: { entry: PathKind; following: PathKind }): CatalogTreeReads {
  const raw = (): never => { throw new Error(`the reader asked the raw tree about ${path}`); };
  return {
    ...NODE_CATALOG_TREE_READS,
    lstat: (p) => (p === path ? raw() : NODE_CATALOG_TREE_READS.lstat(p)),
    realpath: (p) => (p === path ? raw() : NODE_CATALOG_TREE_READS.realpath(p)),
    kindOfEntry: (p) => (p === path ? looks.entry : NODE_CATALOG_TREE_READS.kindOfEntry(p)),
    kindFollowingLinks: (p) => (p === path ? looks.following : NODE_CATALOG_TREE_READS.kindFollowingLinks(p)),
  };
}

describe("spec preflight takes the seat folder's kind from the tree port's words (workspaces-ca02.1)", () => {
  const RIG_ROOT = "/project/rigs/ca02";
  const SEAT = "/fake-ca02/seat-folder";
  const agentFiles: AgentResolverFsOps = {
    readFile: (p) => {
      if (p === `${RIG_ROOT}/agents/impl/agent.yaml`) return `name: impl\nversion: "1.0.0"\nresources:\n  skills: []\nprofiles:\n  default:\n    uses:\n      skills: []`;
      throw new Error(`Not found: ${p}`);
    },
    exists: (p) => p === `${RIG_ROOT}/agents/impl/agent.yaml`,
  };
  const spec: PodRigSpec = {
    version: "0.2", name: "ca02-rig",
    pods: [{ id: "dev", label: "Dev", members: [{ id: "impl", agentRef: "local:agents/impl", runtime: "claude-code", cwd: SEAT, profile: "default" }], edges: [] }],
    edges: [],
  };
  const preflight = (tree: CatalogTreeReads) => rigPreflight({
    catalogPathJudgeIo: NODE_PATH_JUDGE_IO, host: fixedHostEnvironment(), catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: tree,
    rigSpecYaml: RigSpecCodec.serialize(spec), rigRoot: RIG_ROOT, fsOps: stubOf<NonNullable<Parameters<typeof rigPreflight>[0]["fsOps"]>>(agentFiles),
  });
  const notALink: PathKind = { kind: "directory" };

  it("a folder the port calls a directory passes", async () => {
    const result = await preflight(treeAnswering(SEAT, { entry: notALink, following: { kind: "directory" } }));
    expect(result.errors).toEqual([]);
  });

  it.each([
    ["absent", { kind: "absent" }],
    ["parent_not_directory", { kind: "parent_not_directory" }],
    ["unreadable", { kind: "unreadable", reason: "fake-ca02: the look was refused" }],
    ["other", { kind: "other" }],
  ] as const)("a folder the port calls %s is refused with the rule's own words for it", async (_name, following) => {
    const looks: PathKinds = { kindFollowingLinks: () => following, kindOfEntry: () => notALink };
    const expected = getSeatCwdPresenceError(SEAT, looks, true);
    expect(expected).not.toBeNull();
    const result = await preflight(treeAnswering(SEAT, { entry: notALink, following }));
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain(must(expected));
  });
});

describe("the git-ignore planner takes the ignore file's kind from the tree port's words (workspaces-ca02.1)", () => {
  const dirs: string[] = [];
  afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
  function seat() {
    const cwd = fs.realpathSync(fs.mkdtempSync(nodePath.join(os.tmpdir(), "openrig-ca02-")));
    dirs.push(cwd);
    fs.mkdirSync(nodePath.join(cwd, ".claude", "skills"), { recursive: true });
    const targetRoot = nodePath.join(cwd, ".claude", "skills");
    return {
      ignoreFile: nodePath.join(targetRoot, ".gitignore"),
      input: {
        cwd, runtime: "claude-code" as const, targetRoot, manifestPath: nodePath.join(cwd, ".openrig", "skill-loadouts", "claude-code.json"),
        owned: [{ id: "alpha", target: nodePath.join(targetRoot, "alpha"), sourceDir: "/cat/alpha", sourceRoot: "/cat", revision: "r", digest: "d",
          files: { "SKILL.md": "h" }, selectedBy: ["system" as const] }],
        catalogGitReads: catalogReadsOver({ root: cwd }),
      },
    };
  }

  it("an ignore file the port calls a link is refused before anything is planned", () => {
    const s = seat();
    const tree = treeAnswering(s.ignoreFile, { entry: { kind: "link" }, following: { kind: "absent" } });
    expect(() => planGitIgnores({ ...s.input, catalogTreeReads: tree })).toThrow(`refusing to modify a Git ignore file that is a symbolic link at ${s.ignoreFile}`);
  });

  it.each([["absent"], ["parent_not_directory"]] as const)("an ignore file the port calls %s is planned as a new file", (kind) => {
    const s = seat();
    const tree = treeAnswering(s.ignoreFile, { entry: { kind }, following: { kind } });
    const plans = planGitIgnores({ ...s.input, catalogTreeReads: { ...tree, pathExists: (p) => (p === s.ignoreFile ? false : tree.pathExists(p)) } });
    expect(plans.find((p) => p.path === s.ignoreFile)).toMatchObject({ originalExists: false, changed: true });
  });

  it("an ignore file the port cannot look at refuses the plan with the port's reason, never planned as absent", () => {
    const s = seat();
    const tree = treeAnswering(s.ignoreFile, { entry: { kind: "unreadable", reason: "fake-ca02: lstat refused" }, following: { kind: "absent" } });
    expect(() => planGitIgnores({ ...s.input, catalogTreeReads: tree })).toThrow(/fake-ca02: lstat refused/);
  });
});

describe("the node tree adapter: node's errors in the rule's words (workspaces-ca02.1)", () => {
  const coded = (code: string) => Object.assign(new Error(`${code}: fake`), { code });
  const stat = (kind: "link" | "directory" | "file"): TreeStat => ({
    isSymbolicLink: () => kind === "link", isDirectory: () => kind === "directory", isFile: () => kind === "file", mode: 0o755,
  });
  const failing = (err: unknown) => (): never => { throw err; };
  const neverAsked = (): never => { throw new Error("not asked"); };

  it.each([
    ["ENOENT", { kind: "absent" }],
    ["ENOTDIR", { kind: "parent_not_directory" }],
    ["EACCES", { kind: "unreadable", reason: "EACCES" }],
    ["ELOOP", { kind: "unreadable", reason: "ELOOP" }],
  ] as const)("an lstat that fails %s is %o", (code, kind) => {
    expect(catalogTreeKindsFrom(failing(coded(code)), neverAsked).kindOfEntry("/x")).toEqual(kind);
  });

  it("an lstat error with no code is unreadable with its message, and a thrown non-error with its text; neither is absent", () => {
    expect(catalogTreeKindsFrom(failing(new Error("disk said no")), neverAsked).kindOfEntry("/x")).toEqual({ kind: "unreadable", reason: "disk said no" });
    expect(catalogTreeKindsFrom(failing("bare string"), neverAsked).kindOfEntry("/x")).toEqual({ kind: "unreadable", reason: "bare string" });
  });

  it.each([["link", { kind: "link" }], ["directory", { kind: "directory" }], ["file", { kind: "other" }]] as const)(
    "an entry lstat calls a %s is %o", (kind, expected) => {
      expect(catalogTreeKindsFrom(() => stat(kind), neverAsked).kindOfEntry("/x")).toEqual(expected);
    });

  it("following links: the entry at the real path is judged, so a link resolves; a realpath failure maps like an lstat one", () => {
    const asked: string[] = [];
    const kinds = catalogTreeKindsFrom((p) => { asked.push(`lstat ${p}`); return stat("directory"); }, (p) => { asked.push(`realpath ${p}`); return "/real"; });
    expect(kinds.kindFollowingLinks("/x")).toEqual({ kind: "directory" });
    expect(asked).toEqual(["realpath /x", "lstat /real"]);
    expect(catalogTreeKindsFrom(neverAsked, failing(coded("ENOENT"))).kindFollowingLinks("/x")).toEqual({ kind: "absent" });
    expect(catalogTreeKindsFrom(neverAsked, failing(coded("ENOTDIR"))).kindFollowingLinks("/x")).toEqual({ kind: "parent_not_directory" });
    expect(catalogTreeKindsFrom(neverAsked, failing(coded("EPERM"))).kindFollowingLinks("/x")).toEqual({ kind: "unreadable", reason: "EPERM" });
    expect(catalogTreeKindsFrom(neverAsked, failing(new Error("no code here"))).kindFollowingLinks("/x")).toEqual({ kind: "unreadable", reason: "no code here" });
  });

  describe("over the real file system", () => {
    let tmp: string;
    beforeEach(() => { tmp = fs.realpathSync(fs.mkdtempSync(nodePath.join(os.tmpdir(), "openrig-ca02-node-"))); });
    afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

    it("a folder, a file, a link to a folder, a dangling link, a missing name and a name under a file", () => {
      fs.mkdirSync(nodePath.join(tmp, "dir"));
      fs.writeFileSync(nodePath.join(tmp, "file"), "x");
      fs.symlinkSync(nodePath.join(tmp, "dir"), nodePath.join(tmp, "link"));
      fs.symlinkSync(nodePath.join(tmp, "gone"), nodePath.join(tmp, "dangling"));
      const look = (name: string) => [NODE_CATALOG_TREE_READS.kindOfEntry(nodePath.join(tmp, name)), NODE_CATALOG_TREE_READS.kindFollowingLinks(nodePath.join(tmp, name))];
      expect(look("dir")).toEqual([{ kind: "directory" }, { kind: "directory" }]);
      expect(look("file")).toEqual([{ kind: "other" }, { kind: "other" }]);
      expect(look("link")).toEqual([{ kind: "link" }, { kind: "directory" }]);
      expect(look("dangling")).toEqual([{ kind: "link" }, { kind: "absent" }]);
      expect(look("missing")).toEqual([{ kind: "absent" }, { kind: "absent" }]);
      expect(look("file/child")).toEqual([{ kind: "parent_not_directory" }, { kind: "parent_not_directory" }]);
    });
  });
});
