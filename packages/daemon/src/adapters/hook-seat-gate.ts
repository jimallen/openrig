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
import type { GateLookup, GateLookupMode, MessageId, SeatGate } from "../domain/seat-messaging/ports.js";
import { decideUnconfirmedBody } from "../domain/seat-messaging/unconfirmed-body-policy.js";
export { BODY_GRACE_MS, MAX_UNCONFIRMED_RESENDS } from "../domain/seat-messaging/unconfirmed-body-policy.js";
import { HOOK_GATE_VERSION } from "./hook-gate-version.js";
import type { HookSeenStore, SeenRecord } from "./hook-seen-store.js";

export interface HookSeatGateDeps {
  store: HookSeenStore;
  /** The nonce the message's row holds; null when it has none yet, which can confirm nothing. */
  nonceOf: (id: MessageId) => string | null;
  /** The files this seat's prompts land in, when known. */
  transcriptsOf: (seat: string) => string[];
  /** null: the file could not be read, which proves nothing either way. A promise: a long file is read in pieces, with others served in between. */
  fileIncludes: (path: string, needle: string) => Promise<boolean | null>;
  /** Given, a record that names its text is believed only when this says the file holds it. null: the file cannot be read. Claude's gate gives none. */
  bodyOnFile?: (path: string, bodySha256: string) => Promise<boolean | null>;
  /** How long the agent's file may lag a record before the text is taken as lost. Default `BODY_GRACE_MS`. */
  bodyGraceMs?: number | undefined;
  clock: Clock;
  /** How many times a part's record may be cleared and the part sent again for want of its text on file, before the gate stops (default `MAX_UNCONFIRMED_RESENDS`). */
  maxResends?: number | undefined;
}

export function hookSeatGate(deps: HookSeatGateDeps): SeatGate {
  /** null: the record stands. Otherwise what the gate says instead. */
  const bodyUnconfirmed = async (seat: string, id: MessageId, nonce: string, record: SeenRecord): Promise<GateLookup | null> => {
    if (record.bodySha256 === undefined || record.durable || deps.bodyOnFile === undefined) return null;
    const paths = new Set(deps.transcriptsOf(seat));
    if (record.transcriptPath) paths.add(record.transcriptPath);
    if (paths.size === 0) return null;  // no file to look in: nothing can be told, and the record is all there is
    let unreadable = false;
    for (const path of paths) {
      const held = await deps.bodyOnFile(path, record.bodySha256);
      if (held === true) return null;
      if (held === null) unreadable = true;
    }
    const marker = { id, nonce };
    const decision = decideUnconfirmedBody({
      evidence: unreadable ? "unreadable" : "missing",
      delivery: { kind: "active", ageMs: Date.parse(deps.clock.now()) - Date.parse(record.recordedAt), graceMs: deps.bodyGraceMs },
      resends: deps.store.resentOf(seat, marker), maxResends: deps.maxResends,
    });
    if (decision === "wait") return { kind: "unavailable", cause: unreadable ? "transcript_unreadable" : "body_unconfirmed" };
    // Others ran while the file was read: what is done next is done to the record as it is now, not to one that was settled or replaced meanwhile.
    const now = deps.store.read(seat, marker);
    if (now.kind === "seen" && now.record.durable) return null;
    if (now.kind !== "seen" || now.record.recordedAt !== record.recordedAt) return { kind: "unavailable", cause: "body_unconfirmed" };
    if (decision === "give_up") deps.store.giveUp(seat, marker);
    if (decision !== "resend") return null;
    deps.store.noteResent(seat, marker);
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
      const recorded = async (record: SeenRecord): Promise<GateLookup> =>
        await bodyUnconfirmed(seat, id, nonce, record) ?? { kind: "seen", record: { id, recordedAt: storedInstantOrNull(record.recordedAt), recordedAtText: record.recordedAt, nonce } };
      const read = deps.store.read(seat, { id, nonce });
      if (read.kind === "seen") return recorded(read.record);
      if (read.kind === "unavailable") return read;
      if (mode === "record_only") return { kind: "not_seen" };
      const needle = `[openrig-msg ${id}:${nonce}]`;
      for (const path of deps.transcriptsOf(seat)) {
        const included = await deps.fileIncludes(path, needle);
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
