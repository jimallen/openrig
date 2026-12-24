import { Command } from "commander";
import { formatHumanRefusal, printJsonRefusal, printRefusalHint } from "../daemon-refusal.js";
import { readOpenRigEnv } from "../openrig-compat.js";
import { parseDuration, renderSweepReport, sweepWorktrees, type SweepReport } from "../worktree-sweep.js";
import type { WorktreeSeatInventory } from "../worktree-seat-inventory.js";
import { gcWorktrees, renderGcReport, type GcRunReport } from "../worktree-gc.js";
import type { SelfSeatIdentity } from "@openrig/daemon/worktree-removal";

/**
 * `rig worktree sweep` - z3. Removes git worktrees that are merged, clean, not locked, not in use
 * and not freshly touched. DRY RUN unless --apply. Owner presence comes from the recorded local daemon.
 * Branches are never deleted; run dirs (non-git directories) are out of scope here.
 */
/** `--owner ""` would match no tree and read as "this seat owns nothing": refuse it rather than report an empty seat. */
function ownerArgOk(owner: string | undefined): boolean {
  if (owner?.trim() !== "") return true;
  console.error("--owner needs a seat: its session name (e.g. build-arch@openrig) or node id. Nothing was read or removed.");
  process.exitCode = 2;
  return false;
}

export function worktreeCommand(seatInventory: WorktreeSeatInventory): Command {
  const cmd = new Command("worktree").description("Git worktree hygiene for the checkouts seats leave behind");

  cmd
    .command("sweep")
    .description(
      "Report (default) or remove (--apply) linked git worktrees that are merged into the target ref, clean, unlocked, not in use and not recently touched. Keeps trees with an existing or unverifiable owner using the local daemon. Never touches the main checkout, uncommitted work, unmerged commits, or a worktree holding ignored secret-looking files (.env, .env.*, *.pem, *.key) that are not copies or build products of tracked files, or build products of a Swift dependency. A repo without origin/HEAD (for example eztrack) needs --into <ref>.",
    )
    .option("--repo <path>", "Repository to sweep (repeatable; defaults to the repo containing the current directory)", (v: string, acc: string[]) => [...acc, v], [] as string[])
    .option("--into <ref>", "Ref a worktree's HEAD must be merged into (default: the remote default branch, origin/HEAD; required when the repo has none; a local branch is never guessed)")
    .option("--older-than <duration>", "Keep worktrees with git activity newer than this (e.g. 30m, 24h, 7d; 0s disables)", "24h")
    .option("--apply", "Actually remove the worktrees reported as REMOVE (default is a dry run)")
    .option("--owner <seat>", "Only the worktrees whose owner marker names this seat: its session name (e.g. build-arch@openrig) or node id. Every other tree is left out of the report and is never removed; one whose marker cannot be read is kept, with the reason")
    .option("--json", "JSON output for agents")
    .action(async (opts: { repo: string[]; into?: string; olderThan: string; apply?: boolean; owner?: string; json?: boolean }) => {
      if (!ownerArgOk(opts.owner)) return;
      let olderThanMs: number;
      try {
        olderThanMs = parseDuration(opts.olderThan);
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        process.exitCode = 2;
        return;
      }
      const report: SweepReport = await sweepWorktrees({
        seatInventory,
        repos: opts.repo.length > 0 ? opts.repo : [process.cwd()],
        into: opts.into,
        olderThanMs,
        apply: opts.apply === true,
        ...(opts.owner === undefined ? {} : { owner: opts.owner.trim() }),
      });
      const refusal = seatInventory.lastRefusal?.();
      if (opts.json) {
        if (refusal && printJsonRefusal(refusal, { ...report })) return;
        console.log(JSON.stringify(report, null, 2));
      } else {
        console.log(renderSweepReport(report));
        if (refusal) {
          console.error(formatHumanRefusal(refusal, typeof refusal["status"] === "number" ? refusal["status"] : 403));
          printRefusalHint(refusal);
          process.exitCode = 1;
          return;
        }
      }
      const failed = report.repos.some((r) => r.error !== null || r.worktrees.some((w) => w.reasons.some((x) => x.code === "remove-refused")));
      if (failed) process.exitCode = 1;
    });

  // workspaces-hcp4: the opt-in removal. Both bounds are required (no default age, no default "merged"); it removes unless --dry-run.
  cmd
    .command("gc")
    .description(
      "Remove (or with --dry-run, report) linked worktrees that pass the merged, reachability, cleanliness and age checks. Keeps trees with an existing or unverifiable owner using the local daemon. Opt-in: --merged and --older-than are both required. Removes with `git worktree remove` (never --force); branches are never deleted; nothing outside .rig-worktrees or behind a symlink is touched.",
    )
    .option("--repo <path>", "Repository to collect (repeatable; defaults to the repo containing the current directory)", (v: string, acc: string[]) => [...acc, v], [] as string[])
    .option("--merged", "Required: remove only worktrees merged into the target")
    .option("--older-than <duration>", "Required: keep worktrees with git activity newer than this (e.g. 24h, 7d; must be more than 0)")
    .option("--into <branch>", "The integration branch to be merged into, named explicitly (default: the remote default branch, origin/HEAD)")
    .option("--dry-run", "Report what would be removed; remove nothing")
    .option("--owner <seat>", "Only the worktrees whose owner marker names this seat: its session name (e.g. build-arch@openrig) or node id. Every other tree is left out of the report and is never removed; one whose marker cannot be read is kept, with the reason")
    .option("--self", "Sweep this live seat's own merged worktrees (derived from OPENRIG_SESSION_NAME / OPENRIG_NODE_ID and requires a daemon-verified OPENRIG_SEAT_CREDENTIAL; every other safety check still applies)")
    .option("--owner-gone", "Recheck the sweep owner-gone rule: readable absent owner, at least 24h old, and HEAD an ancestor of the target")
    .option("--json", "JSON output for agents")
    .action(async (opts: { repo: string[]; merged?: boolean; olderThan?: string; into?: string; dryRun?: boolean; owner?: string; self?: boolean; ownerGone?: boolean; json?: boolean }) => {
      if (!ownerArgOk(opts.owner)) return;
      let selfIdentity: SelfSeatIdentity | undefined;
      if (opts.self === true) {
        if (opts.ownerGone === true) {
          console.error("--self and --owner-gone cannot be combined: --self sweeps this live seat's own trees, while --owner-gone sweeps departed seats' trees. Nothing was read or removed.");
          process.exitCode = 2;
          return;
        }
        if (opts.owner !== undefined) {
          console.error("--self derives the owner from this seat's environment and cannot be combined with --owner. Omit --owner, or use --owner alone without --self. Nothing was read or removed.");
          process.exitCode = 2;
          return;
        }
        const rawEnvSession = readOpenRigEnv("OPENRIG_SESSION_NAME", "RIGGED_SESSION_NAME")?.trim();
        const envSession = rawEnvSession !== undefined && rawEnvSession.length > 0 ? rawEnvSession : null;
        const rawEnvNodeId = readOpenRigEnv("OPENRIG_NODE_ID", "RIGGED_NODE_ID")?.trim();
        const envNodeId = rawEnvNodeId !== undefined && rawEnvNodeId.length > 0 ? rawEnvNodeId : null;
        if (!envSession && !envNodeId) {
          console.error("--self needs a seat identity (OPENRIG_SESSION_NAME or OPENRIG_NODE_ID in the environment). Run from a managed seat, or omit --self. Nothing was read or removed.");
          process.exitCode = 2;
          return;
        }
        selfIdentity = { session: envSession, nodeId: envNodeId };
      }
      if (opts.merged !== true || opts.olderThan === undefined) {
        console.error("rig worktree gc is opt-in: pass both --merged and --older-than <duration> (e.g. --merged --older-than 24h). Nothing was removed.");
        process.exitCode = 2;
        return;
      }
      let olderThanMs: number;
      try {
        olderThanMs = parseDuration(opts.olderThan);
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        process.exitCode = 2;
        return;
      }
      if (olderThanMs <= 0) {
        console.error("rig worktree gc needs an age floor: --older-than must be more than 0. Nothing was removed.");
        process.exitCode = 2;
        return;
      }
      const report: GcRunReport = await gcWorktrees({
        seatInventory,
        repos: opts.repo.length > 0 ? opts.repo : [process.cwd()],
        into: opts.into,
        olderThanMs,
        apply: opts.dryRun !== true,
        ownerGone: opts.ownerGone,
        ...(opts.owner === undefined ? {} : { owner: opts.owner.trim() }),
        ...(selfIdentity === undefined ? {} : { self: selfIdentity }),
      });
      const refusal = seatInventory.lastRefusal?.();
      if (opts.json) {
        if (refusal && printJsonRefusal(refusal, { ...report })) return;
        console.log(JSON.stringify(report, null, 2));
      } else {
        console.log(renderGcReport(report));
        if (refusal) {
          console.error(formatHumanRefusal(refusal, typeof refusal["status"] === "number" ? refusal["status"] : 403));
          printRefusalHint(refusal);
          process.exitCode = 1;
          return;
        }
      }
      const failed = report.repos.some((r) => r.error !== null || r.worktrees.some((w) => w.reasons.some((x) => x.code === "remove-refused")));
      if (failed) process.exitCode = 1;
    });

  return cmd;
}
