import type Database from "better-sqlite3";
import { findLatestSessionNameMatch } from "../latest-session-name-match.js";

/**
 * workspaces-ulss, in the seat messaging context. Invariant, owned by the message (cancel-message, cancel-redeliveries):
 *
 *   A message is ended by hand only by its sender, the host's operator seat, or a person at a plain shell. A relaunch's re-delivery may also
 *   be ended by any seat of the destination seat's own rig: it keeps its original sender, so without this the rig that has to clear a failed
 *   launch's backlog cannot (exec-cos@eztrack, 61 queued, 2026-11-21). An original message never widens this way.
 *
 * Every close by hand records who and why on the row (MessageStore.cancel).
 */

/** True when `actor` and `seat` are seats of one rig, each by the session row its name resolves to. An unknown name, or a schema with no
 *  topology to place it, is of no rig. */
export function sameRigSeats(db: Database.Database, actor: string, seat: string): boolean {
  const actorRig = findLatestSessionNameMatch(db, actor)?.rig_id ?? "";
  const seatRig = findLatestSessionNameMatch(db, seat)?.rig_id ?? "";
  return actorRig !== "" && actorRig === seatRig;
}
