import type Database from "better-sqlite3";
import { seatRowsByNodes, type SeatRow } from "../domain/seat-messaging/seat-occupant.js";
import { resolveStoredSeatName } from "./sqlite-seat-name-resolver.js";

/** Resolve and read the selected seats in one snapshot. */
export function seatRows(db: Database.Database, name: string): SeatRow[] {
  return db.transaction(() => {
    const resolved = resolveStoredSeatName(db, name);
    const nodes = resolved.kind === "none" ? [] : resolved.kind === "unique" ? [resolved.nodeId] : resolved.nodeIds;
    return seatRowsByNodes(db, nodes);
  })();
}

/** Missing or ambiguous occupants provide no conversation evidence. */
export function currentConversationOfSeat(db: Database.Database, name: string): string | null {
  try {
    const live = seatRows(db, name).filter((row) => row.archivedAt === null);
    return live.length === 1 ? live[0]!.conversation : null;
  } catch {
    return null;
  }
}
