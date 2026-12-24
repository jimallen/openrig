import { hermeticGitEnv } from "./helpers/hermetic-git-env.js";
import { restoreDaemonFixtureEnvironment } from "./helpers/restore-daemon-fixture-env.js";
// workspaces-tko9: Python dependency-tree exemption for worktree removal (threat-line pinned).
// Threat line:
//   in scope: a real secret (.env, key, or token file) at a project path, or in an ignored folder
//     that merely looks like a Python install, must still block removal.
//   out of scope: an adversary who writes a fake venv into the worktree to hide a secret, and
//     secrets that ship inside a real installed package.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { readTreeFacts } from "../src/adapters/node-worktree-removal-facts.js";
import {
  OPERATION_MARKERS,
  isDependencyTreeRoot,
  isUnderDependencyTree,
  looksSecret,
  removalKeepReasons,
  type PresentTreeFacts,
  type RemovalPolicy,
  type WorktreeRemovalFacts,
} from "../src/domain/worktree/worktree-removal.js";

const GIT_ENV = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
};
const savedEnv: Record<string, string | undefined> = {};
beforeAll(() => {
  for (const [k, v] of Object.entries(GIT_ENV)) {
    savedEnv[k] = process.env[k];
    process.env[k] = v;
  }
});
afterAll(() => {
  restoreDaemonFixtureEnvironment(new Map(Object.entries(savedEnv)));
});

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", args, { env: { ...hermeticGitEnv(), ...GIT_ENV }, cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

const tempRoots: string[] = [];
afterEach(() => {
  for (const dir of tempRoots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function makeWorktreeFixture(excludeLines: readonly string[]): { repo: string; tree: string; targetSha: string } {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tko9-pydeps-")));
  tempRoots.push(root);
  const repo = path.join(root, "repo");
  git(root, "init", "-b", "master", repo);
  fs.writeFileSync(path.join(repo, "README.md"), "seed\n");
  git(repo, "add", ".");
  git(repo, "commit", "-m", "seed");
  const targetSha = git(repo, "rev-parse", "HEAD");
  fs.mkdirSync(path.join(repo, ".git", "info"), { recursive: true });
  fs.appendFileSync(path.join(repo, ".git", "info", "exclude"), `${excludeLines.join("\n")}\n`);
  const tree = path.join(root, "wt-eztrack");
  git(repo, "worktree", "add", "-b", "wt-eztrack", tree);
  return { repo, tree: fs.realpathSync(tree), targetSha };
}

function writeFile(root: string, rel: string, content = "placeholder\n"): void {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}

const NOW = 1_800_000_000_000;
const DAY = 86_400_000;
const POLICY: RemovalPolicy = { mergeTarget: "master", olderThanMs: 0, nowMs: NOW + 10 * DAY };

async function assessFixture(repo: string, tree: string, targetSha: string) {
  const facts = await readTreeFacts(
    { path: tree, head: targetSha, branch: "refs/heads/wt-eztrack", bare: false, locked: null, prunable: null },
    tree,
    [],
    fs.realpathSync(repo),
    { result: { cwds: [], unreadable: 0 }, error: null },
    {},
    targetSha,
  );
  return removalKeepReasons(facts, POLICY);
}

function pureFacts(ignored: PresentTreeFacts["ignored"]): WorktreeRemovalFacts {
  return {
    realPath: "/repo/.rig-worktrees/wt-py",
    locked: null,
    mainRealPath: "/repo",
    otherWorktreeRealPaths: [],
    directory: {
      present: {
        processCwds: { ok: true, value: ["/"] }, unplaced: { ok: true, value: [] },
        status: { changedPaths: 0, error: null },
        ignored,
        indexEntries: { ok: true, value: [{ tag: "H", path: "README.md" }] },
        gitDir: {
          ok: true,
          value: {
            operations: OPERATION_MARKERS.map((marker) => ({ marker, present: false })),
            activity: { ms: NOW - 2 * DAY, error: null },
          },
        },
        merge: "merged",
      },
    },
  };
}

describe("workspaces-tko9: Python dependency-tree recognition in worktree removal", () => {
  it("pure domain: recognizes verified Python site-packages and dist-packages under lib|lib64/pythonX.Y while rejecting malformed paths and sibling venv secrets", () => {
    const ezSite = ".build/lint-tools/python-packages-x/lib/python3.15/site-packages";
    const debianDist = ".venv/lib64/python3.12/dist-packages";
    const rootSite = "lib/python3.11/site-packages";
    const verified = new Set([ezSite, debianDist, rootSite]);
    const isPy = (root: string) => verified.has(root);

    // Baseline check: the vendored eztrack filenames do match looksSecret.
    expect(looksSecret(`${ezSite}/pip/_vendor/pygments/token.py`)).toBe(true);
    expect(looksSecret(`${ezSite}/pip/_vendor/certifi/cacert.pem`)).toBe(true);
    expect(looksSecret(`${ezSite}/openpyxl/formula/tokenizer.py`)).toBe(true);

    // Positive: verified Python dependency roots exempt vendored files beneath them.
    expect(isDependencyTreeRoot(ezSite, () => false, isPy)).toBe(true);
    expect(isDependencyTreeRoot(debianDist, () => false, isPy)).toBe(true);
    expect(isDependencyTreeRoot(rootSite, () => false, isPy)).toBe(true);
    expect(isUnderDependencyTree(`${ezSite}/pip/_vendor/pygments/token.py`, () => false, isPy)).toBe(true);
    expect(isUnderDependencyTree(`${ezSite}/pip/_vendor/certifi/cacert.pem`, () => false, isPy)).toBe(true);
    expect(isUnderDependencyTree(`${ezSite}/openpyxl/formula/tokenizer.py`, () => false, isPy)).toBe(true);
    expect(isUnderDependencyTree(`${debianDist}/certifi/cacert.pem`, () => false, isPy)).toBe(true);
    expect(isUnderDependencyTree(`${rootSite}/pkg/token.py`, () => false, isPy)).toBe(true);

    // Negative: unverified Python site-packages path is NOT exempted.
    expect(isDependencyTreeRoot(ezSite, () => false, () => false)).toBe(false);
    expect(isUnderDependencyTree(`${ezSite}/pip/_vendor/pygments/token.py`, () => false, () => false)).toBe(false);

    // Negative: secrets at the venv root or intermediate lib/pythonX.Y directories are NOT under site-packages.
    for (const outside of [
      ".build/lint-tools/python-packages-x/.env",
      ".build/lint-tools/python-packages-x/token.py",
      ".build/lint-tools/python-packages-x/lib/cacert.pem",
      ".build/lint-tools/python-packages-x/lib/python3.15/token.py",
      ".build/lint-tools/python-packages-x/lib/python3.15/site-packages",
    ]) {
      expect(isUnderDependencyTree(outside, () => false, () => true), outside).toBe(false);
    }

    // Negative: malformed or look-alike directory shapes NEVER qualify even if predicate returns true.
    for (const badRoot of [
      "site-packages",
      "foo/site-packages",
      "lib/python/site-packages",
      "lib/python3/site-packages",
      "lib/python3.15.1/site-packages",
      "lib/python3.15a/site-packages",
      "lib/python3.15/other-packages",
      "lib32/python3.15/site-packages",
      "my_lib/python3.15/site-packages",
      "lib/python3.15/my_site-packages",
    ]) {
      expect(isDependencyTreeRoot(badRoot, () => false, () => true), badRoot).toBe(false);
      expect(isUnderDependencyTree(`${badRoot}/token.py`, () => false, () => true), badRoot).toBe(false);
    }

    // removalKeepReasons: exempts verified site-packages files, still blocks project-path files.
    const reasons = removalKeepReasons(
      pureFacts({
        files: [
          `${ezSite}/pip/_vendor/pygments/token.py`,
          `${ezSite}/pip/_vendor/certifi/cacert.pem`,
          `${ezSite}/openpyxl/formula/tokenizer.py`,
          "pip/_vendor/pygments/token.py",
          "certifi/cacert.pem",
        ],
        packageJsonDirs: [],
        pythonDependencyDirs: [ezSite],
        nestedRepos: [],
        error: null,
      }),
      POLICY,
    );
    expect(reasons).toEqual([
      {
        code: "secret-looking-ignored-file",
        detail: "pip/_vendor/pygments/token.py, certifi/cacert.pem",
      },
    ]);
  });

  it("real worktree (eztrack venv layout with pyvenv.cfg): reports removable with vendored token.py, cacert.pem, and tokenizer.py while same names at project paths still block", async () => {
    const ezRoot = ".build/lint-tools/python-packages-x";
    const ezSite = `${ezRoot}/lib/python3.15/site-packages`;

    // Removable: eztrack venv with pyvenv.cfg + vendored secret-looking files.
    const removable = makeWorktreeFixture([".build/"]);
    writeFile(removable.tree, `${ezRoot}/pyvenv.cfg`, "home = /usr/bin\nversion = 3.15.0\n");
    writeFile(removable.tree, `${ezSite}/pip/_vendor/pygments/token.py`, "TOKEN = 1\n");
    writeFile(removable.tree, `${ezSite}/pip/_vendor/certifi/cacert.pem`, "-----BEGIN CERTIFICATE-----\n");
    writeFile(removable.tree, `${ezSite}/openpyxl/formula/tokenizer.py`, "class Tokenizer: pass\n");
    expect(await assessFixture(removable.repo, removable.tree, removable.targetSha)).toEqual([]);

    // Blocked: same filenames placed at project paths still keep the tree.
    const projectSecrets = makeWorktreeFixture([".build/", "pip/", "certifi/", "openpyxl/"]);
    writeFile(projectSecrets.tree, `${ezRoot}/pyvenv.cfg`, "home = /usr/bin\n");
    writeFile(projectSecrets.tree, `${ezSite}/pip/_vendor/pygments/token.py`, "TOKEN = 1\n");
    writeFile(projectSecrets.tree, "pip/_vendor/pygments/token.py", "REAL_SECRET = 1\n");
    writeFile(projectSecrets.tree, "certifi/cacert.pem", "REAL_CERT\n");
    expect(await assessFixture(projectSecrets.repo, projectSecrets.tree, projectSecrets.targetSha)).toEqual([
      {
        code: "secret-looking-ignored-file",
        detail: "certifi/cacert.pem, pip/_vendor/pygments/token.py",
      },
    ]);

    // Blocked: a real secret placed at the venv root (sibling of pyvenv.cfg, outside site-packages) still keeps the tree.
    const venvRootSecret = makeWorktreeFixture([".build/"]);
    writeFile(venvRootSecret.tree, `${ezRoot}/pyvenv.cfg`, "home = /usr/bin\n");
    writeFile(venvRootSecret.tree, `${ezRoot}/.env`, "API_KEY=live\n");
    writeFile(venvRootSecret.tree, `${ezSite}/pip/_vendor/pygments/token.py`, "TOKEN = 1\n");
    expect(await assessFixture(venvRootSecret.repo, venvRootSecret.tree, venvRootSecret.targetSha)).toEqual([
      {
        code: "secret-looking-ignored-file",
        detail: `${ezRoot}/.env`,
      },
    ]);
  });

  it("real worktree (PEP 376 pip --prefix layout without pyvenv.cfg): reports removable when site-packages contains a real <pkg>.dist-info/METADATA file", async () => {
    const ezSite = ".build/lint-tools/python-packages-x/lib/python3.15/site-packages";
    const { repo, tree, targetSha } = makeWorktreeFixture([".build/"]);
    writeFile(tree, `${ezSite}/pip-25.0.dist-info/METADATA`, "Metadata-Version: 2.1\nName: pip\nVersion: 25.0\n");
    writeFile(tree, `${ezSite}/pip/_vendor/pygments/token.py`, "TOKEN = 1\n");
    writeFile(tree, `${ezSite}/pip/_vendor/certifi/cacert.pem`, "-----BEGIN CERTIFICATE-----\n");
    writeFile(tree, `${ezSite}/openpyxl/formula/tokenizer.py`, "class Tokenizer: pass\n");

    expect(await assessFixture(repo, tree, targetSha)).toEqual([]);
  });

  it("negative threat-line pins: look-alike Python folders without a valid marker, directory/empty/symlinked markers, and nested .git repos still block removal", async () => {
    const ezRoot = ".build/lint-tools/python-packages-x";
    const ezSite = `${ezRoot}/lib/python3.15/site-packages`;

    // 1. Bare look-alike directory with neither pyvenv.cfg nor *.dist-info/METADATA -> KEPT.
    const bare = makeWorktreeFixture([".build/"]);
    writeFile(bare.tree, `${ezSite}/pip/_vendor/pygments/token.py`, "secret\n");
    writeFile(bare.tree, `${ezSite}/certifi/cacert.pem`, "secret\n");
    expect(await assessFixture(bare.repo, bare.tree, bare.targetSha)).toEqual([
      {
        code: "secret-looking-ignored-file",
        detail: `${ezSite}/certifi/cacert.pem, ${ezSite}/pip/_vendor/pygments/token.py`,
      },
    ]);

    // 2. Directory named pyvenv.cfg/ (not a regular file), empty foo.dist-info/ (no METADATA),
    //    bar.dist-info/METADATA/ as a directory (not a regular file),
    //    invalid dot-prefixed .dist-info/METADATA, and symlinked evil.dist-info -> KEPT.
    const fakeMarkers = makeWorktreeFixture([".build/"]);
    fs.mkdirSync(path.join(fakeMarkers.tree, ezRoot, "pyvenv.cfg"), { recursive: true });
    fs.mkdirSync(path.join(fakeMarkers.tree, ezSite, "foo.dist-info"), { recursive: true });
    fs.mkdirSync(path.join(fakeMarkers.tree, ezSite, "bar.dist-info", "METADATA"), { recursive: true });
    writeFile(fakeMarkers.tree, `${ezSite}/.dist-info/METADATA`, "Name: dot\n");
    const externalDistInfo = fs.mkdtempSync(path.join(os.tmpdir(), "tko9-ext-dist-"));
    tempRoots.push(externalDistInfo);
    fs.writeFileSync(path.join(externalDistInfo, "METADATA"), "Name: external\n");
    fs.symlinkSync(externalDistInfo, path.join(fakeMarkers.tree, ezSite, "evil.dist-info"));
    writeFile(fakeMarkers.tree, `${ezSite}/pip/_vendor/pygments/token.py`, "secret\n");
    expect(await assessFixture(fakeMarkers.repo, fakeMarkers.tree, fakeMarkers.targetSha)).toEqual([
      {
        code: "secret-looking-ignored-file",
        detail: `${ezSite}/pip/_vendor/pygments/token.py`,
      },
    ]);

    // 3. Nested .git under both verified site-packages and unverified look-alike blocks removal (workspaces-a6xt Item 3).
    const nested = makeWorktreeFixture([".build/", "unverified/"]);
    writeFile(nested.tree, `${ezRoot}/pyvenv.cfg`, "home = /usr/bin\n");
    writeFile(nested.tree, `${ezSite}/pkg/.git/HEAD`, "ref: refs/heads/main\n");
    writeFile(nested.tree, "unverified/lib/python3.15/site-packages/pkg/.git/HEAD", "ref: refs/heads/main\n");
    expect(await assessFixture(nested.repo, nested.tree, nested.targetSha)).toEqual([
      {
        code: "nested-repo-in-ignored-path",
        detail: `${ezSite}/pkg/.git, unverified/lib/python3.15/site-packages/pkg/.git; its files are invisible to git here`,
      },
    ]);

    const directIgnored = makeWorktreeFixture([`${ezSite}/`, `${ezRoot}/pyvenv.cfg`]);
    writeFile(directIgnored.tree, `${ezRoot}/pyvenv.cfg`, "home = /usr/bin\n");
    writeFile(directIgnored.tree, `${ezSite}/pkg/.git/HEAD`, "ref: refs/heads/main\n");
    expect(await assessFixture(directIgnored.repo, directIgnored.tree, directIgnored.targetSha)).toEqual([
      {
        code: "nested-repo-in-ignored-path",
        detail: `${ezSite}/pkg/.git; its files are invisible to git here`,
      },
    ]);
  });

  it("fail-closed pins: self-symlink pyvenv.cfg is refused by lstat and non-ENOENT stat errors (ELOOP) on *.dist-info/METADATA keep the tree as ignored-files-unreadable", async () => {
    const ezRoot = ".build/lint-tools/python-packages-x";
    const ezSite = `${ezRoot}/lib/python3.15/site-packages`;

    // 1. Self-symlink pyvenv.cfg is refused by lstat (not a regular file) -> keeps tree as secret-looking-ignored-file (workspaces-a6xt Item 4).
    const pyvenvLoop = makeWorktreeFixture([".build/"]);
    writeFile(pyvenvLoop.tree, `${ezSite}/pip/_vendor/pygments/token.py`, "TOKEN = 1\n");
    fs.symlinkSync("pyvenv.cfg", path.join(pyvenvLoop.tree, ezRoot, "pyvenv.cfg"));
    expect(await assessFixture(pyvenvLoop.repo, pyvenvLoop.tree, pyvenvLoop.targetSha)).toEqual([
      { code: "secret-looking-ignored-file", detail: `${ezSite}/pip/_vendor/pygments/token.py` },
    ]);

    // 2. Self-symlink loop on foo.dist-info/METADATA (when pyvenv.cfg is absent) -> ignored-files-unreadable.
    const metadataLoop = makeWorktreeFixture([".build/"]);
    writeFile(metadataLoop.tree, `${ezSite}/pip/_vendor/pygments/token.py`, "TOKEN = 1\n");
    fs.mkdirSync(path.join(metadataLoop.tree, ezSite, "pip-25.0.dist-info"), { recursive: true });
    fs.symlinkSync("METADATA", path.join(metadataLoop.tree, ezSite, "pip-25.0.dist-info", "METADATA"));
    const metaReasons = await assessFixture(metadataLoop.repo, metadataLoop.tree, metadataLoop.targetSha);
    expect(metaReasons).toHaveLength(1);
    expect(metaReasons[0]?.code).toBe("ignored-files-unreadable");
    expect(metaReasons[0]?.detail).toContain("ELOOP");
  });
});

describe("workspaces-a6xt: tko9 follow-ups (free-threaded pythonX.Yt, site-packages root .env, nested .git, pyvenv.cfg symlink)", () => {
  it("Item 1: recognises free-threaded CPython site-packages/dist-packages by pattern (python<maj>.<min>t) in pure domain and real worktrees", async () => {
    const py313t = ".venv/lib/python3.13t/site-packages";
    const py314t = ".build/tools/lib/python3.14t/site-packages";
    const py315tDist = ".venv/lib64/python3.15t/dist-packages";
    const py40t = "lib/python4.0t/site-packages";
    const verified = new Set([py313t, py314t, py315tDist, py40t]);
    const isPy = (root: string) => verified.has(root);

    for (const root of [py313t, py314t, py315tDist, py40t]) {
      expect(isDependencyTreeRoot(root, () => false, isPy), root).toBe(true);
      expect(isUnderDependencyTree(`${root}/certifi/cacert.pem`, () => false, isPy), root).toBe(true);
    }

    for (const bad of [
      "lib/python3.13tt/site-packages",
      "lib/python3t/site-packages",
      "lib/python3.13T/site-packages",
      "lib/python3.13x/site-packages",
      "lib/python3.15a/site-packages",
    ]) {
      expect(isDependencyTreeRoot(bad, () => false, () => true), bad).toBe(false);
      expect(isUnderDependencyTree(`${bad}/certifi/cacert.pem`, () => false, () => true), bad).toBe(false);
    }

    // Real worktree: free-threaded venv with pyvenv.cfg -> removable.
    const venv313t = makeWorktreeFixture([".venv/"]);
    writeFile(venv313t.tree, ".venv/pyvenv.cfg", "home = /usr/bin\nversion = 3.13.2\n");
    writeFile(venv313t.tree, `${py313t}/pip/_vendor/pygments/token.py`, "TOKEN = 1\n");
    writeFile(venv313t.tree, `${py313t}/certifi/cacert.pem`, "-----BEGIN CERTIFICATE-----\n");
    expect(await assessFixture(venv313t.repo, venv313t.tree, venv313t.targetSha)).toEqual([]);

    // Real worktree: another free-threaded version (3.14t) via PEP 376 .dist-info/METADATA -> removable.
    const dist314t = makeWorktreeFixture([".build/"]);
    writeFile(dist314t.tree, `${py314t}/ruff-0.9.dist-info/METADATA`, "Metadata-Version: 2.1\nName: ruff\n");
    writeFile(dist314t.tree, `${py314t}/pip/_vendor/pygments/token.py`, "TOKEN = 1\n");
    expect(await assessFixture(dist314t.repo, dist314t.tree, dist314t.targetSha)).toEqual([]);

    // Unverified free-threaded look-alike without any marker -> still blocks.
    const unverified313t = makeWorktreeFixture([".venv/"]);
    writeFile(unverified313t.tree, `${py313t}/certifi/cacert.pem`, "SECRET\n");
    expect(await assessFixture(unverified313t.repo, unverified313t.tree, unverified313t.targetSha)).toEqual([
      { code: "secret-looking-ignored-file", detail: `${py313t}/certifi/cacert.pem` },
    ]);
  });

  it("Item 2: blocks .env/.env.*/.envrc/*.env directly at a real site-packages/dist-packages root while keeping vendored package files and top-level .py modules exempt", async () => {
    const site = ".venv/lib/python3.15/site-packages";
    const freeSite = ".venv/lib/python3.13t/site-packages";
    const isPy = (root: string) => root === site || root === freeSite;

    // Pure domain: direct-child .env variants at site-packages root are NOT exempted.
    for (const rootEnv of [
      `${site}/.env`,
      `${site}/.env.local`,
      `${site}/.envrc`,
      `${site}/prod.env`,
      `${site}/.ENV`,
      `${freeSite}/.env`,
    ]) {
      expect(isUnderDependencyTree(rootEnv, () => false, isPy), rootEnv).toBe(false);
    }

    // Pure domain: files inside installed packages (including pkg/.env) and top-level Python modules stay exempt, as does node_modules/.env.
    expect(isUnderDependencyTree(`${site}/token.py`, () => false, isPy)).toBe(true);
    expect(isUnderDependencyTree(`${site}/pkg/.env`, () => false, isPy)).toBe(true);
    expect(isUnderDependencyTree(`${site}/certifi/cacert.pem`, () => false, isPy)).toBe(true);
    expect(isUnderDependencyTree("node_modules/.env", (dir) => dir === "", () => false)).toBe(true);

    // Real worktree with pyvenv.cfg: .env at site-packages root BLOCKS.
    const envAtRoot = makeWorktreeFixture([".venv/"]);
    writeFile(envAtRoot.tree, ".venv/pyvenv.cfg", "home = /usr/bin\n");
    writeFile(envAtRoot.tree, `${site}/.env`, "SECRET=live\n");
    writeFile(envAtRoot.tree, `${site}/.env.local`, "TOKEN=live\n");
    writeFile(envAtRoot.tree, `${site}/certifi/cacert.pem`, "-----BEGIN CERTIFICATE-----\n");
    expect(await assessFixture(envAtRoot.repo, envAtRoot.tree, envAtRoot.targetSha)).toEqual([
      { code: "secret-looking-ignored-file", detail: `${site}/.env, ${site}/.env.local` },
    ]);

    // Real worktree with .dist-info/METADATA: top-level token.py and nested pkg/.env stay removable; root .env blocks.
    const distPkg = makeWorktreeFixture([".venv/"]);
    writeFile(distPkg.tree, `${site}/demo-1.0.dist-info/METADATA`, "Name: demo\n");
    writeFile(distPkg.tree, `${site}/token.py`, "TOKEN = 1\n");
    writeFile(distPkg.tree, `${site}/demo/.env`, "FIXTURE=1\n");
    expect(await assessFixture(distPkg.repo, distPkg.tree, distPkg.targetSha)).toEqual([]);
  });

  it("Item 3: blocks a nested .git inside a real site-packages/dist-packages (both outer-ignored and directly-ignored) while keeping verified node_modules skipped", async () => {
    const ezRoot = ".build/lint-tools/python-packages-x";
    const ezSite = `${ezRoot}/lib/python3.15/site-packages`;
    const freeSite = ".venv/lib/python3.13t/site-packages";

    // Outer-ignored ancestor (.build/) with verified pyvenv.cfg + nested .git inside site-packages -> BLOCKS.
    const outerIgnored = makeWorktreeFixture([".build/"]);
    writeFile(outerIgnored.tree, `${ezRoot}/pyvenv.cfg`, "home = /usr/bin\n");
    writeFile(outerIgnored.tree, `${ezSite}/editable_pkg/.git/HEAD`, "ref: refs/heads/main\n");
    expect(await assessFixture(outerIgnored.repo, outerIgnored.tree, outerIgnored.targetSha)).toEqual([
      {
        code: "nested-repo-in-ignored-path",
        detail: `${ezSite}/editable_pkg/.git; its files are invisible to git here`,
      },
    ]);

    // Directly-ignored site-packages/ with tracked ancestor (so git lists ONLY site-packages/ as ignored dir, exercising scanIgnored's top-level skip) + nested .git -> BLOCKS.
    const trackedParent = makeWorktreeFixture([`${freeSite}/`]);
    writeFile(trackedParent.tree, ".venv/lib/python3.13t/.keep", "tracked\n");
    git(trackedParent.tree, "add", ".venv/lib/python3.13t/.keep");
    git(trackedParent.tree, "commit", "-m", "track parent dir");
    const trackedTarget = git(trackedParent.tree, "rev-parse", "HEAD");
    writeFile(trackedParent.tree, `${freeSite}/pkg-1.0.dist-info/METADATA`, "Name: pkg\n");
    writeFile(trackedParent.tree, `${freeSite}/editable_pkg/.git/HEAD`, "ref: refs/heads/main\n");
    expect(await assessFixture(trackedParent.repo, trackedParent.tree, trackedTarget)).toEqual([
      {
        code: "nested-repo-in-ignored-path",
        detail: `${freeSite}/editable_pkg/.git; its files are invisible to git here`,
      },
    ]);

    // Directly-ignored site-packages/ with untracked ancestors (git lists nested ancestor dirs, exercising walkedDirs dedup) + nested .git -> BLOCKS once (not duplicated).
    const directIgnored = makeWorktreeFixture([`${freeSite}/`]);
    writeFile(directIgnored.tree, `${freeSite}/pkg-1.0.dist-info/METADATA`, "Name: pkg\n");
    writeFile(directIgnored.tree, `${freeSite}/editable_pkg/.git/HEAD`, "ref: refs/heads/main\n");
    expect(await assessFixture(directIgnored.repo, directIgnored.tree, directIgnored.targetSha)).toEqual([
      {
        code: "nested-repo-in-ignored-path",
        detail: `${freeSite}/editable_pkg/.git; its files are invisible to git here`,
      },
    ]);

    // Verified node_modules still skips nested .git (unchanged).
    const nodeMods = makeWorktreeFixture(["node_modules/", "package.json"]);
    writeFile(nodeMods.tree, "package.json", '{"name":"demo"}\n');
    writeFile(nodeMods.tree, "node_modules/dep/.git/HEAD", "ref: refs/heads/main\n");
    expect(await assessFixture(nodeMods.repo, nodeMods.tree, nodeMods.targetSha)).toEqual([]);
  });

  it("Item 4: blocks when pyvenv.cfg is a symlink (external target, internal target, or self-loop) unless a real non-symlink .dist-info/METADATA verifies site-packages", async () => {
    const ezRoot = ".build/lint-tools/python-packages-x";
    const ezSite = `${ezRoot}/lib/python3.15/site-packages`;

    // 1. Symlink pyvenv.cfg pointing to a real regular file outside the worktree -> BLOCKS.
    const externalDir = fs.mkdtempSync(path.join(os.tmpdir(), "a6xt-ext-cfg-"));
    tempRoots.push(externalDir);
    const externalCfg = path.join(externalDir, "real-pyvenv.cfg");
    fs.writeFileSync(externalCfg, "home = /usr/bin\n");

    const extSymlink = makeWorktreeFixture([".build/"]);
    writeFile(extSymlink.tree, `${ezSite}/pip/_vendor/pygments/token.py`, "SECRET = 1\n");
    fs.symlinkSync(externalCfg, path.join(extSymlink.tree, ezRoot, "pyvenv.cfg"));
    expect(await assessFixture(extSymlink.repo, extSymlink.tree, extSymlink.targetSha)).toEqual([
      { code: "secret-looking-ignored-file", detail: `${ezSite}/pip/_vendor/pygments/token.py` },
    ]);

    // 2. Symlink pyvenv.cfg pointing to a regular file inside the worktree -> BLOCKS.
    const internalSymlink = makeWorktreeFixture([".build/"]);
    writeFile(internalSymlink.tree, `${ezRoot}/template.cfg`, "home = /usr/bin\n");
    writeFile(internalSymlink.tree, `${ezSite}/certifi/cacert.pem`, "SECRET\n");
    fs.symlinkSync("template.cfg", path.join(internalSymlink.tree, ezRoot, "pyvenv.cfg"));
    expect(await assessFixture(internalSymlink.repo, internalSymlink.tree, internalSymlink.targetSha)).toEqual([
      { code: "secret-looking-ignored-file", detail: `${ezSite}/certifi/cacert.pem` },
    ]);

    // 3. Symlink pyvenv.cfg alongside a real non-symlink .dist-info/METADATA -> removable via METADATA.
    const symlinkWithDistInfo = makeWorktreeFixture([".build/"]);
    writeFile(symlinkWithDistInfo.tree, `${ezSite}/pip-25.0.dist-info/METADATA`, "Name: pip\n");
    writeFile(symlinkWithDistInfo.tree, `${ezSite}/certifi/cacert.pem`, "-----BEGIN CERTIFICATE-----\n");
    fs.symlinkSync(externalCfg, path.join(symlinkWithDistInfo.tree, ezRoot, "pyvenv.cfg"));
    expect(await assessFixture(symlinkWithDistInfo.repo, symlinkWithDistInfo.tree, symlinkWithDistInfo.targetSha)).toEqual([]);
  });
});
