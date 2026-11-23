// pda runtime (pda-runtime-design-9l, "Usage (J-3)"): the ledger of the usage facts a pda runner reports
// (migration 116). One row per (conversation_id, entry_id): an entry the runner posts again (a gap fill, the
// unacknowledged facts it re-sends on the next run_end, a restart) is never stored or counted twice. The only
// change ever made to a stored row is an `unknown` origin settling to `own` or `other`, and only by the seat
// that stored it. The facts arrive already checked by parsePdaUsageFact (cost and basis agree, J-5); this store
// writes them as given and derives nothing.
import type { PdaUsageFact } from "./runner-vocabulary.js";
import type { NodeId } from "./node-id.js";

export interface PdaUsageEntry {
  seatSession: string;
  conversationId: string;
  agent: string;
  entryTimestamp: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costTotal: number | null;
  costBasis: string;
  stopReason: string | null;
  origin: "own" | "other" | "unknown";
}

/** workspaces-pocg.9 U6b: what the daemon asks of the pda usage ledger, in the domain's words (the SQLite side is adapters/sqlite-pda-usage.ts). */
export interface PdaUsage {
  /** Whether this database holds pda usage entries (an older one does not): the post and the read are refused with 503 when not. */
  holdsEntries(): boolean;
  /** Store each fact once. Returns how many were new (or had an unknown origin settled) and how many were already stored. A fact whose
   *  (conversation, entry) another seat stored first is a duplicate, never moved. */
  record(
    input: { seatSession: string; nodeId: NodeId | null; generation: string | null; agent: string; facts: PdaUsageFact[] },
    recordedAt: string,
  ): { stored: number; duplicates: number };
  /** Each pda seat's latest conversation (the one whose facts first arrived most recently), one seat when named; empty when not held. */
  latestConversations(seatSession?: string): Array<{ seatSession: string; conversationId: string }>;
  /** The seat's entries of that conversation, by entry time then arrival. */
  conversationEntries(seatSession: string, conversationId: string): PdaUsageEntry[];
}
