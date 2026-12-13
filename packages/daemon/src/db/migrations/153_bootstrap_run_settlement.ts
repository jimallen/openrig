import type { Migration } from "../migrate.js";

/** workspaces-43k2.43: the event that settled a bootstrap run, recorded in the same commit as its outcome, so a run settles once.
 *
 * Every run recorded before this migration is closed to settlement (verify-sec F1): migrations run at daemon start, before any route,
 * so the process that could have settled such a run is gone, and an unmarked old row would let a late settle overwrite a completed
 * run and publish a second terminal event. They are marked with 0, which names no event (events.seq starts at 1). Runs recorded after
 * this migration start unmarked (NULL) and settle once through SqliteBootstrapRecords.settleRun.
 */
export const bootstrapRunSettlementSchema: Migration = {
  name: "153_bootstrap_run_settlement.sql",
  sql: `
    ALTER TABLE bootstrap_runs ADD COLUMN settled_event_seq INTEGER;
    UPDATE bootstrap_runs SET settled_event_seq = 0;
  `,
};
