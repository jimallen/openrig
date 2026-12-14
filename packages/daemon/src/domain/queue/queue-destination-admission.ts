// workspaces-43k2.61 F414: which destinations a queue row may be addressed to. The rule was composed in the composition root
// (startup.ts topologyValidateRig) from primitives; it is the queue's admission rule, so the root now wires only its ports.
import { isHumanSeatSessionRef, parseSessionName } from "../session-name.js";
import { resolveExternal, type LoadResult } from "../gateway/ports.js";

/** What queue destination admission reads: the registered humans, and whether any rig carries a name. */
export interface QueueDestinationAdmissionPorts {
  loadHumanRegistry(): LoadResult;
  rigNamed(name: string): boolean;
}

/**
 * Admit a queue destination (PL-004 Phase A R1; OPR.0.4.6.MH1 FR-8; M1 A4b):
 * - `<local>@external` only when the human is registered (or it is a literal scheme address); an unregistered entity is refused.
 *   This is checked before the human-seat admit, which is also true for `<local>@external`.
 * - a human seat is always admitted;
 * - any other ref must be canonical `<member>@<rig>` (the greedy first-@ split: "member@rig@x" looks up rig "rig@x"), and is
 *   admitted when a rig carries that name.
 */
export function admitQueueDestination(sessionRef: string, ports: QueueDestinationAdmissionPorts): boolean {
  const parsed = parseSessionName(sessionRef);
  if (parsed.kind === "external") {
    const registry = ports.loadHumanRegistry();
    const entities = registry.ok ? registry.entities.map((e) => ({ entityId: e.entityId, address: e.address })) : [];
    return resolveExternal(parsed.local, entities).kind !== "unregistered";
  }
  if (isHumanSeatSessionRef(sessionRef)) return true;
  if (parsed.kind !== "canonical") return false;
  return ports.rigNamed(parsed.rig);
}
