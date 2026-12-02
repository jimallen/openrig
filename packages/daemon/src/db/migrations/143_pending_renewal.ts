import type { Migration } from "../migrate.js";

/** A claimed renewal is never re-adopted: after a crash its outcome is unknown until an operator inspects it. */
export const pendingRenewalSchema: Migration = {
  name: "143_pending_renewal.sql",
  sql: `
    CREATE TABLE pending_renewals (
      id TEXT PRIMARY KEY,
      seat TEXT NOT NULL,
      requested_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      source TEXT NOT NULL,
      reason TEXT NOT NULL,
      requested_by TEXT NOT NULL,
      state TEXT NOT NULL,
      detail TEXT
    );
    CREATE INDEX idx_pending_renewals_state ON pending_renewals(state);
  `,
};
