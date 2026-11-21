// workspaces-k3qe: two facts about a seat that the table (hydrate.ts) and the graph (topology/glyphs.ts) both read, in one place
// so the two cannot disagree. The daemon serves a running seat whose pane does not match its identity (or whose pane is gone)
// startupStatus attention_required: the identity down-rank of node-inventory.ts. Its storedStartupStatus beside it is the
// startup status as recorded, so a launch that did not complete is the STORED attention_required, never the down-ranked one.

/** The startup fields as the node route and the graph route serve them. */
export interface ServedStartup {
  startupStatus?: string | null;
  /** Absent on a daemon that predates it: then startupStatus is all there is. */
  storedStartupStatus?: string | null;
}

/** A launch that did not complete (workspaces-f4v): "✕ blocked", with the daemon's reason and fix. */
export function launchDidNotComplete(seat: ServedStartup): boolean {
  const recorded = seat.storedStartupStatus !== undefined ? seat.storedStartupStatus : seat.startupStatus;
  return recorded === "attention_required";
}

/** The daemon cannot confirm what runs in the seat's pane: a mismatch, or a pane that is gone while its session is not
 * confirmed missing (that one is detached). A person should look: "◐ needs you". */
export function identityDownranked(verdict: { verdict?: string; reason?: string | null } | null | undefined): boolean {
  return verdict?.verdict === "mismatch" || (verdict?.verdict === "pane_missing" && verdict.reason !== "session_missing");
}
