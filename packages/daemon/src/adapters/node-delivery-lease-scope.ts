import { AsyncLocalStorage } from "node:async_hooks";
import type { NodeId } from "../domain/node-id.js";
import type { DeliveryLease, DeliveryLeaseScope } from "../domain/seat-delivery-guard.js";

/** Node AsyncLocalStorage adapter for `DeliveryLeaseScope`.
 * Propagates per-seat delivery leases through nested async operations while keeping
 * unrelated async contexts (such as timer-driven pollers and sibling requests) isolated. */
export class NodeDeliveryLeaseScope<TLease = DeliveryLease> implements DeliveryLeaseScope<TLease> {
  private readonly storage: AsyncLocalStorage<ReadonlyMap<NodeId, TLease>> = new AsyncLocalStorage();

  current(nodeId: NodeId): TLease | undefined {
    return this.storage.getStore()?.get(nodeId);
  }

  withLease<TResult>(nodeId: NodeId, lease: TLease, fn: () => Promise<TResult>): Promise<TResult> {
    const next: Map<NodeId, TLease> = new Map(this.storage.getStore());
    next.set(nodeId, lease);
    return this.storage.run(next, fn);
  }
}
