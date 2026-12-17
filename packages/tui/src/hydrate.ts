import { damagedColumns } from "./damaged.js";
import { composeHumanUpdates, type DeliveredHumanUpdates } from "./attention/attention-model.js";
import { readTerminals } from "./terminals/terminal-model.js";
import { fileTargetForPath } from "./reading.js";
import { DaemonRefusalError } from "./refusal.js";
// Snapshot hydrator: maps the §4.A daemon reads (via DaemonClient, the one
// HTTP module) into FleetSnapshot for the renderer. Mapping discipline
// (PIN 2/PIN 3, planner Phase-2 reminders):
//   - STATUS and Needs-You content are carried VERBATIM from the served
//     projections — no synthesis, no staleness "improvement", no client-side
//     thresholds. The idle-with-work threshold reaches us already serialized
//     inside the served evidence/threshold strings, so this module needs no
//     threshold constant at all (nothing is recomputed — the honest form of
//     "don't re-hardcode IDLE_WITH_WORK_THRESHOLD_MIN").
//   - The two `stuck` legs (idle-with-work vs too-long-in-state) stay distinct
//     by construction: identity/summary/evidence/threshold render verbatim.
//   - host/rig-down composes BESIDE the items (hostsDown), never into them.
//   - A failed read leaves its portion honest-empty and records a NAMED error.
import { emptySnapshot } from "./state.js";
import type { ConfigRead } from "./config/config-model.js";
import type { ConnectionsRead, ControlPlaneRead, SlackManifestRead } from "./connections/connections-model.js";
import type { UsageRead } from "./usage/usage-model.js";
import type { DaemonClient } from "./daemon-client.js";
import { parse as parseYaml } from "yaml";
import type { AgentRow, FleetSnapshot, HealthCoverage, HealthRecord, HostNode, NeedsItem, ParkedSeatRead, PodNode, QueueRead, RecentTransitionSnap, SeatActivitySummary, SliceDetailSnap, SpecEntry, TerminalSeat, ViewState } from "./types.js";
import { isHumanSeatSession } from "./pulse/pulse-model.js";
import { postureLineParts } from "./time.js";
import { STATUS_UNREAD } from "./seat-status-name.js";

// Narrow read-shapes: just the served fields this module consumes (names match
// the daemon's serialized output — see the Phase-2 endpoint-shape survey).
/** The daemon's parked diagnosis of one rig (the rig-scoped parked read): only the per-seat verdict, its reason, its open-obligation count and its unhealthy-held count are read. */
interface ParkedRigRead {
  rig?: { seats?: { sessionName?: string; parked?: boolean | "indeterminate"; reason?: string; obligations?: { openCount?: number; unhealthyHeldCount?: number } }[] };
}

interface RigSummaryRead {
  id: string;
  name: string;
  lifecycleState?: string;
  hasLiveAgents?: boolean | null;
}
/** One rig of the ps read: the daemon's own rollup, of which only the attention count is read here. */
interface PsRigRead {
  rigId?: string;
  attentionCount?: number;
}
interface RigStatusRead {
  status?: string;
  seatsTotal?: number;
  seatsRunning?: number;
}
interface InstanceHealthRead extends ControlPlaneRead {
  selfHostId?: string | null;
}
interface HealthProjectionRead {
  schema: "openrig.health-list/v0alpha1";
  evaluatedAt: string | null;
  total: number;
  limit: number;
  truncated: boolean;
  records: HealthRecord[];
  coverage?: HealthCoverage[];
}
interface NodeInventoryRead {
  nodeId?: string;
  logicalId: string;
  podNamespace?: string | null;
  nodeKind: "agent" | "infrastructure";
  runtime: string | null;
  model?: string | null;
  lifecycleState: string;
  sessionStatus?: string | null;
  /** workspaces-7nh: the daemon's mark that this exited, unbound session was stopped on purpose (rig down). */
  intentionallyStopped?: boolean;
  startupStatus?: string | null;
  /** workspaces-k3qe: the startup status as recorded, before the daemon's identity down-rank (seat-launch.ts). */
  storedStartupStatus?: string | null;
  /** The daemon's latest launch or lifecycle error, verbatim: what stopped the seat and the command that resumes it. */
  latestError?: string | null;
  /** workspaces-0xml: why a seat that is not running is held (the latest node.held event's reason, e.g. "waiting for operator"). */
  heldReason?: string | null;
  /** workspaces-0yz3: the daemon's one decision of the seat's table status (seat-status.ts); absent from a daemon that does not serve it. */
  seatStatus?: { status?: string; reason?: string | null; decidedBy?: string | null } | null;
  terminalActive?: boolean | null;
  /** arch 3a947fb1: raw window_activity ISO (owner idle-age is derived at the
   * renderer). Absent/null when the seat has no observation. */
  lastActivityAt?: string | null;
  agentActivity?: {
    state?: string;
    reason?: string | null;
    evidenceSource?: string | null;
    eventAt?: string | null;
  } | null;
  /** S19 — the served taxonomy state; display comes from the daemon's one bridge. */
  activityState?: {
    activity?: string | null;
    display?: string;
    needsInput?: { count?: number; reason?: string | null } | null;
    decidedBy?: string | null;
  } | null;
  /** The daemon's seat posture (daemon domain/seat-posture.ts): `tool` names the oldest open tool call, `toolStartedAt` its start,
   *  `toolConfirmed` whether its own start is inside the hook freshness window, `otherOpenCalls` the rest of the turn's open calls. */
  seatPosture?: { kind?: string; at?: string | null; tool?: string | null; toolStartedAt?: string | null; toolConfirmed?: boolean; otherOpenCalls?: number; line?: string; lineParts?: unknown } | null;
  identityVerdict?: { verdict?: string; reason?: string | null } | null;
  canonicalSessionName: string | null;
  tmuxAttachCommand?: string | null;
  cwd?: string | null;
  resolvedSpecName: string | null;
  profile?: string | null;
  resolvedSpecVersion?: string | null;
  resolvedSpecHash?: string | null;
  contextUsage?: {
    availability: "known" | "unknown";
    usedPercentage: number | null;
    contextWindowSize: number | null;
    totalInputTokens: number | null;
    totalOutputTokens: number | null;
  };
  hasAssignedWork?: boolean;
  assignedWorkCount?: number;
  pendingWorkCount?: number;
  inProgressWorkCount?: number;
  blockedWorkCount?: number;
}
interface SpecLibraryRead {
  id: string;
  kind: "rig" | "agent" | "workflow";
  name: string;
  version?: string;
  sourcePath?: string;
  resolvedSourcePath?: string | null;
  sourceType?: "builtin" | "user_file";
  relativePath?: string;
  updatedAt?: string;
  /** workflow entries only (served on the list read) */
  rolesCount?: number;
  stepsCount?: number;
  status?: string;
}
interface AgentSpecReviewRead {
  sourceState?: "draft" | "file_preview" | "library_item";
  kind: "agent";
  description?: string;
  profiles?: { name: string }[];
  resources?: { skills?: string[]; guidance?: string[]; plugins?: string[]; subagents?: string[] };
  startup?: { files?: { path: string; required: boolean }[] };
  raw?: string;
}
interface RigSpecReviewRead {
  sourceState?: "draft" | "file_preview" | "library_item";
  kind: "rig";
  format?: "pod_aware" | "legacy";
  pods?: {
    id: string;
    namespace?: string;
    label?: string;
    members: { id: string; agentRef: string; runtime: string; profile?: string }[];
    edges: { from: string; to: string; kind: string }[];
  }[];
  nodes?: { id: string; runtime: string; role?: string; model?: string }[];
  edges?: { from: string; to: string; kind: string }[];
  graph?: {
    nodes: { id: string; label: string; pod?: string; runtime: string; kind: "agent" | "infrastructure" }[];
    edges: { source: string; target: string; kind: string }[];
  };
  raw?: string;
}
type SpecLibraryReviewRead = AgentSpecReviewRead | RigSpecReviewRead;
interface RigSpecJsonRead {
  name?: string;
  pods?: { members?: { agentRef?: string }[] }[];
}
interface NeedsYouItemRead {
  hostId?: string;
  source: "agent" | "derived";
  identity: string;
  summary: string;
  leg: string;
  where: string;
  destinationSession: string | null;
  derived: { kind: string; evidence: string; threshold: string } | null;
  qitemId: string | null;
  evidenceRef: string | null;
  unblocks: string | null;
}
interface ReviewFleetRead {
  needsYou?: { items?: NeedsYouItemRead[] };
  hosts?: { hostId: string; status: { status: string } }[];
  registryError?: string | null;
}
interface AttentionAggregateRead {
  hosts?: { hostId: string; status: string; error?: string }[];
}
interface StreamItemRead {
  tsEmitted: string;
  sourceSession: string;
  body: string;
  streamSortKey: string;
}
// The served queue-item fields the PULSE joins consume (camelCase QueueItem,
// queue-repository.ts). Both reads return this shape; the TUI maps + presents.
interface QueueItemRead {
  sourceSession?: string | null;
  qitemId: string;
  state: string;
  destinationSession: string;
  blockedOn: string | null;
  handedOffTo: string | null;
  tier: string | null;
  tags: string[] | null;
  unreadable?: unknown;
  summary: string | null;
  body?: string;
  claimedAt: string | null;
  tsUpdated: string;
}

function toQueueRead(item: QueueItemRead): QueueRead {
  return {
    qitemId: item.qitemId,
    sourceSession: item.sourceSession,
    state: item.state,
    destinationSession: item.destinationSession,
    blockedOn: item.blockedOn,
    handedOffTo: item.handedOffTo,
    tier: item.tier,
    tags: item.tags,
    ...(damagedColumns(item).length > 0 ? { unreadable: item.unreadable } : {}),
    summary: item.summary,
    body: item.body ?? "",
    claimedAt: item.claimedAt,
    tsUpdated: item.tsUpdated,
  };
}

function fmtTokens(input: number | null, output: number | null): string | null {
  if (input == null && output == null) return null;
  const total = (input ?? 0) + (output ?? 0);
  return total >= 1000 ? `${String(Math.round(total / 1000))}k` : String(total);
}

/** workspaces-0yz3: a seat's table status as the daemon serves it. Absent (an older daemon, or an entry that skipped the enrichment) is the
 *  named state "status_unread"; nothing is derived from the raw fields in its place. */
export { STATUS_UNREAD };
function servedStatus(node: NodeInventoryRead): string {
  const served = node.seatStatus?.status;
  if (typeof served !== "string" || served === "") return STATUS_UNREAD;
  return served === "not_running" ? node.sessionStatus ?? "unknown" : served;
}

function toAgentRow(node: NodeInventoryRead): AgentRow {
  const ctx = node.contextUsage;
  const known = ctx?.availability === "known";
  const heldReason = typeof node.heldReason === "string" && node.heldReason.trim() !== "" ? node.heldReason : null;
  const row: AgentRow = {
    nodeId: node.nodeId,
    name: node.logicalId,
    runtime: node.runtime ?? "unknown",
    model: node.model ?? null,
    spec: node.resolvedSpecName ?? "",
    profile: node.profile ?? null,
    specVersion: node.resolvedSpecVersion ?? null,
    specHash: node.resolvedSpecHash ?? null,
    // honest-unknown: no value in the projection → null → renders "—"
    context: known && ctx.usedPercentage != null ? Math.round(ctx.usedPercentage) : null,
    tokens: known ? fmtTokens(ctx.totalInputTokens, ctx.totalOutputTokens) : null,
    contextWindowSize: known ? ctx.contextWindowSize : null,
    totalInputTokens: known ? ctx.totalInputTokens : null,
    totalOutputTokens: known ? ctx.totalOutputTokens : null,
    hasAssignedWork: node.hasAssignedWork,
    assignedWorkCount: node.assignedWorkCount,
    pendingWorkCount: node.pendingWorkCount,
    inProgressWorkCount: node.inProgressWorkCount,
    blockedWorkCount: node.blockedWorkCount,
    activity: {
      activity: node.activityState?.activity ?? node.activityState?.display ?? node.agentActivity?.state ?? null,
      needsInput: node.activityState?.needsInput
        ? { count: node.activityState.needsInput.count ?? 0, reason: node.activityState.needsInput.reason ?? null }
        : null,
      decidedBy: node.activityState?.decidedBy ?? null,
      signalReason: node.agentActivity?.reason ?? null,
      signalSource: node.agentActivity?.evidenceSource ?? null,
      signalState: node.agentActivity?.state ?? null,
      eventAt: node.agentActivity?.eventAt ?? null,
    },
    // workspaces-o9o.4: the open tool call the daemon's posture names, served verbatim; the renderer ages it on its own clock.
    // Confirmed only as the daemon says (the call's own start is fresh), never from the posture's kind: hc's busy is run-level (verify-qa F1).
    runningTool: node.seatPosture?.tool && node.seatPosture.toolStartedAt
      ? { name: node.seatPosture.tool, since: node.seatPosture.toolStartedAt, confirmed: node.seatPosture.toolConfirmed === true, more: node.seatPosture.otherOpenCalls ?? 0 }
      : null,
    postureLine: node.seatPosture?.line ?? null,
    postureAt: node.seatPosture?.at ?? null,
    postureToolStartedAt: node.seatPosture?.toolStartedAt ?? null,
    postureLineParts: postureLineParts(node.seatPosture?.lineParts),
    latestError: typeof node.latestError === "string" && node.latestError.trim() !== "" ? node.latestError : null,
    heldReason,
    // workspaces-0yz3: the status is the daemon's (node.seatStatus, daemon seat-status.ts), rendered as served. A daemon that does not
    // serve it leaves the row at "status_unread", a named state: this reader never rebuilds the rule from the raw fields. "not_running"
    // is a session that is neither running nor ready; its own word is the session status the daemon serves beside it.
    status: servedStatus(node),
    live: node.lifecycleState === "running",
    canRun: node.lifecycleState !== "running"
      && node.sessionStatus !== "running"
      && node.sessionStatus !== "ready"
      && node.terminalActive !== true,
    session: node.canonicalSessionName,
    attach: node.tmuxAttachCommand ?? null,
    cwd: node.cwd ?? null,
    // S19 round-5: served terminalActive VERBATIM — the pane-output substrate
    // (tmux window_activity within the silence window); null = no signal
    paneActive: node.terminalActive ?? null,
  };
  // workspaces-daw: a blocked launch offers no run ▸. That relaunch is not the daemon's fix ("rig seat continue", which the
  // TUI cannot do), and measured on a private daemon it was refused (no_usable_snapshot) and changed nothing. term ▸ stays:
  // the pane is where a held launch is resolved; the detail page carries the daemon's fix verbatim.
  if (row.status === "launch_blocked") row.canRun = false;
  return row;
}

function groupPods(nodes: NodeInventoryRead[]): PodNode[] {
  const pods: Map<string, AgentRow[]> = new Map();
  for (const node of nodes) {
    if (node.nodeKind !== "agent") continue;
    const pod = node.podNamespace ?? "(no pod)";
    const list = pods.get(pod) ?? [];
    list.push(toAgentRow(node));
    pods.set(pod, list);
  }
  return [...pods.entries()].map(([name, agents]) => ({ name, agents }));
}

/** workspaces-rxk: the seats groupPods leaves out (nodeKind other than agent), served verbatim so the rig page can list them. */
function terminalSeats(nodes: NodeInventoryRead[]): TerminalSeat[] {
  return nodes.filter((node) => node.nodeKind !== "agent").map((node) => ({
    name: node.logicalId, pod: node.podNamespace ?? "(no pod)", runtime: node.runtime ?? "unknown",
    sessionStatus: node.sessionStatus ?? null, session: node.canonicalSessionName ?? null, attach: node.tmuxAttachCommand ?? null,
  }));
}

function toNeedsItem(item: NeedsYouItemRead): NeedsItem {
  // verbatim carry: served kind + summary/evidence; the target is the
  // session/where the daemon already names (identity prefix for derived rows)
  const target = item.source === "derived" ? (item.identity.split("|")[0] ?? item.where) : (item.destinationSession ?? item.where);
  const detail = item.derived ? `${item.summary} — ${item.derived.evidence}` : item.summary;
  return {
    source: item.source,
    kind: item.derived?.kind ?? item.leg,
    target,
    detail,
    qitemId: item.qitemId,
    evidenceRef: item.evidenceRef,
    unblocks: item.unblocks,
    ...(item.hostId ? { hostId: item.hostId } : {}),
  };
}

function resolveAgentRef(ref: string, agentSpecNames: Set<string>): string {
  if (agentSpecNames.has(ref)) return ref;
  const basename = ref.replace(/\/+$/, "").split("/").at(-1)?.replace(/\.(?:ya?ml|json)$/, "");
  return basename && agentSpecNames.has(basename) ? basename : ref;
}

function agentNamespace(relativePath?: string): string | undefined {
  if (!relativePath) return undefined;
  const parts = relativePath.replaceAll("\\", "/").split("/").filter(Boolean);
  const dirs = parts.slice(0, -1);
  const agentsAt = dirs.lastIndexOf("agents");
  const candidates = agentsAt >= 0 ? dirs.slice(agentsAt + 1) : dirs;
  if (parts.at(-1) === "agent.yaml" || parts.at(-1) === "agent.yml") candidates.pop();
  return candidates.length > 0 ? candidates.join("/") : undefined;
}

function agentSpecTruth(raw?: string): { runtime?: string; skills: string[] } {
  if (!raw) return { skills: [] };
  try {
    const spec = parseYaml(raw) as Record<string, unknown> | null;
    if (!spec || typeof spec !== "object") return { skills: [] };
    const defaults = spec["defaults"] as Record<string, unknown> | undefined;
    const profiles = spec["profiles"] as Record<string, unknown> | undefined;
    const profile = (profiles?.["default"] ?? Object.values(profiles ?? {})[0]) as Record<string, unknown> | undefined;
    const uses = profile?.["uses"] as Record<string, unknown> | undefined;
    const skills = Array.isArray(uses?.["skills"])
      ? uses["skills"].filter((skill): skill is string => typeof skill === "string")
      : [];
    return {
      ...(typeof defaults?.["runtime"] === "string" ? { runtime: defaults["runtime"] } : {}),
      skills,
    };
  } catch {
    return { skills: [] };
  }
}

/** Cross-cycle memo for spec-detail reviews, keyed by `${id}@${updatedAt}` —
 * avoids re-reading every spec every refresh; the key rolls when the library
 * entry's updatedAt changes. Owned by the caller (instance-scoped, no module state). */
export type SpecReviewCache = Map<string, SpecLibraryReviewRead>;
export type HydrateViewContext = Pick<ViewState, "project" | "section" | "viewTab" | "drill" | "file" | "externalUrl" | "terminalView" | "attentionOpen" | "pendingDrill">;

export async function hydrateSnapshot(
  client: DaemonClient,
  reviewCache?: SpecReviewCache,
  executionMission?: string | null,
  sliceDetailName?: string | null,
  currentRigName?: string | null,
  viewContext?: HydrateViewContext,
): Promise<FleetSnapshot> {
  const readErrors: string[] = [];
  async function safe<T>(label: string, fn: () => Promise<unknown>): Promise<T | null> {
    try {
      return (await fn()) as T;
    } catch (err) {
      if (err instanceof DaemonRefusalError) throw err;
      readErrors.push(`${label}: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  }

  if (viewContext?.file) {
    const target = viewContext.file;
    const actionClient = client.forAction("session");
    const [result, roots] = await Promise.all([actionClient.readFile(target), safe<Awaited<ReturnType<DaemonClient["fileRoots"]>>>("file-roots", () => actionClient.fileRoots())]);
    if (!("error" in result) && !result.resolvedPath) {
      const canonical = fileTargetForPath(result.absolutePath, roots?.roots ?? []);
      if (canonical?.root === target.root) result.resolvedPath = canonical.path;
    }
    return { ...emptySnapshot(), fileRead: { target, result, readAt: new Date().toISOString() }, fileRoots: roots?.roots ?? [], readErrors, hydratedAt: new Date().toISOString() };
  }
  if (viewContext?.externalUrl) return { ...emptySnapshot(), hydratedAt: new Date().toISOString() };

  if (viewContext?.section === "needs") {
    const [attention, updates, roots] = await Promise.all([
      safe<NonNullable<FleetSnapshot["attentionRead"]>>("Feed", () => client.humanAttention(viewContext.attentionOpen)),
      safe<DeliveredHumanUpdates>("delivered updates", () => client.humanUpdates()),
      safe<Awaited<ReturnType<DaemonClient["fileRoots"]>>>("file-roots", () => client.fileRoots()),
    ]);
    const attentionRead = composeHumanUpdates(attention, updates, viewContext.attentionOpen);
    return { ...emptySnapshot(), attentionRead, fileRoots: roots?.roots ?? [], readErrors, hydratedAt: new Date().toISOString() };
  }

  if (viewContext?.section === "system") {
    const health = await safe<HealthProjectionRead>("health-findings", () => client.healthFindings());
    return { ...emptySnapshot(), ...(health ? { health: { ...health, availability: "loaded" as const } } : {}), readErrors, hydratedAt: new Date().toISOString() };
  }

  // Project reads never fall back to the daemon's default workspace or fleet queue.
  if (viewContext?.section === "scopes") {
    const projects = await safe<NonNullable<FleetSnapshot["projects"]>>("projects", () => client.projects());
    const selected = viewContext.project;
    const project = selected && projects?.projects.find(p => p.id === selected.id && p.root === selected.root);
    if (selected && (!project || project.error)) readErrors.push(`project ${selected.id}: ${project?.error ?? "selection changed or unavailable; choose the project again"}`);
    const readable = !!project && !project.error;
    const scopes = readable ? await safe<{ missions: FleetSnapshot["scopes"]; sources?: Record<string, string>; readErrors?: string[] }>("scopes", () => client.scopesDetailed(selected)) : null;
    const mission = scopes?.missions?.find(m => m.mission === executionMission);
    const slice = mission?.slices.find(s => s.dirName === sliceDetailName);
    const [execution, detail, roots] = await Promise.all([
      readable && executionMission && !mission?.error ? safe<{ rows: NonNullable<FleetSnapshot["execution"]>[] }>("execution", () => client.execution(executionMission, selected)) : null,
      readable && executionMission && sliceDetailName && !mission?.error && !slice?.error ? safe<SliceDetailSnap>("slice-detail", () => client.sliceDetail(sliceDetailName, executionMission, selected)) : null,
      safe<Awaited<ReturnType<DaemonClient["fileRoots"]>>>("file-roots", () => client.fileRoots()),
    ]);
    readErrors.push(...(scopes?.readErrors ?? []));
    return { ...emptySnapshot(), projects, projectRead: selected, projectSources: scopes?.sources, scopes: scopes?.missions ?? [], execution: execution?.rows[0] ?? null, executionMission, sliceDetail: detail, sliceDetailName, fileRoots: roots?.roots ?? [], readErrors, hydratedAt: new Date().toISOString() };
  }

  if (viewContext?.section === "terminals") {
    const terminals = await readTerminals(client, viewContext.terminalView);
    return { ...emptySnapshot(), terminals, hydratedAt: new Date().toISOString(), readErrors: terminals.error ? [terminals.error] : [] };
  }

  // USAGE ACROSS HOSTS: one GET of the daemon's view across registered hosts, answered from memory there and on every
  // host. Never the refresh route.
  if (viewContext?.section === "usage-hosts") {
    const status = await client.usageAcrossHosts();
    if (!("view" in status)) readErrors.push(`usage across hosts: ${status.error}`);
    return { ...emptySnapshot(), usageHosts: { status }, readErrors, hydratedAt: new Date().toISOString() };
  }

  // COST: read-only GETs of the daemon's cost view and EDG graph summary, computed from what it already stores. Starts no lookup of any kind.
  if (viewContext?.section === "cost") {
    const [status, edgSummary] = await Promise.all([
      client.usageCost(),
      client.graphsSummary(),
    ]);
    if (!("body" in status)) readErrors.push(`cost: ${status.error}`);
    return { ...emptySnapshot(), cost: { status, edgSummary }, readErrors, hydratedAt: new Date().toISOString() };
  }

  // USAGE: one GET of the provider read model, answered from the daemon's memory. Never the refresh route. Only
  // when the model has no usage rows does it read the config browser, to tell "off" from "not served".
  if (viewContext?.section === "usage") {
    const status = await client.providerStatus();
    if (!("model" in status)) readErrors.push(`provider status: ${status.error}`);
    let switchSetting: UsageRead["switchSetting"];
    if ("model" in status && !Array.isArray(status.model["usage"])) {
      const config = await safe<ConfigRead>("CONFIG", () => client.configBrowser());
      const entry = config?.entries.find((e) => e.key === "provider.usage_windows");
      switchSetting = config ? (entry ? { value: entry.value, source: entry.source } : "absent") : null;
    }
    return { ...emptySnapshot(), usage: { status, ...(switchSetting !== undefined ? { switchSetting } : {}) }, readErrors, hydratedAt: new Date().toISOString() };
  }

  // CONFIG never invokes fleet aggregation, host probes, queue enrichment or provider checks.
  // Failures replace earlier values with an explicit unavailable state.
  if (viewContext?.section === "config") {
    let configError: string | undefined;
    const actionClient = client.forAction("session");
    const passive = async <T>(label: string, read: () => Promise<unknown>): Promise<T | null> => {
      try { return await read() as T; } catch (error) { if (error instanceof DaemonRefusalError) throw error; readErrors.push(`${label}: unavailable`); return null; }
    };
    const [config, controlPlane, connections] = await Promise.all([
      passive<ConfigRead>("CONFIG", () => actionClient.configBrowser().catch((error: unknown) => {
        configError = error instanceof Error ? error.message : "Read failed; cause not identified.";
        throw error;
      })),
      passive<ControlPlaneRead>("control plane", () => actionClient.health()),
      passive<ConnectionsRead>("Slack observation", () => actionClient.connections()),
    ]);
    let daemonTarget = "unreported";
    try { daemonTarget = new URL(client.baseUrl).origin; } catch { /* no raw invalid target */ }
    return { ...emptySnapshot(), config, configError, controlPlane, connections, daemonTarget, hydratedAt: new Date().toISOString(), readErrors };
  }

  const readingOnly = viewContext?.section === "specs";
  const fileRoots = readingOnly ? await safe<Awaited<ReturnType<DaemonClient["fileRoots"]>>>("file-roots", () => client.fileRoots()) : null;
  const topologyLeaf = viewContext?.section === "topology" ? viewContext.drill.at(-1) : undefined;
  const wantsConnections = viewContext?.section === "connections";
  const wantsSpecs = !viewContext || viewContext.section === "specs" || topologyLeaf?.kind === "agent";
  const wantsTopologyScope = !viewContext || viewContext.section === "topology";
  const wantsRecent = wantsTopologyScope && (!topologyLeaf || topologyLeaf.kind === "host" || topologyLeaf.kind === "rig");
  const focusedTopology = !!viewContext && wantsTopologyScope && viewContext.viewTab !== "pulse";
  const broadReads = !readingOnly && !focusedTopology && !wantsConnections;
  // Seat rows (Q / WORK / NOW) join these four lists: only a seat's page and the drilled table tab show them.
  const seatQueueReads = broadReads || (focusedTopology && (topologyLeaf?.kind === "agent" || (!!topologyLeaf && viewContext.viewTab === "table")));
  const healthRequested = broadReads || viewContext.viewTab === "health";
  const wantsGraph = wantsTopologyScope && (!viewContext || viewContext.viewTab === "graph");
  // A pending pod/agent address needs every rig's seats to resolve.
  const pendingInventory = viewContext?.pendingDrill?.resource === "pod" || viewContext?.pendingDrill?.resource === "agent";

  const [instanceHealth, healthProjection, agg, summaries, library, review, attention, blocked, inProgress, pending, recentlyFinished, scopesRead, executionRead, connectionsRead] = await Promise.all([
    safe<InstanceHealthRead>("health", () => client.health()),
    !healthRequested ? Promise.resolve(null) : safe<HealthProjectionRead>("health-findings", () => client.healthFindings()),
    !broadReads ? Promise.resolve(null) : safe<AttentionAggregateRead>("attention-aggregate", () => client.attentionAggregate()),
    readingOnly ? Promise.resolve(null) : safe<RigSummaryRead[]>("rigs-summary", () => client.rigsSummary()),
    (wantsSpecs || wantsConnections) ? safe<SpecLibraryRead[]>("specs-library", () => client.specsLibrary()) : Promise.resolve(null),
    !broadReads ? Promise.resolve(null) : safe<ReviewFleetRead>("review-fleet", () => client.reviewFleet()),
    // PULSE ▲ NEEDS YOU + ⧗ BLOCKED + ◌ PARKED — the shipped queue reads (increments 2/2b)
    !seatQueueReads ? Promise.resolve(null) : safe<QueueItemRead[]>("queue-attention", () => client.queueAttention()),
    !seatQueueReads ? Promise.resolve(null) : safe<QueueItemRead[]>("queue-blocked", () => client.queueBlocked()),
    !seatQueueReads ? Promise.resolve(null) : safe<QueueItemRead[]>("queue-in-progress", () => client.queueInProgress()),
    // PULSE UP NEXT + JUST FINISHED lane reads (increment 3) — same shipped /list route
    !seatQueueReads ? Promise.resolve(null) : safe<QueueItemRead[]>("queue-pending", () => client.queuePending()),
    !broadReads ? Promise.resolve(null) : safe<QueueItemRead[]>("queue-recently-finished", () => client.queueRecentlyFinished()),
    !broadReads ? Promise.resolve(null) : safe<{ missions: unknown[]; sourceObservation?: { state: string } }>("scopes", () => client.scopesDetailed() as Promise<{ missions: unknown[] }>),
    !broadReads ? Promise.resolve(null) : safe<{ rows?: unknown[] }>("execution", () => client.execution(executionMission ?? undefined) as Promise<{ rows?: unknown[] }>),
    wantsConnections ? safe<ConnectionsRead>("connections", () => client.connections()) : Promise.resolve(null),
  ]);

  const execution = (executionRead?.rows?.[0] ?? null) as FleetSnapshot["execution"];
  const detailMission = executionMission ?? execution?.mission ?? undefined;
  const sliceDetailRead = broadReads && sliceDetailName
    ? await safe<SliceDetailSnap>(`slice-detail(${sliceDetailName})`, () => client.sliceDetail(sliceDetailName, detailMission))
    : null;

  // Optional: an older daemon has no manifest route; the page then points at the CLI instead.
  const isSlackManifestRead = (value: unknown): value is SlackManifestRead =>
    value !== null && typeof value === "object"
    && "url" in value && typeof value.url === "string"
    && "yaml" in value && typeof value.yaml === "string";
  const slackManifest = wantsConnections
    ? await client.slackManifest().then((m) => (isSlackManifestRead(m) ? m : null), (error: unknown) => { if (error instanceof DaemonRefusalError) throw error; return null; })
    : null;

  const agentSpecNames = new Set((library ?? []).filter((entry) => entry.kind === "agent").map((entry) => entry.name));
  if (scopesRead?.sourceObservation?.state === "unavailable") readErrors.push("scopes: proof source updates unavailable; current HTTP basis only");
  if (review?.registryError) readErrors.push(`review-fleet registry: ${review.registryError}`);
  const recentTransitionsRig = currentRigName ?? (!viewContext ? summaries?.[0]?.name : null) ?? null;
  const recentTransitionsScope = topologyLeaf?.kind === "host"
    ? { kind: "instance" } as const
    : recentTransitionsRig ? { kind: "rig", rig: recentTransitionsRig } as const : null;
  const recentTransitions = wantsRecent && recentTransitionsScope
    ? await safe<RecentTransitionSnap[]>(
        `queue-recent(${recentTransitionsScope.kind === "instance" ? "instance" : recentTransitionsScope.rig})`,
        () => client.queueRecentTransitions(recentTransitionsScope),
      )
    : null;

  // BLOCKED ON AGENTS label==referent (r1 finding): blockedOn is a qitem POINTER
  // for agent-blocks, so the blocking AGENT is that qitem's OWNER. Resolve each
  // via the shipped single-qitem daemon read (client.queueItem) — a BOUNDED
  // per-row lookup. Canonical human references take precedence even when their
  // local part starts with qitem-; typed and legacy gates are not local IDs.
  // A miss (gate name / closed blocker) degrades QUIETLY to the raw blockedOn at
  // render (honest) — this is enrichment, NOT a load-bearing read, so it must not
  // pollute readErrors / the "reads failed" status line (the blocked LIST read,
  // which IS load-bearing, already goes through safe()).
  const blockedResolved: QueueRead[] = await Promise.all(
    (blocked ?? []).map(async (item) => {
      const read = toQueueRead(item);
      if (read.blockedOn && !isHumanSeatSession(read.blockedOn) && read.blockedOn.startsWith("qitem-")) {
        const blocker = (await client.queueItem(read.blockedOn, { optional: true }).catch((error: unknown) => { if (error instanceof DaemonRefusalError) throw error; return null; })) as QueueItemRead | null;
        read.blockerSession = blocker?.destinationSession ?? null;
      }
      return read;
    }),
  );

  // Topology: the local host expands to the daemon's rigs; remote hosts come
  // from the aggregate with reachability only (per-rig start; the all-rigs
  // level is deliberately under-designed — founder capture).
  const rigs = [];
  const rigsDown: FleetSnapshot["hostsDown"] = [];
  const rigSpecRefs: Map<string, string[]> = new Map(); // rig-spec name → agentRefs
  const rigConsumers: Map<string, NonNullable<SpecEntry["consumers"]>> = new Map();
  // PULSE ◌ PARKED WITH BATON — the ps/activity side of the join, accumulated
  // across rigs from the SAME nodes read that feeds topology (no extra fetch):
  // one entry per agent seat WITH a canonical session (infra seats have none).
  const seatActivity: SeatActivitySummary[] = [];
  // workspaces-egy6.6: the attention count is the daemon's (the one predicate seatNeedsAttention), read here and never rebuilt from the seat
  // statuses. Read once, and only when some rig's inventory is read: a names-only landing page reads nothing else (navigation-continuity).
  let attentionByRig: Map<string, number> | null = null;
  const psAttention = async (): Promise<Map<string, number>> => {
    if (attentionByRig) return attentionByRig;
    const psRigs = await safe<PsRigRead[]>("ps", () => client.ps());
    return attentionByRig = new Map((Array.isArray(psRigs) ? psRigs : []).flatMap((entry) => typeof entry.rigId === "string" && typeof entry.attentionCount === "number" ? [[entry.rigId, entry.attentionCount] as const] : []));
  };
  // workspaces-egy6.7: the daemon's parked diagnosis, one rig-scoped read per rig whose seats were read on a broad (PULSE-capable) hydration.
  const parkedSeats: ParkedSeatRead[] = [];
  for (const rig of summaries ?? []) {
    const readInventory = wantsConnections ? connectionsRead?.configuration?.inboundDestination?.split("@")[1] === rig.name
      : !focusedTopology || topologyLeaf?.kind === "host" || currentRigName === rig.name || pendingInventory;
    const nodes = readInventory ? await safe<NodeInventoryRead[]>(`nodes(${rig.name})`, () => client.rigNodes(rig.id)) : null;
    const rigAttention = readInventory ? (await psAttention()).get(rig.id) : undefined;
    for (const node of nodes ?? []) {
      if (node.nodeKind !== "agent" || !node.canonicalSessionName) continue;
      seatActivity.push({
        session: node.canonicalSessionName,
        // COMPACT lane form (r1 ruling): node.logicalId served verbatim — the
        // same value TABLE renders as the agent name — NOT reconstructed from
        // the session string (a hyphen split would be lossy).
        logicalId: node.logicalId,
        // workspaces-egy6.7: the daemon's served activity word (its arbitration), not the raw pane sample
        activity: node.activityState?.display ?? null,
        lastActivityAt: node.lastActivityAt ?? null,
      });
    }
    if (broadReads && readInventory) {
      const diagnosis = await safe<ParkedRigRead>(`parked(${rig.name})`, () => client.parkedDiagnosis(rig.name));
      for (const seat of diagnosis?.rig?.seats ?? []) {
        if (typeof seat.sessionName !== "string") continue;
        parkedSeats.push({ session: seat.sessionName, parked: seat.parked === true || seat.parked === "indeterminate" ? seat.parked : false, reason: typeof seat.reason === "string" ? seat.reason : "", openCount: seat.obligations?.openCount ?? 0, unhealthyHeldCount: seat.obligations?.unhealthyHeldCount ?? 0 });
      }
    }
    // slice-17: the topology graph view consumes the DECLARED §4.A graph read
    // (nodes + edges + overlay in one fetch); a failed read leaves the view
    // honest-empty with a NAMED error, never fabricated boxes.
    const graph = wantsGraph && (topologyLeaf?.kind === "host" || recentTransitionsRig === rig.name)
      ? await safe<import("./topology/graph-types.js").RigGraph>(`graph(${rig.name})`, () => client.rigGraph(rig.id))
      : null;
    const rigRow = {
      id: rig.id,
      name: rig.name,
      pods: nodes ? groupPods(nodes) : [],
      ...(nodes ? { terminals: terminalSeats(nodes) } : {}),
      ...(!readInventory ? { inventoryNotLoaded: true } : nodes === null ? { inventoryUnavailable: true } : {}),
      ...(graph ? { graph } : {}),
      ...(rigAttention !== undefined ? { attentionCount: rigAttention } : {}),
      ...(rig.lifecycleState ? { lifecycleState: rig.lifecycleState } : {}),
      hasLiveAgents: rig.hasLiveAgents ?? null,
      authoredSpecName: undefined as string | undefined,
    };
    rigs.push(rigRow);
    if (broadReads && rig.lifecycleState && rig.lifecycleState !== "running") {
      // rig-down leg (§4.A): summary lifecycleState verbatim, enriched by the
      // rig-status projection where it answers — composed BESIDE the items.
      const st = await safe<RigStatusRead>(`rig-status(${rig.name})`, () => client.rigStatus(rig.id));
      const seatDetail = st && st.seatsTotal != null ? `${String(st.seatsRunning ?? 0)}/${String(st.seatsTotal)} seats running` : undefined;
      rigsDown.push({
        hostId: `rig:${rig.name}`,
        status: st?.status ? `${rig.lifecycleState} (${st.status})` : rig.lifecycleState,
        ...(seatDetail ? { error: seatDetail } : {}),
      });
    }
    const spec = (wantsSpecs || wantsConnections)
      ? await safe<RigSpecJsonRead>(`rig-spec(${rig.name})`, () => client.rigSpec(rig.id))
      : null;
    rigRow.authoredSpecName = spec?.name;
    const selfHostId = instanceHealth?.selfHostId?.trim();
    const localHostLabel = selfHostId !== undefined && selfHostId.length > 0 ? selfHostId : "local";
    if (spec?.name) rigConsumers.set(spec.name, [...(rigConsumers.get(spec.name) ?? []), { rig: rig.name, host: localHostLabel, status: rig.lifecycleState ?? "unknown" }]);
    if (spec?.pods) {
      const refs = spec.pods.flatMap((p) =>
        (p.members ?? [])
          .map((m) => m.agentRef)
          .filter((r): r is string => !!r)
          .map((ref) => resolveAgentRef(ref, agentSpecNames)),
      );
      if (spec.name) rigSpecRefs.set(spec.name, refs);
    }
  }
  const aggHosts = agg?.hosts ?? [];
  const localHost: HostNode = {
    id: "local",
    name: (() => {
      const id = instanceHealth?.selfHostId?.trim();
      return id !== undefined && id.length > 0 ? id : "local";
    })(),
    reachable: true,
    rigs,
  };
  const remoteHosts: HostNode[] = aggHosts
    .filter((h) => h.hostId !== "local")
    .map((h) => ({ id: h.hostId, name: h.hostId, reachable: h.status === "ok", rigs: [] }));

  // Specs: RIG + AGENT land well by consuming the existing structured review
  // for BOTH kinds. WORKFLOW remains basics. Reviews are memoized by updatedAt.
  async function specReview(entry: SpecLibraryRead): Promise<SpecLibraryReviewRead | null> {
    const key = `${entry.id}@${entry.updatedAt ?? ""}`;
    const cached = reviewCache?.get(key);
    // Re-read the selected source: an on-disk edit need not update the library row.
    if (cached && viewContext?.drill.at(-1)?.name !== entry.name) return cached;
    const review = await safe<SpecLibraryReviewRead>(`spec-review(${entry.name})`, () => client.specLibraryReview(entry.id));
    if (review && reviewCache) reviewCache.set(key, review);
    return review;
  }

  const reviewed: Map<string, SpecLibraryReviewRead> = new Map();
  await Promise.all(
    (wantsSpecs ? library ?? [] : []).filter((entry) => entry.kind !== "workflow").map(async (entry) => {
      const detail = await specReview(entry);
      if (detail) reviewed.set(entry.id, detail);
    }),
  );

  const reviewedRigRefs: Map<string, string[]> = new Map();
  for (const entry of library ?? []) {
    const detail = reviewed.get(entry.id);
    if (entry.kind !== "rig" || detail?.kind !== "rig" || detail.format !== "pod_aware") continue;
    const refs: string[] = [];
    for (const pod of detail.pods ?? []) {
      for (const member of pod.members) {
        const ref = resolveAgentRef(member.agentRef, agentSpecNames);
        refs.push(ref);
      }
    }
    reviewedRigRefs.set(entry.name, refs);
  }
  const allRigRefs = new Map([...rigSpecRefs, ...reviewedRigRefs]);

  const specs: SpecEntry[] = (library ?? []).map((entry): SpecEntry => {
      const base = {
        name: entry.name,
        version: entry.version,
        sourcePath: entry.sourcePath,
        resolvedSourcePath: entry.resolvedSourcePath,
        sourceType: entry.sourceType,
        relativePath: entry.relativePath,
        consumers: readingOnly ? undefined : entry.kind === "rig" ? rigConsumers.get(entry.name) ?? [] : entry.kind === "agent" ? localHost.rigs.flatMap((rig) => rig.pods.flatMap((pod) => pod.agents.filter((agent) => agent.spec === entry.name).map((agent) => ({ rig: rig.name, host: localHost.name, agent: agent.name, runtime: agent.runtime, model: agent.model, status: agent.status })))) : undefined,
      };
      const detail = reviewed.get(entry.id);
      const sourceUnavailable = readErrors.find((error) => error.startsWith(`spec-review(${entry.name}):`)) ?? "source review unavailable";
      if (entry.kind === "rig") {
        if (detail?.kind !== "rig") return { ...base, kind: "rig", sourceUnavailable, agentRefs: allRigRefs.get(entry.name) ?? [] };
        const pods = detail.format === "pod_aware"
          ? (detail.pods ?? []).map((pod) => ({
              ...pod,
              members: pod.members.map((member) => ({
                ...member,
                agentRef: resolveAgentRef(member.agentRef, agentSpecNames),
              })),
            }))
          : undefined;
        return {
          ...base,
          kind: "rig",
          description: authoredDescription(detail.raw),
          sourceState: detail.sourceState,
          format: detail.format,
          agentRefs: allRigRefs.get(entry.name) ?? [],
          ...(pods ? { pods } : {}),
          ...(detail.edges ? { edges: detail.edges } : {}),
          ...(detail.graph ? { graph: detail.graph } : {}),
          ...(detail.raw ? { raw: detail.raw } : {}),
          ...(detail.format === "legacy" && detail.nodes ? { legacyNodes: detail.nodes } : {}),
        };
      }
      if (entry.kind === "agent") {
        const usedByRigs = [...allRigRefs.entries()].filter(([, refs]) => refs.includes(entry.name)).map(([rig]) => rig);
        const review = detail?.kind === "agent" ? detail : null;
        const truth = agentSpecTruth(review?.raw);
        const resources = {
          skills: review?.resources?.skills ?? [],
          guidance: review?.resources?.guidance ?? [],
          plugins: review?.resources?.plugins ?? [],
          subagents: review?.resources?.subagents ?? [],
        };
        return {
          ...base,
          kind: "agent",
          ...(!review ? { sourceUnavailable } : {}),
          usedByRigs,
          namespace: agentNamespace(entry.relativePath),
          sourceState: review?.sourceState,
          runtime: truth.runtime,
          ...(review?.description ? { description: review.description } : {}),
          skills: truth.skills.length > 0 ? truth.skills : resources.skills,
          hasGuidance: resources.guidance.length > 0,
          profiles: review?.profiles?.map((profile) => profile.name) ?? [],
          resources,
          ...(review?.startup?.files ? { startupFiles: review.startup.files } : {}),
          ...(review?.raw ? { raw: review.raw } : {}),
        };
      }
      return {
        ...base,
        kind: "workflow",
        ...(entry.rolesCount != null ? { rolesCount: entry.rolesCount } : {}),
        ...(entry.stepsCount != null ? { stepsCount: entry.stepsCount } : {}),
        ...(entry.status ? { workflowStatus: entry.status } : {}),
      };
    });

  // Needs-You: composeNeedsYou verbatim; host-down BESIDE.
  const items = review?.needsYou?.items ?? [];
  const needs = items.map(toNeedsItem);
  const hostsDown = [
    ...aggHosts
      .filter((h) => h.status !== "ok")
      .map((h) => ({ hostId: h.hostId, status: h.status, ...(h.error ? { error: h.error } : {}) })),
    ...rigsDown,
  ];
  return {
    connections: connectionsRead,
    controlPlane: instanceHealth,
    slackManifest,
    daemonTarget: (() => { try { const u = new URL(client.baseUrl); return `${u.protocol}//${u.host}${u.pathname}`; } catch { return "unreported"; } })(),
    health: healthProjection
      ? {
          availability: "loaded",
          evaluatedAt: healthProjection.evaluatedAt,
          total: healthProjection.total,
          truncated: healthProjection.truncated,
          records: healthProjection.records,
          ...(healthProjection.coverage?.length ? { coverage: healthProjection.coverage } : {}),
        }
      : healthRequested ? { availability: "unavailable", evaluatedAt: null, total: 0, truncated: false, records: [] } : undefined,
    hosts: [localHost, ...remoteHosts],
    specs,
    specsLoaded: wantsSpecs && library != null,
    fileRoots: fileRoots?.roots,
    needs,
    humanQueueProbed: review != null && !review.registryError && Array.isArray(review.hosts) && review.hosts.length > 0
      && review.hosts.every((host) => host.status.status === "ok"),
    scopes: (scopesRead?.missions ?? []) as FleetSnapshot["scopes"],
    execution,
    executionMission: executionMission ?? execution?.mission ?? null,
    sliceDetail: sliceDetailRead,
    sliceDetailName: sliceDetailName ?? null,
    ...(recentTransitions && recentTransitionsScope
      ? {
          recentTransitions,
          recentTransitionsScope,
          ...(recentTransitionsScope.kind === "rig" ? { recentTransitionsRig: recentTransitionsScope.rig } : {}),
        }
      : {}),
    attention: (attention ?? []).map(toQueueRead),
    queueCoverage: !seatQueueReads ? undefined
      : attention === null || blocked === null || inProgress === null || pending === null ? "unavailable"
      // Existing /list defaults cap the first three reads at 100; pending requests 50.
      : attention.length >= 100 || blocked.length >= 100 || inProgress.length >= 100 || pending.length >= 50 ? "partial"
      : "complete",
    blocked: blockedResolved,
    inProgress: (inProgress ?? []).map(toQueueRead),
    seatActivity,
    parkedSeats,
    pending: (pending ?? []).map(toQueueRead),
    recentlyFinished: (recentlyFinished ?? []).map(toQueueRead),
    hydratedAt: new Date().toISOString(),
    hostsDown,
    // workspaces-fut: the ≋ footer's stream tail is the live loop's own read for every page (readStreamTail), not a page read.
    stream: [],
    readErrors,
  };
}

/** workspaces-fut: the ambient stream tail the ≋ footer draws, read by the live loop for every page (not a page read): the newest
 *  bounded page of the active stream, oldest to newest, as served. One request; it throws when the daemon does not answer. */
export async function readStreamTail(client: Pick<DaemonClient, "streamLatest">): Promise<FleetSnapshot["stream"]> {
  const items = await client.streamLatest() as StreamItemRead[];
  return items.map((s) => ({ tsEmitted: s.tsEmitted, sourceSession: s.sourceSession, body: s.body }));
}

function authoredDescription(raw?: string): string | undefined {
  try {
    const doc = parseYaml(raw ?? "") as { summary?: unknown; description?: unknown; metadata?: { description?: unknown } } | null;
    // RigSpec summary takes precedence over legacy authored descriptions.
    return [doc?.summary, doc?.description, doc?.metadata?.description]
      .find((value): value is string => typeof value === "string" && value.trim().length > 0);
  } catch { return undefined; }
}
