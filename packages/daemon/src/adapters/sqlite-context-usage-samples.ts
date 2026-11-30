import type Database from "better-sqlite3";
import type { ContextUsageSample, ContextUsageSamples } from "../domain/context-usage-samples.js";
import { storedTimeOf } from "../domain/time-values.js";

export class SqliteContextUsageSamples implements ContextUsageSamples {
  constructor(private readonly db: Database.Database) {}

  allCurrent(): ContextUsageSample[] {
    try {
      const rows = this.db.prepare("SELECT used_percentage AS usedPercentage, sampled_at AS sampledAt FROM context_usage").all() as Array<{ usedPercentage: number | null; sampledAt: string | null }>;
      return rows.map(row => ({ usedPercentage: row.usedPercentage, sampledAt: row.sampledAt === null ? null : storedTimeOf(row.sampledAt) }));
    } catch {
      return [];
    }
  }
}
