// workspaces-s4jl: the daemon claims its database's ownership lock before it opens the database, and holds it for its whole life.
// Its own module, apart from the entrypoint (index.ts), so tests drive it without loading the daemon's entry.
import path from "node:path";
import Database from "better-sqlite3";
import { createDatabaseOwnershipClaim } from "./adapters/sqlite-database-ownership.js";
import { DAEMON_NOT_STARTED_DATABASE, type ClaimDatabaseOwnership, type DatabaseOwnership } from "./domain/database-ownership.js";

/** The daemon's claim, over the daemon's own SQLite binding (the daemon loads better-sqlite3 at start; the CLI does not). */
export const claimDatabaseOwnership: ClaimDatabaseOwnership = createDatabaseOwnershipClaim(() => Database);

/** How long a starting daemon waits for its database's ownership lock. It covers the 5 s shutdown drain of the daemon a restart replaces;
 *  a lock still held after it belongs to another OpenRig process, and the daemon does not start. */
export const DATABASE_OWNERSHIP_START_WAIT_MS = 10_000;

/** The databases this process owns, by resolved path, held for the life of the process (the kernel releases them at exit). The reference
 *  keeps each lock connection alive; a second start in the same process keeps the claim it already holds. */
const ownedDatabases = new Map<string, Extract<DatabaseOwnership, { kind: "owned" }>>();

/** Claim the daemon's database before anything opens it, or refuse to start, naming why. */
export function claimDaemonDatabase(dbPath: string, claim = claimDatabaseOwnership, waitMs = DATABASE_OWNERSHIP_START_WAIT_MS): void {
  if (dbPath === ":memory:") return;
  const database = path.resolve(dbPath);
  if (ownedDatabases.has(database)) return;
  const ownership = claim(dbPath, { waitMs });
  if (ownership.kind === "owned") {
    ownedDatabases.set(database, ownership);
    return;
  }
  const why = ownership.kind === "owned_elsewhere"
    ? `another OpenRig process holds its ownership lock ${ownership.lockPath} (waited ${waitMs / 1000} s)`
    : `its ownership lock ${ownership.lockPath} could not be checked: ${ownership.reason}`;
  throw new Error(`${DAEMON_NOT_STARTED_DATABASE}${dbPath} is not this daemon's to open, because ${why}. `
    + "Stop the daemon that uses this database, or point OPENRIG_DB at another file, then start again.");
}
