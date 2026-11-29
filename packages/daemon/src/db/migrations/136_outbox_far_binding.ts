import type { Migration } from "../migrate.js";

/** Record an explicitly accepted mixed-version exception separately from a missing node. */
export const outboxFarBindingSchema: Migration = {
  name: "136_outbox_far_binding.sql",
  sql: `ALTER TABLE outbox_entries ADD COLUMN far_binding_mode TEXT;
    ALTER TABLE outbox_entries ADD COLUMN far_requested_seat TEXT;`,
};
