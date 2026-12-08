// workspaces-pocg.10.10 (F019): fixture helpers for tests that seed or clear a seat's
// binding or supersede live sessions on a SQLite-backed SessionRegistry. Production domain
// callers go through SeatWriter (enforced by test/f019-seat-writer-ownership-census.test.ts).
import { SqliteSessionRecords } from "../../src/adapters/sqlite-session-records.js";
import type { NodeId } from "../../src/domain/node-id.js";
import type { SessionRegistry } from "../../src/domain/session-registry.js";
import type { Binding, BindingFields } from "../../src/domain/types.js";

function sqliteRecordsOf(registry: SessionRegistry, caller: string): SqliteSessionRecords {
  if (!(registry.sessionRecords instanceof SqliteSessionRecords)) {
    throw new Error(`${caller}: registry.sessionRecords is not backed by SqliteSessionRecords`);
  }
  return registry.sessionRecords;
}

export function seedSeatBinding(registry: SessionRegistry, nodeId: NodeId, fields: BindingFields): Binding {
  return sqliteRecordsOf(registry, "seedSeatBinding").bind(nodeId, fields);
}

export function clearSeatBinding(registry: SessionRegistry, nodeId: NodeId): void {
  sqliteRecordsOf(registry, "clearSeatBinding").clearBinding(nodeId);
}

export function supersedeSeatSessions(registry: SessionRegistry, nodeId: NodeId): string[] {
  return sqliteRecordsOf(registry, "supersedeSeatSessions").supersedeLiveSessions(nodeId);
}
