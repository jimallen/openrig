import type { Migration } from "../migrate.js";

/** Bound queue reads by the stored creation date before comparing instants. */
export const queueItemsCreatedIndexSchema: Migration = {
  name: "138_queue_items_created_index.sql",
  sql: `CREATE INDEX IF NOT EXISTS idx_queue_items_ts_created ON queue_items(ts_created);`,
};
