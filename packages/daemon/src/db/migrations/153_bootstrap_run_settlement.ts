import type { Migration } from "../migrate.js";

/** workspaces-43k2.43: the event that settled a bootstrap run, recorded in the same commit as its outcome, so a run settles once. */
export const bootstrapRunSettlementSchema: Migration = {
  name: "153_bootstrap_run_settlement.sql",
  sql: `
    ALTER TABLE bootstrap_runs ADD COLUMN settled_event_seq INTEGER;
  `,
};
