import type { StoredTime } from "./time-values.js";
import type { RigRepository } from "./rig-repository.js";
import type { PodRepository } from "./pod-repository.js";
import type { SessionRegistry } from "./session-registry.js";
import type { TranscriptStore } from "./transcript-store.js";
import { sessionNameNodeIds, sessionNameRigIds, type SessionNameLookup } from "./session-name-lookup.js";
import type { SeatReader } from "./seat/ports.js";
import type { SeatIdentity } from "./seat/ports.js";
import { logicalId } from "./logical-id.js";
import { applicableVerdict } from "./node-inventory.js";
import type { BindingAttachmentType } from "./types.js";
import { identityVerdictConfirmsSessionMissing } from "./seat/ports.js";
import { resolveWorkspaceContext, type WhoamiWorkspaceBlock } from "./workspace/ports.js";
import type { LogicalId } from "./logical-id.js";
import type { RigId } from "./rig-id.js";
import type { NodeId } from "./node-id.js";
import type { HostEnvVars } from "./host-environment.js";
import type { SessionName } from "./session-name.js";

export interface WhoamiResult {
  resolvedBy: "node_id" | "session_name";
  identity: {
    rigId: RigId;
    rigName: string;
    nodeId: NodeId;
    logicalId: LogicalId;
    attachmentType: BindingAttachmentType;
    podId: string | null;
    podNamespace: string | null;
    podLabel: string | null;
    memberId: string;
    memberLabel: string | null;
    sessionName: string | null;
    runtime: string;
    cwd: string | null;
    agentRef: string | null;
    profile: string | null;
    resolvedSpecName: string | null;
    resolvedSpecVersion: string | null;
  };
  peers: {
    logicalId: LogicalId;
    sessionName: string | null;
    runtime: string;
    podId: string | null;
    podNamespace: string | null;
    memberId: string;
    /**
     * Additive. True when `sessionName` is a seat that can be messaged now: it
     * names a session and that session is not known to be down. False when the
     * peer has no session, its session is registered but not running (still
     * starting, exited, detached, superseded), or the seat identity reconciler's
     * last verdict, still applicable to the current session, confirmed the tmux
     * session is gone although the row still says running (killed out-of-band).
     * That verdict is at most one reconcile poll old (5s); whoami does not probe
     * tmux itself. `sessionName` is unchanged and can
     * still carry the last known name; the `commands` examples only use reachable
     * peers.
     */
    reachable: boolean;
  }[];
  /**
   * OPR.99.0.6.1 — the peers[] roster contract, stated in-band so a fresh
   * agent cannot misread the field. `peers[]` is the same-rig ROSTER excluding
   * self (no edge/status filter); `edges{}` is the directional graph;
   * `rig ps --nodes` is the node inventory including self + live state.
   * Additive note only — `peers[]` name and shape are unchanged.
   */
  peersNote: string;
  edges: {
    outgoing: { kind: string; to: { logicalId: LogicalId; sessionName: string | null } }[];
    incoming: { kind: string; from: { logicalId: LogicalId; sessionName: string | null } }[];
  };
  transcript: {
    enabled: boolean;
    path: string | null;
    tailCommand: string | null;
    grepCommand: string | null;
  };
  commands: {
    sendExamples: string[];
    captureExamples: string[];
  };
  contextUsage?: import("./context-usage-types.js").ContextUsage | undefined;
  /** PL-012 Token / Context Usage Surface v0 — runtime-specific context
   *  detail surfaced alongside the cross-runtime contextUsage primitive.
   *  Codex: threadId from the stored resume token. Claude Code: resumeToken
   *  + current usage from the context-usage sample. Terminal: null. */
  runtimeContext?: RuntimeContext | null | undefined;
  /** PL-007 Workspace Primitive v0 — typed workspace block when the
   *  rig's RigSpec declares one. null when the rig has no workspace
   *  declaration; agents fall back to cwd-only orientation. */
  workspace?: WhoamiWorkspaceBlock | null;
  /** W3 explicit current-seat diagnostic; omitted from ordinary whoami reads. */
  permissionDrift?: import("./permission-drift.js").PermissionDriftDiagnostic | null;
}

export type RuntimeContext =
  | {
      runtime: "codex";
      threadId: string | null;
      conversationId: string | null;
      estimatedTokens: number | null;
      lastSampledAt: string | null;
    }
  | {
      runtime: "claude-code";
      resumeToken: string | null;
      estimatedTokens: number | null;
      lastSampledAt: string | null;
    };

export class WhoamiAmbiguousError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WhoamiAmbiguousError";
  }
}

export interface WhoamiNode {
  id: NodeId;
  rigId: RigId;
  logicalId: LogicalId;
  role: string | null;
  runtime: string | null;
  cwd: string | null;
  podId: string | null;
  agentRef: string | null;
  profile: string | null;
  label: string | null;
  resolvedSpecName: string | null;
  resolvedSpecVersion: string | null;
}

export interface WhoamiEdge {
  sourceId: string;
  targetId: string;
  kind: string;
}

export interface WhoamiBinding {
  attachmentType: string | null;
  tmuxSession: SessionName | null;
  externalSessionName: SessionName | null;
}

export interface WhoamiResume {
  resumeToken: string | null;
  resumeType: string | null;
  resumeLastProbeStatus: string | null;
}

export interface WhoamiOccupant {
  sessionId: string | null;
  sessionName: SessionName | null;
  sessionCreatedAt: StoredTime | null;
  bindingTmuxPane: string | null;
  bindingAttachmentType: string | null;
  bindingTerminalAddress: string | null;
  handoverAt: StoredTime | null;
}

export interface WhoamiRecords {
  getNodeById(nodeId: NodeId): WhoamiNode | undefined;
  bindingOf(nodeId: NodeId): WhoamiBinding | undefined;
  listEdgesForRig(rigId: RigId): WhoamiEdge[];
  getLatestResumeRow(nodeId: NodeId): WhoamiResume | null;
  getCurrentOccupantContext(nodeId: NodeId): WhoamiOccupant | undefined;
  getLatestSessionStatus(nodeId: NodeId, sessionName: string): string | undefined;
  getLatestSessionName(nodeId: NodeId): SessionName | null;
}

interface WhoamiDeps {
  records: WhoamiRecords;
  sessionNames: SessionNameLookup;
  rigRepo: RigRepository;
  /** The pods whoami names (workspaces-4p5j). */
  podRepo: PodRepository;
  sessionRegistry: SessionRegistry;
  transcriptStore: TranscriptStore;
  /** The seat context's read port: peers' identity observations come through it, never from the verdict table. */
  seatReader: SeatReader;
  contextUsageStore?: import("./context-usage-store.js").ContextUsageStore;
  /** The environment OPENRIG_TARGET_REPO is read from; the composition root hands it in. */
  env: HostEnvVars;
}

export class WhoamiService {
  private readonly records: WhoamiRecords;
  private readonly sessionNames: SessionNameLookup;
  private rigRepo: RigRepository;
  private readonly podRepo: PodRepository;
  private transcriptStore: TranscriptStore;
  private seatReader: SeatReader;
  private contextUsageStore: import("./context-usage-store.js").ContextUsageStore | null;
  private env: HostEnvVars;

  constructor(deps: WhoamiDeps) {
    this.sessionNames = deps.sessionNames;
    this.env = deps.env;
    this.records = deps.records;
    this.rigRepo = deps.rigRepo;
    this.podRepo = deps.podRepo;
    this.transcriptStore = deps.transcriptStore;
    this.seatReader = deps.seatReader;
    this.contextUsageStore = deps.contextUsageStore ?? null;
  }

  resolve(query: { nodeId?: NodeId | undefined; sessionName?: string | undefined; targetRepoOverride?: string | undefined; compact?: boolean }): WhoamiResult | null {
    let nodeRow: WhoamiNode | undefined;
    let resolvedBy: "node_id" | "session_name";
    let currentSessionName: string | null;

    if (query.nodeId) {
      nodeRow = this.records.getNodeById(query.nodeId);
      if (!nodeRow) return null;
      resolvedBy = "node_id";
      currentSessionName = this.getCurrentSessionName(nodeRow.id);
    } else if (query.sessionName) {
      // Find sessions matching this name — check for ambiguity across rigs. Live rigs answer
      // before archived ones (session-name lookup).
      const sessionRows = this.sessionNames.matches(query.sessionName);

      if (sessionRows.length === 0) return null;

      // Multiple nodes are ambiguous even if they belong to the same rig.
      const rigIds = sessionNameRigIds(sessionRows);
      const nodeIds = sessionNameNodeIds(sessionRows);

      if (nodeIds.length > 1) {
        throw new WhoamiAmbiguousError(
          rigIds.length > 1
            ? `Session '${query.sessionName}' is ambiguous — found in ${String(rigIds.length)} rigs. Use --node-id instead.`
            : `Session '${query.sessionName}' is ambiguous — found in ${String(nodeIds.length)} seats in one rig. Use --node-id instead.`
        );
      }

      const sess = sessionRows[0]!;
      nodeRow = this.records.getNodeById(sess.nodeId);
      if (!nodeRow) return null;
      resolvedBy = "session_name";
      currentSessionName = this.getCurrentSessionName(nodeRow.id);
    } else {
      return null;
    }

    // Get rig
    const rig = this.rigRepo.getRig(nodeRow.rigId);
    if (!rig) return null;

    // Derive member identity
    const parts = nodeRow.logicalId.split(".");
    const memberId = parts.length > 1 ? parts.slice(1).join(".") : nodeRow.logicalId;

    // Get pod info
    let podLabel: string | null = null;
    let podNamespace: string | null = null;
    if (nodeRow.podId) {
      const pod = this.podRepo.getPod(nodeRow.podId);
      podLabel = pod?.label ?? null;
      podNamespace = pod?.namespace ?? null;
    }

    // If resolved by nodeId, get current session name
    if (resolvedBy === "node_id") {
      currentSessionName = this.getCurrentSessionName(nodeRow.id);
    }

    // Build identity
    const binding = this.records.bindingOf(nodeRow.id);

    const identity: WhoamiResult["identity"] = {
      rigId: nodeRow.rigId,
      rigName: rig.rig.name,
      nodeId: nodeRow.id,
      logicalId: nodeRow.logicalId,
      attachmentType: (binding?.attachmentType as WhoamiResult["identity"]["attachmentType"]) ?? "tmux",
      podId: nodeRow.podId,
      podNamespace,
      podLabel,
      memberId,
      memberLabel: nodeRow.label,
      sessionName: currentSessionName,
      runtime: nodeRow.runtime ?? "unknown",
      cwd: nodeRow.cwd,
      agentRef: nodeRow.agentRef,
      profile: nodeRow.profile,
      resolvedSpecName: nodeRow.resolvedSpecName,
      resolvedSpecVersion: nodeRow.resolvedSpecVersion,
    };

    // One query for the rig's reconciler verdicts (no tmux call, no per-peer query).
    const identityVerdicts = this.seatReader.identityOfRig(nodeRow.rigId);

    // Build peers — other nodes in this rig with their current sessions
    const peers: WhoamiResult["peers"] = [];
    for (const peerNode of rig.nodes) {
      if (peerNode.id === nodeRow.id) continue;
      const peerParts = peerNode.logicalId.split(".");
      const peerMemberId = peerParts.length > 1 ? peerParts.slice(1).join(".") : peerNode.logicalId;
      const peerSessionName = this.getCurrentSessionName(peerNode.id);
      let peerPodNamespace: string | null = null;
      if (peerNode.podId) {
        const peerPod = this.podRepo.getPod(peerNode.podId);
        peerPodNamespace = peerPod?.namespace ?? null;
      }

      peers.push({
        logicalId: peerNode.logicalId,
        sessionName: peerSessionName,
        runtime: peerNode.runtime ?? "unknown",
        podId: peerNode.podId ?? null,
        podNamespace: peerPodNamespace,
        memberId: peerMemberId,
        reachable: this.isSessionReachable(peerNode.id, peerSessionName, identityVerdicts.get(logicalId(peerNode.logicalId)) ?? null),
      });
    }

    // Build edges — classify as outgoing/incoming relative to this node
    const outgoing: WhoamiResult["edges"]["outgoing"] = [];
    const incoming: WhoamiResult["edges"]["incoming"] = [];

    const edgeRows = this.records.listEdgesForRig(nodeRow.rigId);

    // Build node ID → logicalId + sessionName map
    const nodeMap: Map<string, { logicalId: LogicalId; sessionName: string | null }> = new Map();
    for (const n of rig.nodes) {
      nodeMap.set(n.id, {
        logicalId: n.logicalId,
        sessionName: this.getCurrentSessionName(n.id),
      });
    }

    for (const edge of edgeRows) {
      if (edge.sourceId === nodeRow.id) {
        const target = nodeMap.get(edge.targetId);
        if (target) {
          outgoing.push({ kind: edge.kind, to: { logicalId: target.logicalId, sessionName: target.sessionName } });
        }
      } else if (edge.targetId === nodeRow.id) {
        const source = nodeMap.get(edge.sourceId);
        if (source) {
          incoming.push({ kind: edge.kind, from: { logicalId: source.logicalId, sessionName: source.sessionName } });
        }
      }
    }

    // Build transcript info
    const transcriptEnabled = this.transcriptStore.enabled && currentSessionName !== null;
    const transcriptPath = currentSessionName && transcriptEnabled
      ? this.transcriptStore.getTranscriptPath(rig.rig.name, currentSessionName)
      : null;

    const transcript: WhoamiResult["transcript"] = {
      enabled: transcriptEnabled,
      path: transcriptPath,
      tailCommand: transcriptEnabled && currentSessionName !== null ? `rig transcript ${currentSessionName} --tail 100` : null,
      grepCommand: transcriptEnabled && currentSessionName !== null ? `rig transcript ${currentSessionName} --grep <pattern>` : null,
    };

    // Build command examples from peers
    const reachablePeers = peers.filter((p): p is typeof p & { sessionName: string } => p.sessionName !== null && p.reachable);
    const sendExamples = reachablePeers.slice(0, 3).map((p) => `rig send ${p.sessionName} 'message' --verify`);
    const captureExamples = reachablePeers.slice(0, 3).map((p) => `rig capture ${p.sessionName}`);

    // Context usage. OPR.0.4.0.27: compact whoami SKIPS the contextUsageStore
    // lookup entirely (the every-boot token win + the daemon compute skip);
    // --full keeps it.
    const contextUsage = (!query.compact && this.contextUsageStore && currentSessionName)
      ? this.contextUsageStore.getForNode(nodeRow.id, currentSessionName)
      : undefined;

    // PL-012: runtime-specific context block. Codex/Claude Code surface
    // additional debug-friendly detail; terminal seats have no
    // conversation context and report null. OPR.0.4.0.27: skipped when compact.
    const runtimeContext = query.compact
      ? undefined
      : this.computeRuntimeContext(nodeRow.id, identity.runtime, contextUsage);

    // PL-007: workspace block resolved from RigSpec.workspace. activeRepo
    // resolves per-rig default first; envOverride lets per-session
    // OPENRIG_TARGET_REPO override (subject to repo-name validation).
    const workspaceSpec = this.rigRepo.getRigWorkspace(nodeRow.rigId);
    const workspace = resolveWorkspaceContext({
      spec: workspaceSpec,
      cwd: nodeRow.cwd,
      envOverride: query.targetRepoOverride ?? this.env["OPENRIG_TARGET_REPO"] ?? null,
    });

    return {
      resolvedBy,
      identity,
      peers,
      peersNote: "peers = this rig's roster excluding self (no edge filter); edges = directional relationships; use `rig ps --nodes` for node inventory including self + live state; peers[].reachable = the peer names a session that is running and, per the seat identity reconciler's last verdict (refreshed every ~5s, not a live tmux probe), not confirmed gone, so a tmux session killed within the last ~5s can still read true, and a stale verdict (older than the current session, other pane or pre-handover) is ignored so a relaunched peer is not hidden",
      edges: { outgoing, incoming },
      transcript,
      commands: { sendExamples, captureExamples },
      contextUsage,
      runtimeContext,
      workspace,
    };
  }

  /** PL-012: produce the runtime-specific context block. v0 surfaces
   *  what the daemon already has captured without taking on new pid /
   *  log lookups (those need helper plumbing across the daemon's tmux
   *  adapter). When data isn't available, fields return null honestly
   *  instead of fabricating. Terminal seats: null entire block. */
  private computeRuntimeContext(
    nodeId: NodeId,
    runtime: string,
    contextUsage: import("./context-usage-types.js").ContextUsage | undefined,
  ): RuntimeContext | null {
    if (runtime === "terminal") return null;

    const totalIn = contextUsage?.totalInputTokens ?? 0;
    const totalOut = contextUsage?.totalOutputTokens ?? 0;
    const estimatedTokens = (contextUsage?.availability === "known")
      ? (totalIn + totalOut) || null
      : null;
    const lastSampledAt = contextUsage?.sampledAt ?? null;

    if (runtime === "codex") {
      // #122: launch captures the Codex thread id and stores it as the
      // session's resume token (resume_type codex_id), the same value the
      // context monitor reads usage by. Only a verified token is a thread id:
      // an attempted resume (recordResumeAttempt) or a failed probe keeps a
      // token whose probe status is not 'resumable'. conversationId has no
      // source yet.
      const latest = this.latestResumeRow(nodeId);
      return {
        runtime: "codex",
        threadId: latest?.resumeType === "codex_id" && latest.resumeLastProbeStatus === "resumable"
          ? latest.resumeToken
          : null,
        conversationId: null,
        estimatedTokens,
        lastSampledAt,
      };
    }
    if (runtime === "claude-code") {
      return {
        runtime: "claude-code",
        resumeToken: this.latestResumeRow(nodeId)?.resumeToken ?? null,
        estimatedTokens,
        lastSampledAt,
      };
    }
    // Unknown runtime: surface null until the daemon learns the
    // runtime's context exposure shape. PL-005 honest-degradation.
    return null;
  }

  /** resumeToken lives on sessions.resume_token (migration 006).
   *  Read the most-recent session for this node. */
  private latestResumeRow(nodeId: NodeId): WhoamiResume | null {
    return this.records.getLatestResumeRow(nodeId);
  }

  /**
   * A session name is reachable unless a session row for that node and name says
   * it is not running. The name alone is not proof: getCurrentSessionName falls
   * back to the newest row of any status, and a binding can outlive its session.
   * `running` is the daemon's live predicate (ps, activity, transcript capture).
   * A name with no session row at all (a bound seat the registry never saw) is
   * not judged down, because nothing says it is.
   */
  private isSessionReachable(nodeId: NodeId, sessionName: string | null, verdict: SeatIdentity | null): boolean {
    if (sessionName === null) return false;
    // A `running` row is bookkeeping: tmux can lose the session out-of-band. The identity reconciler already
    // lists tmux sessions each poll and persists session_missing for running seats; reuse it, but only when
    // the verdict still applies to the seat's current occupant (same rule as node-inventory's
    // applicableVerdict: session name, registered pane, observation after the session was created and after
    // any handover). A stale verdict fails open: it never hides a relaunched peer.
    if (verdict !== null && verdict.sessionName === sessionName) {
      const current = this.records.getCurrentOccupantContext(nodeId);
      if (current && current.sessionName !== null
        && identityVerdictConfirmsSessionMissing(applicableVerdict(verdict, { ...current, sessionName: current.sessionName }))) return false;
    }
    const status = this.records.getLatestSessionStatus(nodeId, sessionName);
    return status === undefined || status === "running";
  }

  private getCurrentSessionName(nodeId: NodeId): string | null {
    // Prefer binding's current transport/session anchor
    const binding = this.records.bindingOf(nodeId);
    if (binding?.tmuxSession) return binding.tmuxSession;
    if (binding?.externalSessionName) return binding.externalSessionName;

    // Fall back to newest session by ULID
    return this.records.getLatestSessionName(nodeId);
  }
}
