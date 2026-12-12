import type { Migration } from "../migrate.js";

/** Retired targets retain the receipt family and return cohorts survive restarts. */
export const replacementReturnsSchema: Migration = {
  name: "152_replacement_returns.sql",
  sql: `
    ALTER TABLE outbox_entries ADD COLUMN message_gate_family TEXT;
    ALTER TABLE outbox_entries ADD COLUMN message_attempt_inflight INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE outbox_entries ADD COLUMN message_write_uncertain INTEGER NOT NULL DEFAULT 0;
    CREATE TABLE replacement_returns (
      cohort_key TEXT NOT NULL,
      sender TEXT NOT NULL,
      seal INTEGER NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('open', 'sealed')),
      qitem_id TEXT,
      PRIMARY KEY (cohort_key, sender, seal)
    );
    CREATE TABLE replacement_return_members (
      message_id TEXT PRIMARY KEY,
      cohort_key TEXT NOT NULL,
      sender TEXT NOT NULL,
      seal INTEGER NOT NULL,
      verdict TEXT NOT NULL CHECK (verdict IN ('absent', 'unknown')),
      FOREIGN KEY (cohort_key, sender, seal) REFERENCES replacement_returns(cohort_key, sender, seal)
    );
    CREATE UNIQUE INDEX replacement_returns_one_open ON replacement_returns(cohort_key, sender) WHERE state = 'open';
  `,
};
