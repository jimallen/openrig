import type { Migration } from "../migrate.js";

/** The first no-socket observation survives a daemon restart. Existing rows start a fresh wait when next observed. */
export const outboxNoSocketWaitSchema: Migration = {
  name: "140_outbox_no_socket_wait.sql",
  sql: `
    ALTER TABLE outbox_entries ADD COLUMN message_no_socket_since_ms INTEGER;
    -- Rollback clears message_state but leaves additive columns in place. Every subsequent
    -- NULL-to-message transition starts a new wait, regardless of which writer adopts the row.
    CREATE TRIGGER outbox_no_socket_insert_message
    AFTER INSERT ON outbox_entries
    WHEN NEW.message_state IS NOT NULL AND NEW.message_no_socket_since_ms IS NOT NULL
    BEGIN
      UPDATE outbox_entries SET message_no_socket_since_ms = NULL WHERE outbox_id = NEW.outbox_id;
    END;
    CREATE TRIGGER outbox_no_socket_new_message
    AFTER UPDATE OF message_state ON outbox_entries
    WHEN OLD.message_state IS NULL AND NEW.message_state IS NOT NULL AND NEW.message_no_socket_since_ms IS NOT NULL
    BEGIN
      UPDATE outbox_entries SET message_no_socket_since_ms = NULL WHERE outbox_id = NEW.outbox_id;
    END;
  `,
};
