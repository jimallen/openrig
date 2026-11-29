/** Read-only facts used by RSI's recurring event classes and orphaned job detector. */
export interface RsiEventClassRow { seq: number; created_at: string; payload: string }
export interface RsiRigRow { name: string; archived_at: string | null }
export interface RsiJobRow { seq: number; target_session: string; registered_at: string }

export interface RsiA2aFacts {
  inSnapshot<T>(read: () => T): T;
  eventCount(type: string, since: string): number;
  eventRows(type: string, since: string, limit: number): Iterable<RsiEventClassRow>;
  latestRigDeletion(): string | null;
  rigs(): RsiRigRow[];
  distinctRigNames(): number;
  activeJobs(policy: string): number;
  jobRows(policy: string, limit: number): Iterable<RsiJobRow>;
}
