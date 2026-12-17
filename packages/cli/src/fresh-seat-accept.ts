import { DaemonConnectionError, DaemonResponseError } from "./client.js";
import { printRefusalHint, refusalHintLine } from "./daemon-refusal.js";

/** What an operator's "y" to "start a fresh session instead?" does: one per-seat fresh launch for each accepted seat.
 *  It is NOT a second whole-rig `/api/up` with `freshLogicalIds`: that restore is refused (`rig_not_stopped`, HTTP 409)
 *  while any sibling is live, and a restore that stops a seat for a decision has usually just started its siblings.
 *  `POST /api/seat/launch/<seat>@<rig>` is the route behind `rig seat launch --fresh` and touches only that seat.
 *  Every non-2xx answer (or `ok: false`) is returned as a failure for the caller to print; none is dropped. */
export interface FreshSeatOutcome {
  logicalId: string;
  ok: boolean;
  /** HTTP status, or null when the daemon did not answer in time. */
  httpStatus: number | null;
  /** The daemon's refusal text (or the timeout note) when `ok` is false. */
  message: string | null;
  /** The daemon's warnings, success or not (for example a fresh seat that replayed its saved startup files). */
  warnings: string[];
  /** The daemon's next step for a refusal (for example `--startup-from stored`), when it gave one. */
  guidance: string | null;
  /** workspaces-o9o.35: a failed startup's launch pane tail (redacted by the daemon, never stored), when it gave one. */
  paneTail?: string | null;
  /** Full daemon refusal, when it carries recovery guidance. */
  refusalBody?: unknown;
}

/** Print what the daemon said beyond ok/failed, so the operator sees it on the accept path too (OF-32). */
export function printFreshSeatNotes(outcome: FreshSeatOutcome, indent: string): void {
  for (const warning of outcome.warnings) console.error(`${indent}${outcome.logicalId}: warning: ${warning}`);
  if (outcome.guidance) console.error(`${indent}${outcome.logicalId}: ${outcome.guidance}`);
  printRefusalHint(outcome.refusalBody);
  if (outcome.paneTail) console.error(`${indent}${outcome.logicalId} pane: ${outcome.paneTail}`);
}

export async function launchAcceptedFreshSeats(
  client: { post(path: string, body?: unknown, options?: { timeoutMs?: number }): Promise<{ status: number; data: unknown }> },
  logicalIds: string[],
  rigName: string,
  reason: string,
  timeoutMs: number,
  /** OF-32: the restore's `--startup-from` choice, so a seat started fresh after a failed resume follows it too. */
  startupFrom?: import("./fresh-seat-advice.js").StartupFromArg,
): Promise<FreshSeatOutcome[]> {
  const outcomes: FreshSeatOutcome[] = [];
  for (const logicalId of logicalIds) {
    try {
      const res = await client.post(
        `/api/seat/launch/${encodeURIComponent(`${logicalId}@${rigName}`)}`,
        { fresh: true, reason, ...(startupFrom ? { startupFrom } : {}) },
        { timeoutMs },
      );
      const data: Record<string, unknown> = typeof res.data === "object" && res.data !== null ? (res.data as Record<string, unknown>) : {};
      const guided = refusalHintLine(res.data) !== null;
      const ok = !guided && res.status >= 200 && res.status < 300 && data["ok"] !== false;
      const code = typeof data["code"] === "string" ? `${data["code"]}: ` : "";
      const text = typeof data["message"] === "string" ? data["message"] : typeof data["error"] === "string" ? data["error"] : "fresh launch refused";
      const warnings = Array.isArray(data["warnings"]) ? (data["warnings"] as unknown[]).filter((w): w is string => typeof w === "string") : [];
      const guidance = !ok && typeof data["guidance"] === "string" ? data["guidance"] : null;
      const paneTail = !ok && typeof data["paneTail"] === "string" && data["paneTail"] ? data["paneTail"] : null;
      outcomes.push({ logicalId, ok, httpStatus: res.status, message: ok ? null : `${code}${text}`, warnings, guidance, paneTail,
        ...(!ok && guided ? { refusalBody: data } : {}) });
    } catch (err) {
      // Each seat is independent: whatever happened to this one, the next is still tried and every result is returned.
      if (err instanceof DaemonResponseError) {
        outcomes.push({ logicalId, ok: false, httpStatus: err.status, message: `unreadable response from the daemon${err.bodySnippet ? ` (${err.bodySnippet.trim()})` : ""}; the launch may or may not have happened. Verify with: rig ps`, warnings: [], guidance: null });
      } else if (err instanceof DaemonConnectionError) {
        const message = err.provablyNotSent
          ? `request not sent (${err.message}); the daemon is stalled or unreachable. Retry once the daemon recovers.`
          : `no answer from the daemon (${err.message}); it may still be launching. Verify with: rig ps`;
        outcomes.push({ logicalId, ok: false, httpStatus: null, message, warnings: [], guidance: null });
      } else {
        const rawErrMessage: unknown = err instanceof Error ? err.message : err;
        outcomes.push({ logicalId, ok: false, httpStatus: null, message: String(rawErrMessage), warnings: [], guidance: null });
      }
    }
  }
  return outcomes;
}
