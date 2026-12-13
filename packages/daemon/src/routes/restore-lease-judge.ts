import type { SeatLeaseStore } from "../adapters/seat-lease-store.js";
import { freshSeatLeaseRefusal } from "../domain/relaunch-checks.js";
import type { LogicalId } from "../domain/logical-id.js";

type LeaseJudgement = Awaited<ReturnType<typeof freshSeatLeaseRefusal>>;
/** The rig a plan is built for: its name, and the seats the plan may start fresh. */
interface PlannedRig { rig: { name: string }; nodes: readonly { logicalId: LogicalId }[] }

/**
 * workspaces-o9o.71: the lease judgement a restore makes for each seat it starts fresh, for a restore PLAN to show, from the same lease
 * store the restore and `rig seat lease` use. Undefined when this daemon has no lease store (the plan then judges no lease, as restore).
 * workspaces-ckoha: reading a lease runs a child process off the event loop, so every seat's judgement is read here, before the plan is
 * built, and the plan looks them up. A seat whose judgement was not read is reported as not judged, never as clear.
 */
export function restoreLeaseJudge(c: { get(key: "seatLeases"): unknown }, rig: PlannedRig): Promise<((logicalId: LogicalId) => LeaseJudgement) | undefined> {
  return leaseJudgeOf(c.get("seatLeases") as SeatLeaseStore | undefined, rig);
}

/** The same judgement from a lease store the caller already holds. */
export async function leaseJudgeOf(store: Pick<SeatLeaseStore, "leases"> | undefined, rig: PlannedRig): Promise<((logicalId: LogicalId) => LeaseJudgement) | undefined> {
  if (!store) return undefined;
  const judged: Map<LogicalId, LeaseJudgement> = new Map();
  for (const node of rig.nodes) judged.set(node.logicalId, await freshSeatLeaseRefusal((seat) => store.leases(seat), rig.rig.name, node.logicalId));
  return (logicalId) => judged.has(logicalId)
    ? judged.get(logicalId) ?? null
    : { warning: `Node ${logicalId}: its leases were not judged: they were not read before the plan was built` };
}
