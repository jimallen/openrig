import type Database from "better-sqlite3";
import type { NodeId } from "../domain/node-id.js";
import type { SessionName } from "../domain/session-name.js";
import { mintSessionRowId } from "../domain/session-row-id.js";

/** What a seat's binding row is rewritten to. `hc` names the terminal the core minted (`t7`); a pane id means nothing there. */
export type SeatBindingWrite =
  | { attachmentType: "tmux"; tmuxSession: SessionName; tmuxWindow: string | null; tmuxPane: string | null }
  | { attachmentType: "hc"; tmuxSession: SessionName; terminalAddress: string };

/**
 * Point a node's binding at a new occupant, inserting the row if the node has none. The column DEFAULT is 'tmux' (SQLite
 * cannot change one), so `attachment_type` is always written, and `terminal_address` with it: an hc row carries its
 * address and no pane, and a tmux row clears any address a previous hc binding left (a tmux row never names a terminal).
 * `tmux_session` stays the seat's canonical name in both (the hc terminal name is
 * derived from it).
 */
export function writeSeatBinding(db: Database.Database, nodeId: NodeId, fields: SeatBindingWrite): void {
  const window = fields.attachmentType === "tmux" ? fields.tmuxWindow : null;
  const pane = fields.attachmentType === "tmux" ? fields.tmuxPane : null;
  const address = fields.attachmentType === "hc" ? fields.terminalAddress : null;
  const existing = db.prepare("SELECT id FROM bindings WHERE node_id = ?").get(nodeId) as { id: string } | undefined;
  if (existing) {
    db.prepare(`
      UPDATE bindings SET
        attachment_type = ?,
        tmux_session = ?,
        tmux_window = ?,
        tmux_pane = ?,
        terminal_address = ?,
        external_session_name = NULL,
        updated_at = datetime('now')
      WHERE node_id = ?
    `).run(fields.attachmentType, fields.tmuxSession, window, pane, address, nodeId);
    return;
  }

  db.prepare(`
    INSERT INTO bindings (id, node_id, attachment_type, tmux_session, tmux_window, tmux_pane, terminal_address)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(mintSessionRowId(), nodeId, fields.attachmentType, fields.tmuxSession, window, pane, address);
}
