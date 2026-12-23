import { redactTranscriptContent } from "../transcript-redaction.js";
import { blockedHead, blockedHeadText, LACKS_SETTING, relaunchCommandOf } from "./blocked-head.js";
import { endpointLost, socketNeedsRelaunch } from "./endpoint-lost.js";
import { mayAccessSeatMessages } from "./redelivery-cancel.js";
import { messageId } from "./ports.js";
import { deriveMessageWaitReason, parseMessagePauseReason, type MessageWaitReason } from "./message-wait-reason.js";
import type { Clock, StoredTime } from "../time-values.js";

// workspaces-o9o.9 — what waits for a seat, row by row. Since d0303ca8 `rig send` tells a sender "N queued (seat busy)", and nothing
// listed those rows: `rig seat held-messages` lists only what the typing guard retains. An operator deciding whether to relaunch a seat
// could not see what was waiting for it. This is the one reading of a seat's open rows (the ones the pump still owes a delivery), in the
// order the pump takes them. It decides nothing and changes nothing.

/** One open row as the store holds it. `recordedAt` is the row's dispatch time, as the store stamped it. Both times are StoredTime, minted by
 *  the adapter's row mapping (workspaces-pocg.15); the listing serves their stored text. */
export interface QueuedRow {
  farBindingMode?: "far_unbound";
  id: string;
  sender: string;
  recordedAt: StoredTime;
  state: "accepted" | "attempting";
  attempts: number;
  lane: number;
  pauseReason: string | null;
  lastRefusal: string | null;
  nextAttemptAt: StoredTime | null;
  /** Set when the row was first sent to an earlier occupant of the seat: it goes to this one as a re-delivery. */
  previousOccupant: string | null;
  /** The id of the message this row re-delivers, from the persisted provenance column; null for any other row. */
  redeliveryOf: string | null;
  body: string;
}

/** The outbound port: the open rows of one seat, as the store keeps them. */
export interface QueuedMessageReader {
  /** The seat's open rows in the pump's order (lowest lane first, then oldest first), at most `limit`, and how many there are in all. */
  openRowsFor(seat: string, limit: number): { rows: QueuedRow[]; total: number };
  /** The body of one open message addressed to this exact seat, or null. */
  openBodyFor(seat: string, id: string): string | null;
  /** Whether this host knows a session by this exact name. A far seat may have none here and still have rows. */
  knownSeat(seat: string): boolean;
  /** The stored body of the message with this id, whatever its state, or null when no such row is kept. */
  bodyOf(id: string): string | null;
}

/** How long a preview may be, in characters, after redaction. */
export const QUEUED_PREVIEW_CHARS = 120;

/** A listed row: its times are the text the store holds, byte for byte, in their own positions (workspaces-pocg.15). */
export interface QueuedMessage extends Omit<QueuedRow, "body" | "recordedAt" | "nextAttemptAt"> {
  recordedAt: string;
  nextAttemptAt: string | null;
  /** Set on a relaunch's re-delivery row (workspaces-o9o.7), from the persisted provenance, never the id: the id of the message the previous occupant took. */
  redeliveryOf: string | null;
  /** The body, redacted by the transcript policy and then cut: redaction sees the whole body, so a cut can never split a secret past it.
   *  A re-delivery row previews the ORIGINAL message's body, since its own opens with o9o.7's re-delivery label; when the original row is no
   *  longer kept, it previews its own body. */
  preview: string;
  /** The row's whole body (as it will be delivered) in UTF-8 bytes, so a short preview of a long message reads as short. */
  bodyBytes: number;
  /** workspaces-7w59 (d): whether `lastRefusal` means the seat's endpoint is lost, so a reader need not know the rule. */
  endpointLost: boolean;
  /** workspaces-tvpn: domain value naming why this open row is waiting (direct pause or behind head). */
  waitReason?: MessageWaitReason;
  /** workspaces-e3915: milliseconds since `recordedAt` when the listing was read; omitted when `recordedAt` is unparseable. */
  ageMs?: number;
}

export interface QueuedListing {
  seat: string;
  knownSeat: boolean;
  total: number;
  /** workspaces-wdrmu: why the head waits and what ends it, when that is someone acting; or, with no such head, that the seat's Claude lacks the
   *  accept setting (workspaces-9oyay). Absent when nobody has to act. */
  blocked?: string;
  /** The command that launches the seat again, when only that brings its socket back. It starts a blank conversation. */
  relaunchCommand?: string;
  /** The policy each preview went through. */
  redaction: "transcript";
  items: QueuedMessage[];
}

export function previewOf(body: string): string {
  const flat = redactTranscriptContent(body).replace(/\s+/g, " ").trim();
  return flat.length <= QUEUED_PREVIEW_CHARS ? flat : `${flat.slice(0, QUEUED_PREVIEW_CHARS - 1)}…`;
}

/** The use case: list what waits for `seat`. `lacksSetting`: its running Claude is known to lack the accept setting. */
export function listQueued(reader: QueuedMessageReader, seat: string, limit: number, clock: Clock, lacksSetting: boolean = false): QueuedListing {
  const nowMs = Date.parse(clock.now());
  const { rows, total } = reader.openRowsFor(seat, limit);
  const headRow = rows[0];
  const head = headRow
    ? { id: messageId(headRow.id), pauseReason: parseMessagePauseReason(headRow.pauseReason) }
    : null;
  const blocked = (headRow === undefined ? null : blockedHead(headRow)) ?? (lacksSetting ? LACKS_SETTING : null);
  const relaunch = lacksSetting || headRow?.pauseReason === "long_no_socket" && socketNeedsRelaunch(headRow.lastRefusal);
  return {
    ...(blocked === null ? {} : { blocked: blockedHeadText(blocked) }),
    ...(relaunch ? { relaunchCommand: relaunchCommandOf(seat) } : {}),
    seat, knownSeat: reader.knownSeat(seat), total, redaction: "transcript",
    items: rows.map(({ body, ...row }) => {
      const shown = row.redeliveryOf === null ? body : reader.bodyOf(row.redeliveryOf) ?? body;
      const waitReason = deriveMessageWaitReason({
        id: messageId(row.id),
        isOpen: true,
        pauseReason: parseMessagePauseReason(row.pauseReason),
        head,
      });
      const recordedMs = row.recordedAt.at !== null ? Date.parse(row.recordedAt.at) : NaN;
      const ageMs = Number.isFinite(recordedMs) ? Math.max(0, nowMs - recordedMs) : undefined;
      return {
        ...row,
        recordedAt: row.recordedAt.text,
        nextAttemptAt: row.nextAttemptAt?.text ?? null,
        preview: previewOf(shown),
        bodyBytes: Buffer.byteLength(body, "utf8"),
        endpointLost: endpointLost(row.lastRefusal),
        ...(waitReason !== null ? { waitReason } : {}),
        ...(ageMs !== undefined ? { ageMs } : {}),
      };
    }),
  };
}

/** Read one open message after the cooperative reader policy; no lookup occurs for a forbidden reader. */
export function readQueuedBody(reader: QueuedMessageReader, input: { actor: string | undefined; seat: string; id: string; operator: string | null | undefined; sharesRig: () => boolean }):
  { kind: "body"; body: string } | { kind: "forbidden" } | { kind: "none" } {
  if (!mayAccessSeatMessages(input.actor, input.seat, input.operator, input.sharesRig, true)) return { kind: "forbidden" };
  const body = reader.openBodyFor(input.seat, input.id);
  return body === null ? { kind: "none" } : { kind: "body", body: redactTranscriptContent(body) };
}
