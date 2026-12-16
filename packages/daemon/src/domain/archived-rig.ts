import type { Rig } from "./types.js";
import type { RigId } from "./rig-id.js";
import { setOff, shellWord } from "./active-occupant.js";
import { parseSessionName } from "./session-name.js";

/** The read the rule needs: a rig by id, with whether it is archived (RigRepository.findRigById). */
export interface ArchivedRigLookup {
  findRigById(id: RigId): { rig: Pick<Rig, "id" | "name">; archived: boolean } | null;
}

/** The reads a rig ref needs: an id as typed, then a name (RigRepository; the precedence of rig-ref.ts, OF-135). */
export interface ArchivedRigRefLookup {
  findRigByIdText(ref: string): { rig: Pick<Rig, "id" | "name">; archived: boolean } | null;
  findUnarchivedRigsByName(name: string): readonly unknown[];
  findRigsByName(name: string): readonly Pick<Rig, "id" | "name">[];
}

/** An archived rig's refusal, in the one text every door returns (workspaces-43k2.5, 43k2.19). */
export interface ArchivedRigRefusal {
  code: "rig_archived";
  message: string;
}

/** A rig ref's refusal: the refusal plus the archived rigs the ref names, so a door can add its own next step. */
export interface ArchivedRigRefRefusal extends ArchivedRigRefusal {
  rigIds: RigId[];
}

function refusalFor(rig: Pick<Rig, "id" | "name">): ArchivedRigRefusal {
  return {
    code: "rig_archived",
    message: `Rig ${rig.id} ("${rig.name}") is archived, and an archived rig runs nothing. Bring it back first with ${setOff(`rig unarchive ${shellWord(rig.id)}`)}.`,
  };
}

/**
 * Invariant: an archived rig runs nothing. No door brings it or one of its seats up (restore, `rig up`, a node or seat launch,
 * a seat's first start, a new seat or pod); `rig unarchive` brings it back first. Null means not archived, or no such rig (each
 * door reports that itself).
 */
export function archivedRigRefusal(rigs: ArchivedRigLookup, rigId: RigId): ArchivedRigRefusal | null {
  const found = rigs.findRigById(rigId);
  return found?.archived ? refusalFor(found.rig) : null;
}

/**
 * The same invariant for a rig as a person names it: an id, or a name that only archived rigs carry (a name a live rig carries
 * names that rig, so it is not refused). Null when the ref names a live rig or no rig at all.
 */
export function archivedRigRefRefusal(rigs: ArchivedRigRefLookup, ref: string): ArchivedRigRefRefusal | null {
  const byId = rigs.findRigByIdText(ref);
  if (byId) return byId.archived ? { ...refusalFor(byId.rig), rigIds: [byId.rig.id] } : null;
  if (rigs.findUnarchivedRigsByName(ref).length > 0) return null;
  const archived = rigs.findRigsByName(ref);
  if (archived.length === 0) return null;
  const rigIds = archived.map((rig) => rig.id);
  const sole = archived.length === 1 ? archived[0] : undefined;
  if (sole) return { ...refusalFor(sole), rigIds };
  return {
    code: "rig_archived",
    message: `Rigs named "${ref}" are all archived (${rigIds.join(", ")}), and an archived rig runs nothing. Bring back the one you want first with ${setOff("rig unarchive <rig-id>")}.`,
    rigIds,
  };
}

/**
 * The same invariant for a seat a verb would START (a fresh launch or its plan, a continued fresh startup, a restart in place, a
 * handover's successor): asked on the resolved seat's rig, so the inventory's archive filter is never the only guard; and, when the
 * seat did not resolve, on the rig part of a canonical `member@rig` ref, so a seat of an archived rig is refused as rig_archived
 * rather than reported missing. Null: start it (or report the resolution failure as the door already does).
 */
export function startableSeatRefusal(
  rigs: ArchivedRigLookup & ArchivedRigRefLookup,
  seatRef: string,
  resolvedRigId: RigId | null,
): ArchivedRigRefusal | null {
  if (resolvedRigId !== null) return archivedRigRefusal(rigs, resolvedRigId);
  const parsed = parseSessionName(seatRef.trim());
  if (parsed.kind !== "canonical") return null;
  const refused = archivedRigRefRefusal(rigs, parsed.rig);
  return refused ? { code: refused.code, message: refused.message } : null;
}
