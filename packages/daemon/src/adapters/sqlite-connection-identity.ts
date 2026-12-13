// Adapter-edge SQLite connection identity (workspaces-pocg.30).
//
// Domain ports speak the ubiquitous language; which better-sqlite3 Database handle a SQLite adapter
// owns belongs here, at the adapter edge. Unknown or non-SQLite instances always fail closed
// (`sharesConnectionWith` and `isConnectionSharedBy` both return `false`).

import type Database from "better-sqlite3";
import { UNAVAILABLE_SESSION_RECORDS } from "../domain/session-records.js";

const connections: WeakMap<object, Database.Database> = new WeakMap();

export interface SqliteConnectionHandle {
  sharesConnectionWith(handle: unknown): boolean;
  isConnectionSharedBy(peer: { sharesConnectionWith(handle: unknown): boolean }): boolean;
}

const UNBOUND_CONNECTION: SqliteConnectionHandle = Object.freeze({
  sharesConnectionWith: (): boolean => false,
  isConnectionSharedBy: (): boolean => false,
});

/**
 * Exact adapter-edge handle for the `UNAVAILABLE_SESSION_RECORDS` sentinel (and its `sessionNameLookup`).
 * It touches no database (every operation throws unavailable), so it shares any real connection without
 * ever permitting an unregistered/unknown peer (`peer === UNBOUND_CONNECTION` stays fail-closed `false`).
 */
const NO_DB_SENTINEL_CONNECTION: SqliteConnectionHandle = Object.freeze({
  sharesConnectionWith: (): boolean => true,
  isConnectionSharedBy: (peer: { sharesConnectionWith(handle: unknown): boolean }): boolean =>
    peer !== UNBOUND_CONNECTION,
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

/**
 * Register `db` for a composite SQLite adapter only when its injected collaborator shares `db`
 * (or is the exact `UNAVAILABLE_SESSION_RECORDS` sentinel); otherwise leave `owner` unbound so it fails closed.
 */
export function bindSqliteConnectionWhenShared(owner: object, db: Database.Database, collaborator: unknown): void {
  if (typeof collaborator !== "object" || collaborator === null) return;
  if (
    collaborator === UNAVAILABLE_SESSION_RECORDS
    || collaborator === UNAVAILABLE_SESSION_RECORDS.sessionNameLookup
    || connections.get(collaborator) === db
  ) {
    connections.set(owner, db);
  }
}

/** Look up the SQLite Database handle registered for `owner`, or undefined for non-SQLite instances. */
export function sqliteDbFor(owner: object): Database.Database | undefined {
  return connections.get(owner);
}

/**
 * Adapter-edge connection identity for a SQLite-backed adapter or port instance.
 * Unknown/unregistered or non-object instances always fail closed (`sharesConnectionWith` and `isConnectionSharedBy` return `false`).
 * The exact `UNAVAILABLE_SESSION_RECORDS` sentinel (and its `sessionNameLookup`) is recognized by reference identity only.
 */
export function sqliteConnectionOf(owner: unknown): SqliteConnectionHandle {
  if (typeof owner !== "object" || owner === null) return UNBOUND_CONNECTION;
  if (owner === UNAVAILABLE_SESSION_RECORDS || owner === UNAVAILABLE_SESSION_RECORDS.sessionNameLookup) {
    return NO_DB_SENTINEL_CONNECTION;
  }
  const db = connections.get(owner);
  return db === undefined ? UNBOUND_CONNECTION : boundConnectionHandle(db);
}
