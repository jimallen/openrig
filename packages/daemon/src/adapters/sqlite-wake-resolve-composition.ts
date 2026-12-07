import type Database from "better-sqlite3";
import type { SessionNameLookup } from "../domain/session-name-lookup.js";
import type { WakeSessionRow } from "../domain/wake-resolver.js";
import { sqliteConnectionOf } from "./sqlite-connection-identity.js";

/**
 * The seat's sessions rows, newest first, live rig before archived (session-name lookup): a rig
 * recreated under the same seat name must not be wake-resolved to its archived predecessor.
 * Connection identity is checked at the SQLite composition edge so the domain holds no DB handle.
 */
export function listWakeSessionsBySeat(db: Database.Database, sessionNames: SessionNameLookup, seat: string): WakeSessionRow[] {
  if (!sqliteConnectionOf(sessionNames).sharesConnectionWith(db)) throw new Error("Wake session names must share the database connection");
  return sessionNames.wakeSessionsBySeat(seat);
}
