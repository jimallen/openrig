import type { StoredTime } from "../time-values.js";

/** Read-only facts used by RSI's recurring event classes and orphaned job detector. */
export interface RsiEventClassRow { seq: number; created_at: string; payload: string }
export interface RsiRigRow { name: string; archivedAt: StoredTime | null }
export interface RsiJobRow { seq: number; targetSession: string; registeredAt: StoredTime }

export interface RsiA2aFacts {
  inSnapshot<T>(read: () => T): T;
  eventCount(type: string, since: string): number;
  eventRows(type: string, since: string, limit: number): Iterable<RsiEventClassRow>;
  latestRigDeletion(): StoredTime | null;
  rigs(): RsiRigRow[];
  distinctRigNames(): number;
  activeJobs(policy: string): number;
  jobRows(policy: string, limit: number): Iterable<RsiJobRow>;
}
