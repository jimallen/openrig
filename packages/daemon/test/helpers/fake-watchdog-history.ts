import type { WatchdogHistory, WatchdogHistoryEntry, WatchdogHistoryRecordInput } from "../../src/domain/watchdog-history-log.js";
import { storedTimeOf } from "../../src/domain/time-values.js";
import { UnreadableRowError } from "../../src/domain/unreadable-row.js";

export class FakeHistory implements WatchdogHistory {
  rows: WatchdogHistoryEntry[] = [];
  damaged: Set<string> = new Set();
  record(input: WatchdogHistoryRecordInput): WatchdogHistoryEntry {
    const entry: WatchdogHistoryEntry = { historyId: String(this.rows.length).padStart(6, "0"), jobId: input.jobId,
      evaluatedAt: storedTimeOf(input.evaluatedAt), outcome: input.outcome, skipReason: input.skipReason ?? null,
      deliveryTargetSession: input.deliveryTargetSession ?? null, deliveryStatus: input.deliveryStatus ?? null,
      deliveryMessage: input.deliveryMessage ?? null, evaluationNotes: input.evaluationNotes ?? null };
    this.rows.push(entry); return entry;
  }
  listForJob(jobId: string, limit = 50, damage: "refuse" | "mark" = "refuse"): WatchdogHistoryEntry[] {
    return this.read(this.rows.filter(row => row.jobId === jobId), limit, damage);
  }
  listAll(limit = 100, damage: "refuse" | "mark" = "refuse"): WatchdogHistoryEntry[] {
    return this.read(this.rows, limit, damage);
  }
  countForJob(jobId: string): number { return this.rows.filter(row => row.jobId === jobId).length; }
  private read(rows: WatchdogHistoryEntry[], limit: number, damage: "refuse" | "mark"): WatchdogHistoryEntry[] {
    return [...rows].sort((a, b) => b.evaluatedAt.text.localeCompare(a.evaluatedAt.text) || b.historyId.localeCompare(a.historyId)).slice(0, limit).map(row => {
      if (!this.damaged.has(row.historyId)) return row;
      if (damage === "refuse") throw new UnreadableRowError("watchdog_history", row.historyId, ["evaluation_notes"]);
      return { ...row, evaluationNotes: null, unreadable: ["evaluation_notes"] };
    });
  }
}

