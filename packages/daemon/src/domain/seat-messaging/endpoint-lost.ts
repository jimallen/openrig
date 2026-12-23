// workspaces-7w59 (d) — a lost endpoint. A seat's socket is registered only at SessionStart, by the activity relay, from the env and launch
// arguments an OpenRig launch gives the Claude process (activity-relay.cjs). A Claude process started any other way cannot register, and
// eligibility refuses it anyway (it checks the launch arguments). So when the registered process dies, or the seat's pane now runs another
// one, the endpoint row keeps naming the old process, and every attempt reads one of three refusals. Nothing re-registers a process that
// never opted in, and a re-probe heals only a failed read of the binary, so the socket comes back only with a new OpenRig launch.
//
// A fourth refusal is not a lost endpoint (7w59 N1, verify-qa): seat_lacks_accept_setting means eligibility found the endpoint, the socket
// and the live process, but that process was launched without the accept setting. Nothing is gone, so it is named for what it is.
//
// This is the one rule that names those three. It decides nothing about delivery: eligibility still checks every condition on every attempt
// (a transient failure, such as a process list that came back empty, clears itself on the next one), and a long message meanwhile goes in
// parts (7w59 a). It is read from the refusal each attempt records on the message row (7w59 b), so the mark lasts as long as that row says
// so, across a daemon restart, with no column of its own.

/** The eligibility refusals that mean the registered Claude process is gone or is not the seat's own. */
export const ENDPOINT_LOST_REFUSALS: ReadonlySet<string> = new Set([
  "socket_missing",
  "claude_pid_dead",
  "claude_not_in_seat_pane",
]);

/** Whether a recorded socket refusal means the seat's endpoint is lost. */
export function endpointLost(refusal: string | null | undefined): boolean {
  return !!refusal && ENDPOINT_LOST_REFUSALS.has(refusal);
}

/** The refusal of a live endpoint whose Claude process was not launched with the accept setting. */
export const LACKS_ACCEPT_SETTING = "seat_lacks_accept_setting";

/** Whether the socket comes back only when OpenRig launches the seat again: the two cases the note below says so for. */
export function socketNeedsRelaunch(refusal: string | null | undefined): boolean {
  return endpointLost(refusal) || refusal === LACKS_ACCEPT_SETTING;
}

/** The refusal as health and a blocked-seat notice name it: ` (socket: <reason>)`, and for a lost endpoint, or a live one that
 *  lacks the accept setting, what that means and what brings the socket back. Empty when no refusal is recorded. */
export function socketRefusalNote(refusal: string | null | undefined): string {
  if (!refusal) return "";
  const lost = endpointLost(refusal)
    ? "; its endpoint is lost: the Claude process that registered the socket is gone or is not the seat's own, and the socket comes back when OpenRig launches the seat again"
    : "";
  const accept = refusal === LACKS_ACCEPT_SETTING
    ? "; its endpoint is live, but the Claude process running there was launched without the accept setting, so the socket refuses it until OpenRig launches the seat again"
    : "";
  return ` (socket: ${refusal})${lost}${accept}`;
}
