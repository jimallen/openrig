// workspaces-h5yos.2: the summary and evidence_ref of the daemon's seat-messaging notices to a sender: a message returned because it can never
// arrive, messages returned after a target replacement, and a blocked-seat notice. Every destination gets them, so the human-route enforcer
// admits a notice to any human-class sender (human@kernel/host, *@external) and an agent sees the same line in its queue.
// - A summary is one line built from daemon facts. A name the sender chose (the seat it addressed) is shown on one line, so nothing it typed
//   can add a line; a message body and a message id never enter a summary.
// - evidence_ref names the stored message rows exactly as stored, so it resolves to them (`rig seat queued <seat>` shows the open ones).
// No I/O here.

const MAX_SHOWN_NAME = 120;
/** How many message ids an evidence reference lists before it says how many more the item's body holds. */
export const MAX_LISTED_RETURNED_IDS = 20;

export interface SenderNoticeFields {
  readonly summary: string;
  readonly evidenceRef: string;
}

/** Whitespace (which includes the line and paragraph separators) or a C0 or C1 control character: anything that can end or bend a displayed line. */
function breaksLine(char: string): boolean {
  const code = char.codePointAt(0) ?? 0;
  return /\s/.test(char) || code <= 0x1f || (code >= 0x7f && code <= 0x9f);
}

/** A value shown on one line: every run of whitespace or control characters becomes one space, and a long value is cut. */
export function oneLine(value: string, max: number = MAX_SHOWN_NAME): string {
  let collapsed = "";
  let gap = false;
  for (const char of value) {
    if (breaksLine(char)) { gap = collapsed.length > 0; continue; }
    if (gap) collapsed += " ";
    collapsed += char;
    gap = false;
  }
  return collapsed.length <= max ? collapsed : `${collapsed.slice(0, Math.max(1, max - 1)).trimEnd()}…`;
}

/** A message that can never arrive, returned to its sender. */
export function returnedMessageFields(message: { readonly id: string; readonly seat: string }): SenderNoticeFields {
  return {
    summary: `Returned undelivered: your message to ${oneLine(message.seat)} cannot be delivered (its text is in this item)`,
    evidenceRef: `seat-messaging message ${message.id}`,
  };
}

/** Messages returned to their sender after the seat they addressed was replaced. */
export function replacementReturnFields(item: { readonly seat: string; readonly messageIds: readonly string[] }): SenderNoticeFields {
  const shown = item.messageIds.slice(0, MAX_LISTED_RETURNED_IDS);
  const more = item.messageIds.length - shown.length;
  return {
    summary: `Returned after target replacement: ${String(item.messageIds.length)} message(s) to ${oneLine(item.seat)} (their text is in this item)`,
    evidenceRef: `seat-messaging messages ${shown.join(", ")}${more > 0 ? ` (+${String(more)} more, listed in the body)` : ""}`,
  };
}

/** A sender's messages wait behind a paused head message. */
export function blockedSeatFields(note: { readonly seat: string; readonly open: number; readonly why: string; readonly headId: string }): SenderNoticeFields {
  return {
    summary: `${oneLine(note.seat)}: ${String(note.open)} message(s) blocked (${oneLine(note.why)})`,
    evidenceRef: `seat-messaging head ${note.headId} on ${note.seat}`,
  };
}
