import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
  ATTENTION_DEPENDENTS_LIMIT,
  ATTENTION_HEALTH_LIMIT,
  ATTENTION_MISSIONS_LIMIT,
  ATTENTION_QUEUE_LIMIT,
  ATTENTION_WORKFLOWS_LIMIT,
  ATTENTION_WORKFLOW_TRAIL_LIMIT,
  AttentionProjectionService,
} from "../src/domain/attention-projection-service.js";
import type {
  AttentionBoard,
  AttentionHealthPort,
  AttentionProjectionDeps,
  AttentionQueuePort,
  AttentionSeatInventoryPort,
  AttentionWorkflowInstancesPort,
  AttentionWorkflowStepTrailsPort,
} from "../src/domain/attention-board.js";
import type { QueueItem } from "../src/domain/queue-repository.js";
import { qitemId as mintQitemId } from "../src/domain/qitem-id.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { instantOf, storedTimeOf, type Clock } from "../src/domain/time-values.js";
import type { NodeInventoryEntry } from "../src/domain/node-inventory-types.js";
import { projectMission } from "../src/domain/workspace/project-read.js";
import type { ProjectRead, ProjectReader } from "../src/domain/workspace/ports.js";
import type { ProofReadFs } from "../src/domain/proof/ports.js";
import type { StoredWorkflowInstance } from "../src/domain/workflow/workflow-instances.js";
import type { StoredStepTrail } from "../src/domain/workflow/workflow-step-trails.js";
import type { HealthRecord, HealthSourceCoverage } from "../src/domain/health/ports.js";
import { HEALTH_RECORD_SCHEMA, isMaterialHealthRecord } from "../src/domain/health/health-projection.js";
import { healthScopeWords } from "../src/domain/health/health-scope-words.js";

const FIXED_NOW = "2026-12-19T01:00:00.000Z";
const FIXED_CLOCK: Clock = { now: () => instantOf(new Date(FIXED_NOW)) };

function makeQueueItem(overrides: Partial<QueueItem> & { qitemId: QueueItem["qitemId"] }): QueueItem {
  return {
    tsCreated: "2026-12-19T00:00:00.000Z",
    tsUpdated: "2026-12-19T00:30:00.000Z",
    sourceSession: "author@rig",
    destinationSession: "human@kernel",
    state: "pending",
    priority: "urgent",
    tier: null,
    tags: null,
    blockedOn: null,
    handedOffTo: null,
    handedOffFrom: null,
    expiresAt: null,
    chainOfRecord: null,
    body: "Please approve this decision.",
    summary: "Approve decision",
    evidenceRef: null,
    closureReason: null,
    closureTarget: null,
    closureRequiredAt: null,
    claimedAt: null,
    lastNudgeAttempt: null,
    lastNudgeResult: null,
    lastNudgeWireResult: null,
    lastHeartbeat: null,
    resolution: null,
    targetRepo: null,
    ...overrides,
  };
}

function makeMemoryReader(entries: {
  dirs?: Record<string, { name: string; kind: "file" | "directory" | "other" }[]>;
  files?: Record<string, string>;
  realPaths?: Record<string, string>;
}): ProjectReader {
  const dirs = entries.dirs ?? {};
  const files = entries.files ?? {};
  const realPaths = entries.realPaths ?? {};
  return {
    realPath: (target: string) => {
      if (target in realPaths) return realPaths[target];
      if (target in dirs || target in files) return target;
      return undefined;
    },
    exists: (target: string) => target in files || target in dirs,
    readBytes: (target: string) => {
      const content = files[target];
      if (content === undefined) return { kind: "unreadable", absent: true, message: `missing: ${target}` };
      return { kind: "read", bytes: new TextEncoder().encode(content) };
    },
    readDirectory: (target: string) => {
      const listing = dirs[target];
      if (!listing) return { kind: "unreadable", absent: true, message: `missing dir: ${target}` };
      return { kind: "listed", entries: listing };
    },
  };
}

function makeMemoryProofFs(files: Record<string, string>, dirs: Record<string, string[]> = {}): ProofReadFs {
  return {
    exists: (p: string) => p in files || p in dirs,
    readFile: (p: string) => files[p] ?? null,
    listDir: (p: string) => dirs[p] ?? [],
    isDirectory: (p: string) => p in dirs,
    realpath: (p: string) => p,
    isSymbolicLink: () => false,
    isFile: (p: string) => p in files,
  };
}

function makeSeatEntry(overrides?: Partial<NodeInventoryEntry>): NodeInventoryEntry {
  return {
    nodeId: mintNodeId("node-1"),
    rigId: mintRigId("rig-1"),
    rigName: "alpha-rig",
    logicalId: mintLogicalId("build-impl"),
    podId: null,
    role: "impl",
    canonicalSessionName: mintSessionName("build-impl@alpha-rig"),
    nodeKind: "agent",
    runtime: "claude",
    sessionStatus: "running",
    startupStatus: "ready",
    restoreOutcome: "n-a",
    oriented: "verified",
    lifecycleState: "running",
    occupantLifecycle: "active",
    continuityOutcome: null,
    handoverResult: null,
    previousOccupant: null,
    handoverAt: null,
    tmuxAttachCommand: "rig attach build-impl@alpha-rig",
    resumeCommand: null,
    recoveryGuidance: null,
    latestError: null,
    model: null,
    agentRef: null,
    profile: null,
    resolvedSpecName: null,
    resolvedSpecVersion: null,
    resolvedSpecHash: null,
    cwd: null,
    restorePolicy: null,
    resumeType: null,
    resumeToken: null,
    startupCompletedAt: null,
    heldReason: null,
    ...overrides,
  };
}

function makeHealthRecord(overrides?: Partial<HealthRecord>): HealthRecord {
  return {
    schema: HEALTH_RECORD_SCHEMA,
    id: "ep-1",
    detector: "context-pressure",
    category: "context",
    scope: { type: "instance", instanceId: "inst-1" },
    severity: "warning",
    confidence: "high",
    status: "active",
    startedAt: "2026-12-19T00:00:00.000Z",
    lastObservedAt: "2026-12-19T00:45:00.000Z",
    window: { source: "context-usage", startedAt: "2026-12-19T00:00:00.000Z", endedAt: "2026-12-19T00:45:00.000Z", limit: 100, retentionSeconds: 600 },
    freshness: { state: "fresh", evaluatedAt: "2026-12-19T00:45:00.000Z", newestSourceAt: "2026-12-19T00:45:00.000Z", maxAgeSeconds: 600, ageSeconds: 0 },
    summary: "Context pressure high",
    evidence: [],
    threshold: "used >= 90%",
    explanation: "Seat context exceeded threshold.",
    suggestedInspection: "rig status",
    indeterminateReason: null,
    ...overrides,
  };
}

function makeWorkflowInstance(overrides?: Partial<StoredWorkflowInstance>): StoredWorkflowInstance {
  return {
    instanceId: "wf-1",
    workflowName: "mission-release",
    workflowVersion: "1",
    createdBySession: "judge@fixture",
    createdByProvenance: null,
    createdAt: storedTimeOf("2026-12-19T00:00:00.000Z"),
    status: "active",
    currentFrontier: [],
    currentStepId: "review",
    hopCount: 1,
    fallbackSynthesis: null,
    lastContinuationDecision: null,
    completedAt: null,
    version: 1,
    resumeCount: 0,
    hopsBaseline: 0,
    boundRig: null,
    lifecycleOperationKey: "op-1",
    compiledInputDigest: "digest-1",
    lifecycleBinding: {
      identity: { project: "a", mission: "release" },
      sources: [
        { kind: "project", path: "/ws/a/project.yaml" },
        { kind: "mission", path: "/ws/a/missions/release/mission.yaml" },
      ],
    },
    ...overrides,
  };
}

function makeStepTrail(overrides?: Partial<StoredStepTrail>): StoredStepTrail {
  return {
    trailId: "tr-1",
    instanceId: "wf-1",
    stepId: "accept-outcome",
    stepRole: "judge",
    closedAt: storedTimeOf("2026-12-19T00:50:00.000Z"),
    closureReason: "done",
    closureEvidence: { summary: "Accepted" },
    actorSession: "judge@fixture",
    identityProvenance: null,
    nextQitemId: null,
    priorQitemId: mintQitemId("q-1"),
    ...overrides,
  };
}

function makeDeps(overrides?: Partial<AttentionProjectionDeps>): AttentionProjectionDeps {
  const board: AttentionBoard = {
    activeRigIds: () => [],
    recentBoundWorkflowIds: () => [],
    rigName: () => null,
  };
  const queue: AttentionQueuePort = {
    listAttention: () => [],
    getById: () => null,
    listTransitions: () => [],
    itemReads: { openDependentsOf: () => [] },
  };
  const inventory: AttentionSeatInventoryPort = {
    ofRigs: () => new Map(),
  };
  const health: AttentionHealthPort = {
    records: () => [],
    coverage: () => [],
    isMaterial: isMaterialHealthRecord,
    describeScope: healthScopeWords,
  };
  const workflowInstances: AttentionWorkflowInstancesPort = {
    findById: () => null,
  };
  const workflowStepTrails: AttentionWorkflowStepTrailsPort = {
    listNewestFirst: () => [],
  };
  return {
    clock: FIXED_CLOCK,
    board,
    queue,
    posture: undefined,
    listProjects: () => [],
    seatInventory: () => inventory,
    seatActivity: { hasArbitrated: true, hasHook: true },
    projectReader: () => makeMemoryReader({}),
    resolveMissionDir: (project, mission) => path.join(project.missionsRoot, mission),
    optionalRealPath: undefined,
    proofFs: makeMemoryProofFs({}),
    workflowInstances,
    workflowStepTrails,
    healthProjection: health,
    ...overrides,
  };
}

describe("AttentionProjectionService (pure domain projection — no HTTP, no fs, no SQLite)", () => {
  it("enforces the 1000-row queue cap, marks saturation partial, filters non-human rows, and preserves detail-only for resolved items", () => {
    const humanRows = Array.from({ length: ATTENTION_QUEUE_LIMIT + 1 }, (_, i) =>
      makeQueueItem({
        qitemId: mintQitemId(`q-${String(i).padStart(4, "0")}`),
        summary: `Item ${String(i)}`,
      }),
    );
    const closedItem = makeQueueItem({
      qitemId: mintQitemId("q-closed"),
      state: "done",
      summary: "Already resolved",
      evidenceRef: "SPEC.md#sec-1",
      tags: ["project:a"],
    });
    const projectA: ProjectRead = { id: "a", root: "/ws/a", name: "A", sourcePath: "/ws/a/project.yaml", missionsRoot: "/ws/a/missions" };
    const queue: AttentionQueuePort = {
      listAttention: (opts) => {
        expect(opts?.limit).toBe(ATTENTION_QUEUE_LIMIT + 1);
        return humanRows;
      },
      getById: (id) => (id === mintQitemId("q-closed") ? closedItem : null),
      listTransitions: () => [],
      itemReads: { openDependentsOf: () => [] },
    };

    const service = new AttentionProjectionService(
      makeDeps({
        listProjects: () => [projectA],
        queue,
        optionalRealPath: (target) => (target === "/ws/a/SPEC.md" ? "/real/ws/a/SPEC.md" : undefined),
      }),
    );
    const read = service.read({ wantedItemId: "queue:q-closed" });

    expect(read.readAt).toBe(FIXED_NOW);
    const queueSource = read.sources.find((s) => s.source === "queue");
    expect(queueSource?.state).toBe("partial");
    expect(queueSource?.detail).toContain("1001");
    expect(read.items.filter((i) => i.id.startsWith("queue:"))).toHaveLength(ATTENTION_QUEUE_LIMIT);
    expect(read.items.some((i) => i.id === "queue:q-closed")).toBe(false);
    expect(read.detail?.item.id).toBe("queue:q-closed");
    expect(read.detail?.lines).toContain("State: done");
    expect(read.detail?.files).toEqual([{ label: "Request evidence", path: "/real/ws/a/SPEC.md#sec-1" }]);
  });

  it("attributes queue items only on a single valid project tag, caps dependents at 100, and rejects URI evidence refs", () => {
    const projectA: ProjectRead = { id: "a", root: "/ws/a", name: "A", sourcePath: "/ws/a/project.yaml", missionsRoot: "/ws/a/missions" };
    const projectErr: ProjectRead = { id: "broken", root: "/ws/broken", name: "Broken", sourcePath: null, missionsRoot: "/ws/broken/missions", error: "bad yaml" };
    const rows: QueueItem[] = [
      makeQueueItem({ qitemId: mintQitemId("single"), tags: ["project:a", "project:a"], evidenceRef: "https://example.com/pr/1" }),
      makeQueueItem({ qitemId: mintQitemId("multi"), tags: ["project:a", "project:b"] }),
      makeQueueItem({ qitemId: mintQitemId("errored"), tags: ["project:broken"] }),
    ];
    const manyDeps = Array.from({ length: ATTENTION_DEPENDENTS_LIMIT + 1 }, (_, i) => ({
      qitemId: mintQitemId(`dep-${String(i)}`),
      summary: `Dep ${String(i)}`,
    }));
    const queue: AttentionQueuePort = {
      listAttention: () => rows,
      getById: () => null,
      listTransitions: () => [],
      itemReads: { openDependentsOf: (id) => (id === mintQitemId("single") ? manyDeps : []) },
    };

    const service = new AttentionProjectionService(makeDeps({ listProjects: () => [projectA, projectErr], queue }));
    const read = service.read({ wantedItemId: "queue:single" });

    const single = read.items.find((i) => i.id === "queue:single");
    const multi = read.items.find((i) => i.id === "queue:multi");
    const errored = read.items.find((i) => i.id === "queue:errored");
    expect(single?.project).toEqual({ id: "a", root: "/ws/a" });
    expect(single?.scope).toBe("project a");
    expect(single?.unblocks).toContain("Dep 99; more dependents omitted");
    expect(single?.unblocks).not.toContain("Dep 100");
    expect(read.detail?.files).toEqual([]);
    expect(multi?.project).toBeNull();
    expect(multi?.scope).toBe("instance · project unknown");
    expect(errored?.project).toBeNull();
  });

  it("reports seat source availability, partiality when one source is missing, and projects waiting/held seats", () => {
    const rigId = mintRigId("rig-1");
    const heldSeat = makeSeatEntry({
      nodeId: mintNodeId("held-1"),
      rigId,
      sessionStatus: "stopped",
      lifecycleState: "detached",
      heldReason: "awaiting operator decision",
    });

    const unavailableSvc = new AttentionProjectionService(
      makeDeps({ seatActivity: { hasArbitrated: false, hasHook: false } }),
    );
    expect(unavailableSvc.read().sources.find((s) => s.source === "seats")?.state).toBe("unavailable");

    const partialSvc = new AttentionProjectionService(
      makeDeps({
        board: { activeRigIds: () => [rigId], recentBoundWorkflowIds: () => [], rigName: () => "alpha-rig" },
        seatInventory: () => ({ ofRigs: () => new Map([[rigId, [heldSeat]]]) }),
        seatActivity: { hasArbitrated: true, hasHook: false, arbitrated: () => null },
      }),
    );
    const partialRead = partialSvc.read();
    const seatSource = partialRead.sources.find((s) => s.source === "seats");
    expect(seatSource?.state).toBe("partial");
    expect(seatSource?.detail).toContain("Not read: the runtime hook record.");
    expect(partialRead.items.find((i) => i.id === "seat:held-1")).toMatchObject({
      kind: "action",
      urgency: "held",
      summary: "build-impl@alpha-rig is held: awaiting operator decision",
    });
  });

  it("enforces the 200-mission cap on proof projects via ProjectReader without touching disk", () => {
    const projectA: ProjectRead = { id: "a", root: "/ws/a", name: "A", sourcePath: "/ws/a/project.yaml", missionsRoot: "/ws/a/missions" };
    const entries: { name: string; kind: "file" | "directory" | "other" }[] = [
      { name: "README.md", kind: "file" },
      ...Array.from({ length: ATTENTION_MISSIONS_LIMIT + 1 }, (_, i): { name: string; kind: "file" | "directory" | "other" } => ({
        name: `m-${String(i).padStart(3, "0")}`,
        kind: "directory",
      })),
    ];
    const dirs: Record<string, { name: string; kind: "file" | "directory" | "other" }[]> = {
      "/ws/a/missions": entries,
    };
    const files: Record<string, string> = {};
    for (let i = 0; i < ATTENTION_MISSIONS_LIMIT + 1; i++) {
      const name = `m-${String(i).padStart(3, "0")}`;
      dirs[`/ws/a/missions/${name}`] = [];
      files[`/ws/a/missions/${name}/SPEC.md`] = `# Mission ${name}\n`;
    }

    const reader = makeMemoryReader({ dirs, files });
    const service = new AttentionProjectionService(
      makeDeps({
        listProjects: () => [projectA],
        projectReader: () => reader,
        resolveMissionDir: (project, mission) => projectMission(reader, project, mission),
        proofFs: makeMemoryProofFs(files),
      }),
    );
    const read = service.read();
    const proofSource = read.sources.find((s) => s.source === "proof: project a");
    expect(proofSource?.state).toBe("partial");
    expect(proofSource?.detail).toContain("At most 200 missions.");
  });

  it("enforces manifest authority checks, 200-workflow cap, and 200-trail partiality for bound mission outcomes", () => {
    const projectA: ProjectRead = { id: "a", root: "/ws/a", name: "A", sourcePath: "/ws/a/project.yaml", missionsRoot: "/ws/a/missions" };
    const reader = makeMemoryReader({
      dirs: { "/ws/a/missions": [{ name: "release", kind: "directory" }], "/ws/a/missions/release": [] },
      files: { "/ws/a/missions/release/SPEC.md": "# Release\n" },
    });

    const authorized = makeWorkflowInstance({ instanceId: "wf-auth" });
    const missingProjectManifest = makeWorkflowInstance({
      instanceId: "wf-no-proj",
      lifecycleBinding: {
        identity: { project: "a", mission: "release" },
        sources: [{ kind: "mission", path: "/ws/a/missions/release/mission.yaml" }],
      },
    });
    const missingMissionManifest = makeWorkflowInstance({
      instanceId: "wf-no-mission",
      lifecycleBinding: {
        identity: { project: "a", mission: "release" },
        sources: [{ kind: "project", path: "/ws/a/project.yaml" }],
      },
    });
    const noTerminalReceipt = makeWorkflowInstance({ instanceId: "wf-no-term" });
    const extraIds = Array.from({ length: ATTENTION_WORKFLOWS_LIMIT }, (_, i) => `wf-extra-${String(i)}`);
    const allIds = ["wf-auth", "wf-no-proj", "wf-no-mission", "wf-no-term", ...extraIds];

    const instancesById: Map<string, StoredWorkflowInstance> = new Map([
      ["wf-auth", authorized],
      ["wf-no-proj", missingProjectManifest],
      ["wf-no-mission", missingMissionManifest],
      ["wf-no-term", noTerminalReceipt],
      ...extraIds.map((id): [string, StoredWorkflowInstance] => [id, makeWorkflowInstance({ instanceId: id })]),
    ]);

    const longTrail = Array.from({ length: ATTENTION_WORKFLOW_TRAIL_LIMIT + 1 }, (_, i) =>
      makeStepTrail({ trailId: `tr-${String(i)}`, instanceId: "wf-auth", closureReason: i === 0 ? "done" : "handoff" }),
    );
    const service = new AttentionProjectionService(
      makeDeps({
        listProjects: () => [projectA],
        projectReader: () => reader,
        resolveMissionDir: (project, mission) => projectMission(reader, project, mission),
        board: { activeRigIds: () => [], recentBoundWorkflowIds: () => allIds, rigName: () => null },
        workflowInstances: { findById: (id) => instancesById.get(id) ?? null },
        workflowStepTrails: {
          listNewestFirst: (id) => {
            if (id === "wf-auth") return longTrail;
            if (id === "wf-no-proj" || id === "wf-no-mission") return [makeStepTrail({ instanceId: id, closureReason: "done" })];
            if (id === "wf-no-term") return [makeStepTrail({ instanceId: id, closureReason: "handoff" })];
            return [];
          },
        },
      }),
    );

    const read = service.read({ wantedItemId: "workflow:wf-auth" });
    expect(read.sources.find((s) => s.source === "mission outcomes")?.state).toBe("partial");
    expect(read.items.filter((i) => i.id.startsWith("workflow:")).map((i) => i.id)).toEqual(["workflow:wf-auth"]);
    expect(read.detail?.lines.some((line) => line.includes("(partial: 200 retained entries shown)"))).toBe(true);
    expect(read.detail?.files).toEqual([{ label: "Mission authority", path: "/ws/a/missions/release/mission.yaml" }]);
  });

  it("filters non-material health records, caps at 200, builds seat inventory once, and applies canonical sort + detailError", () => {
    const rigId = mintRigId("rig-1");
    const nodeId = mintNodeId("seat-1");
    const ofRigs = vi.fn(() => new Map([[rigId, [makeSeatEntry({ nodeId, rigId })]]]));
    const rigName = vi.fn(() => "alpha-rig");

    const infoRecord = makeHealthRecord({ id: "info-only", severity: "info" });
    const materialRecords = Array.from({ length: ATTENTION_HEALTH_LIMIT + 1 }, (_, i) =>
      makeHealthRecord({
        id: `h-${String(i).padStart(3, "0")}`,
        scope: { type: "seat", rigId, seatId: nodeId },
        lastObservedAt: i === 0 ? "2026-12-19T00:59:00.000Z" : "2026-12-19T00:10:00.000Z",
      }),
    );
    const coverage: HealthSourceCoverage[] = [
      { source: "bounded", evaluatedAt: FIXED_NOW, unit: "items", limit: 200, total: 205, evaluated: 200, omitted: 5, partial: true, order: "newest" },
    ];
    const queueRows = [
      makeQueueItem({ qitemId: mintQitemId("a-older"), tsUpdated: "2026-12-19T00:10:00.000Z" }),
      makeQueueItem({ qitemId: mintQitemId("b-newer"), tsUpdated: "2026-12-19T00:20:00.000Z" }),
      makeQueueItem({ qitemId: mintQitemId("a-tie"), tsUpdated: "2026-12-19T00:20:00.000Z" }),
    ];

    const service = new AttentionProjectionService(
      makeDeps({
        board: { activeRigIds: () => [], recentBoundWorkflowIds: () => [], rigName },
        queue: {
          listAttention: () => queueRows,
          getById: () => null,
          listTransitions: () => [],
          itemReads: { openDependentsOf: () => [] },
        },
        seatInventory: () => ({ ofRigs }),
        healthProjection: {
          records: () => [infoRecord, ...materialRecords],
          coverage: () => coverage,
          isMaterial: isMaterialHealthRecord,
          describeScope: healthScopeWords,
        },
      }),
    );

    const read = service.read({ wantedItemId: "health:does-not-exist" });
    const healthSource = read.sources.find((s) => s.source === "health");
    expect(healthSource?.state).toBe("partial");
    expect(healthSource?.detail).toContain("bounded: partial — evaluated 200 of 205 items");
    expect(read.items.some((i) => i.id === "health:info-only")).toBe(false);
    expect(read.items.filter((i) => i.id.startsWith("health:"))).toHaveLength(ATTENTION_HEALTH_LIMIT);
    // Called once for waiting seats (empty set) and once for all 200 seat-scoped health records.
    expect(ofRigs).toHaveBeenCalledTimes(2);
    // Canonical order: actions before updates; descending instant; ascending id on tie.
    expect(read.items.slice(0, 4).map((i) => i.id)).toEqual([
      "queue:a-tie",
      "queue:b-newer",
      "queue:a-older",
      "health:h-000",
    ]);
    expect(read.detail).toBeNull();
    expect(read.detailError).toContain("Selected source is unavailable or outside the current source window");
  });

  it("keeps routes/attention.ts a thin HTTP adapter delegating to AttentionProjectionService without fs or workflow store construction", () => {
    const daemonRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    const routeSource = readFileSync(path.join(daemonRoot, "src/routes/attention.ts"), "utf8");
    expect(routeSource).toContain("AttentionProjectionService");
    expect(routeSource).not.toMatch(/from\s+["']node:fs["']/);
    expect(routeSource).not.toMatch(/from\s+["']node:path["']/);
    expect(routeSource).not.toContain("WorkflowInstanceStore");
    expect(routeSource).not.toContain("WorkflowStepTrailLog");
    expect(routeSource).not.toContain("seatsWaitingOnInput");
    expect(routeSource).not.toContain(".filter(");
    expect(routeSource).not.toContain("compareStoredInstants");
  });
});
