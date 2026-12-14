// workspaces-gy8r: the lines `rig seat unrepresented` prints, from GET /api/seat/representation. Pure, so the wording is tested without a daemon.

export interface SeatRepresentationView {
  seats: {
    rigName: string;
    logicalId: string;
    sessionName: string;
    state: "represented" | "unrepresented" | "unknown";
    tasks?: { source: string; ref: string }[];
    reasons?: string[];
  }[];
}

/** What the listing says, and the exit status: 0 when every seat is represented, 1 when one is unrepresented, 2 when none is unrepresented but one
 *  is unknown (the check could not be completed; never reported as a pass). */
export function formatSeatRepresentation(view: SeatRepresentationView, all: boolean): { lines: string[]; exitCode: 0 | 1 | 2 } {
  const unrepresented = view.seats.filter((s) => s.state === "unrepresented");
  const unknown = view.seats.filter((s) => s.state === "unknown");
  const lines: string[] = [];
  for (const s of view.seats) {
    if (s.state === "represented" && !all) continue;
    const detail = s.state === "represented" ? (s.tasks ?? []).map((t) => `${t.source}:${t.ref}`).join(", ")
      : s.state === "unknown" ? (s.reasons ?? []).join("; ")
      : "no open task names this seat";
    lines.push(`${s.sessionName}  ${s.state.toUpperCase()}  ${detail}`);
  }
  lines.push(`${String(view.seats.length)} seat(s): ${String(view.seats.length - unrepresented.length - unknown.length)} represented, ${String(unrepresented.length)} unrepresented, ${String(unknown.length)} unknown`);
  return { lines, exitCode: unrepresented.length > 0 ? 1 : unknown.length > 0 ? 2 : 0 };
}
