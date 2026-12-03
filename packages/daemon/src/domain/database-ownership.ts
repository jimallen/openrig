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
