// workspaces-o9o.9 — the plain-text form of `GET /api/seat/queued/:seat` for `rig seat queued`. The daemon owns the reading (which rows
// are open, their order, the redaction); this only lays it out.

export type QueuedWaitReasonView =
  | { readonly kind: "paused"; readonly reason: string }
  | { readonly kind: "behind_head"; readonly headId: string; readonly headPauseReason: string | null };

export interface QueuedItemView {
  id: string;
  sender: string;
  recordedAt: string;
  state: string;
  attempts: number;
  /** Present when a mixed-version receiver cannot verify the remote node. */
  farBindingMode?: "far_unbound";
  pauseReason?: string | null;
  waitReason?: QueuedWaitReasonView | null;
  lastRefusal?: string | null;
  /** workspaces-7w59 (d): the daemon's reading of `lastRefusal`; absent from an older daemon. */
  endpointLost?: boolean;
  previousOccupant?: string | null;
  redeliveryOf?: string | null;
  preview: string;
  bodyBytes?: number;
  ageMs?: number;
}

export interface QueuedListingView {
  seat: string;
  knownSeat: boolean;
  total: number;
  /** workspaces-wdrmu: the daemon's words for why the head waits and what ends it; absent when nobody has to act, and from an older daemon. */
  blocked?: string;
  relaunchCommand?: string;
  redaction?: string;
  items: QueuedItemView[];
}

function formatQueuedAge(item: QueuedItemView, nowMs: number): string | null {
  const ageMs = item.ageMs !== undefined && Number.isFinite(item.ageMs)
    ? Math.max(0, item.ageMs)
    : (() => {
        const ms = Date.parse(item.recordedAt);
        return Number.isFinite(ms) ? Math.max(0, nowMs - ms) : null;
      })();
  if (ageMs === null) return null;
  const minutes = Math.floor(ageMs / 60_000);
  if (minutes < 1) return "<1m";
  return minutes < 120 ? `${String(minutes)}m` : `${String(Math.floor(minutes / 60))}h${String(minutes % 60).padStart(2, "0")}m`;
}

function why(item: QueuedItemView, nowMs: number): string {
  const binding = item.farBindingMode === "far_unbound" ? ", far_unbound (remote node not verified)" : "";
  // workspaces-7w59: a long message with no socket also says why the socket would not take it.
  if (item.pauseReason === "long_no_socket" && item.lastRefusal) return `${binding}, paused: ${item.pauseReason} (socket: ${item.lastRefusal})${item.endpointLost ? ", endpoint lost" : ""}`;
  if (item.pauseReason === "native_queued") {
    const age = formatQueuedAge(item, nowMs);
    return `${binding}, paused: native_queued (held in seat's native queue${age ? `, ${age}` : ""})`;
  }
  if (item.pauseReason) return `${binding}, paused: ${item.pauseReason}`;
  if (item.waitReason?.kind === "behind_head") {
    const headWhy = item.waitReason.headPauseReason ? ` (${item.waitReason.headPauseReason})` : "";
    return `${binding}, waiting: behind ${item.waitReason.headId}${headWhy}`;
  }
  if (item.lastRefusal) return `${binding}, last refused: ${item.lastRefusal}`;
  return binding;
}

function label(item: QueuedItemView): string {
  if (item.redeliveryOf) return `  [re-delivery of ${item.redeliveryOf}]`;
  if (item.previousOccupant) return `  [first sent to a previous occupant]`;
  return "";
}

/** Why messages to the seat wait or would wait, and the command that ends it; empty when the daemon says nobody has to act. */
function blockedLines(view: QueuedListingView): string[] {
  const lines: string[] = [];
  if (view.blocked) lines.push(`  Blocked: ${view.blocked}.`);
  if (view.relaunchCommand) {
    lines.push(`  Relaunch it: ${view.relaunchCommand}`);
    lines.push("  That stops the conversation there and starts a blank one, which the waiting messages go to. See what it would do first: add --plan.");
  }
  return lines;
}

export function formatQueuedListing(view: QueuedListingView, nowMs: number = Date.now()): string[] {
  const items = Array.isArray(view.items) ? view.items : [];
  // An empty list from a name this host does not know is not "nothing queued": the name may be wrong, so it says so.
  const unknown = !view.knownSeat ? " (seat unknown on this host)" : "";
  if (items.length === 0) {
    return [!view.knownSeat
      ? `${view.seat}: seat unknown on this host; no messages are queued under that name. Check the name with rig ps --nodes.`
      : `${view.seat}: nothing queued.`, ...blockedLines(view)];
  }
  const lines = [`${view.seat}${unknown}: ${String(view.total)} queued, in delivery order (the first goes next)`];
  lines.push(...blockedLines(view));
  for (const item of items) {
    lines.push(`  ${item.id}  from ${item.sender}  ${item.recordedAt}  ${item.state}, ${String(item.attempts)} attempt(s)${why(item, nowMs)}${label(item)}`);
    lines.push(`    ${item.preview}`);
  }
  if (view.total > items.length) lines.push(`Showing ${String(items.length)} of ${String(view.total)}; pass --limit to see more.`);
  lines.push(`Previews are redacted (${view.redaction ?? "transcript"} policy). End one that will never arrive: rig seat cancel-message <seat> <id> --reason <text>`);
  return lines;
}
