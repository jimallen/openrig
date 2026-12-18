import type { Migration } from "../migrate.js";

/**
 * workspaces-q082e: persist why an `edg_graphs` row fell back (GraphStatus "aborted_fallback"), so `GET /api/graphs/summary` and
 * `rig usage edg` count a guard miss as a guard miss instead of counting every fallback as one.
 *
 * Values are the FallbackCause names (domain/edg/edg-fallback-cause.ts). NULL = no cause recorded: every row that is not a fallback,
 * and every fallback recorded before this migration, which readers show as "unknown" (never as a guard miss).
 */
export const edgGraphsFallbackCauseSchema: Migration = {
  name: "157_edg_graphs_fallback_cause.sql",
  sql: `
    ALTER TABLE edg_graphs ADD COLUMN fallback_cause TEXT;
  `,
};
