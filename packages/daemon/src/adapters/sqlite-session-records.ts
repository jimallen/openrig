// The SQLite adapter of SessionRecords (workspaces-pocg.9 U12c, slices 1 and 2). It owns the ownership question's SQL (moved verbatim from session-owner.ts),
// the binding read and write (U12c-2, over its own connection only) and hands the four writes to the SessionRegistry that still writes the session and binding rows on the SAME connection; the registry's other methods move
// behind this adapter in the later U12c slices, as the rig repository stays the writer of its rows behind SqliteRigRecords. The writes carry no
// transaction of their own, so an adapter composing a cross-aggregate write runs them inside its own `db.transaction`.
import type Database from "better-sqlite3";
import { monotonicFactory } from "ulid";
import type { NodeId } from "../domain/node-id.js";
import type { SessionName } from "../domain/session-name.js";
import type { OwnerLookup, SessionOwner, SessionRecords } from "../domain/session-records.js";
import type { SessionRegistry, StatusTransitionResult } from "../domain/session-registry.js";
import { INACTIVE_SESSION_STATUSES, sqlStatusList } from "../domain/session-status.js";
import { hasTerminalAddress } from "../domain/binding-pane.js";
import type { Binding, BindingFields } from "../domain/types.js";

const ulid = monotonicFactory();

/** The bindings row as SQLite holds it. */
interface BindingRow {
  id: string;
  node_id: NodeId;
  attachment_type: string | null;
  tmux_session: SessionName | null;
  tmux_window: string | null;
  tmux_pane: string | null;
  /** Absent on a database that stops before migration 121. */
  terminal_address?: string | null;
  external_session_name: SessionName | null;
  updated_at: string;
}

function rowToBinding(row: BindingRow): Binding {
  return {
    id: row.id,
    nodeId: row.node_id,
    attachmentType: (row.attachment_type as Binding["attachmentType"]) ?? "tmux",
    tmuxSession: row.tmux_session,
    tmuxWindow: row.tmux_window,
    tmuxPane: row.tmux_pane,
    terminalAddress: row.terminal_address ?? null,
    externalSessionName: row.external_session_name ?? null,
    updatedAt: row.updated_at,
  };
}

export class SqliteSessionRecords implements SessionRecords {
  constructor(private readonly db: Database.Database, private readonly registry: SessionRegistry) {
    if (registry.db !== db) throw new Error("SqliteSessionRecords: the session registry must share the adapter's db handle");
  }

  ownerOtherThan(sessionName: string, seat: NodeId, opts?: OwnerLookup): SessionOwner | null {
    const live = opts?.ignoreArchived ? " AND r.archived_at IS NULL" : "";
    const released = opts?.countReleased ? " OR (s.status = 'detached' AND s.origin = 'claimed')" : "";
    const excluded = [seat, ...(opts?.excludeNodeIds ?? [])];
    const notExcluded = `n.id NOT IN (${excluded.map(() => "?").join(", ")})`;
    const bindingOwner = this.db.prepare(`
      SELECT n.id AS node_id, n.logical_id, r.name AS rig_name, r.id AS rig_id
      FROM bindings b
      JOIN nodes n ON n.id = b.node_id
      JOIN rigs r ON r.id = n.rig_id
      WHERE b.tmux_session = ? AND ${notExcluded}${live}
      LIMIT 1
    `).get(sessionName, ...excluded) as SessionOwner | undefined;
    if (bindingOwner) return bindingOwner;

    return this.db.prepare(`
      SELECT n.id AS node_id, n.logical_id, r.name AS rig_name, r.id AS rig_id
      FROM sessions s
      JOIN nodes n ON n.id = s.node_id
      JOIN rigs r ON r.id = n.rig_id
      WHERE s.session_name = ? AND ${notExcluded} AND (s.status NOT IN (${sqlStatusList(INACTIVE_SESSION_STATUSES)})${released})${live}
      LIMIT 1
    `).get(sessionName, ...excluded) as SessionOwner | undefined ?? null;
  }

  markDetached(sessionId: string): StatusTransitionResult {
    return this.registry.markDetached(sessionId);
  }

  markSuperseded(sessionId: string): StatusTransitionResult {
    return this.registry.markSuperseded(sessionId);
  }

  supersedeLiveSessions(seat: NodeId): string[] {
    return this.registry.supersedeLiveSessions(seat);
  }

  clearBinding(seat: NodeId): void {
    this.registry.clearBinding(seat);
  }

  bindingOf(seat: NodeId): Binding | null {
    const row = this.db.prepare("SELECT * FROM bindings WHERE node_id = ?").get(seat) as BindingRow | undefined;
    return row ? rowToBinding(row) : null;
  }

  /** SessionRegistry.updateBinding's SQL, moved here verbatim (option (a): the registry keeps its copy until U12c-6, and session-records-bindings.test.ts runs
   *  both on one fixture so they cannot drift). Its own transaction nests as a savepoint under a caller's. */
  bind(seat: NodeId, fields: BindingFields): Binding {
    // Fixtures that stop before migration 121 have no terminal_address column; production always has it.
    const withAddress = hasTerminalAddress(this.db);
    const upsert = this.db.transaction(() => {
      const existing = this.db.prepare("SELECT * FROM bindings WHERE node_id = ?").get(seat) as BindingRow | undefined;
      if (existing) {
        // Partial update: only overwrite fields that are provided
        this.db
          .prepare(
            `UPDATE bindings SET
              attachment_type = ?,
              tmux_session = ?,
              tmux_window = ?,
              tmux_pane = ?,
              ${withAddress ? "terminal_address = ?," : ""}
              external_session_name = ?,
              updated_at = datetime('now')
            WHERE node_id = ?`
          )
          .run(
            fields.attachmentType ?? existing.attachment_type ?? "tmux",
            fields.tmuxSession ?? existing.tmux_session,
            fields.tmuxWindow ?? existing.tmux_window,
            fields.tmuxPane ?? existing.tmux_pane,
            ...(withAddress ? [fields.terminalAddress ?? existing.terminal_address ?? null] : []),
            fields.externalSessionName ?? existing.external_session_name,
            seat
          );
      } else {
        this.db
          .prepare(
            `INSERT INTO bindings (id, node_id, attachment_type, tmux_session, tmux_window, tmux_pane, ${withAddress ? "terminal_address, " : ""}external_session_name)
             VALUES (?, ?, ?, ?, ?, ?, ${withAddress ? "?, " : ""}?)`
          )
          .run(
            ulid(),
            seat,
            fields.attachmentType ?? "tmux",
            fields.tmuxSession ?? null,
            fields.tmuxWindow ?? null,
            fields.tmuxPane ?? null,
            ...(withAddress ? [fields.terminalAddress ?? null] : []),
            fields.externalSessionName ?? null
          );
      }
    });
    upsert();
    return rowToBinding(this.db.prepare("SELECT * FROM bindings WHERE node_id = ?").get(seat) as BindingRow);
  }

  /** TRANSITIONAL (see SessionRecords.sharesConnectionWith). */
  sharesConnectionWith(handle: object): boolean {
    return handle === this.db;
  }
}
