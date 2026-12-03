// workspaces-kox5 F1 re-review (CoS 2026-12-03): a seat's in-place restart result as the daemon reports it after the fact. The
// restart service writes it (the finished event); `rig seat restart --plan` reports it as lastRestart, and the node inventory carries
// it so `rig ps --nodes` shows a failed restart with its cause. Pure: the reading of the stored payload, no I/O.
import { readStoredJsonObject } from "../stored-json.js";

/** The event an in-place restart records when it ends, whatever its outcome. */
export const SEAT_RESTART_FINISHED_EVENT = "seat.restart_in_place_finished" as const;

/** Why a restart failed: the words a socket seat's wrapper records (see codexSocketRestartCause), or `unknown` when an earlier restart's
 *  record could not be cleared before this one, so whatever the record says may not be this restart's (kox5 F1, round 3). */
export type SeatRestartCause = "cwd_failed" | "app_server_failed" | "unknown";

/** The outcome a restart that worked records. Every other outcome is a failed restart. */
export const SEAT_RESTART_SUCCEEDED = "restarted_account_unverified" as const;

/** A seat's newest in-place restart result. `cause` and `causeDetail` are null when the restart recorded none (it succeeded, it was
 *  not a socket seat, its wrapper recorded nothing, or the event predates the cause). */
export interface SeatLastRestart {
  outcome: string;
  finishedAt: string;
  cause: SeatRestartCause | null;
  causeDetail: string | null;
}

/** The result a stored finished-event payload records, or null when the payload is damaged or names no outcome and time. */
export function readSeatLastRestart(payload: string | null | undefined): SeatLastRestart | null {
  const stored = readStoredJsonObject(payload);
  if (!stored || typeof stored["outcome"] !== "string" || typeof stored["finishedAt"] !== "string") return null;
  const cause = stored["cause"] === "cwd_failed" || stored["cause"] === "app_server_failed" || stored["cause"] === "unknown" ? stored["cause"] : null;
  const detail = typeof stored["causeDetail"] === "string" ? stored["causeDetail"] : null;
  return { outcome: stored["outcome"], finishedAt: stored["finishedAt"], cause, causeDetail: cause ? detail : null };
}

/** Each seat's newest restart result from its finished events, oldest first (a later one replaces an earlier); a damaged newest one
 *  leaves that seat with none, never an older result shown as its last. */
export function lastRestartBySeat(rows: ReadonlyArray<{ nodeId: string; payload: string }>): Map<string, SeatLastRestart> {
  const out = new Map<string, SeatLastRestart>();
  for (const row of rows) {
    const result = readSeatLastRestart(row.payload);
    if (result) out.set(row.nodeId, result); else out.delete(row.nodeId);
  }
  return out;
}
