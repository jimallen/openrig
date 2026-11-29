import type { NodeId } from "../node-id.js";

/** A fresh credential for a respawn, with rollback if the predecessor remains running. */
export interface RespawnCredentialIssuer {
  issue(seat: NodeId): { ok: true; value: string | null; giveBack(): void } | { ok: false; code: "seat_credential_revoke_failed"; message: string };
}
