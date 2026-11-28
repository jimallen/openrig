import type { Migration } from "../migrate.js";

/** Preserve the admission target after a node is deleted; NULL with recorded=1 means no local node was resolved. */
export const outboxTargetNodeSchema: Migration = {
  name: "135_outbox_target_node.sql",
  sql: `
    ALTER TABLE outbox_entries ADD COLUMN target_node_id TEXT;
    ALTER TABLE outbox_entries ADD COLUMN target_node_recorded INTEGER NOT NULL DEFAULT 0;
  `,
};
