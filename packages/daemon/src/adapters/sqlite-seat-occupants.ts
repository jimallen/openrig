import type Database from "better-sqlite3";
import { currentConversationOfRows, type SeatRow } from "../domain/seat-messaging/seat-occupant.js";
import type { NodeId } from "../domain/node-id.js";
import { occupantTenuresSchemaShape } from "./sqlite-session-records.js";
import { resolveStoredSeatName, rigsHasArchivedAt } from "./sqlite-seat-name-resolver.js";
import { storedInstantOf } from "../domain/time-values.js";

const tenuresShape: WeakMap<Database.Database, { exists: boolean; hasConversation: boolean }> = new WeakMap();

function seatRowsByNodes(db: Database.Database, nodes: readonly NodeId[]): SeatRow[] {
  if (nodes.length === 0) return [];
  const hasArchive = rigsHasArchivedAt(db);
  let shape = tenuresShape.get(db);
  if (shape === undefined) {
    shape = occupantTenuresSchemaShape(db);
    if (shape.exists && shape.hasConversation) tenuresShape.set(db, shape);
  }
  const placeholders = nodes.map(() => "?").join(", ");
  const latest = (column: string) => shape.exists
    ? `(SELECT ${column} FROM occupant_tenures t WHERE t.node_id = n.id ORDER BY generation_ordinal DESC LIMIT 1)`
    : "NULL";
  const sql = `SELECT n.id AS nodeId, r.name AS rig, ${hasArchive ? "r.archived_at" : "NULL"} AS archivedAt, ${latest("generation_uuid")} AS occupant,
    ${shape.hasConversation ? latest("coalesce(conversation_uuid, generation_uuid)") : latest("generation_uuid")} AS conversation
  FROM nodes n JOIN rigs r ON r.id = n.rig_id
  WHERE n.id IN (${placeholders})`;
  return db.prepare(sql).all(...nodes) as SeatRow[];
}

/** Resolve and read the selected seats in one snapshot. */
export function seatRows(db: Database.Database, name: string): SeatRow[] {
  return db.transaction(() => {
    const resolved = resolveStoredSeatName(db, name, { includeUnreadableArchives: true });
    const nodes = resolved.kind === "none" ? [] : resolved.kind === "unique" ? [resolved.nodeId] : resolved.nodeIds;
    const rows = seatRowsByNodes(db, nodes);
    if (rows.some(row => row.archivedAt !== null && (typeof row.archivedAt !== "string" || storedInstantOf(row.archivedAt) === null))) {
      throw new Error("unreadable seat archive time");
    }
    return rows;
  })();
}

/** Missing or ambiguous occupants provide no conversation evidence. */
export function currentConversationOfSeat(db: Database.Database, name: string): string | null {
  try {
    return currentConversationOfRows(seatRows(db, name));
  } catch {
    return null;
  }
}
