// workspaces-s4jl: the daemon claims its database's ownership lock before it opens the database, and holds it for its whole life.
// Its own module, apart from the entrypoint (index.ts), so tests drive it without loading the daemon's entry.
import fs from "node:fs";
import Database from "better-sqlite3";
import { createDatabaseOwnershipClaim, databaseOwnershipRoot } from "./adapters/sqlite-database-ownership.js";
import { DAEMON_NOT_STARTED_DATABASE, sameDatabaseIdentity, type ClaimDatabaseOwnership, type DatabaseIdentity, type DatabaseOwnership } from "./domain/database-ownership.js";

/** The daemon's claim, over the daemon's own SQLite binding (the daemon loads better-sqlite3 at start; the CLI does not). */
export const claimDatabaseOwnership: ClaimDatabaseOwnership = createDatabaseOwnershipClaim(() => Database, databaseOwnershipRoot);

/** How long a starting daemon waits for its database's ownership lock. It covers the 5 s shutdown drain of the daemon a restart replaces;
 *  a lock still held after it belongs to another OpenRig process, and the daemon does not start. */
export const DATABASE_OWNERSHIP_START_WAIT_MS = 10_000;

/** Hold each lock for the process lifetime; identities make aliases of a live claim idempotent. */
const ownedDatabases: Array<Extract<DatabaseOwnership, { kind: "owned" }>> = [];
const ownedIdentities: DatabaseIdentity[] = [];

/** Claim the daemon's database before anything opens it, or refuse to start, naming why. */
export function claimDaemonDatabase(dbPath: string, claim = claimDatabaseOwnership, waitMs = DATABASE_OWNERSHIP_START_WAIT_MS): void {
  if (dbPath === ":memory:") return;
  try {
    const stat = fs.statSync(dbPath, { bigint: true });
    const identity = { device: stat.dev, inode: stat.ino };
    if (ownedIdentities.some((owned) => sameDatabaseIdentity(owned, identity))) return;
  } catch { /* The claim reports a missing or unreadable database itself. */ }
  const ownership = claim(dbPath, { waitMs, createIfMissing: true });
  if (ownership.kind === "owned") {
    ownedDatabases.push(ownership);
    if (ownership.identity) ownedIdentities.push(ownership.identity);
    return;
  }
  const why = ownership.kind === "owned_elsewhere"
    ? `another OpenRig process holds its ownership lock ${ownership.lockPath} (waited ${waitMs / 1000} s)`
    : `its ownership lock ${ownership.lockPath} could not be checked: ${ownership.reason}`;
  throw new Error(`${DAEMON_NOT_STARTED_DATABASE}${dbPath} is not this daemon's to open, because ${why}. `
    + "Stop the daemon that uses this database, or point OPENRIG_DB at another file, then start again.");
}
