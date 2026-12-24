// Seat Messaging, stage S2: the daemon's read of a hook gate, the `SeatGate` port over the seen store. Read only, but for one clear (below).
//
// Two sources, in order (census, part 2): the seen record, and the marker in the file the prompt lands in. The second is what a hook
// that crashed left behind: the prompt ran with no record. The row's nonce comes in through `nonceOf`, because a marker with any other
// nonce is forged: it confirms nothing, and its own record does not stand in the way of the real one.
//
// A long message's record is not enough alone (OF-229). The relay writes it before it has exited, and an agent takes a hook's output only from a hook
// that exited: killed after its record, the relay leaves a record and the agent without the text. So a record that names its text (`bodySha256`) reads as
// seen only once the agent's own file holds that text. Until then the gate is unavailable (the file may lag the hook); past `bodyGraceMs` from the record
// it is a record of nothing, and is cleared, so the next attempt passes the relay again and carries the text. A second copy is the safe way round.

import fs from "node:fs";
import { storedInstantOrNull } from "../domain/sqlite-time.js";
import { instantOf, type Clock } from "../domain/time-values.js";
import type { CodexThreadLook } from "../domain/context-usage-sources.js";
import type { GateLookup, GateLookupMode, MessageId, SeatGate } from "../domain/seat-messaging/ports.js";
import { decideUnconfirmedBody } from "../domain/seat-messaging/unconfirmed-body-policy.js";
export { BODY_GRACE_MS, MAX_UNCONFIRMED_RESENDS } from "../domain/seat-messaging/unconfirmed-body-policy.js";
import { HOOK_GATE_VERSION } from "./hook-gate-version.js";
import type { HookSeenStore, SeenRecord } from "./hook-seen-store.js";
import type { PromptFileAnswer } from "./prompt-file-search.js";

export interface HookSeatGateDeps {
  store: HookSeenStore;
  /** The nonce the message's row holds; null when it has none yet, which can confirm nothing. */
  nonceOf: (id: MessageId) => string | null;
  /** The files this seat's prompts land in, when known. */
  transcriptsOf: (seat: string) => string[];
  /** Whether the file holds this, as it is when the promise settles: a long file is read in pieces, with others served in between (prompt-file-search.ts). */
  fileIncludes: (path: string, needle: string) => Promise<PromptFileAnswer>;
  /** Given, a record that names its text is believed only when this says one of the files holds it. Asked of all files at once, so that none changes while
   *  the next is read. The Claude gate gives none. */
  bodyOnFile?: (paths: readonly string[], bodySha256: string) => Promise<PromptFileAnswer>;
  /** The file of the conversation a restart left a record unsettled in. Only the Codex gate has such records. */
  fileOfConversation?: ((seat: string, conversation: string) => CodexThreadLook) | undefined;
  /** How long the agent's file may lag a record before the text is taken as lost. Default `BODY_GRACE_MS`. */
  bodyGraceMs?: number | undefined;
  clock: Clock;
  /** How many times a part's record may be cleared and the part sent again for want of its text on file, before the gate stops (default `MAX_UNCONFIRMED_RESENDS`). */
  maxResends?: number | undefined;
}

/** What was read is no longer so. Neither seen nor not seen: the next lookup decides. */
const CHANGED: GateLookup = { kind: "unavailable", cause: "transcript_changed" };

export function hookSeatGate(deps: HookSeatGateDeps): SeatGate {
  /** null: the record stands. Otherwise what the gate says instead. `stillSo`: what the lookup set out from is still so. */
  const bodyUnconfirmed = async (seat: string, id: MessageId, nonce: string, record: SeenRecord, stillSo: () => boolean): Promise<GateLookup | null> => {
    if (record.bodySha256 === undefined || record.durable || deps.bodyOnFile === undefined) return null;
    const paths = new Set(deps.transcriptsOf(seat));
    if (record.transcriptPath) paths.add(record.transcriptPath);
    if (paths.size === 0) return null;  // no file to look in: nothing can be told, and the record is all there is
    const held = await deps.bodyOnFile([...paths], record.bodySha256);
    // Others ran while the files were read. From here to the end nothing pauses, so what is found now holds for what is done.
    if (held === "changing" || !stillSo()) return CHANGED;
    if (held === true) return null;
    const unreadable = held === null;
    const marker = { id, nonce };
    const decision = decideUnconfirmedBody({
      evidence: unreadable ? "unreadable" : "missing",
      delivery: { kind: "active", ageMs: Date.parse(deps.clock.now()) - Date.parse(record.recordedAt), graceMs: deps.bodyGraceMs },
      resends: deps.store.resentOf(seat, marker), maxResends: deps.maxResends,
    });
    if (decision === "wait") return { kind: "unavailable", cause: unreadable ? "transcript_unreadable" : "body_unconfirmed" };
    // What is done next is done to the record as it is now, not to one that was settled or replaced meanwhile.
    const now = deps.store.read(seat, marker);
    if (now.kind === "seen" && now.record.durable) return null;
    if (now.kind !== "seen" || now.record.recordedAt !== record.recordedAt) return { kind: "unavailable", cause: "body_unconfirmed" };
    if (decision === "give_up") deps.store.giveUp(seat, marker);
    if (decision !== "resend") return null;
    deps.store.noteResent(seat, marker);
    deps.store.clear(seat, marker);
    return { kind: "not_seen" };
  };
  /** The same answer for a record a restart left unsettled in a conversation, once the file of that conversation is known. */
  const leftUnsettled = async (seat: string, id: MessageId, nonce: string, record: SeenRecord, conversation: string, stillSo: () => boolean): Promise<GateLookup | null> => {
    const look = deps.fileOfConversation?.(seat, conversation) ?? { kind: "held" };
    if (look.kind === "held") return { kind: "unavailable", cause: "conversation_file_unknown" };
    if (look.kind === "absent") return bodyUnconfirmed(seat, id, nonce, record, stillSo);
    if (record.bodySha256 !== undefined) return bodyUnconfirmed(seat, id, nonce, { ...record, transcriptPath: look.rolloutPath }, stillSo);
    const included = await deps.fileIncludes(look.rolloutPath, `[openrig-msg ${id}:${nonce}]`);
    const marker = { id, nonce };
    const now = deps.store.read(seat, marker);
    if (included === "changing" || !stillSo() || now.kind !== "seen" || now.record.recordedAt !== record.recordedAt) return CHANGED;
    if (included === null) return { kind: "unavailable", cause: "transcript_unreadable" };
    if (included) {
      deps.store.markReceived(seat, marker);
      return null;
    }
    // The agent that made the record is gone, so nothing of it is still on its way to the file.
    deps.store.clear(seat, marker);
    return { kind: "not_seen" };
  };
  return {
    family: "hook",
    version: HOOK_GATE_VERSION,
    lookup: async (seat: string, id: MessageId, row: MessageId = id, mode: GateLookupMode = "full"): Promise<GateLookup> => {
      if (deps.store.declaredVersion(seat) === null) return { kind: "unavailable", cause: "no_gate_declared" };
      const nonce = deps.nonceOf(row);
      if (nonce === null) return { kind: "not_seen" };
      const setOutFrom = (): string => JSON.stringify([deps.store.declaredVersion(seat) !== null, deps.nonceOf(row), deps.transcriptsOf(seat)]);
      const start = setOutFrom();
      const stillSo = (): boolean => setOutFrom() === start;
      const recorded = async (record: SeenRecord): Promise<GateLookup> =>
        await (record.unsettledIn === undefined || record.durable ? bodyUnconfirmed(seat, id, nonce, record, stillSo) : leftUnsettled(seat, id, nonce, record, record.unsettledIn, stillSo)) ?? { kind: "seen", record: { id, recordedAt: storedInstantOrNull(record.recordedAt), recordedAtText: record.recordedAt, nonce } };
      const read = deps.store.read(seat, { id, nonce });
      if (read.kind === "seen") return recorded(read.record);
      if (read.kind === "unavailable") return read;
      if (mode === "record_only") return { kind: "not_seen" };
      const needle = `[openrig-msg ${id}:${nonce}]`;
      for (const path of deps.transcriptsOf(seat)) {
        const included = await deps.fileIncludes(path, needle);
        // The seat may have moved to another conversation meanwhile, or the message to another nonce: the answer would be to a question nobody asks now.
        if (included === "changing" || !stillSo()) return CHANGED;
        if (included === null) return { kind: "unavailable", cause: "transcript_unreadable" };
        if (included) {
          const mtime = fs.statSync(path).mtime;
          return { kind: "seen", record: { id, recordedAt: instantOf(mtime), recordedAtText: instantOf(mtime), nonce } };
        }
      }
      // The hook may have recorded it while the file was read. An answer from before that would have the message sent again.
      const now = deps.store.read(seat, { id, nonce });
      return now.kind === "seen" ? recorded(now.record) : now;
    },
  };
}
