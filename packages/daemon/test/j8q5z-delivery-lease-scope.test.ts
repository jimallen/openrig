import { systemClock as c1SystemClock } from "../src/adapters/system-clock.js";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { NodeDeliveryLeaseScope } from "../src/adapters/node-delivery-lease-scope.js";
import { composeSeatDeliveryGuard } from "../src/adapters/sqlite-seat-delivery-guard.js";
import { nodeId as mintNodeId, type NodeId } from "../src/domain/node-id.js";
import {
  DeliveryGuardError,
  SeatDeliveryGuard,
  type DeliveryLease,
  type DeliveryLeaseScope,
  type GuardTarget,
  type SeatDeliveryGuardStorage,
} from "../src/domain/seat-delivery-guard.js";

/** Pure in-memory fake implementing `DeliveryLeaseScope` with zero Node async_hooks.
 * Supports nested leases via an immutable map stack and explicit detached execution
 * (`runDetached`) to model timer-driven pollers running outside any lease context. */
class FakeDeliveryLeaseScope<TLease = DeliveryLease> implements DeliveryLeaseScope<TLease> {
  private stack: ReadonlyMap<NodeId, TLease>[] = [new Map()];
  readonly withLeaseCalls: NodeId[] = [];

  current(nodeId: NodeId): TLease | undefined {
    return this.stack[this.stack.length - 1]?.get(nodeId);
  }

  async withLease<TResult>(nodeId: NodeId, lease: TLease, fn: () => Promise<TResult>): Promise<TResult> {
    this.withLeaseCalls.push(nodeId);
    const top = this.stack[this.stack.length - 1] ?? new Map<NodeId, TLease>();
    const next: Map<NodeId, TLease> = new Map(top);
    next.set(nodeId, lease);
    this.stack.push(next);
    try {
      return await fn();
    } finally {
      this.stack.pop();
    }
  }

  /** Run a probe in an empty scope, simulating an external poller. */
  async runDetached<TResult>(fn: () => Promise<TResult>): Promise<TResult> {
    this.stack.push(new Map());
    try {
      return await fn();
    } finally {
      this.stack.pop();
    }
  }
}

function fakeStorage(): SeatDeliveryGuardStorage {
  return {
    recoverActivation: () => undefined,
    preference: (id) => ({ nodeId: id, desired: false, effective: false, pending: false }),
    recordPreferenceChange: () => 1,
    activatePreferenceChange: () => undefined,
  };
}

function makeTarget(id: NodeId, session: string, pane = "%1", occupant = "occ-1"): GuardTarget {
  return { nodeId: id, session, pane, occupant };
}

describe("workspaces-j8q5z: SeatDeliveryGuard DeliveryLeaseScope domain contract (pure in-memory fake)", () => {
  it("propagates nested operations, humanInput, multi-seat lifecycle, rebind, and detached-poller isolation via fake scope", async () => {
    const nodeA = mintNodeId("node-a");
    const nodeB = mintNodeId("node-b");
    const targets: Map<string, GuardTarget> = new Map([
      ["seat-a@rig", makeTarget(nodeA, "seat-a@rig", "%1", "occ-a1")],
      [nodeA, makeTarget(nodeA, "seat-a@rig", "%1", "occ-a1")],
      ["seat-b@rig", makeTarget(nodeB, "seat-b@rig", "%2", "occ-b1")],
      [nodeB, makeTarget(nodeB, "seat-b@rig", "%2", "occ-b1")],
    ]);
    const scope = new FakeDeliveryLeaseScope();
    const guard = new SeatDeliveryGuard(
      fakeStorage(),
      (name) => targets.get(name) ?? null,
      scope,
      c1SystemClock, (id) => targets.get(id) ?? null,
      () => true,
    );

    expect(guard.leaseOrigin("seat-a@rig")).toBeNull();
    expect(guard.ownsLifecycle(nodeA)).toBe(false);
    expect(guard.lifecycleHeld(nodeA)).toBe(false);
    expect(() => { guard.checkInput("seat-a@rig"); }).toThrow(DeliveryGuardError);

    let capturedAutomaticLease: DeliveryLease | undefined;
    await guard.operation("seat-a@rig", async () => {
      expect(guard.leaseOrigin("seat-a@rig")).toBe("automatic");
      expect(() => { guard.checkInput("seat-a@rig"); }).not.toThrow();
      expect(() => { guard.checkInputNode(nodeA, "%1"); }).not.toThrow();
      capturedAutomaticLease = scope.current(nodeA);
      expect(capturedAutomaticLease?.active).toBe(true);

      // Nested operation & input reuse the active lease without pushing a new scope entry.
      const callsBefore = scope.withLeaseCalls.length;
      const nested = await guard.operation("seat-a@rig", async () => {
        return guard.input("seat-a@rig", () => Promise.resolve("reused"));
      });
      expect(nested).toBe("reused");
      expect(scope.withLeaseCalls.length).toBe(callsBefore);

      // Nested humanInput overrides origin to "human" and restores "automatic" on exit.
      await guard.humanInput("seat-a@rig", () => {
        expect(guard.leaseOrigin("seat-a@rig")).toBe("human");
        return Promise.resolve();
      });
      expect(guard.leaseOrigin("seat-a@rig")).toBe("automatic");
    });

    // Lease deactivated and scope popped after operation exits.
    expect(capturedAutomaticLease?.active).toBe(false);
    expect(guard.leaseOrigin("seat-a@rig")).toBeNull();
    expect(() => { guard.checkInput("seat-a@rig"); }).toThrow(DeliveryGuardError);

    // Multi-seat lifecycle + rebind + detached poller observation.
    await guard.lifecycle([nodeB, nodeA], async () => {
      expect(guard.ownsLifecycle(nodeA)).toBe(true);
      expect(guard.ownsLifecycle(nodeB)).toBe(true);
      expect(guard.lifecycleHeld(nodeA)).toBe(true);
      expect(guard.lifecycleHeld(nodeB)).toBe(true);
      expect(guard.lifecycleHeldCount()).toBe(2);
      expect(guard.heldByAnotherLifecycle("seat-a@rig")).toBe(false);
      expect(guard.heldByAnotherLifecycleNode(nodeA)).toBe(false);

      // Nested lifecycle joins existing leases without reacquiring.
      const callsBeforeNested = scope.withLeaseCalls.length;
      await guard.lifecycle([nodeA], () => {
        expect(guard.ownsLifecycle(nodeA)).toBe(true);
        return Promise.resolve();
      });
      expect(scope.withLeaseCalls.length).toBe(callsBeforeNested);

      // An external poller (empty lease scope) sees lifecycleHeld=true, ownsLifecycle=false,
      // heldByAnotherLifecycle*=true, and outsideLifecycle enters the held branch.
      const detached = await scope.runDetached(async () => {
        const outsideDecision = await guard.outsideLifecycle(
          "seat-a@rig",
          () => Promise.resolve("ran"),
          () => Promise.resolve("held"),
        );
        let checkInputCode: string | null = null;
        try {
          guard.checkInput("seat-a@rig");
        } catch (err) {
          checkInputCode = err instanceof DeliveryGuardError ? err.code : null;
        }
        let checkInputNodeCode: string | null = null;
        try {
          guard.checkInputNode(nodeA, "%1");
        } catch (err) {
          checkInputNodeCode = err instanceof DeliveryGuardError ? err.code : null;
        }
        return {
          owns: guard.ownsLifecycle(nodeA),
          heldByOtherName: guard.heldByAnotherLifecycle("seat-a@rig"),
          heldByOtherNode: guard.heldByAnotherLifecycleNode(nodeA),
          lifecycleHeld: guard.lifecycleHeld(nodeA),
          origin: guard.leaseOrigin("seat-a@rig"),
          outsideDecision,
          checkInputCode,
          checkInputNodeCode,
        };
      });
      expect(detached).toEqual({
        owns: false,
        heldByOtherName: true,
        heldByOtherNode: true,
        lifecycleHeld: true,
        origin: null,
        outsideDecision: "held",
        checkInputCode: "guard_lease_required",
        checkInputNodeCode: "guard_target_changed",
      });

      // Rebinding under the active lifecycle updates the lease target.
      const rebound = makeTarget(nodeA, "seat-a@rig", "%9", "occ-a2");
      targets.set("seat-a@rig", rebound);
      targets.set(nodeA, rebound);
      guard.rebindLifecycle(nodeA);
      expect(() => { guard.checkInputNode(nodeA, "%9"); }).not.toThrow();

      // Inside the lifecycle lease, outsideLifecycle runs fn directly.
      const insideDecision = await guard.outsideLifecycle(
        "seat-a@rig",
        (clear) => Promise.resolve(clear() ? "inside-clear" : "inside-blocked"),
        () => Promise.resolve("held"),
      );
      expect(insideDecision).toBe("inside-clear");
    });

    expect(guard.lifecycleHeld(nodeA)).toBe(false);
    expect(guard.lifecycleHeld(nodeB)).toBe(false);
    expect(guard.lifecycleHeldCount()).toBe(0);
    expect(guard.ownsLifecycle(nodeA)).toBe(false);
  });

  it("deactivates lease and restores scope when operation or humanInput throws", async () => {
    const nodeA = mintNodeId("node-err");
    const target = makeTarget(nodeA, "seat-err@rig");
    const scope = new FakeDeliveryLeaseScope();
    const guard = new SeatDeliveryGuard(fakeStorage(), () => target, scope, c1SystemClock);

    let opLease: DeliveryLease | undefined;
    await expect(
      guard.operation("seat-err@rig", () => {
        opLease = scope.current(nodeA);
        return Promise.reject(new Error("op-boom"));
      }),
    ).rejects.toThrow("op-boom");
    expect(opLease?.active).toBe(false);
    expect(guard.leaseOrigin("seat-err@rig")).toBeNull();

    let humanLease: DeliveryLease | undefined;
    await expect(
      guard.humanInput("seat-err@rig", () => {
        humanLease = scope.current(nodeA);
        return Promise.reject(new Error("human-boom"));
      }),
    ).rejects.toThrow("human-boom");
    expect(humanLease?.active).toBe(false);
    expect(guard.leaseOrigin("seat-err@rig")).toBeNull();
  });

  it("refuses lifecycle promotion with guard_lease_required if a broken scope drops the lease", async () => {
    const nodeA = mintNodeId("node-broken");
    const target = makeTarget(nodeA, "seat-broken@rig");
    const brokenScope: DeliveryLeaseScope = {
      current: () => undefined,
      withLease: (_id, _lease, fn) => fn(),
    };
    const guard = new SeatDeliveryGuard(fakeStorage(), () => target, brokenScope, c1SystemClock);
    await expect(guard.lifecycle([nodeA], () => Promise.resolve("never"))).rejects.toMatchObject({
      code: "guard_lease_required",
    });
  });
});

describe("workspaces-j8q5z: NodeDeliveryLeaseScope adapter (AsyncLocalStorage)", () => {
  it("preserves outer leases across nested multi-seat scopes and restores on return and throw", async () => {
    const scope: NodeDeliveryLeaseScope<string> = new NodeDeliveryLeaseScope();
    const nodeA = mintNodeId("als-a");
    const nodeB = mintNodeId("als-b");

    expect(scope.current(nodeA)).toBeUndefined();
    expect(scope.current(nodeB)).toBeUndefined();

    await scope.withLease(nodeA, "lease-a-outer", async () => {
      expect(scope.current(nodeA)).toBe("lease-a-outer");
      expect(scope.current(nodeB)).toBeUndefined();

      await scope.withLease(nodeB, "lease-b", async () => {
        await Promise.resolve();
        expect(scope.current(nodeA)).toBe("lease-a-outer");
        expect(scope.current(nodeB)).toBe("lease-b");

        // Nested override of nodeA restores outer value even after a thrown error.
        await expect(
          scope.withLease(nodeA, "lease-a-inner", () => {
            expect(scope.current(nodeA)).toBe("lease-a-inner");
            expect(scope.current(nodeB)).toBe("lease-b");
            return Promise.reject(new Error("inner-fail"));
          }),
        ).rejects.toThrow("inner-fail");

        expect(scope.current(nodeA)).toBe("lease-a-outer");
        expect(scope.current(nodeB)).toBe("lease-b");
      });

      expect(scope.current(nodeA)).toBe("lease-a-outer");
      expect(scope.current(nodeB)).toBeUndefined();
    });

    expect(scope.current(nodeA)).toBeUndefined();
    expect(scope.current(nodeB)).toBeUndefined();
  });

  it("isolates concurrent async chains across await boundaries", async () => {
    const scope: NodeDeliveryLeaseScope<string> = new NodeDeliveryLeaseScope();
    const nodeA = mintNodeId("conc-a");
    const nodeB = mintNodeId("conc-b");

    let releaseA!: () => void;
    let releaseB!: () => void;
    const waitA: Promise<void> = new Promise((resolve) => { releaseA = resolve; });
    const waitB: Promise<void> = new Promise((resolve) => { releaseB = resolve; });
    let enteredA!: () => void;
    let enteredB!: () => void;
    const readyA: Promise<void> = new Promise((resolve) => { enteredA = resolve; });
    const readyB: Promise<void> = new Promise((resolve) => { enteredB = resolve; });

    const chainA = scope.withLease(nodeA, "A", async () => {
      enteredA();
      await waitA;
      return { a: scope.current(nodeA), b: scope.current(nodeB) };
    });
    const chainB = scope.withLease(nodeB, "B", async () => {
      enteredB();
      await waitB;
      return { a: scope.current(nodeA), b: scope.current(nodeB) };
    });

    await Promise.all([readyA, readyB]);
    releaseB();
    releaseA();

    expect(await chainA).toEqual({ a: "A", b: undefined });
    expect(await chainB).toEqual({ a: undefined, b: "B" });
  });

  it("keeps real timer-driven pollers outside an active lifecycle lease (ownsLifecycle=false, lifecycleHeld=true)", async () => {
    const nodeA = mintNodeId("poller-a");
    const target = makeTarget(nodeA, "poller-a@rig", "%4", "occ-p1");
    const guard = new SeatDeliveryGuard(fakeStorage(), () => target, new NodeDeliveryLeaseScope(), c1SystemClock);

    let lifecycleEntered!: () => void;
    const entered: Promise<void> = new Promise((resolve) => { lifecycleEntered = resolve; });
    let pollerDone!: () => void;
    const polled: Promise<void> = new Promise((resolve) => { pollerDone = resolve; });

    // Start an external timer BEFORE entering guard.lifecycle — matching a background poller
    // like SeatIdentityReconciler whose async context is the daemon's root, not the lifecycle call.
    let pollerObservation: {
      ownsLifecycle: boolean;
      heldByAnotherLifecycle: boolean;
      heldByAnotherLifecycleNode: boolean;
      lifecycleHeld: boolean;
      leaseOrigin: "automatic" | "human" | null;
      outsideLifecycle: string;
    } | undefined;

    const timer = setInterval(() => {
      if (!guard.lifecycleHeld(nodeA) || pollerObservation !== undefined) return;
      void (async () => {
        const outsideLifecycle = await guard.outsideLifecycle(
          "poller-a@rig",
          () => Promise.resolve("ran"),
          () => Promise.resolve("held"),
        );
        pollerObservation = {
          ownsLifecycle: guard.ownsLifecycle(nodeA),
          heldByAnotherLifecycle: guard.heldByAnotherLifecycle("poller-a@rig"),
          heldByAnotherLifecycleNode: guard.heldByAnotherLifecycleNode(nodeA),
          lifecycleHeld: guard.lifecycleHeld(nodeA),
          leaseOrigin: guard.leaseOrigin("poller-a@rig"),
          outsideLifecycle,
        };
        clearInterval(timer);
        pollerDone();
      })();
    }, 5);

    try {
      let insideObservation: {
        ownsLifecycle: boolean;
        heldByAnotherLifecycle: boolean;
        heldByAnotherLifecycleNode: boolean;
        lifecycleHeld: boolean;
        leaseOrigin: "automatic" | "human" | null;
      } | undefined;

      await guard.lifecycle([nodeA], async () => {
        insideObservation = {
          ownsLifecycle: guard.ownsLifecycle(nodeA),
          heldByAnotherLifecycle: guard.heldByAnotherLifecycle("poller-a@rig"),
          heldByAnotherLifecycleNode: guard.heldByAnotherLifecycleNode(nodeA),
          lifecycleHeld: guard.lifecycleHeld(nodeA),
          leaseOrigin: guard.leaseOrigin("poller-a@rig"),
        };
        lifecycleEntered();
        await polled;
      });

      await entered;
      expect(insideObservation).toEqual({
        ownsLifecycle: true,
        heldByAnotherLifecycle: false,
        heldByAnotherLifecycleNode: false,
        lifecycleHeld: true,
        leaseOrigin: "automatic",
      });
      expect(pollerObservation).toEqual({
        ownsLifecycle: false,
        heldByAnotherLifecycle: true,
        heldByAnotherLifecycleNode: true,
        lifecycleHeld: true,
        leaseOrigin: null,
        outsideLifecycle: "held",
      });
      expect(guard.lifecycleHeld(nodeA)).toBe(false);
    } finally {
      clearInterval(timer);
    }
  });
});

describe("workspaces-j8q5z: composition root wiring", () => {
  it("composeSeatDeliveryGuard wires NodeDeliveryLeaseScope by default and accepts an injected DeliveryLeaseScope", async () => {
    const db = createDb(":memory:");
    migrate(db, ALL_MIGRATIONS);
    try {
      const nodeA = mintNodeId("comp-a");
      const target = makeTarget(nodeA, "comp-a@rig");
      const fake = new FakeDeliveryLeaseScope();
      const customGuard = composeSeatDeliveryGuard(db, () => target, undefined, undefined, fake);
      await customGuard.operation("comp-a@rig", () => {
        expect(customGuard.leaseOrigin("comp-a@rig")).toBe("automatic");
        return Promise.resolve();
      });
      expect(fake.withLeaseCalls).toEqual([nodeA]);

      const defaultGuard = composeSeatDeliveryGuard(db, () => target);
      await defaultGuard.operation("comp-a@rig", () => {
        expect(defaultGuard.leaseOrigin("comp-a@rig")).toBe("automatic");
        return Promise.resolve();
      });
    } finally {
      db.close();
    }
  });

  it("startup.ts explicitly imports and passes NodeDeliveryLeaseScope at the composition root", () => {
    const startupPath = fileURLToPath(new URL("../src/startup.ts", import.meta.url));
    const source = readFileSync(startupPath, "utf8");
    expect(source).toMatch(/import\s*\{\s*NodeDeliveryLeaseScope\s*\}\s*from\s*["']\.\/adapters\/node-delivery-lease-scope\.js["']/);
    expect(source).toMatch(/composeSeatDeliveryGuard\([\s\S]*?new\s+NodeDeliveryLeaseScope\(\)/);
  });
});
