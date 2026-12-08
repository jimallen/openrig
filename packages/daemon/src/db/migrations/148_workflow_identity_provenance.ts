import type { Migration } from "../migrate.js";

/**
 * workspaces-81xl — workflow identity provenance (build-arch ruling Y2).
 *
 * Adds nullable `created_by_provenance` to `workflow_instances` and nullable `identity_provenance`
 * to `workflow_step_trails` with NO backfill. NULL means "no identity was established for this
 * write" (pre-148 legacy rows and daemon-initiated effects) — never read as proven or claimed.
 */
export const workflowIdentityProvenanceSchema: Migration = {
  name: "148_workflow_identity_provenance.sql",
  sql: `
    ALTER TABLE workflow_instances ADD COLUMN created_by_provenance TEXT;
    ALTER TABLE workflow_step_trails ADD COLUMN identity_provenance TEXT;
  `,
};
