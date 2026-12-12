import Database from "better-sqlite3";
import { SessionTransport } from "../domain/session-transport.js";
import type { ComposedRigRepository } from "./compose-rig-repository.js";
import { sqliteConnectionOf } from "./sqlite-connection-identity.js";

type SessionTransportEdgeDeps = Omit<ConstructorParameters<typeof SessionTransport>[0], "rigRepo">;

/** workspaces-ca02.9: the store's own code for a failure better-sqlite3 raised (SQLITE_BUSY ...); null for anything else. The
 *  transport shows it as a refusal reason and never compares it. */
export function sqliteStoreFailureCode(error: unknown): string | null {
  return error instanceof Database.SqliteError ? error.code : null;
}

/** Guard each transport collaborator in its original refusal order at the SQLite composition edge. */
export function composeSessionTransport(rig: ComposedRigRepository, deps: SessionTransportEdgeDeps): SessionTransport {
  const sessionNamesConn = sqliteConnectionOf(deps.sessionRecords.sessionNameLookup);
  const outboxConn = sqliteConnectionOf(deps.outboxPorts.outbox);
  if (!outboxConn.isConnectionSharedBy(rig.connection)) {
    if (rig.connection.isConnectionSharedBy(sessionNamesConn)) throw new Error("SessionTransport requires outboxPorts bound to the SAME database connection as its own db: a split DB breaks the atomic outbox writes");
    throw new Error("SessionTransport: rigRepo must share the same db handle");
  }
  if (!outboxConn.isConnectionSharedBy(sessionNamesConn)) throw new Error("SessionTransport: sessionNameLookup must share the same db handle");
  if (!outboxConn.isConnectionSharedBy(sqliteConnectionOf(deps.outboxPorts.seatMessages))) throw new Error("SessionTransport requires outboxPorts bound to the SAME database connection as its own db: a split DB breaks the atomic outbox writes");
  if (!outboxConn.isConnectionSharedBy(sqliteConnectionOf(deps.sessionRecords))) throw new Error("SessionTransport: sessionRecords must share the same db handle");
  if (!outboxConn.isConnectionSharedBy(sqliteConnectionOf(deps.seatInventoryFacts))) throw new Error("SessionTransport: seatInventoryFacts must share the same db handle");
  return new SessionTransport({
    ...deps,
    rigRepo: rig.repository,
    host: deps.host,
    listProcesses: deps.listProcesses,
    seatHistory: deps.seatHistory,
    seatInventoryFacts: deps.seatInventoryFacts,
    storeFailureCode: sqliteStoreFailureCode,
  });
}
