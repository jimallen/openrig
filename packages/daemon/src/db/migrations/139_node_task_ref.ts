import type { Migration } from "../migrate.js";

// workspaces-gy8r PR-B (Jim, 2026-11-30: "a seat cannot exist unless it is represented in a task"). nodes.task_ref: the task an added seat
// was admitted for (`rig add --task <ref>`), as its tracker states it (domain/seat-tasks/seat-tasks.ts TaskRef). Written once, when the
// add_member gate admits the seat; NULL for every seat a spec path created (rig up, expand, materialize), which the gate reports and does
// not admit, and for every seat that existed before this migration.
export const nodeTaskRefSchema: Migration = {
  name: "139_node_task_ref.sql",
  sql: `
    ALTER TABLE nodes ADD COLUMN task_ref TEXT;
  `,
};
