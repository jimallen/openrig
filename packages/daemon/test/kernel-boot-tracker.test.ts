// V0.3.1 slice 05 kernel-rig-as-default — forward-fix #3 architectural.
//
// KernelBootTracker unit tests. Tracker is the observable state surface
// for the background kernel-boot; getStatus() projects from the tracker's
// own state machine + the sessions table for agents[]. The bootstrap
// promise is fire-and-forget; tests synthesize promises directly so the
// orchestration aspects (probe / variant pick) are out of scope here.

import { describe, expect, it, vi } from "vitest";
import { KernelBootTracker } from "../src/domain/kernel-boot-tracker.js";
import { systemClock } from "../src/adapters/system-clock.js";
import type { EventBus } from "../src/domain/event-bus.js";
import type { SessionRecords } from "../src/domain/session-records.js";
import type { RigRepository } from "../src/domain/rig-repository.js";
import type { BootstrapResult } from "../src/domain/bootstrap-orchestrator.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { instantOf, timeTextOf, type Clock } from "../src/domain/time-values.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { must } from "./helpers/must.js";

// A session row as the registry returns it. Each defaults to its own node (named after the session) unless
// nodeId says otherwise; rows are created in array order.
interface FakeSession {
  sessionName: string;
  runtime?: string;
  startupStatus: string;
  nodeId?: string;
}

const nodeOf = (s: FakeSession) => s.nodeId ?? s.sessionName;

// A node row as getRig returns it, independent of the session rows, so a node can have no session. logicalId
// is the spec's `pod.member`; the runtime lives on the node row.
interface FakeNode {
  id: string;
  logicalId: string;
  runtime?: string;
}

type RigRow = ReturnType<RigRepository["listRigs"]>[number];
type NodeRow = NonNullable<ReturnType<RigRepository["getRig"]>>["nodes"][number];
type SessionRow = ReturnType<SessionRecords["sessionsOfRig"]>[number];

function makeRigRepo(
  rigs: { id: string; name: string; archived?: boolean }[],
  nodesByRig: Record<string, FakeNode[]> = {},
): RigRepository {
  const toRig = (r: { id: string; name: string; archived?: boolean }) => {
    const rig = stubOf<RigRow>({ id: mintRigId(r.id), name: r.name });
    Reflect.set(rig, "archivedAt", r.archived ? timeTextOf("2026-10-08T00:00:00Z") : null);
    return rig;
  };
  return stubOf<RigRepository>({
    listRigs: () => rigs.map(toRig),
    findRigsByName: (name: string) => rigs.filter((r) => r.name === name).map(toRig),
    findUnarchivedRigsByName: (name: string) => rigs.filter((r) => r.name === name && !r.archived).map(toRig),
    getRig: (rigId: string) => {
      const found = rigs.find((r) => r.id === rigId);
      return found ? {
        rig: toRig(found),
        nodes: (nodesByRig[rigId] ?? []).map((n) => stubOf<NodeRow>({ id: mintNodeId(n.id), logicalId: mintLogicalId(n.logicalId), runtime: n.runtime ?? null })),
        edges: [],
      } : null;
    },
  });
}

function makeSessionRecords(sessionsByRig: Record<string, FakeSession[]>): SessionRecords {
  return stubOf<SessionRecords>({
    sessionsOfRig: (rigId: string) => (sessionsByRig[rigId] ?? []).map((s, i) => stubOf<SessionRow>({
      sessionName: mintSessionName(s.sessionName),
      startupStatus: s.startupStatus as SessionRow["startupStatus"],
      nodeId: mintNodeId(nodeOf(s)),
      id: `session-${String(i).padStart(3, "0")}`,
      createdAt: timeTextOf(`2026-10-08T00:00:${String(i).padStart(2, "0")}Z`),
    })),
  });
}

function makeEventBus(): { bus: EventBus; emitted: { type: string }[] } {
  const emitted: { type: string }[] = [];
  const bus = stubOf<EventBus>({
    emit: (event) => {
      emitted.push(event);
      return stubOf<ReturnType<EventBus["emit"]>>({});
    },
  });
  return { bus, emitted };
}

async function flush(): Promise<void> {
  await new Promise<void>((r) => setImmediate(r));
}

it("records boot and failure wall times from the supplied clock", async () => {
  const now = vi.fn(() => instantOf(new Date("2001-02-03T04:05:06.000Z")));
  const clock: Clock = { now };
  const tracker = new KernelBootTracker({ clock,
    eventBus: makeEventBus().bus,
    sessionRecords: makeSessionRecords({}),
    rigRepo: makeRigRepo([]),
    degradedTimeoutMs: 0,
  });
  tracker.startBooting("rig.yaml", Promise.reject(new Error("boot failed")));
  expect(tracker.getStatus().firstUnreadySince).toBe("2001-02-03T04:05:06.000Z");
  await flush();
  expect(tracker.getStatus().kernelState).toBe("bootstrap_failed");
  expect(now).toHaveBeenCalledTimes(2);
  tracker.stop();
});

it("reads the clock when bootstrap returns errors and when a degraded timer fires", async () => {
  const now = vi.fn(() => instantOf(new Date("2001-02-03T04:05:06.000Z")));
  const failed = new KernelBootTracker({ clock: { now }, eventBus: makeEventBus().bus,
    sessionRecords: makeSessionRecords({}), rigRepo: makeRigRepo([]), degradedTimeoutMs: 0 });
  failed.startBooting("rig.yaml", Promise.resolve({ runId: "t", status: "failed", stages: [], errors: ["boot failed"], warnings: [] }));
  await flush();
  expect(failed.getStatus().kernelState).toBe("bootstrap_failed");
  expect(now).toHaveBeenCalledTimes(2);
  failed.stop();

  const degraded = new KernelBootTracker({ clock: { now }, eventBus: makeEventBus().bus,
    sessionRecords: makeSessionRecords({}), rigRepo: makeRigRepo([]), degradedTimeoutMs: 10 });
  const blocked: Promise<BootstrapResult> = new Promise(() => { return; });
  degraded.startBooting("rig.yaml", blocked);
  await new Promise((resolve) => setTimeout(resolve, 30));
  expect(degraded.getStatus().kernelState).toBe("degraded");
  expect(now).toHaveBeenCalledTimes(4);
  degraded.stop();
});

describe("KernelBootTracker — initial state", () => {
  it("defaults to skipped with empty agents until set otherwise", () => {
    const tracker = new KernelBootTracker({ clock: systemClock,
      eventBus: makeEventBus().bus,
      sessionRecords: makeSessionRecords({}),
      rigRepo: makeRigRepo([]),
    });
    const status = tracker.getStatus();
    expect(status.kernelState).toBe("skipped");
    expect(status.agents).toEqual([]);
    expect(status.firstUnreadySince).toBeNull();
    expect(status.variant).toBeNull();
    tracker.stop();
  });

  it("setSkipped records the reason in detail", () => {
    const tracker = new KernelBootTracker({ clock: systemClock,
      eventBus: makeEventBus().bus,
      sessionRecords: makeSessionRecords({}),
      rigRepo: makeRigRepo([]),
    });
    tracker.setSkipped("OPENRIG_NO_KERNEL=1");
    const status = tracker.getStatus();
    expect(status.kernelState).toBe("skipped");
    expect(status.detail).toBe("OPENRIG_NO_KERNEL=1");
  });

  it("setAuthBlocked / setSpecMissing transition to the matching state with detail", () => {
    const tracker = new KernelBootTracker({ clock: systemClock,
      eventBus: makeEventBus().bus,
      sessionRecords: makeSessionRecords({}),
      rigRepo: makeRigRepo([]),
    });
    tracker.setAuthBlocked("Error: ...");
    expect(tracker.getStatus().kernelState).toBe("auth_blocked");
    expect(tracker.getStatus().detail).toBe("Error: ...");

    tracker.setSpecMissing("/fake/path");
    expect(tracker.getStatus().kernelState).toBe("spec_missing");
    expect(tracker.getStatus().detail).toBe("/fake/path");
  });
});

describe("KernelBootTracker — agent readiness aggregation", () => {
  it("getStatus aggregates ready when every kernel agent reaches startup_status=ready", async () => {
    const rigId = "rig-kernel-1";
    const tracker = new KernelBootTracker({ clock: systemClock,
      eventBus: makeEventBus().bus,
      sessionRecords: makeSessionRecords({
        [rigId]: [
          { sessionName: "advisor-lead@kernel", runtime: "claude-code", startupStatus: "ready" },
          { sessionName: "operator-agent@kernel", runtime: "codex", startupStatus: "ready" },
          { sessionName: "queue-worker@kernel", runtime: "codex", startupStatus: "ready" },
        ],
      }),
      rigRepo: makeRigRepo([{ id: rigId, name: "kernel" }]),
      degradedTimeoutMs: 0,
    });
    tracker.startBooting("rig.yaml", Promise.resolve({
      runId: "t", status: "completed", stages: [], errors: [], warnings: [],
    }));
    await flush();
    const status = tracker.getStatus();
    expect(status.kernelState).toBe("ready");
    expect(status.agents).toHaveLength(3);
    expect(status.firstUnreadySince).toBeNull();
    tracker.stop();
  });

  it("getStatus aggregates partial_ready when some agents are ready and others are pending", async () => {
    const rigId = "rig-kernel-2";
    const tracker = new KernelBootTracker({ clock: systemClock,
      eventBus: makeEventBus().bus,
      sessionRecords: makeSessionRecords({
        [rigId]: [
          { sessionName: "advisor-lead@kernel", runtime: "claude-code", startupStatus: "ready" },
          { sessionName: "operator-agent@kernel", runtime: "codex", startupStatus: "pending" },
        ],
      }),
      rigRepo: makeRigRepo([{ id: rigId, name: "kernel" }]),
      degradedTimeoutMs: 0,
    });
    tracker.startBooting("rig.yaml", Promise.resolve({
      runId: "t", status: "completed", stages: [], errors: [], warnings: [],
    }));
    await flush();
    expect(tracker.getStatus().kernelState).toBe("partial_ready");
    tracker.stop();
  });

  it("getStatus stays booting while ALL agents are pending after bootstrap completes", async () => {
    const rigId = "rig-kernel-3";
    const tracker = new KernelBootTracker({ clock: systemClock,
      eventBus: makeEventBus().bus,
      sessionRecords: makeSessionRecords({
        [rigId]: [
          { sessionName: "advisor-lead@kernel", runtime: "claude-code", startupStatus: "pending" },
        ],
      }),
      rigRepo: makeRigRepo([{ id: rigId, name: "kernel" }]),
      degradedTimeoutMs: 0,
    });
    tracker.startBooting("rig.yaml", Promise.resolve({
      runId: "t", status: "completed", stages: [], errors: [], warnings: [],
    }));
    await flush();
    expect(tracker.getStatus().kernelState).toBe("booting");
    tracker.stop();
  });

  it("propagates startup_status from sessions table into agents[]", async () => {
    const rigId = "rig-kernel-4";
    const tracker = new KernelBootTracker({ clock: systemClock,
      eventBus: makeEventBus().bus,
      sessionRecords: makeSessionRecords({
        [rigId]: [
          { sessionName: "operator-agent@kernel", runtime: "codex", startupStatus: "failed" },
          { sessionName: "advisor-lead@kernel", runtime: "claude-code", startupStatus: "attention_required" },
        ],
      }),
      rigRepo: makeRigRepo([{ id: rigId, name: "kernel" }]),
      degradedTimeoutMs: 0,
    });
    tracker.startBooting("rig.yaml", Promise.resolve({
      runId: "t", status: "completed", stages: [], errors: [], warnings: [],
    }));
    await flush();
    const agents = tracker.getStatus().agents;
    expect(agents).toHaveLength(2);
    expect(agents.find((a) => a.sessionName === "operator-agent@kernel")?.startupStatus).toBe("failed");
    expect(agents.find((a) => a.sessionName === "advisor-lead@kernel")?.startupStatus).toBe("attention_required");
    tracker.stop();
  });
});

describe("KernelBootTracker — bootstrap result transitions", () => {
  it("onBootstrapComplete with errors transitions to bootstrap_failed", async () => {
    const tracker = new KernelBootTracker({ clock: systemClock,
      eventBus: makeEventBus().bus,
      sessionRecords: makeSessionRecords({}),
      rigRepo: makeRigRepo([]),
      degradedTimeoutMs: 0,
    });
    tracker.startBooting("rig.yaml", Promise.resolve({
      runId: "t", status: "failed", stages: [], errors: ["preflight: tmux missing"], warnings: [],
    }));
    await flush();
    const status = tracker.getStatus();
    expect(status.kernelState).toBe("bootstrap_failed");
    expect(status.detail).toContain("tmux missing");
    tracker.stop();
  });

  it("onBootstrapError (promise rejection) transitions to bootstrap_failed with thrown message", async () => {
    const tracker = new KernelBootTracker({ clock: systemClock,
      eventBus: makeEventBus().bus,
      sessionRecords: makeSessionRecords({}),
      rigRepo: makeRigRepo([]),
      degradedTimeoutMs: 0,
    });
    tracker.startBooting("rig.yaml", Promise.reject(new Error("network blip")));
    await flush();
    const status = tracker.getStatus();
    expect(status.kernelState).toBe("bootstrap_failed");
    expect(status.detail).toBe("network blip");
    tracker.stop();
  });
});

describe("KernelBootTracker — degraded timer telemetry", () => {
  it("emits kernel.agent.degraded exactly once when boot stays unready past the timer", async () => {
    const { bus, emitted } = makeEventBus();
    const tracker = new KernelBootTracker({ clock: systemClock,
      eventBus: bus,
      sessionRecords: makeSessionRecords({}),
      rigRepo: makeRigRepo([]),
      degradedTimeoutMs: 10,
    });
    // Promise that never resolves keeps tracker in booting state past the timer
    const blocked: Promise<BootstrapResult> = new Promise(() => { return; });
    tracker.startBooting("rig.yaml", blocked);
    expect(tracker.getStatus().kernelState).toBe("booting");

    await new Promise((r) => setTimeout(r, 30));
    const degraded = emitted.filter((e) => e.type === "kernel.agent.degraded");
    expect(degraded).toHaveLength(1);
    expect(tracker.getStatus().kernelState).toBe("degraded");

    // Subsequent reads should not re-emit even if checkDegraded ran again
    await new Promise((r) => setTimeout(r, 30));
    expect(emitted.filter((e) => e.type === "kernel.agent.degraded")).toHaveLength(1);
    tracker.stop();
  });

  it("does NOT emit degraded when at least one agent is ready before the timer fires", async () => {
    const { bus, emitted } = makeEventBus();
    const rigId = "rig-kernel-fast";
    const tracker = new KernelBootTracker({ clock: systemClock,
      eventBus: bus,
      sessionRecords: makeSessionRecords({
        [rigId]: [{ sessionName: "advisor-lead@kernel", runtime: "claude-code", startupStatus: "ready" }],
      }),
      rigRepo: makeRigRepo([{ id: rigId, name: "kernel" }]),
      degradedTimeoutMs: 50,
    });
    tracker.startBooting("rig.yaml", Promise.resolve({
      runId: "t", status: "completed", stages: [], errors: [], warnings: [],
    }));
    await flush();
    expect(tracker.getStatus().kernelState).toBe("ready");

    await new Promise((r) => setTimeout(r, 80));
    expect(emitted.filter((e) => e.type === "kernel.agent.degraded")).toHaveLength(0);
    tracker.stop();
  });

  it("stop() cancels the degraded timer (idempotent)", async () => {
    const { bus, emitted } = makeEventBus();
    const tracker = new KernelBootTracker({ clock: systemClock,
      eventBus: bus,
      sessionRecords: makeSessionRecords({}),
      rigRepo: makeRigRepo([]),
      degradedTimeoutMs: 10,
    });
    const blocked: Promise<BootstrapResult> = new Promise(() => { return; });
    tracker.startBooting("rig.yaml", blocked);
    tracker.stop();
    tracker.stop(); // idempotent
    await new Promise((r) => setTimeout(r, 30));
    expect(emitted.filter((e) => e.type === "kernel.agent.degraded")).toHaveLength(0);
  });
});

describe("KernelBootTracker — sessionRecords error handling", () => {
  it("getStatus returns empty agents[] when sessionRecords throws (no 500)", () => {
    const throwingRecords: SessionRecords = stubOf<SessionRecords>({
      sessionsOfRig: vi.fn(() => {
        throw new Error("DB connection lost");
      }),
    });
    const rigId = "rig-kernel-broken";
    const tracker = new KernelBootTracker({ clock: systemClock,
      eventBus: makeEventBus().bus,
      sessionRecords: throwingRecords,
      rigRepo: makeRigRepo([{ id: rigId, name: "kernel" }]),
      degradedTimeoutMs: 0,
    });
    const status = tracker.getStatus();
    expect(status.agents).toEqual([]);
    expect(status.kernelState).toBe("skipped");
    tracker.stop();
  });
});

describe("KernelBootTracker — recovery after a boot failure (#1042)", () => {
  const failedBoot = (): Promise<BootstrapResult> => Promise.resolve({
    runId: "t", status: "failed", stages: [], errors: ["startup gate timed out after 30s"], warnings: [],
  });
  // The seats the kernel spec declares, and their nodes.
  const expected = ["operator.agent", "queue.worker"];
  const operatorNode: FakeNode = { id: "node-operator", logicalId: "operator.agent", runtime: "claude-code" };
  const queueNode: FakeNode = { id: "node-queue", logicalId: "queue.worker", runtime: "codex" };

  function failedTracker(rigId: string, nodes: FakeNode[], sessions: FakeSession[], seats: readonly string[] | null | undefined) {
    const tracker = new KernelBootTracker({ clock: systemClock,
      eventBus: makeEventBus().bus,
      sessionRecords: makeSessionRecords({ [rigId]: sessions }),
      rigRepo: makeRigRepo([{ id: rigId, name: "kernel" }], { [rigId]: nodes }),
      degradedTimeoutMs: 0,
    });
    tracker.startBooting("rig.yaml", failedBoot(), seats);
    return tracker;
  }

  it("reports ready once every expected seat is ready, keeping the failure as history", async () => {
    const sessions: FakeSession[] = [
      { sessionName: "operator-agent@kernel", startupStatus: "ready", nodeId: "node-operator" },
      { sessionName: "queue-worker@kernel", startupStatus: "attention_required", nodeId: "node-queue" },
    ];
    const tracker = failedTracker("rig-kernel-recovered", [operatorNode, queueNode], sessions, expected);
    await flush();
    expect(tracker.getStatus()).toMatchObject({ kernelState: "bootstrap_failed", lastBootFailure: null });

    must(sessions[1]).startupStatus = "ready"; // the gate was resolved, as with `rig seat continue`
    const status = tracker.getStatus();
    expect(status.kernelState).toBe("ready");
    expect(status.detail).toBeNull();
    expect(status.firstUnreadySince).toBeNull();
    expect(status.lastBootFailure).toMatchObject({ state: "bootstrap_failed", detail: "startup gate timed out after 30s" });
    expect(status.lastBootFailure?.at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    tracker.stop();
  });

  it("keeps the failure current while any expected seat is not ready", async () => {
    const tracker = failedTracker("rig-kernel-still-failed", [operatorNode, queueNode], [
      { sessionName: "operator-agent@kernel", startupStatus: "ready", nodeId: "node-operator" },
      { sessionName: "queue-worker@kernel", startupStatus: "failed", nodeId: "node-queue" },
    ], expected);
    await flush();
    const status = tracker.getStatus();
    expect(status.kernelState).toBe("bootstrap_failed");
    expect(status.detail).toBe("startup gate timed out after 30s");
    expect(status.lastBootFailure).toBeNull();
    tracker.stop();
  });

  it("keeps the failure current when a kernel node has no session row", async () => {
    // Two kernel nodes, one ready session: the add-member path creates the node before the failure.
    const tracker = failedTracker("rig-kernel-no-session", [operatorNode, queueNode], [
      { sessionName: "operator-agent@kernel", startupStatus: "ready", nodeId: "node-operator" },
    ], expected);
    await flush();
    const status = tracker.getStatus();
    expect(status.agents).toHaveLength(1);
    expect(status.kernelState).toBe("bootstrap_failed");
    expect(status.detail).toBe("startup gate timed out after 30s");
    expect(status.lastBootFailure).toBeNull();
    tracker.stop();
  });

  it("keeps the failure current when an expected member has no node", async () => {
    // The member failed before its node was created, so only the operator seat exists, and it is ready.
    const tracker = failedTracker("rig-kernel-no-node", [operatorNode], [
      { sessionName: "operator-agent@kernel", startupStatus: "ready", nodeId: "node-operator" },
    ], expected);
    await flush();
    expect(tracker.getStatus()).toMatchObject({ kernelState: "bootstrap_failed", lastBootFailure: null });
    tracker.stop();
  });

  it("keeps the failure current when the expected roster is unknown, even with every seat ready", async () => {
    for (const seats of [undefined, null, []]) {
      const tracker = failedTracker("rig-kernel-unknown-roster", [operatorNode, queueNode], [
        { sessionName: "operator-agent@kernel", startupStatus: "ready", nodeId: "node-operator" },
        { sessionName: "queue-worker@kernel", startupStatus: "ready", nodeId: "node-queue" },
      ], seats);
      await flush();
      expect(tracker.getStatus()).toMatchObject({ kernelState: "bootstrap_failed", lastBootFailure: null });
      tracker.stop();
    }
  });

  describe("after a degraded boot", () => {
    async function degradedTracker(rigId: string, nodes: FakeNode[], sessions: FakeSession[]) {
      let finish!: () => void;
      const boot: Promise<BootstrapResult> = new Promise((resolve) => { finish = () => { resolve({ runId: "t", status: "completed", stages: [], errors: [], warnings: [] }); }; });
      const tracker = new KernelBootTracker({ clock: systemClock,
        eventBus: makeEventBus().bus,
        sessionRecords: makeSessionRecords({ [rigId]: sessions }),
        rigRepo: makeRigRepo([{ id: rigId, name: "kernel" }], { [rigId]: nodes }),
        degradedTimeoutMs: 10,
      });
      tracker.startBooting("rig.yaml", boot, expected);
      await new Promise((r) => setTimeout(r, 30));
      expect(tracker.getStatus().kernelState).toBe("degraded");
      finish();
      await flush();
      return tracker;
    }

    it("reports ready once every expected seat is ready", async () => {
      const sessions: FakeSession[] = [
        { sessionName: "operator-agent@kernel", startupStatus: "pending", nodeId: "node-operator" },
        { sessionName: "queue-worker@kernel", startupStatus: "pending", nodeId: "node-queue" },
      ];
      const tracker = await degradedTracker("rig-kernel-degraded", [operatorNode, queueNode], sessions);
      for (const s of sessions) s.startupStatus = "ready";
      expect(tracker.getStatus()).toMatchObject({ kernelState: "ready", lastBootFailure: { state: "degraded" } });
      tracker.stop();
    });

    it("stays degraded while a kernel node has no session row", async () => {
      const sessions: FakeSession[] = [{ sessionName: "operator-agent@kernel", startupStatus: "pending", nodeId: "node-operator" }];
      const tracker = await degradedTracker("rig-kernel-degraded-no-session", [operatorNode, queueNode], sessions);
      must(sessions[0]).startupStatus = "ready";
      expect(tracker.getStatus()).toMatchObject({ kernelState: "degraded", lastBootFailure: null });
      tracker.stop();
    });
  });
});

describe("KernelBootTracker — one entry per kernel seat (#1042)", () => {
  it("lists each seat once, from its newest session row, with the node's runtime, and skips archived kernels", async () => {
    const rigId = "rig-kernel-current";
    const sessions: FakeSession[] = [
      { sessionName: "operator-agent@kernel", startupStatus: "attention_required", nodeId: "node-operator" },
      { sessionName: "queue-worker@kernel", startupStatus: "ready", nodeId: "node-queue" },
      // A relaunch or `rig seat continue` adds a newer session row for the same node.
      { sessionName: "operator-agent@kernel", startupStatus: "ready", nodeId: "node-operator" },
    ];
    const archived: FakeSession[] = [{ sessionName: "operator-agent@kernel", startupStatus: "failed", nodeId: "node-old" }];
    const tracker = new KernelBootTracker({ clock: systemClock,
      eventBus: makeEventBus().bus,
      sessionRecords: makeSessionRecords({ [rigId]: sessions, "rig-kernel-archived": archived }),
      rigRepo: makeRigRepo([{ id: "rig-kernel-archived", name: "kernel", archived: true }, { id: rigId, name: "kernel" }], {
        [rigId]: [
          { id: "node-operator", logicalId: "operator.agent", runtime: "claude-code" },
          { id: "node-queue", logicalId: "queue.worker", runtime: "codex" },
        ],
        "rig-kernel-archived": [{ id: "node-old", logicalId: "operator.agent", runtime: "claude-code" }],
      }),
      degradedTimeoutMs: 0,
    });
    tracker.startBooting("rig.yaml", Promise.resolve({ runId: "t", status: "completed", stages: [], errors: [], warnings: [] }));
    await flush();
    const status = tracker.getStatus();
    expect(status.agents).toEqual([
      { sessionName: "operator-agent@kernel", runtime: "claude-code", startupStatus: "ready" },
      { sessionName: "queue-worker@kernel", runtime: "codex", startupStatus: "ready" },
    ]);
    expect(status.kernelState).toBe("ready");
    tracker.stop();
  });
});
