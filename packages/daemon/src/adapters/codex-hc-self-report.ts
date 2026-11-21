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
// The rules, mirroring the pi sidecar rung (runner-self-report.ts):
//   - no terminal for the seat in the view (a tmux-hosted Codex, no core, a seat not yet listed) is null: the rung has not
//     answered and cannot retract the last answer;
//   - a terminal that is no longer live is an explicit `unknown` with a fresh seq, which DOES retract a stale `working`;
//   - a live terminal that has not reported a status yet is null (hooks and sampling decide);
//   - working → working; idle or done → idle-at-prompt; blocked → working with needs-input count 1 (the turn is open and a
//     dialog owns the input); a status this map does not know → unknown, with no needs-input claim.
// Every answer from a live, reporting terminal carries its needs-input count, so leaving `blocked` is an observed clear.
import type { ActivityEvidence } from "../domain/activity-taxonomy.js";
import type { HcView, HcViewTerminal } from "./hc-core-watch.js";
import { hcTerminalName } from "./hc-seat.js";

export const CODEX_HC_STATUS_SOURCE_ID = "codex:hc-status";

/** The seat's terminal in the view: the one named for the seat, a live one before a finished one, then the newest. */
export function codexSeatTerminal(view: HcView, sessionName: string): HcViewTerminal | null {
  const name = hcTerminalName(sessionName);
  let best: HcViewTerminal | null = null;
  for (const terminal of view.terminals.values()) {
    if (terminal.name !== name) continue;
    if (!best) { best = terminal; continue; }
    const live = terminal.state === "live", bestLive = best.state === "live";
    if (live !== bestLive ? live : terminal.created_ms > best.created_ms) best = terminal;
  }
  return best;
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

/** The Codex reader the daemon's self-report dispatch calls: it closes over the watch's view, so it imports no watch. */
export function createCodexHcSelfReportReader(view: () => HcView): (sessionName: string, seatNodeId: string, nowMs: number) => ActivityEvidence | null {
  return (sessionName, seatNodeId, nowMs) => {
    let terminal: HcViewTerminal | null;
    try { terminal = codexSeatTerminal(view(), sessionName); } catch { return null; }
    return readCodexHcSelfReportEvidence({ terminal, sessionName, seatNodeId, nowMs });
  };
}
