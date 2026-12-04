import { storedTimeOf } from "./time-values.js";
import type Database from "better-sqlite3";
import type { RigRepository } from "./rig-repository.js";
import type { PodRepository } from "./pod-repository.js";
import type { SessionRegistry } from "./session-registry.js";
import type { TranscriptStore } from "./transcript-store.js";
import { sessionNameNodeIds, sessionNameRigIds, type SessionNameLookup } from "./session-name-lookup.js";
import type { SeatReader } from "./seat/seat-reader.js";
import type { SeatIdentity } from "./seat/seat.js";
import { logicalId } from "./logical-id.js";
import { applicableVerdict } from "./node-inventory.js";
import { identityVerdictConfirmsSessionMissing, type BindingAttachmentType } from "./types.js";
import { resolveWorkspaceContext, type WhoamiWorkspaceBlock } from "./workspace/workspace-resolver.js";
import { hasTerminalAddress } from "./binding-pane.js";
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
  peers: Array<{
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
  }>;
  /**
   * OPR.99.0.6.1 — the peers[] roster contract, stated in-band so a fresh
   * agent cannot misread the field. `peers[]` is the same-rig ROSTER excluding
   * self (no edge/status filter); `edges{}` is the directional graph;
   * `rig ps --nodes` is the node inventory including self + live state.
   * Additive note only — `peers[]` name and shape are unchanged.
   */
  peersNote: string;
  edges: {
    outgoing: Array<{ kind: string; to: { logicalId: LogicalId; sessionName: string | null } }>;
    incoming: Array<{ kind: string; from: { logicalId: LogicalId; sessionName: string | null } }>;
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
  contextUsage?: import("./types.js").ContextUsage;
  /** PL-012 Token / Context Usage Surface v0 — runtime-specific context
   *  detail surfaced alongside the cross-runtime contextUsage primitive.
   *  Codex: threadId from the stored resume token. Claude Code: resumeToken
   *  + current usage from the context-usage sample. Terminal: null. */
  runtimeContext?: RuntimeContext | null;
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

interface NodeRow {
  id: NodeId;
  rig_id: RigId;
  logical_id: LogicalId;
  role: string | null;
  runtime: string | null;
  cwd: string | null;
  pod_id: string | null;
  agent_ref: string | null;
  profile: string | null;
  label: string | null;
  resolved_spec_name: string | null;
  resolved_spec_version: string | null;
}

interface SessionRow {
  id: string;
  node_id: NodeId;
  session_name: SessionName;
  status: string;
}

interface EdgeRow {
  source_id: string;
  target_id: string;
  kind: string;
}

interface BindingRow {
  attachment_type: string | null;
  tmux_session: SessionName | null;
  external_session_name: SessionName | null;
}

interface WhoamiDeps {
  db: Database.Database;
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
  private db: Database.Database;
  private readonly sessionNames: SessionNameLookup;
  private rigRepo: RigRepository;
  private readonly podRepo: PodRepository;
  private sessionRegistry: SessionRegistry;
  private transcriptStore: TranscriptStore;
  private seatReader: SeatReader;
  private contextUsageStore: import("./context-usage-store.js").ContextUsageStore | null;
  private env: HostEnvVars;

  constructor(deps: WhoamiDeps) {
    if (!deps.sessionNames.sharesConnectionWith(deps.db)) throw new Error("WhoamiService: sessionNames must share the same db handle");
    if (!deps.podRepo.sharesConnectionWith(deps.db)) throw new Error("WhoamiService: podRepo must share the same db handle");
    this.sessionNames = deps.sessionNames;
    this.env = deps.env;
    this.db = deps.db;
    this.rigRepo = deps.rigRepo;
    this.podRepo = deps.podRepo;
    this.sessionRegistry = deps.sessionRegistry;
    this.transcriptStore = deps.transcriptStore;
    this.seatReader = deps.seatReader;
    this.contextUsageStore = deps.contextUsageStore ?? null;
  }

  resolve(query: { nodeId?: NodeId; sessionName?: string; targetRepoOverride?: string; compact?: boolean }): WhoamiResult | null {
    let nodeRow: NodeRow | undefined;
    let resolvedBy: "node_id" | "session_name";
    let currentSessionName: string | null;

    if (query.nodeId) {
      nodeRow = this.db.prepare("SELECT * FROM nodes WHERE id = ?").get(query.nodeId) as NodeRow | undefined;
      if (!nodeRow) return null;
      resolvedBy = "node_id";
      currentSessionName = this.getCurrentSessionName(nodeRow.id, nodeRow.rig_id);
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
            ? `Session '${query.sessionName}' is ambiguous — found in ${rigIds.length} rigs. Use --node-id instead.`
            : `Session '${query.sessionName}' is ambiguous — found in ${nodeIds.length} seats in one rig. Use --node-id instead.`
        );
      }

      const sess = sessionRows[0]!;
      nodeRow = this.db.prepare("SELECT * FROM nodes WHERE id = ?").get(sess.nodeId) as NodeRow | undefined;
      if (!nodeRow) return null;
      resolvedBy = "session_name";
      currentSessionName = this.getCurrentSessionName(nodeRow.id, nodeRow.rig_id);
    } else {
      return null;
    }

    // Get rig
    const rig = this.rigRepo.getRig(nodeRow.rig_id);
    if (!rig) return null;

    // Derive member identity
    const parts = nodeRow.logical_id.split(".");
    const memberId = parts.length > 1 ? parts.slice(1).join(".") : nodeRow.logical_id;

    // Get pod info
    let podLabel: string | null = null;
    let podNamespace: string | null = null;
    if (nodeRow.pod_id) {
      const pod = this.podRepo.getPod(nodeRow.pod_id);
      podLabel = pod?.label ?? null;
      podNamespace = pod?.namespace ?? null;
    }

    // If resolved by nodeId, get current session name
    if (resolvedBy === "node_id") {
      currentSessionName = this.getCurrentSessionName(nodeRow.id, nodeRow.rig_id);
    }

    // Build identity
    const binding = this.db
      .prepare("SELECT attachment_type, tmux_session, external_session_name FROM bindings WHERE node_id = ?")
      .get(nodeRow.id) as BindingRow | undefined;

    const identity: WhoamiResult["identity"] = {
      rigId: nodeRow.rig_id,
      rigName: rig.rig.name,
      nodeId: nodeRow.id,
      logicalId: nodeRow.logical_id,
      attachmentType: (binding?.attachment_type as WhoamiResult["identity"]["attachmentType"]) ?? "tmux",
      podId: nodeRow.pod_id,
      podNamespace,
      podLabel,
      memberId,
      memberLabel: nodeRow.label,
      sessionName: currentSessionName,
      runtime: nodeRow.runtime ?? "unknown",
      cwd: nodeRow.cwd,
      agentRef: nodeRow.agent_ref,
      profile: nodeRow.profile,
      resolvedSpecName: nodeRow.resolved_spec_name,
      resolvedSpecVersion: nodeRow.resolved_spec_version,
    };

    // One query for the rig's reconciler verdicts (no tmux call, no per-peer query).
    const identityVerdicts = this.seatReader.identityOfRig(nodeRow.rig_id);

    // Build peers — other nodes in this rig with their current sessions
    const peers: WhoamiResult["peers"] = [];
    for (const peerNode of rig.nodes) {
      if (peerNode.id === nodeRow.id) continue;
      const peerParts = peerNode.logicalId.split(".");
      const peerMemberId = peerParts.length > 1 ? peerParts.slice(1).join(".") : peerNode.logicalId;
      const peerSessionName = this.getCurrentSessionName(peerNode.id, nodeRow.rig_id);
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

    const edgeRows = this.db
      .prepare("SELECT source_id, target_id, kind FROM edges WHERE rig_id = ?")
      .all(nodeRow.rig_id) as EdgeRow[];

    // Build node ID → logicalId + sessionName map
    const nodeMap = new Map<string, { logicalId: LogicalId; sessionName: string | null }>();
    for (const n of rig.nodes) {
      nodeMap.set(n.id, {
        logicalId: n.logicalId,
        sessionName: this.getCurrentSessionName(n.id, nodeRow.rig_id),
      });
    }

    for (const edge of edgeRows) {
      if (edge.source_id === nodeRow.id) {
        const target = nodeMap.get(edge.target_id);
        if (target) {
          outgoing.push({ kind: edge.kind, to: { logicalId: target.logicalId, sessionName: target.sessionName } });
        }
      } else if (edge.target_id === nodeRow.id) {
        const source = nodeMap.get(edge.source_id);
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
      tailCommand: transcriptEnabled ? `rig transcript ${currentSessionName} --tail 100` : null,
      grepCommand: transcriptEnabled ? `rig transcript ${currentSessionName} --grep <pattern>` : null,
    };

    // Build command examples from peers
    const reachablePeers = peers.filter((p) => p.sessionName !== null && p.reachable);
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
    const workspaceSpec = this.rigRepo.getRigWorkspace(nodeRow.rig_id);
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
    contextUsage: import("./types.js").ContextUsage | undefined,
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
        threadId: latest?.resume_type === "codex_id" && latest.resume_last_probe_status === "resumable"
          ? latest.resume_token
          : null,
        conversationId: null,
        estimatedTokens,
        lastSampledAt,
      };
    }
    if (runtime === "claude-code") {
      return {
        runtime: "claude-code",
        resumeToken: this.latestResumeRow(nodeId)?.resume_token ?? null,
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
  private latestResumeRow(nodeId: NodeId): { resume_token: string | null; resume_type: string | null; resume_last_probe_status: string | null } | null {
    try {
      const row = this.db
        .prepare("SELECT resume_token, resume_type, resume_last_probe_status FROM sessions WHERE node_id = ? ORDER BY id DESC LIMIT 1")
        .get(nodeId) as { resume_token: string | null; resume_type: string | null; resume_last_probe_status: string | null } | undefined;
      return row ?? null;
    } catch {
      // Migration absent (test harness) — surface null honestly.
      return null;
    }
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
      const current = this.db.prepare(`
        SELECT s.id as sessionId, s.session_name as sessionName, s.created_at as sessionCreatedAt,
               b.tmux_pane as bindingTmuxPane, b.attachment_type as bindingAttachmentType, ${hasTerminalAddress(this.db) ? "b.terminal_address" : "NULL"} as bindingTerminalAddress, n.handover_at as handoverAt
        FROM nodes n
        LEFT JOIN sessions s ON s.node_id = n.id
          AND s.id = (SELECT s2.id FROM sessions s2 WHERE s2.node_id = n.id ORDER BY s2.id DESC LIMIT 1)
        LEFT JOIN bindings b ON b.node_id = n.id
        WHERE n.id = ?
      `).get(nodeId) as { sessionId: string | null; sessionName: SessionName | null; sessionCreatedAt: string | null; bindingTmuxPane: string | null; bindingAttachmentType: string | null; bindingTerminalAddress: string | null; handoverAt: string | null } | undefined;
      if (current && current.sessionName !== null
        && identityVerdictConfirmsSessionMissing(applicableVerdict(verdict, { ...current, sessionCreatedAt: current.sessionCreatedAt === null ? null : storedTimeOf(current.sessionCreatedAt), handoverAt: current.handoverAt === null ? null : storedTimeOf(current.handoverAt) }))) return false;
    }
    const row = this.db
      .prepare("SELECT status FROM sessions WHERE node_id = ? AND session_name = ? ORDER BY id DESC LIMIT 1")
      .get(nodeId, sessionName) as { status: string } | undefined;
    return row === undefined || row.status === "running";
  }

  private getCurrentSessionName(nodeId: NodeId, rigId: RigId): string | null {
    // Prefer binding's current transport/session anchor
    const binding = this.db
      .prepare("SELECT tmux_session, external_session_name FROM bindings WHERE node_id = ?")
      .get(nodeId) as { tmux_session: SessionName | null; external_session_name: SessionName | null } | undefined;
    if (binding?.tmux_session) return binding.tmux_session;
    if (binding?.external_session_name) return binding.external_session_name;

    // Fall back to newest session by ULID
    const sess = this.db
      .prepare("SELECT session_name FROM sessions WHERE node_id = ? ORDER BY id DESC LIMIT 1")
      .get(nodeId) as { session_name: SessionName } | undefined;

    return sess?.session_name ?? null;
  }
}
