import type { Rig } from "./types.js";
import type { RigId } from "./rig-id.js";

/** The read the rule needs: a rig by id, with whether it is archived (RigRepository.findRigById). */
export interface ArchivedRigLookup {
  findRigById(id: RigId): { rig: Pick<Rig, "name">; archived: boolean } | null;
}

/** An archived rig's refusal, in the words every door returns (workspaces-43k2.5, 43k2.19). */
export interface ArchivedRigRefusal {
  code: "rig_archived";
  message: string;
}

/**
 * Invariant: an archived rig runs nothing. No door brings it or one of its seats up (restore, a node launch, a seat's first start,
 * a new seat or pod); `rig unarchive` brings it back first. Null means not archived, or no such rig (each door reports that itself).
 */
export function archivedRigRefusal(rigs: ArchivedRigLookup, rigId: RigId): ArchivedRigRefusal | null {
  const found = rigs.findRigById(rigId);
  if (!found?.archived) return null;
  return { code: "rig_archived", message: `Rig ${rigId} ("${found.rig.name}") is archived, and an archived rig runs nothing. Unarchive it first.` };
}
