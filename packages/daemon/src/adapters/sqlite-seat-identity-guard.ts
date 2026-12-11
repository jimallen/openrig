import type { NodeId } from "../domain/node-id.js";
import type { SeatInventory } from "../domain/node-inventory.js";
import type { SessionRegistry } from "../domain/session-registry.js";
import { sqliteConnectionOf } from "./sqlite-connection-identity.js";
import { sqliteConnectionForSeatInventory } from "./sqlite-seat-inventory-facts.js";
import type { GenerationIdentity } from "../domain/seat/seat-inventory-facts.js";

/** A generation record may use identity evidence only from the registry's database. */
export function checkedGenerationIdentity(inventory: SeatInventory, registry: SessionRegistry, nodeId: NodeId): GenerationIdentity | null {
  if (!sqliteConnectionOf(registry.sessionRecords).isConnectionSharedBy(sqliteConnectionForSeatInventory(inventory))) {
    throw new Error("generation record: seatInventory must share the session registry database connection");
  }
  return inventory.identityOfNode(nodeId);
}
