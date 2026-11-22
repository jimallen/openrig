import type { Migration } from "../migrate.js";

// workspaces-ulss: a relaunch's re-delivery says so in a column only the daemon writes. `message_redelivery_of` is the id of the message
// the stopped occupant took, set by MessageStore.handOverFromRetiringOccupant on the carry row it creates and by nothing else; every other
// row reads NULL. Who may end a message by hand turns on it (a seat of the destination's rig may end a re-delivery, never an original), so
// it is never inferred from the id, which a caller can shape like a carry id (verify-sec, 2026-11-22). Rows from before this migration read
// NULL: they are treated as originals, so nothing gains a wider cancel.
export const outboxRedeliveryOfSchema: Migration = {
  name: "134_outbox_redelivery_of.sql",
  sql: `
    ALTER TABLE outbox_entries ADD COLUMN message_redelivery_of TEXT;
  `,
};
