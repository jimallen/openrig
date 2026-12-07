import type { Migration } from "../migrate.js";

/**
 * A Pi seat's `pi.skills` (spec member `pi: { skills: ["!skills/**", "+skills/..."] }`, workspaces-sgwi),
 * stored as a JSON array of validated Pi native override entries; NULL = not declared.
 * Reconciled into `<stateRoot>/<seat>/agent/settings.json` at Pi seat provisioning and launch.
 */
export const nodePiSkillsSchema: Migration = {
  name: "147_node_pi_skills.sql",
  sql: `
    ALTER TABLE nodes ADD COLUMN pi_skills TEXT;
  `,
};
