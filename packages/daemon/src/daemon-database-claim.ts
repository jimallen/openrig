// workspaces-s4jl: the daemon claims its database's ownership lock before it opens the database, and holds it for its whole life.
// Its own module, apart from the entrypoint (index.ts), so tests drive it without loading the daemon's entry.
import fs from "node:fs";
import Database from "better-sqlite3";
import { createDatabaseOwnershipClaim, createLockPruner, createCooperativeLockPruner, databaseOwnershipRoot, LOCK_PRUNE_GRACE_MS } from "./adapters/sqlite-database-ownership.js";
import {
  DAEMON_NOT_STARTED_DATABASE, sameDatabaseIdentity,
  type ClaimDatabaseOwnership, type DatabaseIdentity, type DatabaseOwnership, type LockPruneReport, type PruneUnheldLocks,
} from "./domain/database-ownership.js";

/** The daemon's claim, over the daemon's own SQLite binding (the daemon loads better-sqlite3 at start; the CLI does not). */
export const claimDatabaseOwnership: ClaimDatabaseOwnership = createDatabaseOwnershipClaim(() => Database, databaseOwnershipRoot);

/** How long a starting daemon waits for its database's ownership lock. It covers the 5 s shutdown drain of the daemon a restart replaces;
 *  a lock still held after it belongs to another OpenRig process, and the daemon does not start. */
export const DATABASE_OWNERSHIP_START_WAIT_MS = 10_000;

/** Hold each lock for the process lifetime; identities make aliases of a live claim idempotent. */
const ownedDatabases: Extract<DatabaseOwnership, { kind: "owned" }>[] = [];
const ownedIdentities: DatabaseIdentity[] = [];

/** Claim the daemon's database before anything opens it, or refuse to start, naming why. Returns the database's identity, whose identity
 *  lock this daemon now holds (none for an in-memory database). */
export function claimDaemonDatabase(dbPath: string, claim: ClaimDatabaseOwnership = claimDatabaseOwnership, waitMs: number = DATABASE_OWNERSHIP_START_WAIT_MS): DatabaseIdentity | undefined {
  if (dbPath === ":memory:") return undefined;
  try {
    const stat = fs.statSync(dbPath, { bigint: true });
    const identity = { device: stat.dev, inode: stat.ino };
    const already = ownedIdentities.find((owned) => sameDatabaseIdentity(owned, identity));
    if (already) return already;
  } catch { /* The claim reports a missing or unreadable database itself. */ }
  const ownership = claim(dbPath, { waitMs, createIfMissing: true });
  if (ownership.kind === "owned") {
    ownedDatabases.push(ownership);
    if (ownership.identity) ownedIdentities.push(ownership.identity);
    return ownership.identity;
  }
  const why = ownership.kind === "owned_elsewhere"
    ? `another OpenRig process holds its ownership lock ${ownership.lockPath} (waited ${String(waitMs / 1000)} s)`
    : `its ownership lock ${ownership.lockPath} could not be checked: ${ownership.reason}`;
  throw new Error(`${DAEMON_NOT_STARTED_DATABASE}${dbPath} is not this daemon's to open, because ${why}. `
    + "Stop the daemon that uses this database, or point OPENRIG_DB at another file, then start again.");
}

/** workspaces-lwpv: the daemon's sweep of the identity lock root, over the same root as its claim. */
export const pruneUnheldOwnershipLocks: PruneUnheldLocks = createLockPruner(() => Database, databaseOwnershipRoot);

/** One sweep after this daemon's own claim, leaving the identities it holds (`held`, from claimDaemonDatabase). It logs one line, and a sweep
 *  that fails is logged and changes nothing about the daemon. */
export function sweepOwnershipLocks(held: readonly DatabaseIdentity[], prune: PruneUnheldLocks = pruneUnheldOwnershipLocks, log: (line: string) => void = console.log): LockPruneReport | null {
  try {
    const report = prune({ held, graceMs: LOCK_PRUNE_GRACE_MS });
    logLockPruneReport(report, log);
    return report;
  } catch (err) {
    log(`[db-owner] lock sweep failed, nothing changed after the failure: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

/** Logs the same report regardless of which driver ran the sweep. */
function logLockPruneReport(report: LockPruneReport, log: (line: string) => void): void {
  const reasons: Map<string, number> = new Map();
  for (const { reason } of report.skipped) reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
  const left = [...reasons].sort(([a], [b]) => a.localeCompare(b)).map(([reason, count]) => `${String(count)} ${reason}`).join(", ");
  log(`[db-owner] lock sweep: removed ${String(report.removed.length)}, held by another process ${String(report.held.length)}, left ${String(report.skipped.length)}${left ? ` (${left})` : ""}`);
}

/** The startup sweep yields between batches; no lock is held across an event-loop turn. */
export async function sweepOwnershipLocksCooperatively(
  held: readonly DatabaseIdentity[],
  prune: (options: Parameters<PruneUnheldLocks>[0]) => Promise<LockPruneReport> = createCooperativeLockPruner(() => Database, databaseOwnershipRoot),
  log: (line: string) => void = console.log,
): Promise<LockPruneReport | null> {
  try {
    const report = await prune({ held, graceMs: LOCK_PRUNE_GRACE_MS });
    logLockPruneReport(report, log);
    return report;
  } catch (err) {
    log(`[db-owner] lock sweep failed: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}
