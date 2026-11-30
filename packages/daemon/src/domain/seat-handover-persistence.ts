import type { Instant } from "./time-values.js";
import type { NodeId } from "./node-id.js";
import type { RigId } from "./rig-id.js";
import type { LogicalId } from "./logical-id.js";
import type { SeatHandoverSource } from "./seat-handover-planner.js";
import type { DiscoveryRepository } from "./discovery-repository.js";
import type { RigRepository } from "./rig-repository.js";
import type { SessionRegistry } from "./session-registry.js";
import type { SessionRecords } from "./session-records.js";
import type { EventBus } from "./event-bus.js";
import type { LaunchGenerations } from "./launch-ledger.js";
import type { HostEnvironment } from "./host-environment.js";
import type { OccupantInvalidator } from "./occupant-invalidator.js";
import type { AppliedLaunchObservation } from "./permission-drift.js";
import type { PersistedEvent } from "./types.js";
import type { SessionName } from "./session-name.js";
import type { NodeBinding } from "./runtime-adapter.js";
import type { EffortResolution } from "./seat-effort.js";
import type { DiscoveryOutcome } from "./agent-images/resume-token-discovery.js";

export interface HandoverSeat {
  id: NodeId; runtime: string | null; cwd: string | null; model: string | null;
  codexConfigProfile: string | null; remoteControl: boolean;
  askInModal: boolean; codeMode: boolean; claudeConfigDir: string | null;
}
export interface SeatHandoverFacts {
  seat(rigId: RigId, logicalId: LogicalId): HandoverSeat;
  launchOverride(nodeId: NodeId, runtime: string): Pick<NodeBinding, "launchPosture" | "permissionMode" | "kernelAuthority" | "teamPermissionDefault">;
  effort(nodeId: NodeId): EffortResolution | null;
  discoverResumeToken(source: string): DiscoveryOutcome;
  invalidateLaunchObservation(generation: string): void;
}
export type HandoverSourceOutcome =
  | { mode: "fork"; forkedFrom: string; forkId?: "captured" | "pending"; limit?: string }
  | { mode: "rebuild"; primedArtifacts: Array<{ address: string; label: string }>; gaps: string[]; emptyChainReason?: string };
export interface HandoverCommitInput {
  rigId: RigId; logicalId: LogicalId; node: HandoverSeat;
  previousSessionName: SessionName;
  reportedSource: SeatHandoverSource; reason: string; operator: string | null;
  discovered: NonNullable<ReturnType<DiscoveryRepository["getDiscoveredSession"]>>;
  launchToken: { token: string; resumeType?: string } | null;
  occupantGeneration: string | null; appliedLaunch: AppliedLaunchObservation | null;
  sourceOutcome?: HandoverSourceOutcome; codeMode?: boolean;
  handoverAt: Instant;
}
export interface SeatHandoverTransitions {
  commitHandover(input: HandoverCommitInput): { newSessionId: string; previousSessionIdsSuperseded: string[]; event: PersistedEvent; successorTokenRefusal: string | null };
}
export interface HandoverPersistenceDependencies {
  rigRepo: RigRepository; sessionRegistry: SessionRegistry; sessionRecords: SessionRecords;
  discoveryRepo: DiscoveryRepository; eventBus: EventBus; launchGenerations: LaunchGenerations;
  host: Pick<HostEnvironment, "hostKind">; occupantInvalidator?: OccupantInvalidator;
}
export type SeatHandoverPersistenceFactory = (deps: HandoverPersistenceDependencies) => { facts: SeatHandoverFacts; transitions: SeatHandoverTransitions };
