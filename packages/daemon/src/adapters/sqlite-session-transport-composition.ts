import { SessionTransport } from "../domain/session-transport.js";
import type { ComposedRigRepository } from "./compose-rig-repository.js";

type SessionTransportEdgeDeps = Omit<ConstructorParameters<typeof SessionTransport>[0], "rigRepo">;

/** Guard each transport collaborator in its original refusal order at the SQLite composition edge. */
export function composeSessionTransport(rig: ComposedRigRepository, deps: SessionTransportEdgeDeps): SessionTransport {
  const sessionNames = deps.sessionRecords.sessionNameLookup;
  const outbox = deps.outboxPorts.outbox;
  if (!outbox.isConnectionSharedBy(rig.connection)) {
    if (rig.connection.isConnectionSharedBy(sessionNames)) throw new Error("SessionTransport requires outboxPorts bound to the SAME database connection as its own db: a split DB breaks the atomic outbox writes");
    throw new Error("SessionTransport: rigRepo must share the same db handle");
  }
  if (!outbox.isConnectionSharedBy(sessionNames)) throw new Error("SessionTransport: sessionNameLookup must share the same db handle");
  if (!outbox.isConnectionSharedBy(deps.outboxPorts.seatMessages)) throw new Error("SessionTransport requires outboxPorts bound to the SAME database connection as its own db: a split DB breaks the atomic outbox writes");
  if (!outbox.isConnectionSharedBy(deps.sessionRecords)) throw new Error("SessionTransport: sessionRecords must share the same db handle");
  if (!outbox.isConnectionSharedBy(deps.seatInventoryFacts)) throw new Error("SessionTransport: seatInventoryFacts must share the same db handle");
  return new SessionTransport({
    ...deps,
    rigRepo: rig.repository,
    host: deps.host,
    listProcesses: deps.listProcesses,
    seatHistory: deps.seatHistory,
    seatInventoryFacts: deps.seatInventoryFacts,
  });
}
