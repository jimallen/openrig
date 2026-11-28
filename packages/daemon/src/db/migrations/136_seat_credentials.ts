import type { Migration } from "../migrate.js";

// workspaces-8en0 (kzjz option 2): the per-seat launch credentials the daemon mints (domain/seat-identity/seat-credentials.ts). One row per
// credential: the seat (node) and the occupant generation it was minted for, the sha256 digest of its value (never the value), the kind of
// process start that minted it, and its revocation. `id` orders the records: within one generation the newest acts, so a respawn's
// credential supersedes the one it replaced. Rows go with their node (ON DELETE CASCADE): removing a seat revokes its credentials.
// 136, not 135: 135 is held by workspaces-qat8 (135_outbox_target_node), not yet merged.
export const seatCredentialsSchema: Migration = {
  name: "136_seat_credentials.sql",
  sql: `
    CREATE TABLE seat_credentials (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      node_id        TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
      generation     TEXT NOT NULL,
      digest         TEXT NOT NULL UNIQUE,
      launch_kind    TEXT NOT NULL,
      minted_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      revoked_at     TEXT,
      revoke_reason  TEXT
    );
    CREATE INDEX idx_seat_credentials_seat_generation ON seat_credentials(node_id, generation);
  `,
};
