import type { Migration } from "../migrate.js";

/**
 * #64 (HarnessTax 3E.2) — rigs.codex_managed_block_destination and
 * rigs.pi_managed_block_destination columns.
 *
 * Holds the rig-level `managed_blocks.codex` and `managed_blocks.pi` selections
 * (`AGENTS.md` or `seat_home`), written by RigRepository.setRigManagedBlockDestination
 * at instantiate time. NULL = the legacy `AGENTS.md` default.
 */
export const rigManagedBlockDestinationsSchema: Migration = {
  name: "144_rig_managed_block_destinations.sql",
  sql: `
    ALTER TABLE rigs ADD COLUMN codex_managed_block_destination TEXT;
    ALTER TABLE rigs ADD COLUMN pi_managed_block_destination TEXT;
  `,
};
