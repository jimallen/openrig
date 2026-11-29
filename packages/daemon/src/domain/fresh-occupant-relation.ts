import type Database from "better-sqlite3";
import { readStoredJsonObject } from "./stored-json.js";
import type { RigId } from "./rig-id.js";
import type { RigEventLog } from "./rig-event-log.js";
import { nodeId as mintNodeId, type NodeId } from "./node-id.js";

/** Read an existing fresh-launch effect, fenced by the current generation.
 * Older builds could leave a detached predecessor unsuperseded. The owning
 * event still names the deliberate successor: timestamps and newest-row
 * guesses are unnecessary. No history or native identity is rewritten here.
 */
export function readFreshOccupantRelations(db: Database.Database, events: RigEventLog, rigId: RigId): Record<string, string | null> {
  const generations = db.prepare(`
    SELECT t.node_id AS nodeId, t.generation_uuid AS generation
    FROM occupant_tenures t JOIN nodes n ON n.id = t.node_id
    WHERE n.rig_id = ? AND t.generation_ordinal =
      (SELECT MAX(t2.generation_ordinal) FROM occupant_tenures t2 WHERE t2.node_id = t.node_id)
  `).all(rigId) as Array<{ nodeId: NodeId; generation: string }>;
  return freshOccupantRelations(generations, events, rigId);
}

/** Relate current occupant generations to the recorded fresh launches. */
export function freshOccupantRelations(generations: ReadonlyArray<{ nodeId: NodeId; generation: string }>, events: RigEventLog, rigId: RigId): Record<string, string | null> {
  const current = new Map(generations.map((row) => [row.nodeId, row.generation]));
  const launches = events.freshLaunchEvents(rigId);
  const relation: Record<string, string | null> = {};
  for (const row of launches) {
    // OF-51: a damaged event row cannot say which session it launched, so the seat it names (the row's own node_id
    // column) has no readable relation: null, the same "unavailable" a contradiction gives, which restore and the plan
    // already fail closed on. It is never a 500 for the route that asks, and never skipped as if it had not happened.
    const event = readStoredJsonObject(row.payload);
    if (!event) {
      if (row.nodeId && current.has(row.nodeId)) relation[row.nodeId] = null;
      continue;
    }
    if (typeof event.nodeId !== "string") continue;
    const eventNodeId = mintNodeId(event.nodeId); // the id a stored event names: the text becomes a NodeId here
    if (!current.has(eventNodeId) || event.newGeneration !== current.get(eventNodeId)) continue;
    const id = typeof event.sessionId === "string" && event.sessionId ? event.sessionId : null;
    if (Object.prototype.hasOwnProperty.call(relation, eventNodeId) && relation[eventNodeId] !== id) {
      relation[eventNodeId] = null; // contradictory current effects remain unavailable
    } else relation[eventNodeId] = id;
  }
  return relation;
}

/** OF-255: the rows of the rig that a supported stop ended (`rig seat stop`, `rig down`): `exited` with the intent mark.
 *  The sessions a snapshot serializes do not carry the mark, so a capture reads it here and lays it on its working rows. */
export function readDeliberateStopIds(db: Database.Database, rigId: RigId): Set<string> {
  const rows = db.prepare(
    `SELECT s.id FROM sessions s JOIN nodes n ON n.id = s.node_id WHERE n.rig_id = ? AND s.status = 'exited' AND s.intentionally_stopped = 1`,
  ).all(rigId) as Array<{ id: string }>;
  return new Set(rows.map((row) => row.id));
}

/** The rows with the deliberate-stop mark laid on (a copy; the originals are what a snapshot serializes). */
export function markDeliberateStops<T extends { id: string }>(rows: T[], stopped: ReadonlySet<string>): Array<T & { intentionallyStopped?: boolean }> {
  return rows.map((row) => (stopped.has(row.id) ? { ...row, intentionallyStopped: true } : row));
}
