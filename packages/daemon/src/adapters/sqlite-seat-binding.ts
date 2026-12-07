import type Database from "better-sqlite3";
import type { NodeId } from "../domain/node-id.js";
import type { SeatBinding } from "../domain/seat/seat.js";
import { mintSessionRowId } from "../domain/session-row-id.js";
import type { SeatBindingTarget } from "../domain/seat-handover-persistence.js";

/** What a seat's binding row is rewritten to: the core's target (domain/seat-handover-persistence.ts). */
export type SeatBindingWrite = SeatBindingTarget;

function bindingColumns(db: Database.Database): { terminalAddress: boolean; externalSessionName: boolean } {
  const cols = new Set(
    (db.prepare("SELECT name FROM pragma_table_info('bindings')").all() as Array<{ name: string }>).map((r) => r.name),
  );
  return {
    terminalAddress: cols.has("terminal_address"),
    externalSessionName: cols.has("external_session_name"),
  };
}

/**
 * Single SQLite binding upsert used by `SqliteSeatWriter` and `writeSeatBinding`.
 * When `preserveExistingAttachmentType` is true on an existing row, `attachment_type` stays untouched
 * (preserving unrecognised or existing stored kinds on partial updates).
 */
export function upsertSeatBindingRow(
  db: Database.Database,
  nodeId: NodeId,
  binding: SeatBinding,
  opts?: { readonly preserveExistingAttachmentType?: boolean },
): void {
  const cols = bindingColumns(db);
  const existing = db.prepare("SELECT id FROM bindings WHERE node_id = ?").get(nodeId) as { id: string } | undefined;
  const attachmentType = binding.attachmentKind === "unknown" ? "tmux" : binding.attachmentKind;

  if (existing) {
    const sets: string[] = [];
    const params: unknown[] = [];
    if (!opts?.preserveExistingAttachmentType) {
      sets.push("attachment_type = ?");
      params.push(attachmentType);
    }
    sets.push("tmux_session = ?", "tmux_window = ?", "tmux_pane = ?");
    params.push(binding.tmuxSession, binding.tmuxWindow, binding.tmuxPane);
    if (cols.terminalAddress) {
      sets.push("terminal_address = ?");
      params.push(binding.terminalAddress);
    }
    if (cols.externalSessionName) {
      sets.push("external_session_name = ?");
      params.push(binding.externalSessionName);
    }
    sets.push("updated_at = datetime('now')");
    params.push(nodeId);
    db.prepare(`UPDATE bindings SET ${sets.join(", ")} WHERE node_id = ?`).run(...params);
    return;
  }

  const colNames = ["id", "node_id", "attachment_type", "tmux_session", "tmux_window", "tmux_pane"];
  const values: unknown[] = [mintSessionRowId(), nodeId, attachmentType, binding.tmuxSession, binding.tmuxWindow, binding.tmuxPane];
  if (cols.terminalAddress) {
    colNames.push("terminal_address");
    values.push(binding.terminalAddress);
  }
  if (cols.externalSessionName) {
    colNames.push("external_session_name");
    values.push(binding.externalSessionName);
  }
  const placeholders = colNames.map(() => "?").join(", ");
  db.prepare(`INSERT INTO bindings (${colNames.join(", ")}) VALUES (${placeholders})`).run(...values);
}

/** Delete any binding row for `nodeId`; returns true when a row was removed. */
export function deleteSeatBindingRow(db: Database.Database, nodeId: NodeId): boolean {
  return db.prepare("DELETE FROM bindings WHERE node_id = ?").run(nodeId).changes > 0;
}

/** Exact non-merging replacement: deletes any prior row, then inserts `binding` if non-null. */
export function replaceSeatBindingRow(db: Database.Database, nodeId: NodeId, binding: SeatBinding | null): boolean {
  const deleted = deleteSeatBindingRow(db, nodeId);
  if (binding === null) return deleted;
  upsertSeatBindingRow(db, nodeId, binding);
  return true;
}

/**
 * Point a node's binding at a new occupant, inserting the row if the node has none. The column DEFAULT is 'tmux' (SQLite
 * cannot change one), so `attachment_type` is always written, and `terminal_address` with it: an hc row carries its
 * address and no pane, and a tmux row clears any address a previous hc binding left (a tmux row never names a terminal).
 * `tmux_session` stays the seat's canonical name in both (the hc terminal name is
 * derived from it).
 */
export function writeSeatBinding(db: Database.Database, nodeId: NodeId, fields: SeatBindingWrite): void {
  upsertSeatBindingRow(db, nodeId, {
    attachmentKind: fields.attachmentType,
    tmuxSession: fields.tmuxSession,
    tmuxWindow: fields.attachmentType === "tmux" ? fields.tmuxWindow : null,
    tmuxPane: fields.attachmentType === "tmux" ? fields.tmuxPane : null,
    terminalAddress: fields.attachmentType === "hc" ? fields.terminalAddress : null,
    externalSessionName: null,
  });
}
