import { LOCAL_HUMAN_INBOX_ADDRESS } from "../gateway/ports.js";
import type { HealthDetectorObservation, HealthObservationSource, HealthSourceCoverage } from "./health-detectors.js";
import { parseSqliteUtcMs } from "../sqlite-time.js";
import type { QitemId } from "../qitem-id.js";

/**
 * `rig health` coverage for the operator's local inbox (`human@kernel`, LOCAL_HUMAN_INBOX_ADDRESS). Items reach Jim
 * through the inbox panel; nothing posts a banner any more. This source only says, in `rig health`, that open items
 * have waited too long. It reads queue state (SELECT only), writes nothing, and never pages, posts or spawns.
 *
 * Shape: coverage-only, like the banner health source it replaces. It reads no findings; it reports one "notice"
 * coverage row (assessed, not a failed or partial source) while any item has waited longer than HUMAN_INBOX_WAIT_THRESHOLD_MS, and is silent otherwise.
 * An item waits when it is `pending` and addressed to the inbox (age from ts_created), or `blocked` on the inbox
 * (age from ts_updated, which only understates a long park, so it never over-flags).
 */
export const HUMAN_INBOX_WAIT_THRESHOLD_MS: number = 24 * 60 * 60 * 1000;

export interface InboxWaitingRow { qitemId: QitemId; since: string }
export type InboxWaitingRows = () => InboxWaitingRow[];

export class HumanInboxWaitingHealthSource implements HealthObservationSource {
  private readonly listWaiting: InboxWaitingRows;
  private readonly clock: () => Date;
  readonly name = "human-inbox-waiting";
  constructor(
    listWaiting: InboxWaitingRows,
    clock: () => Date = () => new Date(),
  ) {
    this.listWaiting = listWaiting;
    this.clock = clock;
  }

  read(): readonly HealthDetectorObservation[] { return []; }

  coverage(): readonly HealthSourceCoverage[] {
    const now = this.clock();
    const nowMs = now.getTime();
    const overdue = this.listWaiting()
      .map((r) => ({ qitemId: r.qitemId, sinceMs: parseSqliteUtcMs(r.since) }))
      .filter((r) => Number.isFinite(r.sinceMs) && nowMs - r.sinceMs > HUMAN_INBOX_WAIT_THRESHOLD_MS)
      .sort((a, b) => a.sinceMs - b.sinceMs || a.qitemId.localeCompare(b.qitemId));
    if (overdue.length === 0) return [];
    const oldest = overdue[0]!;
    const hours = Math.floor((nowMs - oldest.sinceMs) / 3_600_000);
    return [{
      source: this.name,
      evaluatedAt: now.toISOString(),
      status: "notice",
      partial: false,
      reason: `${String(overdue.length)} item(s) addressed to ${LOCAL_HUMAN_INBOX_ADDRESS} have waited over 24 h (oldest ${oldest.qitemId}, ${String(hours)} h); open the inbox panel or run rig queue show ${oldest.qitemId}`,
    }];
  }
}
