import type { SessionSourceSpec } from "./session-source-types.js";


export interface Rig {
  id: RigId;
  name: string;
  createdAt: TimeText;
  updatedAt: TimeText;
}

export interface Pod {
  id: string;
  rigId: RigId;
  namespace: string;
  label: string;
  summary: string | null;
  continuityPolicyJson: string | null;
  /** The stored text of pods.created_at, verbatim (workspaces-4p5j). */
  createdAt: TimeText;
}

export interface Node {
  id: NodeId;
  rigId: RigId;
  logicalId: LogicalId;
  role: string | null;
  runtime: string | null;
  model: string | null;
  effort?: string | null;
  /** The seat declared `remote_control: true`; persisted so restore and successor launches know it. */
  remoteControl?: boolean;
  /** Claude in Chrome is enabled for this seat's launches. */
  chrome?: boolean;
  /** The seat declared `ask_in_modal: true` (nodes.ask_in_modal); persisted so restore and successor launches know it. */
  askInModal?: boolean;
  /** The seat declared `code_mode: true` (nodes.code_mode); persisted so restore, handover and the resume probe know it. */
  codeMode?: boolean;
  /** The seat's own Claude config home (nodes.claude_config_dir, canonical absolute path); absent = the daemon's own. */
  claudeConfigDir?: string;
  /** OPR.0.7.0.7: the seat's explicit effort choice (rig seat set-effort); null = none. */
  effortChoice?: string | null;
  codexConfigProfile?: string | null | undefined;
  /** OPR.0.4.8.3 Seam B: attached permission_policy REF (builtin:<name> or spec-relative custom
   *  path), or null when none is attached (= the floor). */
  permissionPolicy?: string | null;
  cwd: string | null;
  surfaceHint: string | null;
  workspace: string | null;
  restorePolicy: string | null;
  packageRefs: string[];
  podId: string | null;
  agentRef: string | null;
  profile: string | null;
  label: string | null;
  /** Exact validated RigSpec declaration retained for export/recreate fidelity. */
  sessionSource?: SessionSourceSpec | null;
  /** OF-45: set (to the reason) ONLY when the saved package_refs / session_source_json column is damaged (not JSON, or
   *  the wrong shape). The matching value above then reads as empty, but a damaged column is not an absent one: a
   *  decision or a copy that depends on the value must refuse on this marker (a literal JSON null is a real "none"). */
  packageRefsUnreadable?: string;
  sessionSourceUnreadable?: string;
  resolvedSpecName: string | null;
  resolvedSpecVersion: string | null;
  resolvedSpecHash: string | null;
  occupantLifecycle: OccupantLifecycle | null;
  continuityOutcome: ContinuityOutcome | null;
  handoverResult: HandoverResult;
  previousOccupant: string | null;
  handoverAt: TimeText | null;
  createdAt: TimeText;
}

export interface Edge {
  id: string;
  rigId: RigId;
  sourceId: NodeId;
  targetId: NodeId;
  kind: string;
  createdAt: TimeText;
}

/** How a seat is attached: a tmux pane (until cutover), an hc terminal, or an outbound-only external CLI. The column default stays
 *  'tmux' (SQLite cannot change one), so a writer of an hc seat must name `hc` itself. */
export type BindingAttachmentType = "tmux" | "hc" | "external_cli";

export interface Binding {
  id: string;
  nodeId: NodeId;
  attachmentType?: BindingAttachmentType;
  tmuxSession: SessionName | null;
  tmuxWindow: string | null;
  tmuxPane: string | null;
  /** The address of the seat's hc terminal (`t7`) once it is bound under hc; NULL on a tmux row and on an hc row not yet launched. */
  terminalAddress?: string | null;
  externalSessionName?: SessionName | null;
  updatedAt: TimeText;
}

/** What a seat's binding is written with. A field left out keeps the row's value (a new row takes the default: tmux, nothing else set). */
export interface BindingFields {
  attachmentType?: BindingAttachmentType;
  tmuxSession?: string;
  tmuxWindow?: string;
  tmuxPane?: string;
  terminalAddress?: string;
  externalSessionName?: SessionName;
}

export interface Session {
  id: string;
  nodeId: NodeId;
  sessionName: SessionName;
  status: string;
  resumeType: string | null;
  resumeToken: string | null;
  // OPR.0.4.3.20 FR-3/FR-6 — resume ledger provenance + verification freshness.
  // Optional so pre-45 rows and old serialized snapshots degrade (undefined →
  // treated as missing/unverified in the restore plan), never a crash.
  resumeProvenance?: string | null;
  resumeLastVerified?: string | null;
  resumeLastProbeStatus?: string | null;
  restorePolicy: string;
  /** The session's three times, as the store holds them, verbatim (workspaces-pocg.15): a Session is copied whole into a snapshot's
   *  JSON and served. A decision reads createdAt as text, as it always has (kernel-boot-tracker's newest row, rigspec-exporter's
   *  newest restorePolicy). */
  lastSeenAt: TimeText | null;
  createdAt: TimeText;
  origin: "launched" | "claimed";
  startupStatus: "pending" | "ready" | "attention_required" | "failed";
  startupCompletedAt: TimeText | null;
  /** True when the launch was a deliberate fresh start (OF-30). Absent on rows and snapshots written before it. */
  freshStart?: boolean;
}

// -- Event types --





// -- Composite types --

export interface NodeWithBinding extends Node {
  binding: Binding | null;
}

export interface RigWithRelations {
  rig: Rig;
  nodes: NodeWithBinding[];
  edges: Edge[];
}

export interface Checkpoint {
  id: string;
  nodeId: NodeId;
  summary: string;
  currentTask: string | null;
  nextStep: string | null;
  blockedOn: string | null;
  keyArtifacts: string[];
  /** OF-51 (review N1): the saved `key_artifacts` column could not be read. `keyArtifacts` is then empty BECAUSE of that,
   *  not because none were recorded; a snapshot keeps the flag instead of persisting a quiet empty list. Absent: readable. */
  keyArtifactsUnreadable?: true;
  confidence: string | null;
  podId: string | null;
  continuitySource: string | null;
  continuityArtifactsJson: string | null;
  /** When the store wrote the checkpoint (the column's DEFAULT datetime('now')), as the store holds it, verbatim (workspaces-pocg.15):
   *  nothing decides on it; a snapshot copies it whole. */
  createdAt: TimeText;
}

// -- Node inventory projection (NS-T02) --

export type OccupantLifecycle = "active" | "retiring" | "retired" | "context_walled" | "compacted" | "crashed" | "unknown";
export type ContinuityOutcome = "resumed" | "rebuilt" | "forked" | "fresh" | "failed";
export type HandoverResult = "complete" | "unchanged" | "partial" | "failed" | null;



/**
 * Slice 15 — `terminal-active` observation for a single seat's pane.
 *
 * Sourced from tmux's `#{window_activity}` format (Unix-epoch-seconds
 * timestamp of the last output on the window). The producing service
 * polls the timestamp at a configurable cadence and compares it
 * against the silence window threshold; `isActiveWithinWindow` is true
 * when the most recent activity is within that window. The
 * The daemon no longer configures tmux's `monitor-silence` option at
 * launch (removed OPR.0.4.0.18); `window_activity` is the sole source.
 */
export interface SeatActivity {
  /** tmux pane id OR canonical session name — whatever the daemon binds. */
  paneId: string;
  /** True ⟺ pane has produced output within `silenceWindowSeconds`. */
  isActiveWithinWindow: boolean;
  /** Configured threshold at observation time. */
  silenceWindowSeconds: number;
  /** ISO timestamp of the most recent observation. */
  lastObservedAt: string;
  /**
   * ARCH RULING 3a947fb1 (FR-7 additive) — the RAW `window_activity`
   * timestamp (last output on the pane), as ISO. This is the input the
   * service already reads to derive active/idle; surfaced verbatim so
   * consumers can compute a fresh idle-age = f(fact, reader-clock).
   *
   * RAW FACT, never clamped: clock skew can put this slightly AHEAD of
   * `lastObservedAt` (the service reads negative age as active); the
   * value is stored as observed and renderers clamp for display only.
   * Distinct from `lastObservedAt` (when WE looked) — this is when the
   * pane last produced output. A record only exists when tmux returned a
   * signal, so this is always present on a record (absence = no record).
   */
  lastActivityAt: string;
}

// -- RigSpec types (pod-aware, AgentSpec reboot) --















export type RigSpecInvalidSection = "skill_sources";

export interface ValidationResult {
  valid: boolean;
  errors: string[];
  /** Typed spec sections whose validation failed, so callers match on structured kind rather than error wording. */
  invalidSections?: readonly RigSpecInvalidSection[];
  /** OPR.0.5.3.3 — non-blocking advisories (e.g. alias-form model pins). Fail-open: advisories
   *  never affect `valid`. Absent/empty when there is nothing to advise. */
  advisories?: string[];
}



// Shared identity and time vocabulary; construction remains with its owning module.

/** A node's id. It names one seat's node for its whole life, across renames and restarts (the logical id is the seat's address; this is its row). */
export type NodeId = string & { readonly __nodeId: unique symbol };

/** A seat's logical id inside its rig. It names the seat across restarts, so it never changes while the seat exists. */
export type LogicalId = string & { readonly __logicalId: unique symbol };

/** A rig's id. It names the rig for its whole life, across renames and restarts. */
export type RigId = string & { readonly __rigId: unique symbol };


/** A session's name. Validity is the grammar's rule (validateSessionName, validateClaimedSessionName), not the mint's. */
export type SessionName = string & { readonly __sessionName: unique symbol };

/**
 * A time as its source wrote it, on its way to a store that holds it verbatim: a write input's time (workspaces-pocg.15). Only the text:
 * nothing decides on it before it is stored, so it carries no reading, and it does not claim to be stored. Read back, it is a StoredTime.
 */
export type TimeText = string & { readonly __timeText: unique symbol };

export type Instant = string & { readonly __instant: unique symbol };
