import type { RigRecordTransitions } from "../src/domain/rig-record-lifecycle.js";
import { describe, expect, it, vi } from "vitest";
import { RigInstantiator } from "../src/domain/rigspec-instantiator.js";
import type { RigMaterializationStore } from "../src/domain/rig-materialization-store.js";
import type { RigRepository } from "../src/domain/rig-repository.js";
import type { RigSpecPreflight } from "../src/domain/rigspec-preflight.js";
import type { RunningNameFacts } from "../src/domain/running-name-guard.js";
import type { SeatInventory } from "../src/domain/node-inventory.js";
import type { SessionRegistry } from "../src/domain/session-registry.js";
import type { SessionRecords } from "../src/domain/session-records.js";
import type { EventBus } from "../src/domain/event-bus.js";
import type { NodeLauncher } from "../src/domain/node-launcher.js";
import type { Binding, Session } from "../src/domain/types.js";
import type { PersistedEvent } from "../src/domain/rig-event-types.js";
import { rigId } from "../src/domain/rig-id.js";
import { nodeId } from "../src/domain/node-id.js";
import { sessionName } from "../src/domain/session-name.js";
import { stubOf } from "./helpers/tmux-stub.js";

describe("rig materialization through its domain port", () => {
  it("hands topology to the store before launch and records the session restore policy", async () => {
    const rig = rigId("rig-one");
    const node = nodeId("node-one");
    const order: string[] = [];
    const createRigWithTopology = vi.fn<RigMaterializationStore["createRigWithTopology"]>(() => {
      order.push("materialize");
      return { rigId: rig, nodeIds: { worker: node } };
    });
    const setRestorePolicy = vi.fn(() => { order.push("policy"); });
    const instantiator = new RigInstantiator({
      materialization: { createRigWithTopology },
      restorePolicyWriter: { setRestorePolicy },
      rigRepo: stubOf<RigRepository>({ findRigsByName: () => [] }),
      rigRecordTransitions: stubOf<Pick<RigRecordTransitions, "delete" | "imported">>({ imported: (id, roster, spec) => {
        order.push(`commit:imported:${id}:${roster.join(",")}:${spec.name}@${spec.version}`);
        return [stubOf<PersistedEvent>({ type: "topology.roster_recorded" }), stubOf<PersistedEvent>({ type: "rig.imported" })];
      } }),
      preflight: stubOf<RigSpecPreflight>({ check: () => Promise.resolve({ ready: true, errors: [], warnings: [] }) }),
      inventory: stubOf<SeatInventory>({}), runningNameFacts: stubOf<RunningNameFacts>({}),
      sessionRegistry: stubOf<SessionRegistry>({}),
      sessionRecords: stubOf<SessionRecords>({ sessionsOfRig: () => [stubOf<Session>({ id: "session-one", nodeId: node })] }),
      eventBus: stubOf<EventBus>({ notifySubscribers: (event) => { order.push(`notify:${event.type}`); } }),
      nodeLauncher: stubOf<NodeLauncher>({ launchNode: () => {
        order.push("launch");
        return Promise.resolve({ ok: true, sessionName: sessionName("worker@rig"), session: stubOf<Session>({}), binding: stubOf<Binding>({}) });
      } }),
    });
    const result = await instantiator.instantiate({ schemaVersion: 1, name: "rig", version: "1", nodes: [
      { id: "worker", runtime: "codex", restorePolicy: "checkpoint_only" },
    ], edges: [] }, { nonInterruptive: true });
    expect(result.ok).toBe(true);
    expect(createRigWithTopology).toHaveBeenCalledOnce();
    expect(createRigWithTopology.mock.calls[0]?.[0]).toMatchObject({ name: "rig", nonInterruptive: true,
      nodes: [{ logicalId: "worker", options: { runtime: "codex", restorePolicy: "checkpoint_only" } }], edges: [] });
    expect(setRestorePolicy).toHaveBeenCalledWith("session-one", "checkpoint_only");
    // workspaces-43k2.34: the roster and rig.imported are one commit, after the launches, and their subscribers are told after it.
    expect(order).toEqual(["materialize", "launch", "policy", "commit:imported:rig-one:node-one:rig@1", "notify:topology.roster_recorded", "notify:rig.imported"]);
    expect(result.ok && result.result.warnings).toBeUndefined();
  });
});
