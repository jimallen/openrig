// workspaces-oqvx: the self-report rung for a Codex seat held as an hc terminal. Codex (0.163 and later; hc requires 0.166.0,
// CODEX_MINIMUM_VERSION) writes its own program status to its terminal (OSC 7501), and herdr-core keeps it on the terminal:
// `status.state`, `status.kind` and `status_ms`, the time the status began. HcCoreWatch reduces the core's push stream into a
// view of every terminal; this adapter reads that view (no RPC, no await) and translates one terminal into domain evidence.
//
// Measured on a real codex-cli 0.166.0 in a private hc core (hc 0.1.18, 2026-11-21, bead workspaces-oqvx):
//   - `working` at every read through a 20 s silent tool call, status_ms unmoving;
//   - an approval prompt reads `blocked` with kind `permission`, held until answered, then `working` again (it clears itself);
//   - a turn that ends reads `done`, and stays `done` until the next prompt; an empty composer at start reads `idle`;
//   - kill -9 of the Codex binary leaves the terminal `finished` (reason `exited`, no status) within about a second, never a
//     live terminal reading `working`.
// So the bound on a `working` read is the terminal's own state, not an age: status_ms is a change time, not a heartbeat, and it
// does not move during exactly the long silent call this rung exists to cover.
//
// Which terminal (verify-qa F1, F2 on 44dcec1e9): only the one the seat's CURRENT binding names. The binding must be an hc
// attachment, its terminal address is the view's key, and that terminal must be this seat's by name AND label (isSeatTerminal,
// the rule HcLifecycle uses). A seat bound to tmux never reads hc, even when hc still holds a finished record of the seat (hc keeps
// finished records until terminal.rm), and a terminal with the seat's name but another seat's label is not this seat's.
//
// The rules, mirroring the pi sidecar rung (runner-self-report.ts):
//   - no such terminal (a tmux-bound Codex, no core, no binding, a seat not yet listed) is null: the rung has not answered and
//     cannot retract the last answer;
//   - a terminal that is no longer live is an explicit `unknown` with a fresh seq, which DOES retract a stale `working`;
//   - a live terminal that has not reported a status yet is null (hooks and sampling decide);
//   - working → working; idle or done → idle-at-prompt; blocked → working with needs-input count 1 (the turn is open and a
//     dialog owns the input); a status this map does not know → unknown, with no needs-input claim.
// Every answer from a live, reporting terminal carries its needs-input count, so leaving `blocked` is an observed clear.
import type { ActivityEvidence } from "../domain/activity-taxonomy.js";
import type { HcView, HcViewTerminal } from "./hc-core-watch.js";
import { isSeatTerminal, SEAT_LABEL } from "./hc-seat.js";

export const CODEX_HC_STATUS_SOURCE_ID = "codex:hc-status";

/** What the reader needs of the seat's current binding: how it is attached, and (for hc) its terminal's address. */
export interface CodexSeatBinding {
  attachmentType: string;
  terminalAddress: string | null;
}

/** The seat's terminal in the view: the one its current hc binding names, and only when it is this seat's (name and label). */
export function codexSeatTerminal(view: HcView, sessionName: string, binding: CodexSeatBinding | null): HcViewTerminal | null {
  if (binding?.attachmentType !== "hc" || !binding.terminalAddress) return null;
  const terminal = view.terminals.get(binding.terminalAddress);
  if (!terminal || !isSeatTerminal(terminal) || terminal.labels[SEAT_LABEL] !== sessionName) return null;
  return terminal;
}

export function readCodexHcSelfReportEvidence(input: {
  terminal: HcViewTerminal | null;
  sessionName: string;
  seatNodeId: string;
  nowMs: number;
}): ActivityEvidence | null {
  const { terminal } = input;
  if (!terminal) return null;
  const base = { seatNodeId: input.seatNodeId, sessionName: input.sessionName, rung: "self-report" as const, sourceId: CODEX_HC_STATUS_SOURCE_ID, seq: input.nowMs };
  if (terminal.state !== "live") {
    const at = typeof terminal.finished_ms === "number" && Number.isFinite(terminal.finished_ms) ? terminal.finished_ms : input.nowMs;
    return { ...base, observedAt: new Date(at).toISOString(), activity: "unknown", needsInput: { count: 0, reason: null } };
  }
  const state = terminal.status?.state;
  if (typeof state !== "string") return null;
  const since = typeof terminal.status_ms === "number" && Number.isFinite(terminal.status_ms) ? terminal.status_ms : input.nowMs;
  const observedAt = new Date(since).toISOString();
  switch (state) {
    case "working":
      return { ...base, observedAt, activity: "working", needsInput: { count: 0, reason: null } };
    case "idle":
    case "done":
      return { ...base, observedAt, activity: "idle-at-prompt", needsInput: { count: 0, reason: null } };
    case "blocked": {
      const kind = terminal.status?.kind;
      return { ...base, observedAt, activity: "working", needsInput: { count: 1, reason: kind ? `${kind} dialog owns input` : "dialog owns input" } };
    }
    default:
      return { ...base, observedAt, activity: "unknown" };
  }
}

/** The Codex reader the daemon's self-report dispatch calls: it closes over the watch's view and the seat's current binding, so it
 *  imports neither the watch nor the store. */
export function createCodexHcSelfReportReader(
  view: () => HcView,
  bindingOf: (seatNodeId: string) => CodexSeatBinding | null,
): (sessionName: string, seatNodeId: string, nowMs: number) => ActivityEvidence | null {
  return (sessionName, seatNodeId, nowMs) => {
    let terminal: HcViewTerminal | null;
    try { terminal = codexSeatTerminal(view(), sessionName, bindingOf(seatNodeId)); } catch { return null; }
    return readCodexHcSelfReportEvidence({ terminal, sessionName, seatNodeId, nowMs });
  };
}
