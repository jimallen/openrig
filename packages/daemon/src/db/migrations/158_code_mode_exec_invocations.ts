import type { Migration } from "../migrate.js";

/**
 * workspaces-vf4pb.2: persist real `openrig_code_exec` invocation facts (calls, errors, bridge calls)
 * separately from `sessions.code_mode`, so `GET /api/graphs/summary`, `rig usage edg`, and `rig health`
 * distinguish real Code Mode tool execution from the session launch flag.
 */
export const codeModeExecInvocationsSchema: Migration = {
  name: "158_code_mode_exec_invocations.sql",
  sql: `
    CREATE TABLE IF NOT EXISTS code_mode_exec_invocations (
      invocation_id TEXT PRIMARY KEY,
      rig_id TEXT,
      owner_session TEXT,
      runtime TEXT,
      tool_name TEXT NOT NULL,
      ok INTEGER NOT NULL,
      error_code TEXT,
      bridge_calls INTEGER NOT NULL DEFAULT 0,
      duration_ms INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_code_mode_exec_invocations_created_at
      ON code_mode_exec_invocations(created_at);
    CREATE INDEX IF NOT EXISTS idx_code_mode_exec_invocations_rig_seat_created
      ON code_mode_exec_invocations(rig_id, owner_session, created_at);
  `,
};
