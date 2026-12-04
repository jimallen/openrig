import type Database from "better-sqlite3";
import type { NodeId } from "../node-id.js";

/** Read the latest tenure for each already-resolved node. */
function seatRowsSql(withConversation: boolean, placeholders: string): string {
  const latest = (column: string) => `(SELECT ${column} FROM occupant_tenures t WHERE t.node_id = n.id ORDER BY generation_ordinal DESC LIMIT 1)`;
  return `SELECT n.id AS nodeId, r.name AS rig, r.archived_at AS archivedAt, ${latest("generation_uuid")} AS occupant,
    ${withConversation ? latest("coalesce(conversation_uuid, generation_uuid)") : latest("generation_uuid")} AS conversation
  FROM nodes n JOIN rigs r ON r.id = n.rig_id
  WHERE n.id IN (${placeholders})`;
}

export interface SeatRow { nodeId: NodeId; rig: string; archivedAt: string | null; occupant: string | null; conversation: string | null }

const conversationColumn = new WeakMap<Database.Database, boolean>();
function hasConversationColumn(db: Database.Database): boolean {
  let known = conversationColumn.get(db);
  if (known === undefined) {
    known = (db.prepare("PRAGMA table_info(occupant_tenures)").all() as Array<{ name: string }>).some((c) => c.name === "conversation_uuid");
    conversationColumn.set(db, known);
  }
  return known;
}

/** Every selected node's seat facts, including archived rigs. */
export function seatRowsByNodes(db: Database.Database, nodes: readonly NodeId[]): SeatRow[] {
  if (nodes.length === 0) return [];
  const placeholders = nodes.map(() => "?").join(", ");
  return db.prepare(seatRowsSql(hasConversationColumn(db), placeholders)).all(...nodes) as SeatRow[];
}
