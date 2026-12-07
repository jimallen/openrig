// The seat inventory a route reads (workspaces-pocg.9 U12d-3a): createApp puts the one SeatInventory on the context; an app built without it has no inventory to read.
import type { SeatInventory } from "../domain/node-inventory.js";

export function seatInventoryOf(c: { get: (key: "seatInventory") => unknown }): SeatInventory {
  const inventory = c.get("seatInventory") as SeatInventory | undefined;
  if (!inventory) throw new Error("seatInventory is not wired into this app");
  return inventory;
}
