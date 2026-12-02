import type { Migration } from "../migrate.js";

/**
 * workspaces-eb1z.1: a sender's replace key, and the message that superseded a row (Supersession, domain/seat-messaging/supersession.ts).
 * Both are nullable with no CHECK, and the index covers only rows that carry a key.
 *
 * Rollback: no step. An old build ignores both columns. A superseded row is already closed in the columns it reads (`undeliverable`,
 * delivery_state `failed`, ack_evidence `superseded`), the same as a cancel, and an open row with a key is an ordinary open row to it. At the
 * second forward an open row keeps its key and can still be superseded, which is the rule. Nothing joins SEAT_MESSAGE_STATE_ROLLBACK_SQL.
 */
export const outboxReplaceKeySchema: Migration = {
  name: "142_outbox_replace_key.sql",
  sql: `ALTER TABLE outbox_entries ADD COLUMN replace_key TEXT;
    ALTER TABLE outbox_entries ADD COLUMN superseded_by TEXT;
    CREATE INDEX idx_outbox_replace_key ON outbox_entries(sender_session, destination_session, replace_key)
      WHERE replace_key IS NOT NULL;`,
};
