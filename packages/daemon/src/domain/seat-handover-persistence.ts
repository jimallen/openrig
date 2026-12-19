import type { Instant } from "./time-values.js";
import type { NodeId } from "./node-id.js";
import type { RigId } from "./rig-id.js";
import type { LogicalId } from "./logical-id.js";
import type { SeatHandoverSource, SeatHandoverSourceMode } from "./seat-handover-planner.js";
import type { DiscoveryRepository } from "./discovery-repository.js";
import type { RigRepository } from "./rig-repository.js";
import type { SessionRegistry } from "./session-registry.js";
import type { SessionRecords } from "./session-records.js";
import type { EventBus } from "./event-bus.js";
import type { LaunchGenerations } from "./launch-ledger.js";
import type { OccupantInvalidator } from "./occupant-invalidator.js";
import type { AppliedLaunchObservation } from "./permission-drift.js";
import type { PersistedEvent } from "./rig-event-types.js";
import type { SessionName } from "./session-name.js";
import type { NodeBinding } from "./runtime-adapter.js";
import type { EffortResolution } from "./seat-effort.js";
import type { DiscoveryOutcome } from "./agent-images/ports.js";
import type { HostKind } from "./host-environment.js";
import type { PaneBindingObservation } from "./terminal/ports.js";
import { validateResumeToken, type ResumeType } from "./resume-token-validation.js";

export interface HandoverSeat {
  id: NodeId; runtime: string | null; cwd: string | null; model: string | null;
  codexConfigProfile: string | null; remoteControl: boolean; chrome?: boolean;
  askInModal: boolean; codeMode?: boolean | undefined; claudeConfigDir: string | null;
}
export interface SeatHandoverFacts {
  seat(rigId: RigId, logicalId: LogicalId): HandoverSeat | null;
  launchOverride(nodeId: NodeId, runtime: string): Pick<NodeBinding, "launchPosture" | "permissionMode" | "kernelAuthority" | "teamPermissionDefault">;
  effort(nodeId: NodeId): EffortResolution | null;
  discoverResumeToken(source: string): DiscoveryOutcome;
  invalidateLaunchObservation(generation: string): void;
}
export type HandoverSourceOutcome =
  | { mode: "fork"; forkedFrom: string; forkId?: "captured" | "pending"; limit?: string }
  | { mode: "rebuild"; primedArtifacts: { address: string; label: string }[]; gaps: string[]; emptyChainReason?: string };
/** What the seat's binding row is rewritten to. `hc` names the terminal the core minted (`t7`); a pane id means nothing there. */
export type SeatBindingTarget =
  | { attachmentType: "tmux"; tmuxSession: SessionName; tmuxWindow: string | null; tmuxPane: string | null }
  | { attachmentType: "hc"; tmuxSession: SessionName; terminalAddress: string };

/** The handover's decisions, taken in the core before anything is written; the transition adapter only persists them. */
export interface HandoverCommitDecision {
  binding: SeatBindingTarget;
  /** OF-155 review: a successor OpenRig launched (fresh, fork, rebuild) is OpenRig's; only a discovered successor is claimed. */
  origin: "claimed" | "launched";
  /** OPR.0.5.5.5: each executed source records its own continuity vocabulary; a discovered successor's continuity is unknown. */
  continuityOutcome: "fresh" | "forked" | "rebuilt" | null;
  /** B2: the launch-scraped token, validity-guarded here; a malformed token is dropped, never written. */
  successorToken: { resumeType: ResumeType; token: string } | null;
}

/**
 * Decide a handover commit from values only. The discovery record's pane is what the successor launch observed: on hc that is the
 * address of the terminal the respawn minted, and the binding follows it; a record with no pane has no terminal to bind, so the
 * commit is refused and nothing is written.
 */
export function decideHandoverCommit(facts: {
  hostKind: HostKind;
  discovered: { tmuxSession: SessionName; tmuxWindow?: string | null; tmuxPane: string | null };
  sourceMode: SeatHandoverSource["mode"];
  runtime: string | null;
  launchToken: { token: string } | null;
}): { ok: true; decision: HandoverCommitDecision } | { ok: false; refusal: string } {
  const { discovered } = facts;
  let binding: SeatBindingTarget;
  if (facts.hostKind === "hc") {
    if (!discovered.tmuxPane) return { ok: false, refusal: `The successor record for "${discovered.tmuxSession}" names no terminal, so the seat's binding cannot follow it.` };
    binding = { attachmentType: "hc", tmuxSession: discovered.tmuxSession, terminalAddress: discovered.tmuxPane };
  } else {
    binding = { attachmentType: "tmux", tmuxSession: discovered.tmuxSession, tmuxWindow: discovered.tmuxWindow ?? null, tmuxPane: discovered.tmuxPane };
  }
  const continuityOutcome = facts.sourceMode === "fresh" ? "fresh"
    : facts.sourceMode === "fork" ? "forked"
    : facts.sourceMode === "rebuild" ? "rebuilt"
    : null;
  const validated = facts.launchToken ? validateResumeToken(facts.runtime, facts.launchToken.token) : null;
  return { ok: true, decision: {
    binding,
    origin: facts.sourceMode === "discovered" ? "claimed" : "launched",
    continuityOutcome,
    successorToken: validated?.ok ? { resumeType: validated.resumeType, token: validated.token } : null,
  } };
}

/** workspaces-dnec (verify-qa2 F4): a successor whose token the registry refused is recorded 'partial'. */
export function handoverResultOf(successorTokenRefusal: string | null): "partial" | "complete" {
  return successorTokenRefusal ? "partial" : "complete";
}

/** Only evidence delivered for the generation just committed may become its persona. */
export function committedHandoverRole(source: SeatHandoverSourceMode, reserved: string | null, current: string | null | undefined, evidence: import("./startup-role-delivery.js").DeliveredRoleEvidence | undefined): { absolutePath: string; realPath: string; digest: string } | null {
  return source === "fresh" && reserved !== null && current === reserved && evidence?.kind === "single" ? evidence.delivered : null;
}

export interface HandoverCommitInput {
  rigId: RigId; logicalId: LogicalId; node: HandoverSeat;
  previousSessionName: SessionName;
  reportedSource: SeatHandoverSource; reason: string; operator: string | null;
  discovered: NonNullable<ReturnType<DiscoveryRepository["getDiscoveredSession"]>>;
  decision: HandoverCommitDecision;
  occupantGeneration: string | null; appliedLaunch: AppliedLaunchObservation | null;
  roleEvidence?: import("./startup-role-delivery.js").DeliveredRoleEvidence | undefined;
  sourceOutcome?: HandoverSourceOutcome | undefined; codeMode?: boolean;
  handoverAt: Instant;
}
/**
 * workspaces-y6h49 (review-258b): what a handover that failed after the retiree was terminated does to the seat's binding.
 * - `rebind`: point the binding at the live, seat-labelled terminal observed in the seat (`hc`).
 * - `clear`: delete the binding row so it never names a finished or missing terminal.
 * - `keep`: leave the binding unchanged (`tmux` when the pane is still observed live or the transport could not be probed).
 */
export type FailedHandoverBindingDecision =
  | { readonly kind: "rebind"; readonly target: SeatBindingTarget }
  | { readonly kind: "clear" }
  | { readonly kind: "keep" };

/**
 * workspaces-21u5 + workspaces-y6h49 (review-258b): a handover that failed after the retiree's process was replaced. The seat keeps its
 * occupant record (nothing committed), and the record says the handover failed.
 * - On hc, the retiree's terminal was already ended before replacement started, and hc never reuses a finished terminal address: if a live
 *   seat-labelled terminal is observed, rebind to it so `rig seat launch --fresh --stop` can end it; otherwise clear the binding row so it
 *   never names the finished retiree terminal.
 * - On tmux, the respawn keeps the pane id when live (binding stays unchanged); if the pane is positively missing (`pane_missing`), clear
 *   the binding row so it never names a gone pane.
 */
export function decideFailedHandoverBinding(facts: {
  hostKind: HostKind;
  sessionName: SessionName;
  observed: Pick<PaneBindingObservation, "ok"> & ({ readonly ok: true; readonly pane: string } | { readonly ok: false; readonly code: "pane_missing" | "pane_ambiguous" | "tmux_unavailable" });
}): FailedHandoverBindingDecision {
  if (facts.hostKind === "hc") {
    return facts.observed.ok
      ? { kind: "rebind", target: { attachmentType: "hc", tmuxSession: facts.sessionName, terminalAddress: facts.observed.pane } }
      : { kind: "clear" };
  }
  if (!facts.observed.ok && facts.observed.code === "pane_missing") {
    return { kind: "clear" };
  }
  return { kind: "keep" };
}

export interface HandoverFailureInput {
  rigId: RigId; logicalId: LogicalId; nodeId: NodeId; sessionName: SessionName;
  code: string; message: string; reason: string; operator: string | null;
  binding: FailedHandoverBindingDecision;
  failedAt: Instant;
}
export interface SeatHandoverTransitions {
  commitHandover(input: HandoverCommitInput): { newSessionId: string; previousSessionIdsSuperseded: string[]; event: PersistedEvent; successorTokenRefusal: string | null };
  /** workspaces-21u5: records a failure after the replacement started, in one transaction: the result, the binding the core decided, the event. */
  recordHandoverFailure(input: HandoverFailureInput): { event: PersistedEvent };
}
export interface HandoverPersistenceDependencies {
  rigRepo: RigRepository; sessionRegistry: SessionRegistry; sessionRecords: SessionRecords;
  discoveryRepo: DiscoveryRepository; eventBus: EventBus; launchGenerations: LaunchGenerations;
  occupantInvalidator?: OccupantInvalidator | undefined;
  personaDeliveryEvidence?: import("./persona-release-drift.js").PersonaDeliveryEvidence;
}
export type SeatHandoverPersistenceFactory = (deps: HandoverPersistenceDependencies) => { facts: SeatHandoverFacts; transitions: SeatHandoverTransitions };
