import { must } from "./helpers/must.js";
import { describe, expect, it } from "vitest";
import { SeatDeliveryGuard, type SeatDeliveryGuardStorage } from "../src/domain/seat-delivery-guard.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { NodeDeliveryLeaseScope } from "../src/adapters/node-delivery-lease-scope.js";
import type { Instant } from "../src/domain/time-values.js";
import { instantOf } from "../src/domain/time-values.js";

describe("SeatDeliveryGuard clock", () => {
  it("uses the supplied clock for recovery, request, and activation", async () => {
    const times = [
      new Date("2024-01-02T03:04:05.000Z"),
      new Date("2024-01-02T03:04:06.000Z"),
      new Date("2024-01-02T03:04:07.000Z"),
    ];
    const seen: Instant[] = [];
    const nodeId = mintNodeId("guard-clock-node");
    const storage: SeatDeliveryGuardStorage = {
      recoverActivation(at) { seen.push(at); },
      preference() { return { nodeId, desired: true, effective: true, pending: false }; },
      recordPreferenceChange(_nodeId, _enabled, _actor, _reason, at) { seen.push(at); return 1; },
      activatePreferenceChange(_nodeId, _enabled, _changeId, at) { seen.push(at); },
    };
    const guard = new SeatDeliveryGuard(
      storage,
      () => null,
      new NodeDeliveryLeaseScope(),
      { now: () => instantOf(must(times.shift())) },
    );

    guard.recoverActivation();
    await guard.set(nodeId, true, "test", "clock pin");

    expect(seen).toEqual([
      "2024-01-02T03:04:05.000Z",
      "2024-01-02T03:04:06.000Z",
      "2024-01-02T03:04:07.000Z",
    ]);
    expect(times).toHaveLength(0);
  });
});
