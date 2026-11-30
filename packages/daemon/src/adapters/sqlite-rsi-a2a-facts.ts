import { storedTimeOf, type StoredTime } from "../domain/time-values.js";
import type Database from "better-sqlite3";
import type { RsiA2aFacts, RsiEventClassRow, RsiJobRow, RsiRigRow } from "../domain/rsi/a2a-facts.js";
import { openRsiReadOnlyDatabase } from "../domain/rsi/telemetry-source.js";

/** One lazily opened read-only handle per A2a source. */
export class SqliteRsiA2aFacts implements RsiA2aFacts {
  private db: Database.Database | null = null;
  constructor(private readonly dbPath: string) {}
  readonlyHandle(): Database.Database { return this.db ??= openRsiReadOnlyDatabase(this.dbPath); }
  inSnapshot<T>(read: () => T): T { return this.readonlyHandle().transaction(read)(); }
  eventCount(type: string, since: string): number {
    return (this.readonlyHandle().prepare("SELECT count(*) AS n FROM events WHERE type = ? AND created_at >= ?").get(type, since) as { n: number }).n;
  }
  eventRows(type: string, since: string, limit: number): Iterable<RsiEventClassRow> {
    return this.readonlyHandle().prepare("SELECT seq, created_at, payload FROM events WHERE type = ? AND created_at >= ? ORDER BY seq DESC LIMIT ?").iterate(type, since, limit) as IterableIterator<RsiEventClassRow>;
  }
  latestRigDeletion(): StoredTime | null {
    const value = (this.readonlyHandle().prepare("SELECT max(created_at) AS created_at FROM events WHERE type = 'rig.deleted'").get() as { created_at: string | null }).created_at;
    return value === null ? null : storedTimeOf(value);
  }
  rigs(): RsiRigRow[] {
    const rows = this.readonlyHandle().prepare("SELECT name, archived_at FROM rigs").all() as Array<{ name: string; archived_at: string | null }>;
    return rows.map(row => ({ name: row.name, archivedAt: row.archived_at === null ? null : storedTimeOf(row.archived_at) }));
  }
  distinctRigNames(): number { return (this.readonlyHandle().prepare("SELECT count(DISTINCT name) AS n FROM rigs").get() as { n: number }).n; }
  activeJobs(policy: string): number { return (this.readonlyHandle().prepare("SELECT count(*) AS n FROM watchdog_jobs WHERE state = 'active' AND policy = ?").get(policy) as { n: number }).n; }
  *jobRows(policy: string, limit: number): Iterable<RsiJobRow> {
    const rows = this.readonlyHandle().prepare("SELECT rowid AS seq, target_session, registered_at FROM watchdog_jobs WHERE state = 'active' AND policy = ? ORDER BY rowid DESC LIMIT ?").iterate(policy, limit) as IterableIterator<{ seq: number; target_session: string; registered_at: string }>;
    for (const row of rows) yield { seq: row.seq, targetSession: row.target_session, registeredAt: storedTimeOf(row.registered_at) };
  }
}
