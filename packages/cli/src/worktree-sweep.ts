// z3 — merged-worktree cleanup. Git supplies worktree facts; the recorded local daemon supplies owner presence.
//
// Safety posture (read before changing anything):
//  - The only deletion primitive is `git worktree remove <path>` WITHOUT --force. Git refuses
//    dirty (tracked-modified or untracked) and locked worktrees on its own, so it is a second
//    guard behind our own checks. This module never recursive-deletes a path itself.
//  - Every probe that cannot be read yields a KEEP with the reason, never "absent, so proceed".
//  - An owner that still exists, or whose marker or inventory cannot be read, keeps the tree.
//  - Merged means: the worktree HEAD is an ancestor of one named target ref (the remote default
//    branch unless --into). A local-only `main` is never guessed: commits merged only into an
//    unpushed local branch would not be safe on any remote.
//  - Branches are left alone; only the checkout directory goes.

import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import {
  OWNER_MARKER_FILE, assessWorktreeRemoval, checkOwnerPresence, ownerScopeOf, looksSecret, parseOwnerMarker, surelyWithin, validOwnerMarker,
  type KeepReason, type Read, type WorktreeOwnerPresence,
} from "@openrig/daemon/worktree-removal";
import { localWorktreeSeatInventory, type WorktreeSeatInventory } from "./worktree-seat-inventory.js";
import { formatWorktreeProcess, type WorktreeProcess } from "@openrig/daemon/worktree-processes";
import { defaultCwdProbe, git, worktreeRemovalFactsReader, type CwdProbeResult, type ListedWorktree } from "@openrig/daemon/worktree-removal-facts";
export { defaultCwdProbe, git, lsofCwdProbe, newestActivityMs, readTreeFacts, WALK_ENTRY_CAP, type CwdProbeDeps, type CwdProbeResult, type GitResult, type ListedWorktree, type LsofRun } from "@openrig/daemon/worktree-removal-facts";

export type { KeepCode, KeepReason } from "@openrig/daemon/worktree-removal";

export type WorktreeOutcome = "would-remove" | "removed" | "kept";

export interface WorktreeVerdict {
  path: string;
  branch: string | null;
  head: string | null;
  outcome: WorktreeOutcome;
  reasons: KeepReason[];
  /** Best-effort `du -sk` in KiB; informational only, never an input to a decision. */
  sizeKiB: number | null;
  processes?: readonly WorktreeProcess[];
}

export interface RepoReport {
  repo: string;
  mainWorktree: string | null;
  into: string | null;
  intoSha: string | null;
  /** Set when the repo could not be assessed at all; nothing in it was touched. */
  error: string | null;
  worktrees: WorktreeVerdict[];
  unassessedProcesses?: readonly WorktreeProcess[];
}

export interface SweepReport {
  apply: boolean;
  olderThanMs: number;
  /** `--owner`: only this seat's trees were judged (workspaces-2kk9 U3); null for every tree. */
  owner: string | null;
  /** Processes whose cwd could not be read; some may belong to other users. */
  unreadableProcesses: number;
  processDetailsError?: string;
  repos: RepoReport[];
}

export interface SweepOptions {
  repos: string[];
  into?: string;
  olderThanMs: number;
  apply: boolean;
  /** Read the local daemon's complete owner inventory; a failed read keeps the tree. */
  seatInventory?: WorktreeSeatInventory;
  /** Only the trees this seat owns: its session name (e.g. build-arch@openrig) or node id, as its owner marker records them (U3). */
  owner?: string;
  /** Injectable for tests. Default reads every process's cwd (/proc on Linux, lsof elsewhere). */
  cwdProbe?: () => Promise<CwdProbeResult>;
  now?: () => number;
  /** Injectable for tests: ignored-path entries the nested-repo walk may visit before failing closed. */
  walkEntryCap?: number;
  /** Injectable for tests; default reads git-dir timestamps. */
  activity?: (gitDir: string) => Promise<{ ms: number | null; error: string | null }>;
}

export function parseWorktreeList(porcelain: string): ListedWorktree[] {
  const out: ListedWorktree[] = [];
  for (const block of porcelain.split(/\n\n+/)) {
    if (!block.trim()) continue;
    const wt: ListedWorktree = { path: "", head: null, branch: null, bare: false, locked: null, prunable: null };
    for (const line of block.split("\n")) {
      if (line.startsWith("worktree ")) wt.path = line.slice("worktree ".length);
      else if (line.startsWith("HEAD ")) wt.head = line.slice(5);
      else if (line.startsWith("branch ")) wt.branch = line.slice(7).replace(/^refs\/heads\//, "");
      else if (line === "bare") wt.bare = true;
      else if (line === "locked" || line.startsWith("locked ")) wt.locked = line.slice(7);
      else if (line === "prunable" || line.startsWith("prunable ")) wt.prunable = line.slice(9);
    }
    if (wt.path) out.push(wt);
  }
  return out;
}

export function parseDuration(text: string): number {
  const m = /^(\d+)(s|m|h|d)$/.exec(text.trim());
  if (!m) throw new Error(`Invalid duration "${text}": use a number and a unit, e.g. 30m, 24h, 7d (0s disables the age guard).`);
  const n = Number(m[1]);
  return n * { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2] as "s" | "m" | "h" | "d"];
}

export async function realpathOr(p: string): Promise<string> {
  try {
    return await fs.realpath(p);
  } catch {
    return path.resolve(p);
  }
}

async function dirSizeKiB(dir: string): Promise<number | null> {
  return new Promise((resolve) => {
    execFile("du", ["-sk", dir], (err, stdout) => {
      if (err && !stdout) return resolve(null);
      const n = Number(String(stdout).split(/\s+/)[0]);
      resolve(Number.isFinite(n) ? n : null);
    });
  });
}

// The secret-looking rule is the domain's (looksSecret, domain/worktree-removal.ts); re-exported for existing importers.
export { looksSecret };

export async function resolveTarget(repo: string, into: string | undefined): Promise<{ ref: string; sha: string } | { error: string }> {
  let ref = into;
  if (!ref) {
    const head = await git(["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"], repo);
    ref = head.code === 0 ? head.stdout.trim() : undefined;
    if (!ref) {
      return {
        error:
          "cannot determine the merge target: refs/remotes/origin/HEAD is not set. Pass --into <ref> (for example origin/main); a local branch is never guessed.",
      };
    }
  }
  const sha = await git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], repo);
  if (sha.code !== 0 || !sha.stdout.trim()) return { error: `merge target "${ref}" does not resolve to a commit` };
  return { ref, sha: sha.stdout.trim() };
}

/** workspaces-2kk9 U3: every linked tree's owner marker, by the tree path git lists, read from <git-common-dir>/worktrees/<id>: its `gitdir`
 *  file names the tree (`<tree>/.git`, as `git worktree list` prints it) and the shim's marker sits beside it. Reading the admin dirs, not the
 *  trees, finds the marker of a tree whose directory is gone. A marker that could not be read is that tree's error; a failed listing is every
 *  tree's (ownerMarkerOf). */
export async function readOwnerMarkers(commonDir: string): Promise<Read<Map<string, Read<string | null>>>> {
  const admin = path.join(commonDir, "worktrees");
  let ids: string[];
  try {
    ids = await fs.readdir(admin);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { ok: true, value: new Map() };
    return { ok: false, error: `${admin} could not be listed: ${err instanceof Error ? err.message : String(err)}` };
  }
  const markers = new Map<string, Read<string | null>>();
  for (const id of ids) {
    const dir = path.join(admin, id);
    let tree: string;
    try {
      tree = path.dirname(path.resolve(dir, (await fs.readFile(path.join(dir, "gitdir"), "utf8")).trim()));
    } catch {
      continue; // not a worktree admin dir git lists: git worktree list names no tree from it
    }
    try {
      markers.set(tree, { ok: true, value: await fs.readFile(path.join(dir, OWNER_MARKER_FILE), "utf8") });
    } catch (err) {
      markers.set(tree, (err as NodeJS.ErrnoException).code === "ENOENT"
        ? { ok: true, value: null }
        : { ok: false, error: `${path.join(dir, OWNER_MARKER_FILE)}: ${err instanceof Error ? err.message : String(err)}` });
    }
  }
  return { ok: true, value: markers };
}

/** One tree's owner marker from readOwnerMarkers: a tree no admin dir names is unreadable, never "unmarked". */
export function ownerMarkerOf(markers: Read<Map<string, Read<string | null>>>, treePath: string): Read<string | null> {
  if (!markers.ok) return markers;
  return markers.value.get(treePath) ?? { ok: false, error: "no worktree admin dir names this tree" };
}

/** Read the marker and owner inventory afresh for each removal decision. */
export function worktreeOwnerPresence(commonDir: string, seatInventory: WorktreeSeatInventory): WorktreeOwnerPresence {
  return {
    check: async (tree) => {
      const marker = ownerMarkerOf(await readOwnerMarkers(commonDir), tree.registeredPath);
      if (!marker.ok) return { ok: false, error: marker.error };
      if (marker.value === null || !validOwnerMarker(marker.value)) return { ok: false, error: "owner marker is missing or malformed" };
      const owner = parseOwnerMarker(marker.value);
      if (!owner) return { ok: false, error: "owner marker names no owner" };
      const seats = await seatInventory.read();
      if (!seats.ok) return seats;
      return { ok: true, present: (owner.session !== null && seats.value.sessions.includes(owner.session))
        || (owner.node !== null && seats.value.nodeIds.includes(owner.node)) };
    },
  };
}

async function sweepRepo(
  repoArg: string,
  opts: SweepOptions,
  probe: { result: CwdProbeResult | null; error: string | null },
  seenCommonDirs: Set<string>,
): Promise<RepoReport | null> {
  const repo = path.resolve(repoArg);
  const report: RepoReport = { repo, mainWorktree: null, into: null, intoSha: null, error: null, worktrees: [] };

  const common = await git(["rev-parse", "--path-format=absolute", "--git-common-dir"], repo);
  if (common.code !== 0) {
    report.error = `not a readable git repository: ${common.stderr.trim() || `git exited ${common.code}`}`;
    return report;
  }
  const commonDir = await realpathOr(common.stdout.trim());
  if (seenCommonDirs.has(commonDir)) return null; // two --repo args naming the same repository
  seenCommonDirs.add(commonDir);

  const list = await git(["worktree", "list", "--porcelain"], repo);
  if (list.code !== 0) {
    report.error = `git worktree list failed: ${list.stderr.trim() || `exit ${list.code}`}`;
    return report;
  }
  const listed = parseWorktreeList(list.stdout);
  const main = listed[0];
  if (main && !main.bare) report.mainWorktree = main.path;

  // F3: run everything from the MAIN checkout (or the git dir of a bare repo), never from a linked
  // worktree the caller named: that one may itself be removed mid-sweep, taking the cwd with it.
  const home = main && !main.bare ? main.path : commonDir;
  const target = await resolveTarget(home, opts.into);
  if ("error" in target) {
    report.error = target.error;
    const paths = await Promise.all(listed.slice(1).map((tree) => realpathOr(tree.path)));
    report.unassessedProcesses = probe.result?.processes?.filter((p) => paths.some((tree) => surelyWithin(tree, p.cwd)));
    return report;
  }
  report.into = target.ref;
  report.intoSha = target.sha;

  const linked = listed.slice(1);
  const linkedReal = await Promise.all(linked.map((w) => realpathOr(w.path)));
  const mainReal = main ? await realpathOr(main.path) : null;
  const now = (opts.now ?? Date.now)();

  // The git and process probes are the adapter of the rule's facts port (workspaces-o2ic.2); the judgement is the domain's.
  const reader = worktreeRemovalFactsReader(linked, linkedReal, mainReal, probe, opts, target.sha);
  const policy = { mergeTarget: target.ref, olderThanMs: opts.olderThanMs, nowMs: now };
  const markers = opts.owner === undefined ? null : await readOwnerMarkers(commonDir);
  const ownerPresence = worktreeOwnerPresence(commonDir, opts.seatInventory ?? localWorktreeSeatInventory);

  for (let i = 0; i < linked.length; i++) {
    const wt = linked[i]!;
    if (opts.owner !== undefined && markers !== null) {
      const owner = ownerScopeOf(ownerMarkerOf(markers, wt.path), opts.owner);
      if (owner.scope === "out") continue;
      if (owner.scope === "kept") {
        report.worktrees.push({ path: wt.path, branch: wt.branch, head: wt.head, outcome: "kept", sizeKiB: null, reasons: [owner.reason] });
        continue;
      }
    }
    const reasons: KeepReason[] = await assessWorktreeRemoval(reader, wt.path, policy);
    if (reasons.length === 0) {
      const ownerReason = await checkOwnerPresence(ownerPresence, { registeredPath: wt.path });
      if (ownerReason) reasons.push(ownerReason);
    }
    const dirExists = wt.prunable === null;

    const verdict: WorktreeVerdict = {
      path: wt.path,
      branch: wt.branch,
      head: wt.head,
      outcome: reasons.length === 0 ? "would-remove" : "kept",
      reasons,
      sizeKiB: dirExists ? await dirSizeKiB(wt.path) : null,
      ...(probe.result?.processes ? { processes: probe.result.processes.filter((p) => surelyWithin(linkedReal[i]!, p.cwd)) } : {}),
    };

    if (verdict.outcome === "would-remove" && opts.apply) {
      const ownerReason = await checkOwnerPresence(ownerPresence, { registeredPath: wt.path });
      if (ownerReason) {
        verdict.outcome = "kept";
        verdict.reasons.push(ownerReason);
        report.worktrees.push(verdict);
        continue;
      }
      const rm = await git(["worktree", "remove", wt.path], home); // never --force
      if (rm.code === 0) verdict.outcome = "removed";
      else {
        verdict.outcome = "kept";
        verdict.reasons.push({ code: "remove-refused", detail: rm.stderr.trim() || `git worktree remove exited ${rm.code}` });
      }
    }
    report.worktrees.push(verdict);
  }
  return report;
}

export async function sweepWorktrees(opts: SweepOptions): Promise<SweepReport> {
  let result: CwdProbeResult | null = null;
  let error: string | null = null;
  try {
    result = await (opts.cwdProbe ?? defaultCwdProbe)();
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }
  const probe = { result, error };
  const seen = new Set<string>();
  const repos: RepoReport[] = [];
  for (const r of opts.repos) {
    const rep = await sweepRepo(r, opts, probe, seen);
    if (rep) repos.push(rep);
  }
  return { apply: opts.apply, olderThanMs: opts.olderThanMs, owner: opts.owner ?? null, unreadableProcesses: result?.unreadable ?? 0, ...(result?.processDetailsError ? { processDetailsError: result.processDetailsError } : {}), repos };
}

/** The header's note when `--owner` narrowed the run (U3): every other tree is left out of the report and out of any removal. */
export function ownerScope(owner: string | null): string {
  return owner === null ? "" : `, only trees whose owner marker names ${owner}`;
}

export function renderSweepReport(report: SweepReport): string {
  const lines: string[] = [];
  lines.push((report.apply ? "rig worktree sweep: APPLY" : "rig worktree sweep: DRY RUN (nothing removed)") + ownerScope(report.owner));
  if (report.processDetailsError) lines.push(`warning: process identities could not be inspected: ${report.processDetailsError}`);
  if (report.unreadableProcesses > 0) {
    lines.push(`note: ${report.unreadableProcesses} process working directories were unreadable (including other users); in-use is judged from the rest.`);
  }
  let removable = 0;
  let removed = 0;
  let kept = 0;
  let freeableKiB = 0;
  for (const repo of report.repos) {
    lines.push("", `${repo.repo}${repo.into ? `  (merged = ancestor of ${repo.into} @ ${repo.intoSha?.slice(0, 8)})` : ""}`);
    if (repo.error) {
      lines.push(`  SKIPPED: ${repo.error}`);
      for (const p of repo.unassessedProcesses ?? []) lines.push(`         - ${formatWorktreeProcess(p)} (check start time and parent before stopping)`);
      continue;
    }
    if (repo.worktrees.length === 0) lines.push(report.owner === null ? "  no linked worktrees" : `  no linked worktrees owned by ${report.owner}`);
    for (const w of repo.worktrees) {
      const size = w.sizeKiB === null ? "" : ` [${(w.sizeKiB / 1024).toFixed(0)} MiB]`;
      const label = w.outcome === "kept" ? "KEEP  " : w.outcome === "removed" ? "REMOVED" : "REMOVE ";
      lines.push(`  ${label} ${w.path}${w.branch ? ` (${w.branch})` : " (detached)"}${size}`);
      for (const r of w.reasons) lines.push(`         - ${r.code}: ${r.detail}`);
      for (const p of w.processes ?? []) lines.push(`         - ${formatWorktreeProcess(p)} (check start time and parent before stopping)`);
      if (w.outcome === "kept") kept += 1;
      else if (w.outcome === "removed") removed += 1;
      else removable += 1;
      if (w.outcome !== "kept") freeableKiB += w.sizeKiB ?? 0;
    }
  }
  lines.push("");
  lines.push(
    report.apply
      ? `removed ${removed}, kept ${kept} (${(freeableKiB / 1024).toFixed(0)} MiB freed, best-effort). Branches were left in place.`
      : `${removable} would be removed, ${kept} kept (${(freeableKiB / 1024).toFixed(0)} MiB reclaimable, best-effort). Re-run with --apply to remove.`,
  );
  return lines.join("\n");
}
