import { SqliteContextUsageRecords } from "../../src/adapters/sqlite-context-usage-records.js";
import type Database from "better-sqlite3";
import { ContextUsageStore, type ContextUsageStoreOpts } from "../../src/domain/context-usage-store.js";
import { NodeContextUsageSources } from "../../src/adapters/node-context-usage-sources.js";

export function testContextUsageStore(db: Database.Database, opts: Omit<ContextUsageStoreOpts, "now"> & { now?: () => number }): ContextUsageStore {
  const resolved = { ...opts, now: opts.now ?? (() => Date.now()) };
  return new ContextUsageStore(new SqliteContextUsageRecords(db), resolved, new NodeContextUsageSources(resolved));
}
