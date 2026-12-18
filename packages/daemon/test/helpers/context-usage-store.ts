import { SqliteContextUsageRecords } from "../../src/adapters/sqlite-context-usage-records.js";
import { systemClock } from "../../src/adapters/system-clock.js";
import type Database from "better-sqlite3";
import { ContextUsageStore, type ContextUsageStoreOpts } from "../../src/domain/context-usage-store.js";
import type { Clock } from "../../src/domain/time-values.js";
import { NodeContextUsageSources } from "../../src/adapters/node-context-usage-sources.js";

export function testContextUsageStore(db: Database.Database, opts: Omit<ContextUsageStoreOpts, "clock"> & { clock?: Clock }): ContextUsageStore {
  const resolved = { ...opts, clock: opts.clock ?? systemClock };
  return new ContextUsageStore(new SqliteContextUsageRecords(db), resolved, new NodeContextUsageSources(resolved));
}
