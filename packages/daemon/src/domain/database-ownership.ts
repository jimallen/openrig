// workspaces-s4jl: database ownership. A daemon owns its database for its whole life by holding an exclusive lock on a sibling lock file,
// `<db>.owner`. Anything that would move or remove the database (`rig destroy`) takes the same lock first, without waiting, and holds it
// through the operation; a lock it cannot take means another OpenRig process owns the database, and the database is left in place.
//
// The lock is never put on the database file itself: on POSIX, closing ANY descriptor of a file drops every advisory lock the process
// holds on it, SQLite's own included (sqlite.org/howtocorrupt.html, section 2.2). Moving or removing a database that is in use is the
// hazard this guards against (section 2.5 there).

/** The lock file's name is the database's with this suffix, in the database's own folder. */
export const DATABASE_OWNER_LOCK_SUFFIX = ".owner";

/** The files the lock keeps beside a database: the lock itself, and the journal SQLite keeps beside it while the lock is held. */
export const DATABASE_OWNER_LOCK_SIDECARS: readonly string[] = [DATABASE_OWNER_LOCK_SUFFIX, `${DATABASE_OWNER_LOCK_SUFFIX}-journal`];

/** How a daemon that does not own its database says so when it refuses to start. `rig daemon start` finds this text in the child's startup
 *  log and quotes the line (workspaces-s4jl review N2), as it quotes EADDRINUSE. */
export const DAEMON_NOT_STARTED_DATABASE = "OpenRig daemon not started: the database ";

export function databaseOwnerLockPath(dbPath: string): string {
  return `${dbPath}${DATABASE_OWNER_LOCK_SUFFIX}`;
}

/** A database file's operating-system identity, independent of the path used to reach it. */
export interface DatabaseIdentity {
  readonly device: bigint;
  readonly inode: bigint;
}

/** File identities are values: two separate observations can name the same database. */
export function sameDatabaseIdentity(a: DatabaseIdentity, b: DatabaseIdentity): boolean {
  return a.device === b.device && a.inode === b.inode;
}

/** The outcome of claiming a database. Only `owned` permits moving, removing or opening it as its owner. */
export type DatabaseOwnership =
  /** This process holds the lock until `release` (or its exit, which the kernel turns into a release). */
  | { kind: "owned"; lockPath: string; identity?: DatabaseIdentity; release: () => void }
  /** Another process holds the lock: an OpenRig process owns the database. */
  | { kind: "owned_elsewhere"; lockPath: string }
  /** The lock could not be checked (unreadable, not a regular file, not a lock database, or kept changing). Treated as not owned. */
  | { kind: "unknown"; lockPath: string; reason: string };

/** The outbound port: claim a database's lock, waiting up to `waitMs` for a holder to let it go. */
export type ClaimDatabaseOwnership = (dbPath: string, opts: { waitMs: number; createIfMissing?: boolean }) => DatabaseOwnership;

/** What one sweep of the identity lock root did, by file name. `held` are the locks another process holds now; `skipped` names why a file
 *  was left (this process's own lock, a name that is not an identity lock, a file younger than the grace, one that changed or vanished). */
export interface LockPruneReport {
  readonly removed: readonly string[];
  readonly held: readonly string[];
  readonly skipped: ReadonlyArray<{ readonly name: string; readonly reason: string }>;
}

/**
 * workspaces-lwpv: the outbound port that removes the identity lock files nobody holds. A lock file names an identity, not a database, and
 * an inode can be reused, so neither existence nor age says a lock is dead: the only criterion is that no process holds it now, and
 * removing an unheld one costs nothing, because the next claimer creates it again.
 *
 * The invariant: only the holder of a lock file's lock removes the lock file, and it removes the file's journal only while it holds that
 * lock, on a connection that keeps no file journal, so closing it deletes nothing by name. Every claimer locks first and then checks that
 * the path still names the inode it locked, so a claimer that locked a file the pruner had just removed tries again on a new one.
 *
 * The residual (verify-sec, lwpv design re-review R-1): a claimer that opened a lock file before the pruner removed it, and waited for it,
 * locks the removed inode afterwards and opens the journal by its path name. When a third claimer has created the name again meanwhile,
 * the waiting claimer replaces that holder's journal and, when it closes after its check fails, deletes it by name. The holder still owns
 * its lock, because ownership rests on the lock alone; a lock journal never holds a page, so nothing is rolled back or lost.
 *
 * `held` are the identities this process holds itself, which are left alone. `graceMs` leaves a file younger than it, so concurrent sweeps
 * do not spend a claimer's retries on a lock it has just created; that is liveness only, the held check alone keeps a live claim.
 */
export type PruneUnheldLocks = (opts: { held: readonly DatabaseIdentity[]; graceMs: number }) => LockPruneReport;
