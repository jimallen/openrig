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
import type { Snapshot } from "../snapshot-repository.js";
import type { NodeOriented } from "../types.js";

/** One seat with its newest session and binding: the row every inventory entry is built from. */
export interface InventoryRow {
  node_id: NodeId;
  rig_id: RigId;
  rig_name: string;
  logical_id: LogicalId;
  pod_id: string | null;
  pod_namespace: string | null;
  role: string | null;
  runtime: string | null;
  model: string | null;
  codex_config_profile: string | null;
  agent_ref: string | null;
  profile: string | null;
  cwd: string | null;
  restore_policy: string | null;
  resolved_spec_name: string | null;
  resolved_spec_version: string | null;
  resolved_spec_hash: string | null;
  occupant_lifecycle: string | null;
  continuity_outcome: string | null;
  handover_result: string | null;
  previous_occupant: string | null;
  handover_at: string | null;
  // Newest session fields (may be null if no session)
  session_id: string | null;
  session_name: SessionName | null;
  session_created_at: string | null;
  session_status: string | null;
  intentionally_stopped: number | null;
  startup_status: string | null;
  resume_type: string | null;
  resume_token: string | null;
  session_code_mode?: number | null;
  /** workspaces-8ul: the Claude config home the latest conversation was launched with (sessions.claude_config_dir). */
  session_claude_config_dir?: string | null;
  startup_completed_at: string | null;
  binding_attachment_type: string | null;
  binding_id: string | null;
  binding_tmux_pane: string | null;
  /** Set when the seat is bound to an hc terminal (migration 121); NULL for tmux and external_cli rows. */
  binding_terminal_address: string | null;
}

/** One stored event of a seat's history (the detail view's recent events). */
export interface InventoryEventRow {
  seq: number;
  rig_id: RigId;
  node_id: NodeId;
  type: string;
  payload: string;
  created_at: string;
}

/** A restore event the restore-outcome fold reads: the receipts, the reconciliations and the attempt starts (node_id is null for a start). */
export interface RestoreEventRow {
  type: string;
  payload: string;
  seq: number;
  rig_id: RigId;
  node_id: NodeId | null;
}

export interface StartupContextRow {
  node_id: NodeId;
  projection_entries_json: string;
  resolved_files_json: string;
  startup_actions_json: string;
  runtime: string;
}

export interface BindingRow {
  id: string;
  node_id: NodeId;
  attachment_type: string | null;
  tmux_session: SessionName | null;
  tmux_window: string | null;
  tmux_pane: string | null;
  /** Absent on a database that stops before migration 121. */
  terminal_address?: string | null;
  external_session_name: SessionName | null;
  updated_at: string;
}

/** One edge touching a seat, with both ends' logical ids. */
export interface InventoryEdgeRow {
  kind: string;
  source_id: string;
  target_id: string;
  src_logical: LogicalId;
  tgt_logical: LogicalId;
}

/** The two saved columns of a seat's record the detail view reports as unreadable when damaged. */
export interface SeatRecordColumns { package_refs?: string | null; session_source_json?: string | null }

export interface AssignedWorkCounts {
  assignedWorkCount: number;
  pendingWorkCount: number;
  inProgressWorkCount: number;
  blockedWorkCount: number;
}

/** Which seats a read covers: one rig, a set of rigs, or the whole fleet. Rows come back ordered by rig then creation, so a caller can group them. */
export type InventoryScope = { rig: RigId } | { rigs: readonly string[] } | "all";

export interface SeatInventoryFacts {
  /** TRANSITIONAL (deleted at U12d-4 with its census): whether these facts read the connection `handle` is: a database handle, or another reader of the same connection (the seat reader the service takes identity from). */
  sharesConnectionWith(handle: unknown): boolean;
  /** Run `read` as ONE consistent read: every fact it asks for is as of the same moment. */
  inSnapshot<T>(read: () => T): T;
  /** The seats in `scope` with their newest session and binding. */
  seatRows(scope: InventoryScope): InventoryRow[];
  /** The rig's latest usable snapshot, or null. */
  usableSnapshot(rig: RigId): Snapshot | null;
  /** The latest usable snapshot of every rig that has one, by rig id. */
  usableSnapshots(): Map<string, Snapshot>;
  /** The rig's typed workspace block as stored (JSON text), or null when the rig declares none or the column is absent. */
  workspaceJson(rig: RigId): string | null;
  /** Every rig's stored workspace block (JSON text), by rig id; a rig without one is absent. */
  workspaceJsonOfAllRigs(): Map<string, string>;
  /** Every restore receipt, reconciliation and attempt start (of one rig, or of all), oldest first. */
  restoreEvents(rig?: RigId): RestoreEventRow[];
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
  /** The node ids of every seat of the rig, by logical id. */
  nodeIdsOfRig(rig: RigId): Map<LogicalId, NodeId>;
  binding(node: NodeId): BindingRow | null;
  startupContext(node: NodeId): StartupContextRow | null;
  /** The seat record's saved columns, or empty where an older database lacks them. */
  seatRecordColumns(node: NodeId): SeatRecordColumns;
  /** The seat's newest `limit` events, newest first. */
  recentEvents(node: NodeId, limit: number): InventoryEventRow[];
  /** The edges of the rig that start or end at the seat. */
  edgesOf(rig: RigId, node: NodeId): InventoryEdgeRow[];
  /** How much work is assigned to each destination session, by session name (open qitems only). */
  assignedWorkBySession(): Map<string, AssignedWorkCounts>;
}
