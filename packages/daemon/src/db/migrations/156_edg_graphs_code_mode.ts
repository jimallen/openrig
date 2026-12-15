import type { Migration } from "../migrate.js";

/**
 * workspaces-q0ygw.8 (Code Mode Phase 2, RFC §5): persist the factual `sessions.code_mode`
 * state on each `edg_graphs` row so `GET /api/graphs/summary` and `rig usage edg` report
 * factual `code_mode` vs `standard` vs `unrecorded` splits.
 *
 * 3-state encoding:
 *   - 1    = session was launched in Code Mode (`sessions.code_mode = 1`)
 *   - 0    = session was launched in standard mode (matching `sessions` row with `code_mode IS NULL`)
 *   - NULL = unrecorded (no matching `sessions` row, daemon-executed workflow step, or pre-156 history)
 */
export const edgGraphsCodeModeSchema: Migration = {
  name: "156_edg_graphs_code_mode.sql",
  sql: `
    ALTER TABLE edg_graphs ADD COLUMN code_mode INTEGER;
    CREATE INDEX IF NOT EXISTS idx_edg_graphs_code_mode ON edg_graphs(code_mode, created_at);
  `,
};
