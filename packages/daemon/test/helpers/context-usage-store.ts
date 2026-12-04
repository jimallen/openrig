import type Database from "better-sqlite3";
import { ContextUsageStore, type ContextUsageStoreOpts } from "../../src/domain/context-usage-store.js";
import { NodeContextUsageSources } from "../../src/adapters/node-context-usage-sources.js";

export function testContextUsageStore(db: Database.Database, opts: ContextUsageStoreOpts): ContextUsageStore {
  return new ContextUsageStore(db, opts, new NodeContextUsageSources(opts));
}
