// Seat Messaging, stage S2: the Codex seat's gate. The store and its reconcile are the hook gate's (hook-seen-store.ts, hook-seat-gate.ts),
// which know no runtime; the relay's UserPromptSubmit records and blocks. What is Codex's is which rollout records hold a prompt.
//
// Measured on a real 0.166.0 rollout (s0-live, 2026-11-01), counting each marker per record kind: a delivered message is one
// `response_item` / `message` / `user` record. A prompt the hook blocked is none (X2, sent twice with one block, has one), and a prompt a
// crashed hook let through is one (X5). `compacted` records repeat old prompts, once per compaction, and `item_completed` echoes them,
// so a substring search of the file would not do: neither is read here.

import { createHash } from "node:crypto";
import type { MessageId, SeatGate } from "../domain/seat-messaging/ports.js";
import type { CodexThreadLook } from "../domain/context-usage-sources.js";
import type { Clock } from "../domain/time-values.js";
import { hookSeatGate } from "./hook-seat-gate.js";
import { holdsPrompt, reconcileSeen, type HookSeenStore, type SeenReconcile, type SeenRetentionPolicy } from "./hook-seen-store.js";
import { searchPromptFile, searchPromptFilesInPieces, type PromptFileFormat } from "./prompt-file-search.js";
import { promptMarkers, seatMarkerKey, type SeatMarker } from "./seat-gate-marker.js";

/** The texts of a rollout line that is a message of this role. A torn line does not parse, and holds none. */
function messageTexts(line: string, role: "user" | "developer"): string[] {
  let entry: { type?: unknown; payload?: { type?: unknown; role?: unknown; content?: unknown } };
  try { entry = JSON.parse(line) as typeof entry; } catch { return []; }
  const { type, payload } = entry;
  if (type !== "response_item" || payload?.type !== "message" || payload.role !== role || !Array.isArray(payload.content)) return [];
  return (payload.content as ({ type?: unknown; text?: unknown } | null)[]).flatMap((part) => (part?.type === "input_text" && typeof part.text === "string" ? [part.text] : []));
}

const CODEX_PROMPTS: PromptFileFormat<Map<string, SeatMarker>> = {
  encoding: "utf8",
  needle: "[openrig-msg ",
  takesUnfinishedLine: true,
  nothing: () => new Map<string, SeatMarker>(),
  collect: (line, found) => { for (const text of messageTexts(line, "user")) for (const marker of promptMarkers(text)) found.set(seatMarkerKey(marker), marker); },
};

const CODEX_BODIES: PromptFileFormat<Set<string>> = {
  encoding: "utf8",
  needle: '"developer"',
  takesUnfinishedLine: true,
  nothing: () => new Set<string>(),
  collect: (line, found) => { for (const text of messageTexts(line, "developer")) found.add(createHash("sha256").update(text, "utf8").digest("hex")); },
};

/** The markers of the user prompts in a rollout: empty when the file does not exist (Codex writes it with the first prompt), null when it
 *  cannot be read, which proves nothing either way. A torn last line does not parse, so it is a prompt not yet durable. */
export function codexRolloutMarkers(rolloutPath: string): Map<string, SeatMarker> | null {
  return searchPromptFile(rolloutPath, CODEX_PROMPTS);
}

/** The sha256 (hex) of every text Codex was given as the context of a hook, in a rollout: a developer `message`, its `input_text` exactly (measured on a real
 *  0.166.0 rollout, OF-229: a hook that exited cleanly lands as one such record, and a hook that was killed or failed lands as none, whatever it had written
 *  to stdout). Empty when the file does not exist, null when it cannot be read. */
export function codexRolloutBodies(rolloutPath: string): Set<string> | null {
  return searchPromptFile(rolloutPath, CODEX_BODIES);
}

export interface CodexSeatGateDeps {
  store: HookSeenStore;
  nonceOf: (id: MessageId) => string | null;
  /** The rollout of the seat's current thread, when known. */
  rolloutPathOf: (seat: string) => string | null;
  /** The rollout of one thread of this seat, for a record a restart left unsettled in it. */
  rolloutOfThread?: ((seat: string, threadId: string) => CodexThreadLook) | undefined;
  /** How long the rollout may lag a long message's record before its text is taken as lost (see hook-seat-gate.ts). */
  bodyGraceMs?: number | undefined;
  clock: Clock;
  /** How many resends the gate allows a part whose text never shows on file (see hook-seat-gate.ts). */
  maxResends?: number;
}

export function codexSeatGate(deps: CodexSeatGateDeps): SeatGate {
  return hookSeatGate({
    store: deps.store, nonceOf: deps.nonceOf,
    fileIncludes: async (path, needle) => {
      const found = await searchPromptFilesInPieces([path], CODEX_PROMPTS);
      return found === "changing" ? found : holdsPrompt(found[0] ?? null, needle);
    },
    bodyOnFile: async (paths, sha) => {
      const found = await searchPromptFilesInPieces(paths, CODEX_BODIES);
      if (found === "changing") return found;
      return found.some((bodies) => bodies?.has(sha)) || (found.includes(null) ? null : false);
    },
    fileOfConversation: deps.rolloutOfThread, bodyGraceMs: deps.bodyGraceMs, clock: deps.clock, maxResends: deps.maxResends,
    transcriptsOf: (seat) => { const path = deps.rolloutPathOf(seat); return path === null ? [] : [path]; },
  });
}

/** Run on a seat restart, with the old process gone and before the new one starts. A Codex hook names no agent pid. `thread`: the one that is resumed, with what
 *  the look for its rollout told; null on a fresh launch. */
export function reconcileCodexSeatGate(
  store: HookSeenStore,
  seat: string,
  thread: { readonly id: string; readonly look: CodexThreadLook } | null,
  retention?: SeenRetentionPolicy,
): SeenReconcile {
  return reconcileSeen({
    store,
    seat,
    transcripts: [thread?.look.kind === "found" ? thread.look.rolloutPath : null],
    conversation: thread === null ? undefined : { id: thread.id, fileKnown: thread.look.kind !== "held" },
    processAlive: () => false,
    markers: codexRolloutMarkers,
    bodies: codexRolloutBodies,
    agentGone: true,
    ...(retention ? { retention } : {}),
  });
}
