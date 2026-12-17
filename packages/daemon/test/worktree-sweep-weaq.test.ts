import { hermeticGitEnv } from "./helpers/hermetic-git-env.js";
// workspaces-weaq: per-repo branch exclusion globs (`openrig.sweepExcludeBranch`) for worktree-sweep watchdog notices.
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nodeWorktreeInventory } from "../src/adapters/node-worktree-inventory.js";
import { assessSweepRemoval } from "../src/adapters/node-worktree-sweep-safety.js";
import { rigId } from "../src/domain/rig-id.js";
import {
  SWEEP_EXCLUDE_BRANCH_CONFIG_KEY,
  escapeSweepField,
  extractSweepNoticeKey,
  matchBranchGlob,
  matchSweepExcludeBranch,
  renderSweep,
  sweepRepo,
  validateSweepExcludeBranchGlob,
  type LiveSeats,
  type ProcessCwds,
  type SweepRepo,
  type WorktreeFacts,
} from "../src/domain/worktree-sweep.js";
import { WorktreeSweepService, type SweepNotice, type SweepRig, type WorktreeSweepPorts } from "../src/domain/worktree-sweep-service.js";
import { parseInstant } from "../src/domain/time-values.js";
import { must } from "./helpers/must.js";

const GIT_ENV = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], {
    cwd, encoding: "utf8", env: { ...hermeticGitEnv(), ...GIT_ENV },
  });
}

function makeFixtureRepo(prefix: string): string {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
  const repoDir = path.join(root, "repo");
  mkdirSync(path.join(repoDir, ".workspaces", "exec-cos"), { recursive: true });
  git(repoDir, "init", "-q", "-b", "main");
  writeFileSync(path.join(repoDir, "README.md"), "seed\n");
  git(repoDir, "add", "README.md");
  git(repoDir, "commit", "-q", "-m", "seed");
  git(repoDir, "update-ref", "refs/remotes/origin/main", "HEAD");
  git(repoDir, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  return root;
}

function makeService(repoDir: string) {
  const id = rigId("rig-weaq");
  const filed: SweepNotice[] = [];
  const ledger: Map<typeof id, string> = new Map();
  const rigs: SweepRig[] = [{ rigId: id, rigName: "weaq", seatCwds: [path.join(repoDir, ".workspaces", "exec-cos")] }];
  const emptySeats: LiveSeats = { sessions: new Set(), nodeIds: new Set() };
  const procs: ProcessCwds = { ok: true, cwds: [], processes: [] };
  const ports: WorktreeSweepPorts = {
    rigs: () => rigs,
    rig: (rid) => rigs.find((r) => r.rigId === rid) ?? null,
    liveSeats: () => emptySeats,
    existingSeats: () => emptySeats,
    inventory: nodeWorktreeInventory(),
    processCwds: () => Promise.resolve(procs),
    assessRemoval: assessSweepRemoval,
    recipient: () => ({ ok: true, session: "exec-cos@weaq", basis: "agent_ref" }),
    ledger: { lastFiled: (rid) => ledger.get(rid) ?? null, record: (rid, fp) => { ledger.set(rid, fp); } },
    file: (n) => { filed.push(n); return Promise.resolve(); },
    subscribe: () => () => { return; },
    defer: (run) => { run(); return { cancel: () => { return; } }; },
    clock: { now: () => parseInstant("2026-12-09T08:00:00.000Z") },
    log: () => { return; },
  };
  return { id, filed, ledger, service: new WorktreeSweepService(ports) };
}

beforeEach(() => {
  for (const [k, v] of Object.entries(GIT_ENV)) vi.stubEnv(k, v);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("workspaces-weaq: worktree sweep branch exclusion globs", () => {
  it("excludes worktrees on configured branch globs from sweep notices while leaving no-config output byte-identical and gc decisions unchanged", async () => {
    const root = makeFixtureRepo("weaq-done-");
    try {
      const repoDir = path.join(root, "repo");
      const releaseTree = path.join(repoDir, ".rig-worktrees", "cos-release7");
      const featureTree = path.join(repoDir, ".rig-worktrees", "impl-wip");
      git(repoDir, "worktree", "add", "-q", "-b", "release-7", releaseTree);
      git(repoDir, "worktree", "add", "-q", "-b", "feature-wip", featureTree);
      writeFileSync(path.join(releaseTree, "local.txt"), "kept\n");
      writeFileSync(path.join(featureTree, "wip.txt"), "wip\n");

      const inv = nodeWorktreeInventory();
      const procs: ProcessCwds = { ok: true, cwds: [], processes: [] };
      const emptySeats: LiveSeats = { sessions: new Set(), nodeIds: new Set() };

      // 1. No config: both worktrees are listed; capture exact notice and removal assessment.
      const unconfigured = makeService(repoDir);
      const withoutConfig = await unconfigured.service.sweepAndFile(unconfigured.id, "seat launch");
      expect(withoutConfig.filed).toBe(true);
      expect(withoutConfig.rendered?.listed).toBe(2);
      expect(withoutConfig.rendered?.body).toContain(escapeSweepField(releaseTree));
      expect(withoutConfig.rendered?.body).toContain(escapeSweepField(featureTree));
      expect(withoutConfig.rendered?.summary).toBe("weaq: worktree sweep after seat launch: 2 to look at (dirty 2), 0 held by a live seat");
      expect(withoutConfig.rendered?.body.split("\n")[1]).toBe("2 worktree(s) need a look; 0 held by a live seat are not listed.");

      const repoWithout = must(await inv.repoOf(repoDir));
      const listingWithout = await inv.list(repoWithout);
      const assessReleaseWithout = await assessSweepRemoval(
        repoWithout,
        must(listingWithout.trees.find((t) => t.path === releaseTree)),
        listingWithout,
        procs,
      );
      const assessFeatureWithout = await assessSweepRemoval(
        repoWithout,
        must(listingWithout.trees.find((t) => t.path === featureTree)),
        listingWithout,
        procs,
      );

      // 2. Configure exclusion glob `release-*`.
      git(repoDir, "config", "--local", "--add", "openrig.sweepExcludeBranch", "release-*");

      const configured = makeService(repoDir);
      const withConfig = await configured.service.sweepAndFile(configured.id, "seat launch");
      expect(withConfig.filed).toBe(true);
      expect(withConfig.rendered?.listed).toBe(1);
      expect(withConfig.rendered?.body).not.toContain(escapeSweepField(releaseTree));
      expect(withConfig.rendered?.body).toContain(escapeSweepField(featureTree));
      expect(withConfig.rendered?.summary).toBe(
        "weaq: worktree sweep after seat launch: 1 to look at (dirty 1), 0 held by a live seat, 1 excluded by branch glob (release-*: 1)",
      );
      expect(withConfig.rendered?.body.split("\n")[1]).toBe(
        "1 worktree(s) need a look; 0 held by a live seat and 1 excluded by branch glob (release-*: 1) are not listed.",
      );
      // Closed-notice dedup still recovers the same fingerprint from the rendered body.
      expect(extractSweepNoticeKey(must(withConfig.rendered).body)).toEqual({
        rigName: "weaq",
        fingerprint: must(withConfig.rendered).fingerprint,
      });

      // 3. Removal safety decisions are identical with and without exclusion config.
      const repoWith = must(await inv.repoOf(repoDir));
      const listingWith = await inv.list(repoWith);
      const assessReleaseWith = await assessSweepRemoval(
        repoWith,
        must(listingWith.trees.find((t) => t.path === releaseTree)),
        listingWith,
        procs,
      );
      const assessFeatureWith = await assessSweepRemoval(
        repoWith,
        must(listingWith.trees.find((t) => t.path === featureTree)),
        listingWith,
        procs,
      );
      expect(assessReleaseWith).toEqual(assessReleaseWithout);
      expect(assessFeatureWith).toEqual(assessFeatureWithout);

      // 4. Unsetting the config restores the byte-identical notice.
      git(repoDir, "config", "--local", "--unset-all", "openrig.sweepExcludeBranch");
      const restored = makeService(repoDir);
      const afterUnset = await restored.service.sweepAndFile(restored.id, "seat launch");
      expect(afterUnset.rendered?.summary).toBe(withoutConfig.rendered?.summary);
      expect(afterUnset.rendered?.body).toBe(withoutConfig.rendered?.body);
      expect(afterUnset.rendered?.fingerprint).toBe(withoutConfig.rendered?.fingerprint);

      // Also verify direct renderSweep with empty config matches byte-for-byte.
      const directWithout = renderSweep(
        { rigName: "weaq", repos: [sweepRepo(repoWithout, listingWithout, emptySeats, procs)], errors: [] },
        "seat launch",
        "2026-12-09T08:00:00.000Z",
        "footer",
      );
      const repoAfterUnset = must(await inv.repoOf(repoDir));
      const directAfterUnset = renderSweep(
        { rigName: "weaq", repos: [sweepRepo(repoAfterUnset, listingWithout, emptySeats, procs)], errors: [] },
        "seat launch",
        "2026-12-09T08:00:00.000Z",
        "footer",
      );
      expect(directAfterUnset.body).toBe(directWithout.body);
      expect(directAfterUnset.summary).toBe(directWithout.summary);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("detached-HEAD worktrees never match even wildcard globs (* or **)", async () => {
    const root = makeFixtureRepo("weaq-detached-");
    try {
      const repoDir = path.join(root, "repo");
      const detachedTree = path.join(repoDir, ".rig-worktrees", "detached-wt");
      const releaseTree = path.join(repoDir, ".rig-worktrees", "release-wt");
      git(repoDir, "worktree", "add", "-q", "--detach", detachedTree);
      git(repoDir, "worktree", "add", "-q", "-b", "release-7", releaseTree);
      git(repoDir, "config", "--local", "--add", "openrig.sweepExcludeBranch", "**");
      git(repoDir, "config", "--local", "--add", "openrig.sweepExcludeBranch", "*");

      const { id, service } = makeService(repoDir);
      const out = await service.sweepAndFile(id, "daemon start");
      expect(out.filed).toBe(true);
      expect(out.rendered?.listed).toBe(1);
      expect(out.rendered?.body).toContain(escapeSweepField(detachedTree));
      expect(out.rendered?.body).not.toContain(escapeSweepField(releaseTree));
      expect(out.rendered?.summary).toContain("1 excluded by branch glob (**: 1)");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("files no notice when every non-live worktree is excluded by a configured branch glob", async () => {
    const root = makeFixtureRepo("weaq-all-excluded-");
    try {
      const repoDir = path.join(root, "repo");
      const releaseTree = path.join(repoDir, ".rig-worktrees", "release-only");
      git(repoDir, "worktree", "add", "-q", "-b", "release-7", releaseTree);
      git(repoDir, "config", "--local", "--add", "openrig.sweepExcludeBranch", "release-*");

      const { id, filed, service } = makeService(repoDir);
      const out = await service.sweepAndFile(id, "restore");
      expect(out.filed).toBe(false);
      expect(out.reason).toBe("nothing to tell");
      expect(filed).toHaveLength(0);
      expect(out.rendered?.listed).toBe(0);
      expect(out.rendered?.fingerprint).toBe("");
      expect(out.rendered?.body).toContain("1 excluded by branch glob (release-*: 1)");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("attributes each excluded tree to its first matching glob across multiple globs and never crosses / for single *", async () => {
    const root = makeFixtureRepo("weaq-multi-");
    try {
      const repoDir = path.join(root, "repo");
      const rel7 = path.join(repoDir, ".rig-worktrees", "rel7");
      const relSub = path.join(repoDir, ".rig-worktrees", "rel-sub");
      const opsDeep = path.join(repoDir, ".rig-worktrees", "ops-deep");
      const exactMain = path.join(repoDir, ".rig-worktrees", "integration");
      git(repoDir, "worktree", "add", "-q", "-b", "release-7", rel7);
      git(repoDir, "worktree", "add", "-q", "-b", "release-8/seat-fix", relSub);
      git(repoDir, "worktree", "add", "-q", "-b", "ops/deploy/prod", opsDeep);
      git(repoDir, "worktree", "add", "-q", "-b", "integration", exactMain);
      git(repoDir, "config", "--local", "--add", "openrig.sweepExcludeBranch", "release-*");
      git(repoDir, "config", "--local", "--add", "openrig.sweepExcludeBranch", "release-7");
      git(repoDir, "config", "--local", "--add", "openrig.sweepExcludeBranch", "ops/**");
      git(repoDir, "config", "--local", "--add", "openrig.sweepExcludeBranch", "integration");

      const { id, service } = makeService(repoDir);
      const out = await service.sweepAndFile(id, "seat launch");
      expect(out.filed).toBe(true);
      // `release-7/seat-fix` must NOT match single-segment `release-*` -> remains listed!
      expect(out.rendered?.listed).toBe(1);
      expect(out.rendered?.body).toContain(escapeSweepField(relSub));
      expect(out.rendered?.body).not.toContain(escapeSweepField(rel7));
      expect(out.rendered?.body).not.toContain(escapeSweepField(opsDeep));
      expect(out.rendered?.body).not.toContain(escapeSweepField(exactMain));
      // `release-7` matches first glob `release-*` (not double-counted under `release-7`).
      expect(out.rendered?.summary).toContain("3 excluded by branch glob (integration: 1, ops/**: 1, release-*: 1)");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("fails closed on invalid or unreadable openrig.sweepExcludeBranch config and names the error in the notice", async () => {
    const root = makeFixtureRepo("weaq-invalid-");
    const bin = realpathSync(mkdtempSync(path.join(tmpdir(), "weaq-git-")));
    try {
      const repoDir = path.join(root, "repo");
      const releaseTree = path.join(repoDir, ".rig-worktrees", "rel7");
      git(repoDir, "worktree", "add", "-q", "-b", "release-7", releaseTree);

      // Case 1: valid glob paired with an invalid empty value -> fail closed, nothing excluded, error reported.
      git(repoDir, "config", "--local", "--add", "openrig.sweepExcludeBranch", "release-*");
      git(repoDir, "config", "--local", "--add", "openrig.sweepExcludeBranch", "");
      const invalidEmpty = makeService(repoDir);
      const outEmpty = await invalidEmpty.service.sweepAndFile(invalidEmpty.id, "daemon start");
      expect(outEmpty.filed).toBe(true);
      expect(outEmpty.rendered?.listed).toBe(1);
      expect(outEmpty.rendered?.body).toContain(escapeSweepField(releaseTree));
      expect(outEmpty.rendered?.body).toContain("openrig.sweepExcludeBranch");

      // Case 2: malformed unclosed character class `[abc`.
      git(repoDir, "config", "--local", "--unset-all", "openrig.sweepExcludeBranch");
      git(repoDir, "config", "--local", "--add", "openrig.sweepExcludeBranch", "release-[7");
      const invalidClass = makeService(repoDir);
      const outClass = await invalidClass.service.sweepAndFile(invalidClass.id, "daemon start");
      expect(outClass.filed).toBe(true);
      expect(outClass.rendered?.listed).toBe(1);
      expect(outClass.rendered?.body).toContain(escapeSweepField(releaseTree));
      expect(outClass.rendered?.body).toContain("openrig.sweepExcludeBranch");

      // Case 3: unreadable git config (exit 19 on openrig.sweepExcludeBranch).
      git(repoDir, "config", "--local", "--unset-all", "openrig.sweepExcludeBranch");
      git(repoDir, "config", "--local", "--add", "openrig.sweepExcludeBranch", "release-*");
      const originalPath = process.env["PATH"] ?? "";
      const wrapper = path.join(bin, "git");
      writeFileSync(
        wrapper,
        `#!${process.execPath}\nconst {spawnSync}=require("node:child_process"); const args=process.argv.slice(2); if(args.includes("openrig.sweepExcludeBranch")) process.exit(19); const r=spawnSync("git",args,{stdio:"inherit",env:{...process.env,PATH:${JSON.stringify(originalPath)}}}); process.exit(r.status ?? 127);\n`,
      );
      chmodSync(wrapper, 0o755);
      vi.stubEnv("PATH", `${bin}${path.delimiter}${originalPath}`);
      const unreadable = makeService(repoDir);
      const outUnreadable = await unreadable.service.sweepAndFile(unreadable.id, "daemon start");
      expect(outUnreadable.filed).toBe(true);
      expect(outUnreadable.rendered?.listed).toBe(1);
      expect(outUnreadable.rendered?.body).toContain(escapeSweepField(releaseTree));
      expect(outUnreadable.rendered?.body).toContain("could not read openrig.sweepExcludeBranch");
    } finally {
      rmSync(bin, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reads and deduplicates openrig.sweepExcludeBranch consistently from main and linked worktrees", async () => {
    const root = makeFixtureRepo("weaq-dedup-");
    try {
      const repoDir = path.join(root, "repo");
      const wt = path.join(repoDir, ".rig-worktrees", "rel7");
      git(repoDir, "worktree", "add", "-q", "-b", "release-7", wt);
      git(repoDir, "config", "--local", "--add", SWEEP_EXCLUDE_BRANCH_CONFIG_KEY, "release-*");
      git(repoDir, "config", "--local", "--add", SWEEP_EXCLUDE_BRANCH_CONFIG_KEY, "main");
      git(repoDir, "config", "--local", "--add", SWEEP_EXCLUDE_BRANCH_CONFIG_KEY, "release-*");
      const inv = nodeWorktreeInventory();
      const fromMain = must(await inv.repoOf(repoDir));
      const fromLinked = must(await inv.repoOf(wt));
      expect(fromMain.sweepExcludeBranches).toEqual(["release-*", "main"]);
      expect(fromLinked.sweepExcludeBranches).toEqual(["release-*", "main"]);
      expect(fromMain.sweepExcludeBranchError).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("workspaces-weaq: pure branch glob validator, matcher, and notice rendering edge cases", () => {
  it("validates well-formed globs and rejects empty, whitespace, control chars, unclosed/empty classes, and reversed ranges", () => {
    for (const ok of ["main", "release-*", "ops/**", "**/release-*", "release-?", "release-[0-9]", "release-[!0-9]", "release-[^a-z]", "a/b-c_1.2"]) {
      expect(validateSweepExcludeBranchGlob(ok), ok).toBeNull();
    }
    expect(validateSweepExcludeBranchGlob("")).toContain("empty");
    expect(validateSweepExcludeBranchGlob(" ")).toContain("whitespace");
    expect(validateSweepExcludeBranchGlob("release 7")).toContain("whitespace");
    expect(validateSweepExcludeBranchGlob("release-\x1b")).toContain("control");
    expect(validateSweepExcludeBranchGlob("release-\x7f")).toContain("control");
    expect(validateSweepExcludeBranchGlob("release-\x85")).toContain("control");
    expect(validateSweepExcludeBranchGlob("release-[7")).toContain("unclosed");
    expect(validateSweepExcludeBranchGlob("release-[]")).toContain("empty character class");
    expect(validateSweepExcludeBranchGlob("release-[!]")).toContain("empty character class");
    expect(validateSweepExcludeBranchGlob("release-[^]")).toContain("empty character class");
    expect(validateSweepExcludeBranchGlob("release-[z-a]")).toContain("invalid character range");
  });

  it("matches literals, *, **, **/, ?, and [...] without crossing / on single-segment wildcards", () => {
    // Literals
    expect(matchBranchGlob("main", "main")).toBe(true);
    expect(matchBranchGlob("main2", "main")).toBe(false);
    expect(matchBranchGlob("a/main", "main")).toBe(false);
    // Single *
    expect(matchBranchGlob("release-", "release-*")).toBe(true);
    expect(matchBranchGlob("release-7", "release-*")).toBe(true);
    expect(matchBranchGlob("release-7/fix", "release-*")).toBe(false);
    expect(matchBranchGlob("a/b", "*/b")).toBe(true);
    expect(matchBranchGlob("a/x/b", "*/b")).toBe(false);
    // Globstar ** and **/
    expect(matchBranchGlob("ops/a", "ops/**")).toBe(true);
    expect(matchBranchGlob("ops/a/b/c", "ops/**")).toBe(true);
    expect(matchBranchGlob("ops", "ops/**")).toBe(false);
    expect(matchBranchGlob("release-7", "**/release-*")).toBe(true);
    expect(matchBranchGlob("team/release-7", "**/release-*")).toBe(true);
    expect(matchBranchGlob("a/b/release-7", "**/release-*")).toBe(true);
    expect(matchBranchGlob("my-release-7", "**/release-*")).toBe(false);
    expect(matchBranchGlob("release/hotfix", "release/**/hotfix")).toBe(true);
    expect(matchBranchGlob("release/7/a/hotfix", "release/**/hotfix")).toBe(true);
    expect(matchBranchGlob("release-x/hotfix", "release/**/hotfix")).toBe(false);
    // Single char ?
    expect(matchBranchGlob("release-7", "release-?")).toBe(true);
    expect(matchBranchGlob("release-", "release-?")).toBe(false);
    expect(matchBranchGlob("release-10", "release-?")).toBe(false);
    expect(matchBranchGlob("release-/", "release-?")).toBe(false);
    // Character classes [...]
    expect(matchBranchGlob("release-7", "release-[0-9]")).toBe(true);
    expect(matchBranchGlob("release-a", "release-[0-9]")).toBe(false);
    expect(matchBranchGlob("release-/", "release-[0-9]")).toBe(false);
    expect(matchBranchGlob("release-a", "release-[!0-9]")).toBe(true);
    expect(matchBranchGlob("release-7", "release-[!0-9]")).toBe(false);
    expect(matchBranchGlob("release-/", "release-[!0-9]")).toBe(false);
    expect(matchBranchGlob("release-a", "release-[^0-9]")).toBe(true);
    expect(matchBranchGlob("release-7", "release-[^0-9]")).toBe(false);
    // Invalid pattern fails closed
    expect(matchBranchGlob("release-7", "release-[7")).toBe(false);
    // Detached HEAD never matches
    expect(matchSweepExcludeBranch(null, ["**", "*"])).toBeNull();
    expect(matchSweepExcludeBranch("release-7", undefined)).toBeNull();
    expect(matchSweepExcludeBranch("release-7", [])).toBeNull();
    // First matching glob wins
    expect(matchSweepExcludeBranch("release-7", ["release-*", "release-7"])).toBe("release-*");
    expect(matchSweepExcludeBranch("release-7", ["release-7", "release-*"])).toBe("release-7");
  });

  it("keeps live-held trees on excluded branches counted as live, skips assessRemoval for excluded OWNER_STOPPED trees, escapes pipe chars in globs, and keeps fingerprint independent of excluded count", async () => {
    const baseRepo: SweepRepo = {
      commonDir: "/r/.git",
      mainWorktree: "/r",
      mergeTarget: "origin/main",
      sweepExcludeBranches: ["release|*", "main"],
    };
    const marker = "session=build-impl@openrig\nnode=01M8NX6AYH5V8XB1ZQJ356XVAN\n";
    const mkTree = (over: Partial<WorktreeFacts>): WorktreeFacts => ({
      path: "/r/.rig-worktrees/t",
      prunable: false,
      locked: false,
      branch: null,
      head: "abc123",
      dirtyEntries: 0,
      ownerMarker: marker,
      factError: null,
      ...over,
    });
    const liveTree = mkTree({ path: "/r/.rig-worktrees/live-main", branch: "main" });
    const excludedTree = mkTree({ path: "/r/.rig-worktrees/pipe-rel", branch: "release|7", ownerMarker: null });
    const listedTree = mkTree({ path: "/r/.rig-worktrees/wip", branch: "feat-1", dirtyEntries: 1, ownerMarker: null });
    const liveSeats: LiveSeats = { sessions: new Set(["build-impl@openrig"]), nodeIds: new Set() };
    const noLive: LiveSeats = { sessions: new Set(), nodeIds: new Set() };
    const procs: ProcessCwds = { ok: true, cwds: [] };

    // Live tree on `main` counts as `live`, NOT `excluded`.
    const liveReport = {
      rigName: "openrig",
      errors: [],
      repos: [sweepRepo(baseRepo, { trees: [liveTree, excludedTree, listedTree], rigWorktreeEntries: [] }, liveSeats, procs)],
    };
    const rendered = renderSweep(liveReport, "seat launch", "2026-12-09T08:00:00.000Z", "footer");
    expect(rendered.live).toBe(1);
    expect(rendered.excluded).toBe(1);
    expect(rendered.listed).toBe(1);
    expect(rendered.excludedByGlob).toEqual({ "release|*": 1 });
    // Pipe character in glob is escaped in summary and body (agents-nssn).
    expect(rendered.summary).toContain("1 excluded by branch glob (release\\x7c*: 1)");
    expect(rendered.body).toContain("1 held by a live seat and 1 excluded by branch glob (release\\x7c*: 1) are not listed.");

    // Fingerprint ignores excluded count when listed rows are identical.
    const withoutExcludedTree = renderSweep(
      { rigName: "openrig", errors: [], repos: [sweepRepo(baseRepo, { trees: [listedTree], rigWorktreeEntries: [] }, noLive, procs)] },
      "seat launch",
      "2026-12-09T08:00:00.000Z",
      "footer",
    );
    expect(rendered.fingerprint).toBe(withoutExcludedTree.fingerprint);

    // Service skips assessRemoval on excluded OWNER_STOPPED trees.
    const assess = vi.fn(() => Promise.resolve([]));
    const rig = rigId("rig-skip-assess");
    const service = new WorktreeSweepService({
      rigs: () => [{ rigId: rig, rigName: "openrig", seatCwds: ["/r/a"] }],
      rig: () => ({ rigId: rig, rigName: "openrig", seatCwds: ["/r/a"] }),
      liveSeats: () => noLive,
      existingSeats: () => noLive,
      inventory: {
        repoOf: () => Promise.resolve({ ...baseRepo, sweepExcludeBranches: ["release-*"] }),
        list: () => Promise.resolve({ trees: [mkTree({ path: "/r/.rig-worktrees/rel7", branch: "release-7" })], rigWorktreeEntries: [] }),
      },
      processCwds: () => Promise.resolve(procs),
      assessRemoval: assess,
      recipient: () => ({ ok: true, session: "exec-cos@openrig", basis: "agent_ref" }),
      ledger: { lastFiled: () => null, record: () => { return; } },
      file: () => Promise.resolve(),
      subscribe: () => () => { return; },
      defer: (run) => { run(); return { cancel: () => { return; } }; },
      clock: { now: () => parseInstant("2026-12-09T08:00:00.000Z") },
      log: () => { return; },
    });
    const out = await service.sweepAndFile(rig, "seat launch");
    expect(out.filed).toBe(false);
    expect(out.rendered?.excluded).toBe(1);
    expect(assess).not.toHaveBeenCalled();
  });
  it("an excluded tree that holds a live process is still listed with its PID; an excluded tree with none is counted as excluded (weaq Q1)", () => {
    const repo: SweepRepo = { commonDir: "/r/.git", mainWorktree: "/r", mergeTarget: "origin/main", sweepExcludeBranches: ["release-*"] };
    const mkTree = (over: Partial<WorktreeFacts>): WorktreeFacts => ({
      path: "/r/.rig-worktrees/t", prunable: false, locked: false, branch: null, head: "abc123", dirtyEntries: 0, ownerMarker: null, factError: null, ...over,
    });
    const held = mkTree({ path: "/r/.rig-worktrees/rel7", branch: "release-7" });
    const idle = mkTree({ path: "/r/.rig-worktrees/rel8", branch: "release-8" });
    const noLive: LiveSeats = { sessions: new Set(), nodeIds: new Set() };
    const procs: ProcessCwds = {
      ok: true,
      cwds: ["/r/.rig-worktrees/rel7"],
      processes: [{ pid: 4242, ppid: 1, startedAt: "2026-12-09T07:00:00.000Z", cwd: "/r/.rig-worktrees/rel7", command: "node serve.js" }],
    };
    const out = renderSweep(
      { rigName: "openrig", errors: [], repos: [sweepRepo(repo, { trees: [held, idle], rigWorktreeEntries: [] }, noLive, procs)] },
      "seat launch", "2026-12-09T08:00:00.000Z", "footer",
    );
    expect(out.listed).toBe(1);
    expect(out.excluded).toBe(1);
    expect(out.excludedByGlob).toEqual({ "release-*": 1 });
    expect(out.body).toContain("4242");
    expect(out.body).toContain("/r/.rig-worktrees/rel7");
    expect(out.body).not.toContain("/r/.rig-worktrees/rel8");
    expect(out.summary).toContain("1 excluded by branch glob (release-*: 1)");
    // Same tree with no exclusion configured is reported identically (same PID line).
    const plain = renderSweep(
      { rigName: "openrig", errors: [], repos: [sweepRepo({ ...repo, sweepExcludeBranches: undefined }, { trees: [held], rigWorktreeEntries: [] }, noLive, procs)] },
      "seat launch", "2026-12-09T08:00:00.000Z", "footer",
    );
    const pidLines = (b: string): string[] => b.split("\n").filter((l) => l.includes("4242"));
    expect(pidLines(out.body)).toEqual(pidLines(plain.body));
  });
  it("counts a locked tree as locked (not excluded) and words live, locked and excluded counts together, after the rebase onto release-7's locked-tree rule", () => {
    const repo: SweepRepo = { commonDir: "/r/.git", mainWorktree: "/r", mergeTarget: "origin/main", sweepExcludeBranches: ["release-*"] };
    const mkTree = (over: Partial<WorktreeFacts>): WorktreeFacts => ({
      path: "/r/.rig-worktrees/t", prunable: false, locked: false, branch: null, head: "abc123", dirtyEntries: 0, ownerMarker: null, factError: null, ...over,
    });
    const lockedExcludedBranch = mkTree({ path: "/r/.rig-worktrees/rel7-locked", branch: "release-7", locked: true });
    const excluded = mkTree({ path: "/r/.rig-worktrees/rel8", branch: "release-8" });
    const listed = mkTree({ path: "/r/.rig-worktrees/wip", branch: "feat-1", dirtyEntries: 1 });
    const noLive: LiveSeats = { sessions: new Set(), nodeIds: new Set() };
    const procs: ProcessCwds = { ok: true, cwds: [] };
    const out = renderSweep(
      { rigName: "openrig", errors: [], repos: [sweepRepo(repo, { trees: [lockedExcludedBranch, excluded, listed], rigWorktreeEntries: [] }, noLive, procs)] },
      "seat launch", "2026-12-09T08:00:00.000Z", "footer",
    );
    expect(out.locked).toBe(1);
    expect(out.excluded).toBe(1);
    expect(out.listed).toBe(1);
    expect(out.summary).toBe("openrig: worktree sweep after seat launch: 1 to look at (dirty 1), 0 held by a live seat, 1 kept with git worktree lock, 1 excluded by branch glob (release-*: 1)");
    expect(out.body.split("\n")[1]).toBe("1 worktree(s) need a look; 0 held by a live seat, 1 kept with git worktree lock and 1 excluded by branch glob (release-*: 1) are not listed.");
  });
});
