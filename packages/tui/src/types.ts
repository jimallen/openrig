// Core types for the mission-control TUI. The TUI is a renderer + navigation
// shell over the daemon's EXISTING projections (two-renderers-over-one-
// projection); FleetSnapshot is the render-side shape those reads hydrate —
// it introduces no new data model.

export interface AgentRow {
  /** Stable daemon node identity used by canonical seat-scoped records. */
  nodeId?: string | undefined;
  name: string;
  runtime: string;
  /** effective served model; separate from runtime, null when not served */
  model?: string | null;
  spec: string;
  profile?: string | null;
  specVersion?: string | null;
  specHash?: string | null;
  /** null = the projection has no value → renders honest-unknown, never fabricated (PIN 2) */
  context: number | null;
  tokens: string | null;
  /** Detailed context accounting from the same served contextUsage object. */
  contextWindowSize?: number | null;
  totalInputTokens?: number | null;
  totalOutputTokens?: number | null;
  /** Complete work counts from the node inventory; queue list reads below are bounded. */
  hasAssignedWork?: boolean | undefined;
  assignedWorkCount?: number | undefined;
  pendingWorkCount?: number | undefined;
  inProgressWorkCount?: number | undefined;
  blockedWorkCount?: number | undefined;
  /** Typed activity decision plus the underlying signal, kept distinct. */
  activity?: {
    activity: string | null;
    needsInput: { count: number; reason: string | null } | null;
    decidedBy: string | null;
    signalReason: string | null;
    signalSource: string | null;
    /** The runtime-hook projection's own state (agentActivity.state), kept apart from the arbitrated `activity` (workspaces-2dr). */
    signalState?: string | null;
    eventAt: string | null;
  } | undefined;
  /** The oldest open tool call the daemon's seat posture names (workspaces-o9o.4): its tool and start. `confirmed` is false once the call's
   *  own start is past the hook freshness window (it may have hung, or ended with no hook). `more`: the turn's other open calls. Null when
   *  no call is open or the runtime records none. */
  runningTool?: { name: string; since: string; confirmed: boolean; more?: number } | null;
  /** The daemon's one posture line, verbatim. */
  postureLine?: string | null;
  /** When the posture's evidence was observed (the daemon's seatPosture.at): one of the instants its line names (workspaces-9z6). */
  postureAt?: string | null;
  /** The posture's open call start (seatPosture.toolStartedAt), the other instant its line can name (workspaces-9z6). */
  postureToolStartedAt?: string | null;
  /** The daemon's posture line as parts, so each time is built from its own instant (workspaces-9z6). Null from a daemon that
   *  serves none: the line is then shown as served. */
  postureLineParts?: import("./time.js").PostureLinePart[] | null;
  /** workspaces-f4v: the daemon's latestError, verbatim (what stopped a launch, and the command that resumes it). */
  latestError?: string | null;
  /** workspaces-0xml: why the seat is held (the daemon's node.held reason), when it is; status then reads "held". */
  heldReason?: string | null;
  status: string;
  /** lifecycle truth, separate from the displayed activity status */
  live: boolean;
  /** whether the lifecycle restore action is valid */
  canRun?: boolean;
  /** canonicalSessionName where served — joins Needs-You targets to topology */
  session?: string | null;
  /** served tmuxAttachCommand, displayed verbatim in the detail view (web parity) */
  attach?: string | null;
  /** served working directory (S19 MR4 §D9 — full absolute path, verbatim) */
  cwd?: string | null;
  /** served terminalActive VERBATIM (S19 round-5): tmux #{window_activity}
   * within the daemon's silence window — the substrate whose false→true
   * transition means real new pane output; null = no signal */
  paneActive?: boolean | null | undefined;
}

export interface PodNode {
  name: string;
  agents: AgentRow[];
}

/** workspaces-rxk: a seat whose node is not an agent (runtime terminal: a shell). The daemon serves it as nodeKind "infrastructure";
 *  it has a session and an attach command but no activity, context or queue, so it is listed apart from the agent table. */
export interface TerminalSeat {
  name: string;
  pod: string;
  runtime: string;
  sessionStatus: string | null;
  session: string | null;
  attach: string | null;
}

export interface RigNode {
  /** Observed running/idle agent presence from summary; null/absent means unknown. */
  hasLiveAgents?: boolean | null;
  inventoryNotLoaded?: boolean;
  inventoryUnavailable?: boolean;
  /** workspaces-egy6.6: seats needing attention, as the daemon counts them (the ps read's attentionCount, served verbatim). Absent when that read failed. */
  attentionCount?: number;
  authoredSpecName?: string | undefined;
  /** daemon rig id; absent only in static demo fixtures */
  id?: string;
  name: string;
  pods: PodNode[];
  /** workspaces-rxk: the rig's terminal (non-agent) seats; absent when the rig's inventory was not read. */
  terminals?: TerminalSeat[];
  /** the rig's served graph projection (§4.A topology row 1 — a DECLARED
   * existing read via daemon-client.rigGraph; slice-17 view consumes it, R7-clean) */
  graph?: import("./topology/graph-types.js").RigGraph;
  /** served rig lifecycleState verbatim (summary read); non-"running" states surface */
  lifecycleState?: string;
}

/** A rig found in the fleet snapshot, with the host it runs on. */
export interface LocatedRig { host: HostNode; rig: RigNode }
/** A seat found in the fleet snapshot, with the host, rig and pod that hold it. */
export interface LocatedSeat extends LocatedRig { pod: PodNode; agent: AgentRow }

export interface HostNode {
  /** Stable transport key (`local` for this daemon); separate from display identity. */
  id?: string;
  name: string;
  reachable: boolean;
  rigs: RigNode[];
}

export type SpecKind = "rig" | "agent" | "workflow";

export interface RigSpecMember {
  id: string;
  agentRef: string;
  runtime: string;
  profile?: string;
}

export interface RigSpecEdge {
  from: string;
  to: string;
  kind: string;
}

export interface RigSpecPod {
  id: string;
  namespace?: string;
  label?: string;
  members: RigSpecMember[];
  edges: RigSpecEdge[];
}

export interface AgentSpecResources {
  skills: string[];
  guidance: string[];
  plugins: string[];
  subagents: string[];
}

export interface SpecGraphData {
  nodes: Array<{ id: string; label: string; pod?: string; runtime: string; kind: "agent" | "infrastructure" }>;
  edges: Array<{ source: string; target: string; kind: string }>;
}

export interface SpecEntry {
  sourceUnavailable?: string;
  /** Runtime observations, separate from library declarations. */
  consumers?: Array<{ rig: string; host: string; agent?: string; runtime?: string; model?: string | null | undefined; status?: string }> | undefined;
  name: string;
  kind: SpecKind;
  /** rig specs: member agent-refs, each clickable → that agent spec */
  agentRefs?: string[];
  runtime?: string | undefined;
  usedByRigs?: string[];
  /** structured detail from existing reads (library list + /:id/review), verbatim */
  version?: string | undefined;
  sourceState?: "draft" | "file_preview" | "library_item" | undefined;
  sourceType?: "builtin" | "user_file" | undefined;
  sourcePath?: string | undefined;
  resolvedSourcePath?: string | null | undefined;
  relativePath?: string | undefined;
  /** Agent library folder grouping, e.g. review/ or orchestration/. */
  namespace?: string | undefined;
  description?: string | undefined;
  skills?: string[];
  hasGuidance?: boolean;
  startupFiles?: Array<{ path: string; required: boolean }>;
  profiles?: string[];
  resources?: AgentSpecResources;
  format?: "pod_aware" | "legacy" | undefined;
  pods?: RigSpecPod[];
  edges?: RigSpecEdge[];
  graph?: SpecGraphData | undefined;
  raw?: string;
  legacyNodes?: Array<{ id: string; runtime: string; role?: string; model?: string }>;
  /** workflow library entries (served on the library list read) */
  rolesCount?: number;
  stepsCount?: number;
  workflowStatus?: string;
}

export interface NeedsItem {
  /** Preserve the daemon's ordered union while retaining presentation semantics. */
  source: "agent" | "derived";
  kind: string;
  target: string;
  detail: string;
  /** fleet provenance; required to prevent a remote row opening a local twin */
  hostId?: string;
  /** Action identity/proof carried by composeNeedsYou; never reconstructed from prose. */
  qitemId?: string | null;
  evidenceRef?: string | null;
  unblocks?: string | null;
}

/** Host/rig-down rows — composed BESIDE the Needs-You items at render, never
 * projected into the item shape (§4.A: composeNeedsYou supplies no host rows). */
export interface HostDown {
  hostId: string;
  status: string;
  error?: string;
}

/** TUI-local read shape for the PULSE exception joins — the subset of the
 * daemon QueueItem (queue-repository.ts) the two LIVE joins consume. Carried
 * VERBATIM from the shipped queue-list reads (attention → NEEDS YOU;
 * state=blocked → BLOCKED ON AGENTS; the client wrappers own the routes). The
 * daemon applies both filters, so the TUI only maps + presents (no threshold,
 * no synthesis). `body` is present for the NEEDS-YOU subject fallback
 * (summary → body head). */
export interface QueueRead {
  sourceSession?: string | null | undefined;
  qitemId: string;
  state: string;
  destinationSession: string;
  blockedOn: string | null;
  handedOffTo: string | null;
  tier: string | null;
  tags: string[] | null;
  /** OF-146: the saved columns the daemon could not read (OF-117). Present only on a damaged row, where a null `tags` is
   *  unknown, not empty. */
  unreadable?: unknown;
  summary: string | null;
  body: string;
  claimedAt: string | null;
  tsUpdated: string;
  /** BLOCKED ON AGENTS label==referent: blockedOn is a qitem id for agent-blocks
   * (a session only for human-park), so the blocking AGENT is that qitem's owner.
   * hydrate resolves it via the shipped single-qitem daemon read (a bounded
   * per-row lookup) and stamps the owner session here; null when unresolved (gate
   * name / lookup miss) — the render falls back to the raw blockedOn, never fabricates. */
  blockerSession?: string | null;
}

/** One seat's ps/activity summary — the PULSE ◌ PARKED WITH BATON join's right
 * side, carried VERBATIM from the shipped nodes read (attachTerminalActivityAndWork).
 * `terminalActive`: the shipped idle boolean (false = silent past the window = the
 * "idle owner" gate; null = NO signal → honest-unknown, NEVER treated as idle).
 * `lastActivityAt`: the RAW window_activity fact (arch 3a947fb1) — owner idle-age
 * is a VIEW derived at the renderer from this + the reader clock, never here. */
export interface SeatActivitySummary {
  session: string;
  /** the seat's COMPACT canonical id (podNamespace.memberId, e.g. "dev50.driver")
   * — served VERBATIM as node.logicalId on the SAME nodes read (it is the agent
   * NAME the TABLE view already renders, hydrate.ts toAgentRow). The PULSE lane
   * form (r1 mock-authority ruling) shows this short id; the full `session` is
   * recovered on drill-in. Carried, never reconstructed from the session string
   * (namespaces/members may contain hyphens → a split would be lossy). */
  logicalId: string;
  /** workspaces-egy6.7: the daemon's served activity word for the seat (`activityState.display`: "working", "idle", "needs-input", ...), verbatim; null =
   *  none served → honest-unknown. NOW reads this, never the raw pane sample `terminalActive` (the daemon's arbitration decides what a seat is doing). */
  activity: string | null;
  lastActivityAt: string | null;
}

/** workspaces-egy6.7: one seat's PARKED verdict as the daemon's parked diagnosis serves it: `true` / `false`, or
 *  "indeterminate" when the daemon cannot support a verdict (activity unknown). The TUI renders this verdict; it never derives its own. */
export interface ParkedSeatRead {
  session: string;
  parked: boolean | "indeterminate";
  reason: string;
  /** the daemon's count of the seat's open obligations: pending and in-progress rows. Blocked rows are NOT in it (they are held, below). */
  openCount: number;
  /** the daemon's count of the seat's unhealthy HELD rows (blocked with no working wake: none live, or a live one whose delivery was not consumed). The daemon parks a seat on these too, so a parked seat
   *  can have openCount 0 and a held count above 0. */
  unhealthyHeldCount: number;
}

import type { MissionScopesSnap } from "./scopes/scopes-model.js";
import type { ExecutionViewSnap } from "./execution/execution-model.js";

export interface SliceDetailSnap {
  name: string;
  proofAmbiguity?: { reason: "proof_ambiguous_across_missions"; missions: string[] };
  status: string;
  rawStatus: string | null;
  qitemIds: string[];
  commitRefs: string[];
  lastActivityAt: string | null;
  story: {
    events: Array<{
      ts: string;
      phase: string | null;
      kind: string;
      actorSession: string | null;
      qitemId: string | null;
      summary: string;
      /** workspaces-ztzw (additive): provenance stamp when served by the daemon (e.g. "relay:v1"); omitted when null/absent. */
      identityProvenance?: string | null;
    }>;
  };
  decisions: {
    rows: Array<{
      actionId: string;
      ts: string;
      actor: string;
      verb: string;
      qitemId: string;
      reason: string | null;
      /** workspaces-ztzw (additive): provenance stamp when served by the daemon (e.g. "relay:v1"); omitted when null/absent. */
      identityProvenance?: string | null;
    }>;
  };
  /** workspaces-pocg.9.16: the reads behind this page that failed (`story_phase_tags`, `workflow_spec`, `decisions`, `story_transitions`, `story_action_log`); each part is served in its
   *  empty shape and this says why that shape is not an answer. Absent from a daemon that predates the field; `[]` when every read answered. */
  unavailable?: Array<{ part: string; message: string }>;
}

export interface RecentTransitionSnap {
  transitionId: number;
  qitemId: string;
  ts: string;
  actorSession: string;
  change: string;
  /** Authored queue summary for display only; never used to derive change. */
  summary?: string | null;
  /** Owning local rig, explicit on instance-scoped reads. */
  rig?: string | null;
  targetKind: "qitem" | "slice" | "mission";
  target: string;
  /** OF-159: the daemon's marker (OF-146) that this item's saved tags are not readable, so `target` fell back to the qitem
   *  because the slice/mission tag could not be read, not because the item has none. */
  unreadable?: string[];
  /** workspaces-ztzw (additive): provenance stamp when served by the daemon (e.g. "relay:v1"); omitted when null/absent. */
  identityProvenance?: string | null;
}

export type HealthScope =
  | { type: "instance"; instanceId: string }
  | { type: "rig"; rigId: string }
  | { type: "seat"; rigId: string; seatId: string }
  | { type: "mission"; projectId: string; missionId: string }
  | { type: "slice"; projectId: string; missionId: string; sliceId: string };

export interface HealthEvidenceReference {
  type: "queue-transition" | "watchdog-history" | "work-graph" | "topology-activity" | "context-usage" | "occupant-model" | "lifecycle-receipt" | "telemetry-span";
  sourceOrder: number;
  observedAt: string | null;
  nodeId?: unknown;
  sessionName?: unknown;
  [key: string]: unknown;
}

export interface HealthRecord {
  operatingPosture?: import("@openrig/daemon/health-projection").OperatingPosture;
  /** Passed through from the daemon; the TUI never derives confirmation. */
  ceremony?: {
    stage: "needs-diagnosis" | "confirmed" | "cleared" | "indeterminate";
    basis: string;
    context: Array<{ path: string; state: "available" | "unavailable"; sha256?: string; role: string }>;
  };
  policyVersion?: string;
  schema: "openrig.health/v0alpha1";
  id: string;
  detector: string;
  category: "behavioral" | "process" | "governance" | "epistemic" | "context";
  scope: HealthScope;
  severity: "info" | "warning" | "critical";
  confidence: "high" | "medium";
  status: "active" | "cleared" | "indeterminate";
  startedAt: string | null;
  lastObservedAt: string | null;
  window: { source: HealthEvidenceReference["type"] | "mixed"; startedAt: string; endedAt: string; limit: number; retentionSeconds: number };
  freshness: {
    state: "fresh" | "stale" | "unavailable" | "contradictory";
    evaluatedAt: string;
    newestSourceAt: string | null;
    maxAgeSeconds: number;
    ageSeconds: number | null;
  };
  summary: string;
  evidence: HealthEvidenceReference[];
  threshold: string;
  explanation: string;
  suggestedInspection: string;
  indeterminateReason: string | null;
}

/** A source's evaluated share of its input; omitted items are unevaluated, not healthy. */
export type HealthCoverage = {
  source: string;
  status: "notice";
  partial: false;
  reason: string;
} | {
  source: string;
  status: "unavailable";
  partial: true;
  reason: string;
} | {
  status?: "available";
  source: string;
  unit: string;
  limit: number;
  total: number;
  evaluated: number;
  omitted: number;
  partial: boolean;
  order: string;
};

export interface HealthSnapshot {
  /** loaded means the canonical bounded list read answered, including [] */
  availability: "loaded" | "unavailable";
  evaluatedAt: string | null;
  total: number;
  truncated: boolean;
  records: HealthRecord[];
  coverage?: HealthCoverage[];
}

export interface ProjectSelection { id: string; root: string }
export interface ProjectEntry extends ProjectSelection { name: string; sourcePath: string | null; missionsRoot: string; error?: string }
export interface FleetSnapshot {
  attentionRead?: import("@openrig/daemon/attention").AttentionRead | null;
  projects?: { catalogPath: string; projects: ProjectEntry[] } | null | undefined;
  projectRead?: ProjectSelection | null | undefined;
  projectSources?: Record<string, string> | undefined;

  terminals?: import("./terminals/terminal-model.js").TerminalRead | undefined;
  fileRead?: { target: import("./reading.js").FileTarget; result: import("./reading.js").FileReadResult; readAt: string };
  fileRoots?: import("./reading.js").FileRoot[] | undefined;
  specsLoaded?: boolean;
  config?: import("./config/config-model.js").ConfigRead | null;
  configError?: string | undefined;
  connections?: import("./connections/connections-model.js").ConnectionsRead | null;
  controlPlane?: import("./connections/connections-model.js").ControlPlaneRead | null;
  /** OPR.0.6.0.5 — the shipped Slack app manifest (same object as `rig slack manifest`); null when unavailable. */
  slackManifest?: import("./connections/connections-model.js").SlackManifestRead | null;
  daemonTarget?: string;
  launchingCli?: string | undefined;
  /** Slice 01 — System → Usage: the served provider read model (usage windows, seat accounts). Absent until read. */
  usage?: import("./usage/usage-model.js").UsageRead;
  /** Slice 01 — System → Usage across hosts: the served view across registered hosts. Absent until read. */
  usageHosts?: import("./usage/usage-hosts-model.js").UsageHostsRead;
  /** Slice 02 — System → Cost: the served cost view (`rig usage cost`). Absent until read. */
  cost?: import("./cost/cost-read.js").CostRead;
  /** Canonical daemon health records. Absent on old/demo snapshots. */
  health?: HealthSnapshot | undefined;
  /** SCOPES view (d64d2f5c): store-direct mission/slice projections; absent on old daemons (honest-empty). */
  scopes?: MissionScopesSnap[] | undefined;
  /** EXECUTION view: the daemon's existing derived six-question projection. */
  execution?: ExecutionViewSnap | null | undefined;
  /** Mission requested for this execution read. Separate from row presence so
   * selected-mission pending, settled-empty, and failed remain distinguishable. */
  executionMission?: string | null | undefined;
  /** Rich existing slice-detail read for the currently opened slice only. */
  sliceDetail?: SliceDetailSnap | null;
  sliceDetailName?: string | null | undefined;
  /** Bounded typed transition tail for one explicitly named rig. Undefined
   * means not loaded; [] means the served window is proven empty. */
  recentTransitions?: RecentTransitionSnap[];
  recentTransitionsScope?: { kind: "instance" } | { kind: "rig"; rig: string };
  /** Compatibility coordinate for S11 fixtures; new code prefers recentTransitionsScope. */
  recentTransitionsRig?: string | null;
  hosts: HostNode[];
  specs: SpecEntry[];
  /** grounded composeNeedsYou union in daemon priority order, VERBATIM (PIN 3) */
  needs: NeedsItem[];
  /** false until the human-queue read has answered — honest-unknown vs proven-empty */
  humanQueueProbed: boolean;
  /** PULSE ▲ NEEDS YOU source — the shipped attention read (already the exact
   * human-facing set); empty array = the join ran and yielded zero (silence). */
  attention: QueueRead[];
  /** Coverage of the four active queue lists, before filtering by rig/pod/seat.
   * A cap is possible truncation; it does not prove an omitted row. */
  queueCoverage?: "complete" | "partial" | "unavailable" | undefined;
  /** PULSE ⧗ BLOCKED ON AGENTS source — the shipped state=blocked read (ALL
   * blocked qitems); the render filters to NON-human blockedOn. */
  blocked: QueueRead[];
  /** PULSE ◌ PARKED WITH BATON source — the shipped state=in-progress read (ALL
   * in-progress qitems); the render joins each PARKED seat (parkedSeats: the daemon's verdict) to its in-progress, NOT-handed-off qitems. */
  inProgress: QueueRead[];
  /** Per-seat ps/activity (the PARKED join's right side), one entry per running
   * agent seat with a canonical session, from the shipped nodes read. */
  seatActivity: SeatActivitySummary[];
  /** workspaces-egy6.7: the daemon's parked diagnosis per read rig, flattened to one verdict per seat. PARKED rows are built from the seats it says are
   *  parked; a rig whose diagnosis could not be read adds none and a named read error. */
  parkedSeats: ParkedSeatRead[];
  /** PULSE UP NEXT source (increment 3) — the shipped state=pending read
   * (unclaimed backlog). Carried in the daemon's served order (ts_created DESC);
   * the render keeps only unclaimed (claimedAt null) and caps for display. */
  pending: QueueRead[];
  /** PULSE JUST FINISHED source (increment 3) — the shipped
   * state=done,handed-off read (a bounded recent WINDOW; no fleet-wide
   * finish-time-ordered transitions endpoint exists — the served order is
   * ts_created, so the render re-sorts by tsUpdated DESC for newest-finished-first). */
  recentlyFinished: QueueRead[];
  /** When THIS snapshot finished hydrating (TUI render-time fact, not a daemon
   * read) — the PULSE footer "updated Ns ago" freshness. Absent before the first
   * hydration (emptySnapshot) → the footer renders an honest "—", never a fake age. */
  hydratedAt?: string | undefined;
  hostsDown: HostDown[];
  /** latest ambient stream items for the footer ticker (FR-10), newest last */
  stream: Array<{ tsEmitted: string; sourceSession: string; body: string }>;
  /** workspaces-fut: whether `stream` is the live loop's latest tail read ("read"), a read that failed ("failed"), or nothing
   *  read yet ("pending", also when absent). Only "read" lets an empty stream say "no items yet". */
  streamStatus?: "pending" | "read" | "failed";
  /** named per-read failures (honest partial hydration, never silent) */
  readErrors: string[];
}

export type GetSnapshot = () => FleetSnapshot;

export type ResourceKind = "host" | "rig" | "pod" | "agent" | "spec";

export interface ResourceTarget {
  host: string;
  rig?: string;
  pod?: string;
}

export interface DrillSegment {
  kind: ResourceKind;
  name: string;
  specKind?: SpecKind | undefined;
}

/** A topology address typed on a page that reads no rigs; it resolves once
 *  Topology's own read settles. `seq` gives every request a fresh page read. */
export interface PendingDrill {
  resource: "host" | "rig" | "pod" | "agent";
  name: string;
  target?: ResourceTarget;
  seq: number;
  /** workspaces-6v0: set when the drill waits where it was typed (the held list lacked the name) rather than on the Topology landing;
   *  the location it waits at. Leaving that location cancels it. */
  origin?: string;
}

export type ViewTab = "table" | "recent" | "overview" | "graph" | "health" | "topology" | "configuration" | "yaml" | "pulse";

export type Action =
  | { type: "spec-launch" }
  | { type: "launch-folder"; folder: string }
  | { type: "launch-host"; host: string }
  | { type: "launch-close" }
  | { type: "terminal-result"; view: string; message: string }
  | { type: "terminal-preview"; view: string }
  | { type: "terminal-page"; page: number }
  | { type: "attention-category"; category: "action" | "update" }
  | { type: "attention-open"; id: string }
  | { type: "attention-source"; path: string }
  | { type: "file-open"; target: import("./reading.js").FileTarget }
  | { type: "external-open"; url: string }
  /** Leave the TUI briefly and print `value` as one unbroken line for exact copying; Enter returns. */
  | { type: "print-for-copy"; label: string; value: string }
  | { type: "startup"; key: string }
  | { type: "time-setting"; timeZone: string; timeZoneWarning: string | null }
  | { type: "timezone" }
  | { type: "recent-open"; transitionId: number }
  | { type: "back" }
  | { type: "config-category"; category: string }
  | { type: "config-setting"; key: string }
  | { type: "noop" }
  | { type: "error"; message: string }
  | { type: "jump"; section: string }
  | { type: "filter"; text: string }
  | { type: "select"; delta?: number; index?: number; rowCount?: number; origin?: "refresh" }
  | { type: "activate" }
  | { type: "drill"; resource: ResourceKind; name: string; target?: ResourceTarget | undefined; specKind?: SpecKind }
  /** Resolve `pendingDrill` against the current (settled Topology) snapshot. */
  | { type: "resolve-pending" }
  | { type: "cross"; kind: "spec-of" | "running"; name: string; target?: ResourceTarget }
  | { type: "tab"; tab: ViewTab }
  | { type: "content-scroll"; delta: number; /** workspaces-6ge: the content target to select once scrolled */ select?: number }
  | { type: "focus"; pane: "explorer" | "content" }
  | { type: "content-select"; delta?: number; index?: number }
  /** terminal-native text selection: mouse reporting off while active */
  | { type: "copy-mode"; on?: boolean }
  | { type: "layout"; contentMaxOffset: number; contentTargetCount: number }
  | { type: "footer"; on?: boolean }
  | { type: "toggle-expand"; key: string }
  /** slice-17: the graph-render style dimension rides the command bar */
  | { type: "style"; name: string }
  /** REGISTRY I3 — the command palette (open/query/move/close ride dispatch like all state). */
  /** SCOPES view: M collapse + N narrative toggles (dispatch-riding). */
  | { type: "project-select"; id: string }
  | { type: "project-source" }
  | { type: "scopes-mission-open"; mission: string }
  | { type: "scopes-open"; mission: string; slice: string }
  | { type: "scopes-reqs" }
  | { type: "scopes-narrative" }
  /** EXECUTION view: open one derived row's detail page (key = slice:/lane:/park:/basis:/sources); close returns to the overview. */
  | { type: "execution-open"; key: string }
  | { type: "execution-close" }
  | { type: "health-open"; findingId: string }
  | { type: "health-close" }
  | { type: "palette-open" }
  | { type: "palette-close" }
  | { type: "palette-query"; query: string }
  | { type: "palette-move"; delta: number }
  /** drive-structure daemon writes (BR-8/BR-9): executed by the driver loop
   * against EXISTING write contracts; never a view-state mutation */
  | { type: "act"; act: "launch-spec" }
  | { type: "act"; act: "open-terminal"; view: string; expectedPlan?: string }
  | { type: "act"; act: "run"; rigId: string; agent: string }
  | { type: "notice"; message: string };

/** FR-12: the section set is ONE in-code registry — adding a section is a
 * localized edit to this data structure, never a scattered switch. */
export interface SectionDef {
  name: string;
  /** provenance note: which EXISTING daemon read feeds it (the R7 no-new-data trail) */
  sourceRead: string;
  drillShape: string;
}

export interface ViewState {
  specLaunch?: import("./specs/launch-command.js").SpecLaunch | null;
  terminalResult?: { view: string; message: string };
  terminalView?: string | null | undefined;
  terminalPage?: number | undefined;
  attentionOpen?: string | null | undefined;
  attentionCategory?: "action" | "update" | null | undefined;
  file?: import("./reading.js").FileTarget | null | undefined;
  externalUrl?: string | null | undefined;
  timeZone: string;
  timeZoneWarning: string | null;
  timeZoneHelp: boolean;
  recentOpen: RecentTransitionSnap | null;
  history?: NavigationFrame[];
  configCategory?: string | null | undefined;
  configKey?: string | null | undefined;
  pendingDrill?: PendingDrill | null;
  /** Last PendingDrill seq handed out; never reused while this view lives. */
  pendingSeq?: number;
  /** Canonical health finding opened from any instance/rig/seat surface. */
  healthOpen: string | null;
  /** SCOPES view: the mission whose execution story is open (null = selector only). */
  project?: ProjectSelection | null | undefined;
  scopesMission: string | null;
  /** SCOPES view: the opened slice (null = tree only). */
  scopesSelected: { mission: string; slice: string } | null;
  /** SCOPES view flags: mini-reqs collapsed · narrative panel open. */
  scopesCollapseReqs: boolean;
  scopesNarrative: boolean;
  /** EXECUTION drill: the opened row key (null = the four-group overview). */
  executionOpen: string | null;
  /** REGISTRY I3 — open command palette (null = closed). */
  palette: { query: string; selection: number } | null;
  instanceId: string;
  sections: SectionDef[];
  section: string;
  drill: DrillSegment[];
  filter: string;
  selection: number;
  runningOf: string | null;
  viewTab: ViewTab;
  contentOffset: number;
  contentMaxOffset: number;
  contentTargetCount: number;
  contentSelection: number;
  focusedPane: "explorer" | "content";
  /** true while terminal-native drag selection/copy owns the pointer */
  copyMode: boolean;
  /** slice-17 graph view render style (hatchet mainline per the founder verdict) */
  graphStyle: string;
  /** the rig-stream footer is ambient: toggleable, never a navigable view (FR-10) */
  footerOn: boolean;
  /** explorer expansion keys (pod:…, folder:…) — default-collapsed levels open on demand */
  expanded: string[];
  /** transient result line from an executed act (daemon reply, verbatim) */
  notice: string | null;
  lastError: string | null;
}

export type NavigationFrame = Pick<ViewState, "attentionCategory" | "attentionOpen" | "project" | "terminalView" | "terminalPage" | "file" | "externalUrl" | "section" | "drill" | "filter" | "selection" | "runningOf" | "viewTab" | "contentOffset" | "contentMaxOffset" | "contentTargetCount" | "contentSelection" | "focusedPane" | "scopesMission" | "scopesSelected" | "scopesCollapseReqs" | "scopesNarrative" | "executionOpen" | "expanded" | "timeZoneHelp" | "recentOpen" | "configCategory" | "configKey">;

export interface ViewStateStore {
  /** Fixed for the store's life: the control socket captures it once, checked, when it binds (o9o.172). */
  readonly instanceId: string;
  get(): ViewState;
  dispatch(action: Action): ViewState;
  subscribe(fn: (state: ViewState) => void): () => void;
}

export interface ExplorerRow {
  label: string;
  action: Action;
  /** One-cell disclosure hit. Kept separate from the row's open/drill action. */
  disclosureAction?: Action;
  /** stable identity — selection sync finds the row for the current location */
  key?: string;
}

export interface HitTarget {
  y: number;
  x1: number;
  x2: number;
  action: Action;
}

/** S19 round-5 (guard): the refresh owner's honest load lifecycle — the ONLY
 * state the loading spinner may ride (data absence is not a lifecycle fact) */
/** workspaces-di2: what the fleet view learns from the daemon's change stream, in its own words. A signal carries no state:
 *  the view re-reads its routes. `resync` is the stream saying it is live (nothing changed yet); `other` is a change the view
 *  has no closer name for, still re-read. */
export type FleetSignalKind = "seat-lifecycle" | "membership" | "queue" | "attention" | "activity" | "proof" | "resync" | "other";
export interface FleetSignal {
  kind: FleetSignalKind;
}

export interface LoadState {
  lastSuccessAt?: number | undefined;
  /** Oldest successful source retained because its latest read failed. */
  retainedAt?: number | undefined;
  /** Known change or lost authority contact; quiet elapsed time alone never sets this. */
  stale?: boolean;
  connection?: "connected" | "dropped" | "reconnecting" | "unavailable";
  /** workspaces-di2 (verify-qa, reviews 1 and 2): why a stale view is stale, so the screen can say it truly.
   *  `read-failed`: the latest read failed. `stream-unavailable`: the daemon offers no change stream, so the view hears of no
   *  change (never retried). `stream-down`: the change stream dropped and is reconnecting. `change`: the daemon reported a
   *  change and no read since has confirmed it (the re-read is scheduled or in flight). `aged`: the last read was good, but none
   *  has been confirmed within the bound. `pending`: a re-read is requested for another reason (a reconnect, a page switch). */
  staleCause?: "read-failed" | "stream-unavailable" | "stream-down" | "change" | "aged" | "pending" | undefined;
  /** workspaces-2d1: the daemon gave no answer to any read of the latest page pass (a stopped daemon refuses the
   *  connection; a paused one times out). `since` is the first such pass, kept until a pass gets any answer. */
  unreachable?: { since: number; detail: string; target?: string };
  /** a hydrate refresh is running right now */
  inFlight: boolean;
  /** at least one refresh has completed (success or failure) */
  settled: boolean;
}

/** S19 round-5 (guard): one seat's fresh pane-output event — key matches the
 * agent's stable explorer-row key; at = owner clock ms when observed */
export interface RowFlash {
  key: string;
  at: number;
}

export interface Screen {
  lines: string[];
  /** actual L2 pane boundary; input and styling consume this exact value */
  explorerWidth: number;
  hitMap: HitTarget[];
  contentTargets: HitTarget[];
  contentMaxOffset: number;
  /** workspaces-6ge: the scroll that shows the next content target below the shown rows (or the previous one above), and that
   *  target's index among the targets shown after it; absent when no target lies that way. */
  contentReveal?: { down?: { delta: number; select: number }; up?: { delta: number; select: number } } | undefined;
  explorerRows: Array<ExplorerRow & { y: number }>;
  /** slice-17: token segments for canvas-rendered content rows (keyed by
   * 1-based terminal row) — the paint layer renders them with its own Style;
   * plain(segs) === the row's content text BY CONSTRUCTION (strip-invariant) */
  segRows?: Record<number, Array<{ text: string; token?: import("./theme.js").Token | undefined; bold?: boolean; bg?: import("./theme.js").Token | undefined; inverse?: boolean }>>;
  /** S19: explorer seg-run channel — a row's paint runs (round-4: status
   * badge + right meta) carry their own tokens through stylization (keyed by
   * 1-based row; start = column within the LEFT cell after the selection-
   * marker slot; runs are in ascending start order) */
  explorerMeta?: Record<number, Array<{ start: number; segs: Array<{ text: string; token?: import("./theme.js").Token | undefined; bold?: boolean; bg?: import("./theme.js").Token | undefined; inverse?: boolean }> }>>;
  /** S19 round-5 (guard): 1-based terminal rows whose agent produced fresh
   * PANE OUTPUT inside the one-shot flash window — stylize inverts exactly
   * these rows (the tmux-style activity row flash) */
  flashRows?: number[];
  /** true when this frame contains time-driven motion (spinner frame or an
   * un-expired flash) — the entry loop keeps redrawing while set */
  motionActive?: boolean;
  /** Command readiness pulse is independent of content loading/progress. */
  commandMotionActive?: boolean;
}

export type InputEvent =
  | { type: "paste"; text: string }
  | { type: "char"; ch: string }
  | { type: "key"; key: "up" | "down" | "left" | "right" | "pageup" | "pagedown" | "home" | "end"; action: Action }
  | { type: "key"; key: "enter"; action: Action }
  | { type: "key"; key: "backspace" | "escape" | "tab" | "ctrl-c" }
  | { type: "mouse"; button: number; x: number; y: number };
