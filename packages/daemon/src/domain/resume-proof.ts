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
  /** The runtime the store stamped on the recorded event: the posted runtime, else the seat's. */
  runtime: string | null | undefined;
  /** The native hook event name, as recorded. */
  rawEvent: string | null | undefined;
  /** The emitting occupant generation the hook carried; null when it carried none. */
  generation: string | null | undefined;
}

/**
 * workspaces-a01a: the one key to the `unproven` mark. Only this module mints one, for a prompt that proves the seat's
 * current occupant, and both stores lift the mark only for a minted proof: anything else (a session id, a look-alike
 * object) is refused at run time by provenSessionOf, and the ES private field makes the type nominal at compile time.
 * The class is not exported as a value, so a module that holds no proof cannot construct one. Code that already holds a
 * proof (a store or a port wrapper it is handed to) can make another through its constructor; that is outside the
 * threat this guards (ordinary code lifting the mark with a value it built itself), so it is stated, not hardened.
 */
class MintedResumeProof {
  readonly #sessionId: string;
  constructor(sessionId: string) { this.#sessionId = sessionId; }
  static sessionOf(value: unknown): string | null {
    return typeof value === "object" && value !== null && #sessionId in value ? value.#sessionId : null;
  }
}

/** Proof, minted only by confirmResumeProvenByPrompt, that a prompt proved this session's resume id. */
export type ResumeProof = MintedResumeProof;

/** The session a minted proof names; null for anything this module did not mint. Reading a proof cannot forge one. */
export function provenSessionOf(value: unknown): string | null {
  return MintedResumeProof.sessionOf(value);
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
 * Lift the `unproven` mark on the seat's latest session when the evidence proves it. Any other hook returns before
 * either port is read. Fails closed: a ledger that cannot be read proves nothing, and nothing is written.
 *
 * The session is read BEFORE the tenure, the order the route used. Should a handover land between the two reads, the
 * session read first belongs to the old occupant and the tenure read second to the new one, so the prompt is refused;
 * the other order could lift the new occupant's mark on the old occupant's prompt.
 */
export function confirmResumeProvenByPrompt(ports: ResumeProofPorts, evidence: PromptEvidence): void {
  if (!isGenerationStampedPrompt(evidence)) return;
  try {
    const session = ports.seatLookup.latestSessionOfSeat(evidence.nodeId);
    if (!session) return;
    if (!isResumeProof(evidence, ports.sessionRecords.currentTenureOf(evidence.nodeId)?.generationUuid)) return;
    ports.sessionRecords.confirmResumeProven(new MintedResumeProof(session.id));
  } catch {
    // An unreadable ledger proves nothing.
  }
}
