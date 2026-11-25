import type Database from "better-sqlite3";

// workspaces-egy6.15: the SQLite side of "which sessions does this daemon's database manage", read by `rig destroy` before it acts. The rule
// lives here, with the schema that makes it true (nodes, bindings, sessions), not in the CLI: a node with no binding row reads as 'tmux'
// (the column default) and falls back to its latest session by created_at; a bindingless node is also an hc candidate, because a name is
// only acted on after its own host vouches for it. Reads only columns that exist before migration 121, so it also runs on a database that
// was never migrated.
export type ManagedAttachmentType = "tmux" | "hc";

export function listManagedSessionNames(db: Database.Database, attachmentType: ManagedAttachmentType): string[] {
  const rows = db.prepare(`
    SELECT DISTINCT
      COALESCE(
        b.tmux_session,
        (
          SELECT s2.session_name
          FROM sessions s2
          WHERE s2.node_id = n.id
          ORDER BY datetime(s2.created_at) DESC, s2.rowid DESC
          LIMIT 1
        )
      ) AS session_name
    FROM nodes n
    LEFT JOIN bindings b ON b.node_id = n.id
    WHERE COALESCE(b.attachment_type, 'tmux') = 'tmux' AND ? = 'tmux'
       OR COALESCE(b.attachment_type, 'tmux') = 'hc' AND ? = 'hc'
       OR b.id IS NULL AND ? = 'hc'
  `).all(attachmentType, attachmentType, attachmentType) as Array<{ session_name: string | null }>;

  return rows
    .map((row) => row.session_name?.trim() ?? "")
    .filter((name): name is string => Boolean(name))
    .sort();
}
