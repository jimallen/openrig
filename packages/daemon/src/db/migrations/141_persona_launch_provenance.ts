import type { Migration } from "../migrate.js";

// Old bindings have no launch identity and therefore cannot claim provenance.
export const personaLaunchProvenanceSchema: Migration = {
  name: "141_persona_launch_provenance.sql",
  sql: `
    ALTER TABLE bindings ADD COLUMN launch_nonce TEXT;
    ALTER TABLE bindings ADD COLUMN covered_started_seq INTEGER;
    ALTER TABLE bindings ADD COLUMN persona_session_id TEXT;
    CREATE TABLE persona_launch_provenance (
      launch_nonce TEXT PRIMARY KEY,
      node_id TEXT NOT NULL,
      occupant_generation TEXT,
      role_realpath TEXT NOT NULL,
      release_id TEXT NOT NULL,
      relative_path TEXT NOT NULL,
      digest TEXT NOT NULL
    );
  `,
};

// Preserve the evidence while ensuring an old binary cannot leave it current.
export const PERSONA_LAUNCH_PROVENANCE_ROLLBACK_SQL = `
  UPDATE bindings SET launch_nonce = NULL, covered_started_seq = NULL, persona_session_id = NULL;
`;
