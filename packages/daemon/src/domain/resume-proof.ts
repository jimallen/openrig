// OF-162: when a submitted prompt proves that a Claude seat's resume id names a real conversation. A fresh launch whose first
// message was not seen submitted keeps its id marked `unproven` (Claude writes a transcript only after the first message).
// A UserPromptSubmit from the seat's CURRENT occupant lifts that mark. This module decides; SessionRecords writes.
// The decision lived in routes/activity.ts until workspaces-egy6.12; the route now passes the recorded hook event here.

import type { NodeId } from "./node-id.js";
import type { SeatLookup } from "./seat-lookup.js";
import type { SessionRecords } from "./session-records.js";

/** The recorded hook event, as the resume-proof rule reads it. */
export interface PromptEvidence {
  /** The seat the event was recorded against; absent when the store resolved none. */
  nodeId: NodeId | null | undefined;
  runtime: string | null | undefined;
  /** The native hook event name, as recorded. */
  rawEvent: string | null | undefined;
  /** The emitting occupant generation the hook carried; null when it carried none. */
  generation: string | null | undefined;
}

/** The ports the rule reads and writes through. */
export interface ResumeProofPorts {
  seatLookup: Pick<SeatLookup, "latestSessionOfSeat">;
  sessionRecords: Pick<SessionRecords, "currentTenureOf" | "confirmResumeProven">;
}

/** A Claude UserPromptSubmit recorded against a seat and carrying an occupant generation: the only hook that can prove. */
function isGenerationStampedPrompt(evidence: PromptEvidence): evidence is PromptEvidence & { nodeId: NodeId; generation: string } {
  return Boolean(evidence.nodeId)
    && evidence.runtime === "claude-code"
    && evidence.rawEvent === "UserPromptSubmit"
    && evidence.generation != null;
}

/**
 * The evidence proves the resume id only when it is a Claude UserPromptSubmit, recorded against a seat, carrying a
 * generation that is that seat's current occupant tenure. A prompt from a prior tenure, or one with no generation, proves
 * nothing about the current occupant's id.
 */
export function isResumeProof(evidence: PromptEvidence, currentGeneration: string | null | undefined): boolean {
  return isGenerationStampedPrompt(evidence) && evidence.generation === currentGeneration;
}

/**
 * Lift the `unproven` mark on the seat's latest session when the evidence proves it. Returns whether a mark was lifted.
 * Any other hook returns before the ledger is read. Fails closed: a ledger that cannot be read proves nothing, and
 * nothing is written.
 */
export function confirmResumeProvenByPrompt(ports: ResumeProofPorts, evidence: PromptEvidence): boolean {
  if (!isGenerationStampedPrompt(evidence)) return false;
  try {
    if (!isResumeProof(evidence, ports.sessionRecords.currentTenureOf(evidence.nodeId)?.generationUuid)) return false;
    const session = ports.seatLookup.latestSessionOfSeat(evidence.nodeId);
    return session ? ports.sessionRecords.confirmResumeProven(session.id) : false;
  } catch {
    return false;
  }
}
