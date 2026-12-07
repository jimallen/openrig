// Adapter-edge SQLite connection identity (workspaces-pocg.30).
//
// Domain ports speak the ubiquitous language; which better-sqlite3 Database handle a SQLite adapter
// owns belongs here, at the adapter edge. Unknown or non-SQLite instances always fail closed
// (`sharesConnectionWith` and `isConnectionSharedBy` both return `false`).

import type Database from "better-sqlite3";

const connections = new WeakMap<object, Database.Database>();

export interface SqliteConnectionHandle {
  sharesConnectionWith(handle: unknown): boolean;
  isConnectionSharedBy(peer: { sharesConnectionWith(handle: unknown): boolean }): boolean;
}

const UNBOUND_CONNECTION: SqliteConnectionHandle = Object.freeze({
  sharesConnectionWith: (): boolean => false,
  isConnectionSharedBy: (): boolean => false,
});

function boundConnectionHandle(db: Database.Database): SqliteConnectionHandle {
  return {
    sharesConnectionWith: (handle: unknown): boolean => handle === db,
    isConnectionSharedBy: (peer: { sharesConnectionWith(handle: unknown): boolean }): boolean =>
      peer.sharesConnectionWith(db),
  };
}

/** Register the SQLite Database handle owned by a SQLite adapter instance. */
export function bindSqliteConnection(owner: object, db: Database.Database): void {
  connections.set(owner, db);
}

/** Look up the SQLite Database handle registered for `owner`, or undefined for non-SQLite instances. */
export function sqliteDbFor(owner: object): Database.Database | undefined {
  return connections.get(owner);
}

/**
 * Adapter-edge connection identity for a SQLite-backed adapter or port instance.
 * Unknown/unregistered or non-object instances always fail closed (`sharesConnectionWith` and `isConnectionSharedBy` return `false`).
 */
export function sqliteConnectionOf(owner: unknown): SqliteConnectionHandle {
  if (typeof owner !== "object" || owner === null) return UNBOUND_CONNECTION;
  const db = connections.get(owner);
  return db === undefined ? UNBOUND_CONNECTION : boundConnectionHandle(db);
}
