// workspaces-rang: the lines `rig seat unplaced` prints, from GET /api/seat/placement. Pure, so the wording is tested without a daemon.

export interface SeatPlacementView {
  seats: {
    rigName: string;
    logicalId: string;
    sessionName: string;
    state: "placed" | "unplaced" | "unknown";
    space?: string;
    tab?: string;
    shownIn?: { space: string; tab: string } | null;
    reason?: string;
  }[];
}

/** What the listing says, and the exit status: 0 when every seat is placed, 1 when one is unplaced, 2 when none is unplaced but one is unknown (the
 *  check could not be completed; never reported as a pass). */
export function formatSeatPlacement(view: SeatPlacementView, all: boolean): { lines: string[]; exitCode: 0 | 1 | 2 } {
  const unplaced = view.seats.filter((s) => s.state === "unplaced");
  const unknown = view.seats.filter((s) => s.state === "unknown");
  const lines: string[] = [];
  for (const s of view.seats) {
    if (s.state === "placed" && !all) continue;
    const detail = s.state === "placed" ? `${s.space ?? "unknown"} / ${s.tab ?? "unknown"}`
      : s.state === "unknown" ? (s.reason ?? "")
      : s.shownIn ? `this host's app shows it outside its rig's space, in ${s.shownIn.space} / ${s.shownIn.tab}`
      : "this host's app does not show it";
    lines.push(`${s.sessionName}  ${s.state.toUpperCase()}  ${detail}`);
  }
  lines.push(`${String(view.seats.length)} seat(s): ${String(view.seats.length - unplaced.length - unknown.length)} placed, ${String(unplaced.length)} unplaced, ${String(unknown.length)} unknown`);
  return { lines, exitCode: unplaced.length > 0 ? 1 : unknown.length > 0 ? 2 : 0 };
}
