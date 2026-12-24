import type { StoredTime } from "../time-values.js";
// SeatInventoryFacts (workspaces-pocg.9 U12d-3a): the OUTBOUND port of the seat inventory read model.
//
// The inventory (SeatInventory, domain/node-inventory.ts) is a projection over facts that live in five aggregates plus the event log. This port is
// everything the projection needs from the world, one method per fact family, each one read. The decisions (which status applies, what a restore
// event means, what holds a seat) are the domain's and stay in node-inventory.ts; an adapter (adapters/sqlite-seat-inventory-facts.ts) only fetches.
// Raw payloads come back as the text the event log stored; the domain parses them.
import type { LogicalId } from "../logical-id.js";
import type { NodeId } from "../node-id.js";
import type { RigId } from "../rig-id.js";
import type { SessionName } from "../session-name.js";
import type { UsableOccupantSnapshot } from "../snapshot-repository.js";
import type { NodeOriented } from "../lifecycle-state-types.js";
import type { Binding } from "../types.js";
import type { SeatIdentityVerdictKind } from "./seat-identity-verdict.js";
import type { SeatId, SeatIdentity } from "./seat.js";

/** The persisted identity evidence the generation-record gate needs, with its stored time spelling retained. */
export interface GenerationIdentity {
  verdict: SeatIdentityVerdictKind;
  sessionName: string | null;
  registeredPane: string | null;
  observedPid: number | null;
  observedAt: StoredTime;
}

/** One seat with its newest session and binding: the row every inventory entry is built from. */
export interface SeatInventoryFact {
  nodeId: NodeId;
  rigId: RigId;
  rigName: string;
  logicalId: LogicalId;
  podId: string | null;
  podNamespace: string | null;
  role: string | null;
  runtime: string | null;
  model: string | null;
  codexConfigProfile: string | null;
  agentRef: string | null;
  profile: string | null;
  cwd: string | null;
  restorePolicy: string | null;
  resolvedSpecName: string | null;
  resolvedSpecVersion: string | null;
  resolvedSpecHash: string | null;
  occupantLifecycle: string | null;
  continuityOutcome: string | null;
  handoverResult: string | null;
  previousOccupant: string | null;
  handoverAt: StoredTime | null;
  // Newest session fields (may be null if no session)
  sessionId: string | null;
  sessionName: SessionName | null;
  sessionCreatedAt: StoredTime | null;
  sessionStatus: string | null;
  intentionallyStopped: boolean;
  startupStatus: string | null;
  resumeType: string | null;
  resumeToken: string | null;
  sessionCodeMode: boolean;
  /** workspaces-vf4pb.1: tri-state `nodes.code_mode` declaration (true=1, false=0, null=undeclared). */
  nodeCodeMode?: boolean | null | undefined;
  /** workspaces-vf4pb.1: `nodes.remote_control === 1`. */
  nodeRemoteControl?: boolean | undefined;
  /** workspaces-vf4pb.1: `nodes.claude_config_dir`. */
  nodeClaudeConfigDir?: string | null | undefined;
  /** workspaces-8ul: the Claude config home the latest conversation was launched with (sessions.claude_config_dir). */
  sessionClaudeConfigDir?: string | null | undefined;
  startupCompletedAt: StoredTime | null;
  bindingAttachmentType: string | null;
  bindingId: string | null;
  bindingTmuxPane: string | null;
  /** Set when the seat is bound to an hc terminal; null for tmux and external_cli. */
  bindingTerminalAddress: string | null;
}

/** One stored event of a seat's history (the detail view's recent events). */
export interface SeatHistoryEvent {
  seq: number;
  rigId: RigId;
  nodeId: NodeId;
  type: string;
  payload: string;
  createdAt: StoredTime;
}

/** A restore event the restore-outcome fold reads: the receipts, the reconciliations and the attempt starts (node_id is null for a start). */
/** kox5 F1 re-review: one in-place restart result event (its payload as stored), for the node inventory's lastRestart. */
export interface SeatRestartResultEvent {
  nodeId: NodeId;
  payload: string;
  seq: number;
}

export interface SeatRestoreEvent {
  type: string;
  payload: string;
  seq: number;
  rigId: RigId;
  nodeId: NodeId | null;
}

export interface SeatStartupContext {
  nodeId: NodeId;
  projectionEntriesJson: string;
  resolvedFilesJson: string;
  startupActionsJson: string;
  runtime: string;
}

/** One edge touching a seat, with both ends' logical ids. */
export interface SeatInventoryEdge {
  kind: string;
  sourceId: string;
  targetId: string;
  srcLogical: LogicalId;
  tgtLogical: LogicalId;
}

/** The two saved columns of a seat's record the detail view reports as unreadable when damaged. */
export interface SeatSavedRecord { packageRefs?: string | null; sessionSourceJson?: string | null }

export interface AssignedWorkCounts {
  assignedWorkCount: number;
  pendingWorkCount: number;
  inProgressWorkCount: number;
  blockedWorkCount: number;
}

/** Which seats a read covers: one rig, a set of rigs, every rig but a set, or the whole fleet. Rows come back ordered by rig then creation, so a caller can group them. */
export type InventoryScope = { rig: RigId } | { rigs: readonly string[] } | { without: readonly string[] } | "all";

/** The newest running session of a seat, including attachments that are not sampled. */
export interface ActivitySamplingSeat {
  nodeId: NodeId;
  sessionName: SessionName;
  runtime: string | null;
  attachmentType: string;
}

export interface SeatInventoryFacts {
  /** The stored version used by a restore report, or null when absent or unknown. */
  restoreSpecVersion(node: NodeId): string | null;
  /** The rig to which this stored seat belongs, or null if the seat was removed. */
  restoreRig(node: NodeId): RigId | null;
  /** The seat's saved runtime and logical identity, or null if the seat was removed. */
  restoreSeatIdentity(node: NodeId): { runtime: string | null; logicalId: LogicalId } | null;
  /** Run `read` as ONE consistent read: every fact it asks for is as of the same moment. */
  inSnapshot<T>(read: () => T): T;
  /** The newest running sessions that the activity observer uses to sample or retire seats. */
  activitySamplingSeats(): ActivitySamplingSeat[];
  /** The seats in `scope` with their newest session and binding. */
  seatRows(scope: InventoryScope): SeatInventoryFact[];
  /** The rig's latest usable snapshot, or null. */
  usableSnapshot(rig: RigId): UsableOccupantSnapshot | null;
  /** The latest usable snapshot of every rig that has one, by rig id. */
  usableSnapshots(): Map<string, UsableOccupantSnapshot>;
  /** The rig's typed workspace block as stored (JSON text), or null when the rig declares none or the column is absent. */
  workspaceJson(rig: RigId): string | null;
  /** Every rig's stored workspace block (JSON text), by rig id; a rig without one is absent. */
  workspaceJsonOfAllRigs(): Map<string, string>;
  /** Every restore receipt, reconciliation and attempt start (of one rig, or of all), oldest first. */
  restoreEvents(rig?: RigId): SeatRestoreEvent[];
  /** Every in-place restart result event (of one rig, or of all), oldest first. */
  restartResults(rig?: RigId): SeatRestartResultEvent[];
  /** Whether each seat's startup was proved, by node id (the fleet-wide fold the proof module keeps). */
  orientedSeats(): Map<string, NodeOriented>;
  /** The payload of the seat's newest `node.startup_failed` event, or null. */
  latestStartupFailure(rig: RigId, node: NodeId): string | null;
  /** The seat's newest `node.held` event (its seq and payload), or null. */
  latestHeldEvent(node: NodeId): { seq: number; payload: string } | null;
  /** The payloads of the rig's restore receipts stored after `seq`, newest first. */
  restoreReceiptsAfter(rig: RigId, seq: number): string[];
  /** Whether the seat's newest conversation was launched in Code Mode. */
  latestSessionCodeMode(node: NodeId): boolean;
  /** The Claude config home the seat's newest conversation was launched with, or null. */
  latestSessionClaudeConfigDir(node: NodeId): string | null;
  /** The node id of the seat this rig knows by `logicalId`, or null. */
  nodeIdOf(rig: RigId, logicalId: LogicalId): NodeId | null;
  /** The seat identified by a stored node, or null when the node is absent. */
  seatOfNode(node: NodeId): SeatId | null;
  /** The node ids of every seat of the rig, by logical id. */
  nodeIdsOfRig(rig: RigId): Map<LogicalId, NodeId>;
  binding(node: NodeId): Binding | null;
  startupContext(node: NodeId): SeatStartupContext | null;
  /** The seat record's saved columns, or empty where an older database lacks them. */
  seatRecordColumns(node: NodeId): SeatSavedRecord;
  /** The seat's newest `limit` events, newest first. */
  recentEvents(node: NodeId, limit: number): SeatHistoryEvent[];
  /** The edges of the rig that start or end at the seat. */
  edgesOf(rig: RigId, node: NodeId): SeatInventoryEdge[];
  /** How much work is assigned to each destination session, by session name (open qitems only). */
  assignedWorkBySession(): Map<string, AssignedWorkCounts>;
  /** The stored identity verdict of one seat, or null when absent or unreadable. */
  identityOfNode(node: NodeId): GenerationIdentity | null;
  /** The seats' persisted identity verdicts of one rig, by logical id: read inside `inSnapshot`, they are as of the same moment as the rows. */
  identityOfRig(rig: RigId): ReadonlyMap<LogicalId, SeatIdentity>;
  /** The seats' persisted identity verdicts of every rig, by rig id then logical id. */
  identityOfAllRigs(): ReadonlyMap<RigId, ReadonlyMap<LogicalId, SeatIdentity>>;
}
