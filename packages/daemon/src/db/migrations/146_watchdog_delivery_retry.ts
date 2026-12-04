import type { Migration } from "../migrate.js";

/** Durable retry state for a definitely unsent periodic reminder occurrence. */
export const watchdogDeliveryRetrySchema: Migration = {
  name: "146_watchdog_delivery_retry.sql",
  sql: `
    ALTER TABLE watchdog_jobs ADD COLUMN delivery_retry_due_at TEXT;
    ALTER TABLE watchdog_jobs ADD COLUMN delivery_retry_count INTEGER;
    ALTER TABLE watchdog_jobs ADD COLUMN delivery_retry_anchor TEXT;
  `,
};
