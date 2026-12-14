// workspaces-hcp4: `rig worktree gc`, adapters for the GC use case (domain/worktree/worktree-gc.ts). Git and process facts are read locally;
// owner absence comes from the local daemon. The judgement is the domain's; this file only reads and removes.
//
//  - Inventory: `git worktree list --porcelain` from the main checkout, each registered path resolved (fs.realpath), and
//    <main checkout>/.rig-worktrees resolved.
//  - Facts: read fresh on every call (the worktree list, the process table, git), because the use case reads a removable tree a second
//    time just before removing it. Two facts beyond the placement rule's: whether every commit is patch-equivalent on the target
//    (`git cherry`, no "+" line), and whether a ref that survives the removal reaches HEAD (its branch, or `git for-each-ref --contains`).
//  - Remover: `git worktree remove <path>`, never --force, run from the main checkout. Nothing here deletes a path itself.

import { promises as fs } from "node:fs";
import * as path from "node:path";
import { collectMergedWorktrees, type GcInventory, type GcListedTree, type GcTreeFacts, type GcVerdict, type Read, type SelfSeatIdentity, type WorktreeGcPorts } from "@openrig/daemon/worktree-removal";
import type { WorktreeSeatInventory } from "./worktree-seat-inventory.js";
import {
  defaultCwdProbe, git, ownerMarkerOf, ownerScope, parseWorktreeList, readOwnerMarkers, readTreeFacts, realpathOr, resolveTarget, worktreeOwnerPresence,
  type CwdProbeResult, type ListedWorktree, type SweepOptions,
} from "./worktree-sweep.js";

export interface GcOptions {
  seatInventory: WorktreeSeatInventory;
  repos: string[];
  /** The integration branch a tree must be merged into, named explicitly; the default is the remote default branch (origin/HEAD). */
  into?: string | undefined;
  olderThanMs: number;
  apply: boolean;
  ownerGone?: boolean | undefined;
  /** Only the trees this seat owns: its session name or node id, as its owner marker records them (workspaces-2kk9 U3). */
  owner?: string;
  /** Sweep this live seat's own merged worktrees (workspaces-re00, `--self`). Mutually exclusive with `owner` and `ownerGone`. */
  self?: SelfSeatIdentity;
  /** Injectable for tests; the default reads every process's cwd. */
  cwdProbe?: () => Promise<CwdProbeResult>;
  now?: () => number;
}

export interface GcRepoReport {
  repo: string;
  mainWorktree: string | null;
  into: string | null;
  intoSha: string | null;
  /** Set when the repo could not be assessed at all; nothing in it was touched. */
  error: string | null;
  worktrees: GcVerdict[];
}

export interface GcRunReport {
  apply: boolean;
  olderThanMs: number;
  /** `--owner` (or `--self`'s derived seat): only this seat's trees were judged; null for every tree. */
  owner: string | null;
  /** Present and true when run with `--self` (sweeping the calling live seat's own merged trees). */
  self?: boolean;
  repos: GcRepoReport[];
}

async function realpathRead(p: string): Promise<Read<string>> {
  try {
    return { ok: true, value: await fs.realpath(p) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

async function probeCwds(opts: GcOptions): Promise<{ result: CwdProbeResult | null; error: string | null }> {
  try {
    return { result: await (opts.cwdProbe ?? defaultCwdProbe)(), error: null };
  } catch (err) {
    return { result: null, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Whether every commit of `head` that `targetSha` lacks has a patch-equivalent commit there (`git cherry` prints no "+" line). */
async function patchEquivalent(home: string, targetSha: string, head: string | null): Promise<Read<boolean>> {
  if (head === null) return { ok: false, error: "HEAD is unknown" };
  const cherry = await git(["cherry", targetSha, head], home);
  if (cherry.code !== 0 || cherry.stderr.trim() !== "") return { ok: false, error: cherry.stderr.trim() || `git cherry exited ${String(cherry.code)}` };
  return { ok: true, value: !cherry.stdout.split("\n").some((line) => line.startsWith("+")) };
}

/** Whether HEAD stays reachable once the worktree is gone: its branch survives (gc never deletes one), or another ref contains it. */
async function reachableFromSurvivingRef(home: string, wt: ListedWorktree): Promise<Read<boolean>> {
  if (wt.head === null) return { ok: false, error: "HEAD is unknown" };
  if (wt.branch !== null) {
    const ref = await git(["rev-parse", "--verify", "--quiet", `refs/heads/${wt.branch}^{commit}`], home);
    if (ref.code === 0 && ref.stdout.trim() === wt.head) return { ok: true, value: true };
  }
  // Run from the main checkout: the refs it lists are the shared ones and the main checkout's own, never this tree's per-worktree refs.
  const refs = await git(["for-each-ref", "--contains", wt.head, "--count=1", "--format=%(refname)"], home);
  if (refs.code !== 0 || refs.stderr.trim() !== "") return { ok: false, error: refs.stderr.trim() || `git for-each-ref exited ${String(refs.code)}` };
  return { ok: true, value: refs.stdout.trim() !== "" };
}

async function gcRepo(repoArg: string, opts: GcOptions, seenCommonDirs: Set<string>): Promise<GcRepoReport | null> {
  const repo = path.resolve(repoArg);
  const report: GcRepoReport = { repo, mainWorktree: null, into: null, intoSha: null, error: null, worktrees: [] };
  const common = await git(["rev-parse", "--path-format=absolute", "--git-common-dir"], repo);
  if (common.code !== 0) {
    report.error = `not a readable git repository: ${common.stderr.trim() || `git exited ${String(common.code)}`}`;
    return report;
  }
  const commonDir = await realpathOr(common.stdout.trim());
  if (seenCommonDirs.has(commonDir)) return null;
  seenCommonDirs.add(commonDir);

  const listWorktrees = async (cwd: string): Promise<Read<ListedWorktree[]>> => {
    const list = await git(["worktree", "list", "--porcelain"], cwd);
    return list.code === 0 ? { ok: true, value: parseWorktreeList(list.stdout) } : { ok: false, error: `git worktree list failed: ${list.stderr.trim() || `exit ${String(list.code)}`}` };
  };
  const first = await listWorktrees(repo);
  if (!first.ok) {
    report.error = first.error;
    return report;
  }
  const main = first.value[0];
  if (!main || main.bare) {
    report.error = "the repository has no main checkout, so it has no .rig-worktrees for gc to act in";
    return report;
  }
  // Every git call runs from the main checkout, never from a linked worktree that gc may remove.
  const home = main.path;
  report.mainWorktree = home;
  const target = await resolveTarget(home, opts.into);
  if ("error" in target) {
    report.error = target.error;
    return report;
  }
  report.into = target.ref;
  report.intoSha = target.sha;
  const mainReal = await realpathOr(home);
  const sweepOpts: SweepOptions = { repos: [repo], olderThanMs: opts.olderThanMs, apply: false };

  const ports: WorktreeGcPorts = {
    ownerPresence: worktreeOwnerPresence(commonDir, opts.seatInventory, opts.self),
    inventory: {
      list: async () => {
        const trees: GcListedTree[] = [];
        const markers = opts.owner === undefined && opts.self === undefined ? null : await readOwnerMarkers(commonDir);
        for (const wt of first.value.slice(1)) {
          trees.push({ registeredPath: wt.path, realPath: await realpathRead(wt.path), branch: wt.branch, head: wt.head,
            ...(markers === null ? {} : { ownerMarker: ownerMarkerOf(markers, wt.path) }) });
        }
        const rig = path.join(home, ".rig-worktrees");
        const inventory: GcInventory = { mainRealPath: mainReal, rigWorktrees: { registeredPath: rig, realPath: await realpathRead(rig) }, trees };
        return { ok: true, value: inventory };
      },
    },
    facts: {
      read: async (tree): Promise<GcTreeFacts> => {
        const fresh = await listWorktrees(home);
        const listed = fresh.ok ? fresh.value.slice(1) : [];
        const wt: ListedWorktree = listed.find((w) => w.path === tree.registeredPath)
          ?? { path: tree.registeredPath, head: tree.head, branch: tree.branch, bare: false, locked: null,
            prunable: fresh.ok ? "no longer listed by git worktree list" : fresh.error };
        const others = await Promise.all(listed.filter((w) => w.path !== tree.registeredPath).map((w) => realpathOr(w.path)));
        const real = tree.realPath.ok ? tree.realPath.value : tree.registeredPath;
        const removal = await readTreeFacts(wt, real, others, mainReal, await probeCwds(opts), sweepOpts, target.sha);
        const head = await git(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], wt.path);
        const current: ListedWorktree = { ...wt, head: head.code === 0 ? head.stdout.trim() : null };
        return {
          removal,
          patchEquivalent: await patchEquivalent(home, target.sha, current.head),
          reachableFromSurvivingRef: await reachableFromSurvivingRef(home, current),
        };
      },
    },
    remover: {
      remove: async (tree) => {
        const rm = await git(["worktree", "remove", tree.registeredPath], home); // never --force
        return rm.code === 0 ? { ok: true, value: undefined } : { ok: false, error: rm.stderr.trim() || `git worktree remove exited ${String(rm.code)}` };
      },
    },
  };

  const result = await collectMergedWorktrees(ports, {
    mergeTarget: target.ref,
    olderThanMs: opts.olderThanMs,
    nowMs: (opts.now ?? Date.now)(),
    apply: opts.apply,
    ownerGone: opts.ownerGone,
    ...(opts.owner === undefined ? {} : { owner: opts.owner }),
    ...(opts.self === undefined ? {} : { self: opts.self }),
  });
  report.error = result.error;
  report.worktrees = result.worktrees;
  return report;
}

export async function gcWorktrees(opts: GcOptions): Promise<GcRunReport> {
  const seen: Set<string> = new Set();
  const repos: GcRepoReport[] = [];
  for (const r of opts.repos) {
    const rep = await gcRepo(r, opts, seen);
    if (rep) repos.push(rep);
  }
  const owner = opts.owner ?? opts.self?.session ?? opts.self?.nodeId ?? null;
  return {
    apply: opts.apply,
    olderThanMs: opts.olderThanMs,
    owner,
    ...(opts.self !== undefined ? { self: true } : {}),
    repos,
  };
}

export function renderGcReport(report: GcRunReport): string {
  const scopeNote = report.self ? ` (self: ${report.owner ?? "this seat"})` : ownerScope(report.owner);
  const lines: string[] = [(report.apply ? "rig worktree gc: APPLY" : "rig worktree gc: DRY RUN (nothing removed)") + scopeNote];
  let removed = 0;
  let removable = 0;
  let kept = 0;
  for (const repo of report.repos) {
    lines.push("", `${repo.repo}${repo.into ? `  (merged = ancestor of, or patch-equivalent on, ${repo.into}${repo.intoSha ? ` @ ${repo.intoSha.slice(0, 8)}` : ""})` : ""}`);
    if (repo.error) {
      lines.push(`  SKIPPED: ${repo.error}`);
      continue;
    }
    if (repo.worktrees.length === 0) lines.push(report.owner === null ? "  no linked worktrees" : `  no linked worktrees owned by ${report.owner}`);
    for (const w of repo.worktrees) {
      const label = w.outcome === "kept" ? "KEEP   " : w.outcome === "removed" ? "REMOVED" : "REMOVE ";
      lines.push(`  ${label} ${w.path}${w.branch ? ` (${w.branch})` : " (detached)"}`);
      for (const r of w.reasons) lines.push(`         - ${r.code}: ${r.detail}`);
      if (w.outcome === "kept") kept += 1;
      else if (w.outcome === "removed") removed += 1;
      else removable += 1;
    }
  }
  lines.push("", report.apply
    ? `removed ${String(removed)}, kept ${String(kept)}. Branches were left in place.`
    : `${String(removable)} would be removed, ${String(kept)} kept. Re-run without --dry-run to remove.`);
  return lines.join("\n");
}
