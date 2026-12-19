import type { Clock } from "./time-values.js";
import type { LogicalId } from "./logical-id.js";
import type { RigId } from "./rig-id.js";
import type { SessionName } from "./session-name.js";
import type { QueueRepository } from "./queue-repository.js";
import type { SeatInputReaders } from "./seats-waiting-on-input.js";
import type { NodeInventoryEntry } from "./node-inventory-types.js";
import type { ProjectRead, ProjectReader } from "./workspace/ports.js";
import type { ProofReadFs } from "./proof/ports.js";
import type { WorkflowInstances, WorkflowStepTrails } from "./workflow/ports.js";
import type { HealthRecord, HealthSourceCoverage } from "./health/ports.js";

/** Cross-aggregate facts used to name and select attention-board items. */
export interface AttentionBoard {
  activeRigIds(): string[];
  recentBoundWorkflowIds(): string[];
  rigName(rigId: string): string | null;
}

/** One passive operator attention item projected across queue, seats, proof, workflows, and health. */
export interface AttentionItem {
  id: string;
  kind: "action" | "update";
  summary: string;
  unblocks: string | null;
  urgency: string;
  at: string | null;
  scope: string;
  project: { id: string; root: string } | null;
  source: string;
  recipient?: string | null;
}

/** Drill-down lines and evidence files for one selected attention item. */
export interface AttentionDetail {
  item: AttentionItem;
  lines: string[];
  files: { label: string; path: string }[];
}

/** Per-source coverage status reported alongside the projected attention feed. */
export interface AttentionSourceStatus {
  source: string;
  state: "available" | "unavailable" | "partial";
  detail: string;
}

/** Complete passive attention feed snapshot returned by AttentionProjectionService. */
export interface AttentionRead {
  scope: "instance";
  readAt: string;
  items: AttentionItem[];
  sources: AttentionSourceStatus[];
  detail: AttentionDetail | null;
  detailError: string | null;
}

/** Narrow queue read port required by the attention projection. */
export type AttentionQueuePort = Pick<QueueRepository, "listAttention" | "getById" | "listTransitions"> & {
  readonly itemReads: Pick<QueueRepository["itemReads"], "openDependentsOf">;
};

/** Narrow operating-posture read port for queue, proof, and workflow detail lines. */
export interface AttentionPosturePort {
  resolve(input: { qitemId?: string; projectId?: string; missionId?: string }): { readonly posture: string; readonly reason?: string | undefined } | undefined;
}

/** Narrow seat-inventory read port for waiting seats and health scope naming. */
export interface AttentionSeatInventoryPort {
  ofRigs(rigIds: ReadonlySet<string>): Map<string, readonly NodeInventoryEntry[]>;
}

/** Narrow seat-activity read port pairing source availability flags with readers. */
export interface AttentionSeatActivityPort extends SeatInputReaders {
  readonly hasArbitrated: boolean;
  readonly hasHook: boolean;
}

/** Seat display name supplied to the health-scope formatter. */
export interface AttentionHealthSeatName {
  sessionName: SessionName | null;
  logicalId: LogicalId;
}

/** Rig and seat name lookups supplied to the health-scope formatter. */
export interface AttentionHealthScopeNames {
  rigName(rigId: RigId): string | null;
  seat(rigId: RigId, seatId: string): AttentionHealthSeatName | null;
}

/** Narrow health projection read port for material episodes and source coverage. */
export interface AttentionHealthPort {
  records(): readonly HealthRecord[];
  coverage(): readonly HealthSourceCoverage[];
  isMaterial(record: HealthRecord): boolean;
  describeScope(scope: HealthRecord["scope"], names: AttentionHealthScopeNames): string;
}

/** Narrow workflow read ports required for manifest-bound mission outcomes. */
export type AttentionWorkflowInstancesPort = Pick<WorkflowInstances, "findById">;
export type AttentionWorkflowStepTrailsPort = Pick<WorkflowStepTrails, "listNewestFirst">;

/** Injected ports consumed by AttentionProjectionService. */
export interface AttentionProjectionDeps {
  readonly clock: Clock;
  readonly board: AttentionBoard;
  readonly queue: AttentionQueuePort | undefined;
  readonly posture: AttentionPosturePort | undefined;
  readonly listProjects: () => readonly ProjectRead[];
  readonly seatInventory: () => AttentionSeatInventoryPort;
  readonly seatActivity: AttentionSeatActivityPort;
  readonly projectReader: () => ProjectReader;
  readonly resolveMissionDir: (project: ProjectRead, mission: string) => string;
  readonly optionalRealPath?: ((target: string) => string | undefined) | undefined;
  readonly proofFs: ProofReadFs;
  readonly workflowInstances: AttentionWorkflowInstancesPort | undefined;
  readonly workflowStepTrails: AttentionWorkflowStepTrailsPort | undefined;
  readonly healthProjection: AttentionHealthPort | undefined;
}

/** Query options for a single attention feed projection pass. */
export interface AttentionReadOptions {
  readonly wantedItemId?: string | undefined;
}
