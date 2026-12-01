import type { Migration } from "../migrate.js";

/** The first no-socket observation survives a daemon restart. Existing rows start a fresh wait when next observed. */
export const outboxNoSocketWaitSchema: Migration = {
  name: "140_outbox_no_socket_wait.sql",
  sql: `ALTER TABLE outbox_entries ADD COLUMN message_no_socket_since_ms INTEGER;`,
};
