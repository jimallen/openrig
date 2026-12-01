import type { NodeId } from "../domain/node-id.js";
import type { SeatInventory } from "../domain/node-inventory.js";
import type { SessionRegistry } from "../domain/session-registry.js";

/** A generation record may use identity evidence only from the registry's database. */
export function checkedGenerationIdentity(inventory: SeatInventory, registry: SessionRegistry, nodeId: NodeId) {
  if (!inventory.sharesConnectionWith(registry.db)) {
    throw new Error("generation record: seatInventory must share the session registry database connection");
  }
  return inventory.identityOfNode(nodeId);
}
