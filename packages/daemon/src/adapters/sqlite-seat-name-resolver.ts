import type Database from "better-sqlite3";
import { nodeId } from "../domain/node-id.js";
import { resolveSeatName, type SeatNameCandidate, type SeatNameResolution } from "../domain/seat-name-resolution.js";
import { storedInstantOf } from "../domain/time-values.js";

const rigsArchivedAtCache = new WeakMap<Database.Database, boolean>();

/** Whether `rigs` has `archived_at`. Positive-only per-handle cache (matches sqlite-binding-pane.ts:3-15): a later migration on the same handle is seen. */
export function rigsHasArchivedAt(db: Database.Database): boolean {
  let known = rigsArchivedAtCache.get(db);
  if (known === undefined) {
    known = (db.prepare("PRAGMA table_info(rigs)").all() as Array<{ name: string }>).some((column) => column.name === "archived_at");
    if (known) rigsArchivedAtCache.set(db, known);
  }
  return known;
}

/** Read the candidate set in one statement on the caller's connection. */
export function resolveStoredSeatName(db: Database.Database, name: string, options?: { includeUnreadableArchives?: boolean }): SeatNameResolution {
  const at = name.lastIndexOf("@");
  const rigName = at > 0 ? name.slice(at + 1) : null;
  const tables = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('bindings', 'sessions')").all() as Array<{ name: string }>).map((row) => row.name));
  const hasArchive = rigsHasArchivedAt(db);
  const bindingValue = tables.has("bindings") ? "(SELECT b.tmux_session FROM bindings b WHERE b.node_id = n.id AND b.tmux_session IS NOT NULL LIMIT 1)" : "NULL";
  const bindingMatch = tables.has("bindings") ? "EXISTS (SELECT 1 FROM bindings b WHERE b.node_id = n.id AND b.tmux_session = :name)" : "0";
  const sessionMatch = tables.has("sessions") ? "EXISTS (SELECT 1 FROM sessions s WHERE s.node_id = n.id AND s.session_name = :name)" : "0";
  const rows = db.prepare(`SELECT n.id AS nodeId, n.logical_id AS logicalId, r.name AS rigName,
      ${hasArchive ? "r.archived_at" : "NULL"} AS archivedAt,
      ${bindingValue} AS bound,
      CASE WHEN ${sessionMatch} THEN 1 ELSE 0 END AS exact
    FROM nodes n JOIN rigs r ON r.id = n.rig_id
    WHERE :rigName IS NULL OR r.name = :rigName OR ${bindingMatch} OR ${sessionMatch}`)
    .all({ name, rigName }) as Array<{
      nodeId: string; logicalId: string; rigName: string; archivedAt: string | null; bound: string | null; exact: number;
    }>;
  const candidates: SeatNameCandidate[] = rows.map((row) => ({
    nodeId: nodeId(row.nodeId), logicalId: row.logicalId, rigName: row.rigName,
    archived: row.archivedAt !== null, bound: row.bound, recordedNames: row.bound === null && row.exact ? [name] : [],
  }));
  const resolved = resolveSeatName(name, candidates);
  if (!options?.includeUnreadableArchives) return resolved;
  const selected = resolved.kind === "none" ? [] : resolved.kind === "unique" ? [resolved.nodeId] : [...resolved.nodeIds];
  const unreadable = rows.flatMap((row, index) => {
    if (row.archivedAt === null || (typeof row.archivedAt === "string" && storedInstantOf(row.archivedAt) !== null)) return [];
    const candidate = candidates[index];
    return candidate && resolveSeatName(name, [candidate]).kind !== "none" ? [candidate.nodeId] : [];
  });
  const combined = [...new Set([...selected, ...unreadable])];
  return combined.length > 1 ? { kind: "ambiguous", nodeIds: combined } : resolved;
}
