import type Database from "better-sqlite3";
import type { ContextUsageSample, ContextUsageSamples } from "../domain/context-usage-samples.js";
import { storedTimeOf } from "../domain/time-values.js";

export class SqliteContextUsageSamples implements ContextUsageSamples {
  private readonly db: Database.Database;
  constructor(db: Database.Database) {
    this.db = db;
  }

  allCurrent(): ContextUsageSample[] {
    try {
      const rows = this.db.prepare("SELECT used_percentage AS usedPercentage, sampled_at AS sampledAt FROM context_usage").all() as { usedPercentage: number | null; sampledAt: string | null }[];
      return rows.map(row => ({
        usedPercentage: row.usedPercentage === null || (typeof row.usedPercentage === "number" && Number.isFinite(row.usedPercentage))
          ? row.usedPercentage : { kind: "unavailable", reason: "stored percentage is not finite" },
        sampledAt: row.sampledAt === null ? null : storedTimeOf(row.sampledAt),
      }));
    } catch {
      return [];
    }
  }
}
