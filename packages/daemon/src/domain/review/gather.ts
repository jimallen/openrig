// Living Notes Packet 2 — the input gatherer (OPR.0.4.4.20).
//
// The impure shell around the pure composer: reads slice docs + proof
// artifacts from disk, attention/agent rows from SQLite, approval stamps
// from frontmatter (cross-checked against the Packet-1 audit-target
// contract), and git facts from the workspace's default repo. Every source
// that cannot be read degrades honestly (nulls / "unknown") — the composer
// renders the named degrade, never invented content.

import type { ReviewFiles } from "./review-files.js";
import type { ReviewRecords } from "./review-records.js";
import * as path from "node:path";
import type { WorkspaceRepository } from "../workspace-repository.js";
import YAML from "yaml";
import { sessionMemberLabel } from "../session-name.js";
import type { MissionControlActionQuestions } from "../mission-control/ports.js";
import type { SliceIndexer, SliceRecord } from "../slices/ports.js";
import { inMissionView, parseScopeTags } from "../slices/ports.js";
import {
  composeMissionReview,
  composeRecordedGreenForSlice,
  composeSliceReview,
  deriveCandidateSha,
  extractMediaRefs,
  extractSection,
  type AgentInput,
  type ApprovalFacts,
  type ApprovalStampFacts,
  type AttentionInput,
  type GitFacts,
  type MissionSliceEntry,
  type SliceComposeInputs,
  type WorkflowExceptionInput,
} from "./compose.js";
import type { AgentsBand, AgentsScope, ComposedMissionReview, ComposedRigAgents, ComposedSliceReview, LockedArtifact, SettledRow, WorkflowRowRef } from "./types.js";
import { composeAgentsBand, composeRigAgents } from "./compose.js";
import { readSliceReadiness, readMissionReadiness, type ProofReadFs } from "../proof/ports.js";

function proofFsFromReviewFiles(files: ReviewFiles): ProofReadFs {
  return {
    exists: (p) => files.exists(p),
    readFile: (p) => files.readTextIfPresent(p),
    readBytes: (p) => files.readBytesIfPresent(p),
    listDir: (p) => files.entries(p),
    isDirectory: (p) => files.isDirectory ? files.isDirectory(p) : false,
    isFile: (p) => files.isFile ? files.isFile(p) : files.exists(p),
    isSymbolicLink: (p) => files.isSymbolicLink ? files.isSymbolicLink(p) : false,
    realpath: (p) => files.realPath(p),
  };
}
import { readProofArtifacts } from "./proof-io.js";
import { evaluateStepDeadline } from "../workflow/ports.js";
import type { AgentActivityStore } from "../agent-activity-store.js";
import { isHumanSeatSession } from "../human-route-enforcer.js";
import { resolveNodeFileVia } from "../scope/ports.js";
import { qitemId as mintQitemId, type QitemId } from "../qitem-id.js";
import type { QueueItems, ReviewAttentionCandidate } from "../queue-items.js";
import type { QueueTransitions } from "../queue-transition-log.js";
import { instantOf, storedInstantMs } from "../time-values.js";
import { storedDayCeiling, storedDayFloor } from "../sqlite-time.js";

/** Whether stored time `a` is later than stored time `b`, by Instant (workspaces-hxz2 F001). A time the mint cannot read is never
 *  the later one; a readable time is later than an unreadable one. Text order is not time order: SQLite's "YYYY-MM-DD HH:MM:SS"
 *  sorts before every ISO time on its day. */
function storedLater(a: string | null | undefined, b: string | null | undefined): boolean {
  const at = storedInstantMs(a);
  if (at === null) return false;
  const bt = storedInstantMs(b);
  return bt === null || at > bt;
}

export interface ReviewGathererDeps {
  files: ReviewFiles;
  records: ReviewRecords;
  queueItems: Pick<QueueItems, "reviewQueuePresent" | "reviewHolderCandidates" | "reviewRecentHolderCandidates" | "reviewSliceTagCandidates" | "reviewFrontierPacketOf" | "reviewWorkflowExceptionCandidates" | "reviewAttentionCandidates" | "reviewOverdueCandidates">;
  queueTransitions: Pick<QueueTransitions, "reviewSettledCandidates">;
  indexer: SliceIndexer;
  /** The mission-control action log, asked questions (workspaces-pocg.19): the approval stamp's audit-row check reads it through this port, not as a table. */
  actionQuestions: MissionControlActionQuestions;
  /** Repo path for git lineage facts (the workspace default repo); null = degrade to unknown. */
  gitRepoPath?: string | null;
  /** How the repository at gitRepoPath is asked its lineage facts (the node adapter in production). */
  repository: WorkspaceRepository;
  /** OPR.0.4.4.22 — hook-activity reads for the agent state glyph (FR-2).
   *  Optional: absent → every glyph degrades to honest `unknown` (never
   *  guessed). Synchronous SQLite reads; no polling, no agent contact. */
  activityStore?: AgentActivityStore | null;
  /** Injected clock so composition stays reproducible in tests. */
  now?: () => string;
}

interface ReviewQueueCandidate {
  qitemId: QitemId;
  createdAt: string | null;
  destinationSession: string;
  state: string;
  priority: string | null;
  tier: string | null;
  tags: string | null;
  summary: string | null;
  blockedOn: string | null;
  closureRequiredAt: string | null;
  updatedAt: string | null;
  evidenceRef: string | null;
}

function isHumanAttentionCandidate(row: ReviewQueueCandidate): boolean {
  return row.tier === "human-gate" || isHumanSeatSession(row.destinationSession)
    || (row.state === "blocked" && isHumanSeatSession(row.blockedOn));
}

function reviewAttentionCandidate(f: ReviewAttentionCandidate): ReviewQueueCandidate {
  return {
    qitemId: f.qitemId,
    createdAt: f.createdAt?.text ?? null,
    updatedAt: f.updatedAt?.text ?? null,
    destinationSession: f.destinationSession,
    state: f.state,
    priority: f.priority,
    tier: f.tier,
    tags: f.tags,
    summary: f.summary,
    blockedOn: f.blockedOn,
    closureRequiredAt: f.closureRequiredAt?.text ?? null,
    evidenceRef: f.evidenceRef,
  };
}

const ACTIVE_STATES = ["pending", "in-progress", "claimed", "blocked", "handed-off"];

/** OPR.0.4.6.WF4 Q6 — the ● (agent-leg) workflow-identity stamp, derived from
 *  the item's OWN STRUCTURED TAGS (`workflow:<name>` / `instance:<id>` /
 *  `step:<id>` — the WF-5-ratified queryable identity), NEVER from summary /
 *  identity / evidenceRef prose. Returns the pointer only when BOTH required
 *  keys are present; a non-workflow row (no `instance:`/`workflow:` tag) →
 *  `undefined`, so its AttentionInput stays byte-identical (omit-when-absent).
 *  Pointer-only: the three identity keys, never status/deadline/class. */
export function workflowRefFromTags(tagsJson: string | null): WorkflowRowRef | undefined {
  if (!tagsJson) return undefined;
  let tags: string[];
  try {
    tags = (JSON.parse(tagsJson) as string[] | null | undefined) ?? [];
  } catch {
    return undefined;
  }
  let instanceId: string | undefined;
  let workflowName: string | undefined;
  let stepId: string | undefined;
  for (const t of tags) {
    if (t.startsWith("instance:")) instanceId = t.slice("instance:".length);
    else if (t.startsWith("workflow:")) workflowName = t.slice("workflow:".length);
    else if (t.startsWith("step:")) stepId = t.slice("step:".length);
  }
  if (!instanceId || !workflowName) return undefined;
  return { instanceId, workflowName, ...(stepId ? { stepId } : {}) };
}

export class ReviewGatherer {
  private readonly files: ReviewFiles;
  private readonly records: ReviewRecords;
  private readonly queueItems: ReviewGathererDeps["queueItems"];
  private readonly queueTransitions: ReviewGathererDeps["queueTransitions"];
  private readonly indexer: SliceIndexer;
  private readonly actionQuestions: MissionControlActionQuestions;
  private readonly gitRepoPath: string | null;
  private readonly repository: WorkspaceRepository;
  private readonly activityStore: AgentActivityStore | null;
  private readonly now: () => string;

  constructor(deps: ReviewGathererDeps) {
    this.queueTransitions = deps.queueTransitions;
    this.queueItems = deps.queueItems;
    this.files = deps.files;
    this.records = deps.records;
    this.indexer = deps.indexer;
    this.actionQuestions = deps.actionQuestions;
    this.gitRepoPath = deps.gitRepoPath ?? null;
    this.repository = deps.repository;
    this.activityStore = deps.activityStore ?? null;
    this.now = deps.now ?? (() => new Date().toISOString());
  }

  /** The missions an unqualified review's slice name is ambiguous between, or null (43k2.62: the index's rule). */
  ambiguousMissions(name: string, missionId?: string): readonly string[] | null {
    return this.indexer.ambiguousMissions(name, missionId);
  }

  composeSlice(name: string, missionId?: string): ComposedSliceReview | null {
    const inputs = this.gatherSlice(name, missionId);
    return inputs ? composeSliceReview(inputs) : null;
  }

  /** Composition plus the on-disk context the freeze renderer needs (FR-6). */
  composeSliceWithContext(name: string, missionId?: string): { composed: ComposedSliceReview; sliceDir: string; mediaRefs: string[] } | null {
    const slice = this.indexer.get(name, missionId);
    const inputs = this.gatherSlice(name, missionId);
    if (!slice || !inputs) return null;
    return { composed: composeSliceReview(inputs), sliceDir: slice.slicePath, mediaRefs: inputs.mediaRefs };
  }

  composeMission(mission: string): ComposedMissionReview | null {
    // qitem-ccf87c0d corrective — one mission compose is ONE composite
    // operation: the cold list() plus gatherSlice()->indexer.get() per
    // mission slice share ONE membership batch (pre-scope each uncached get
    // built its own 2-scan batch: 2+2N membership scans — 82 at 40 slices).
    return this.indexer.withMembershipBatch(() => this.composeMissionInBatch(mission));
  }

  private composeMissionInBatch(mission: string): ComposedMissionReview | null {
    const slices = this.indexer.list().filter((s) => s.missionId === mission);
    if (slices.length === 0 && !this.missionDirExists(mission)) return null;
    const nowIso = this.now();
    // The ledger's recorded-verdict green rides beside each composed review
    // (FR-7): the gatherer holds the artifacts, so it derives the mission-
    // altitude completion fact the slice contract no longer carries (§11).
    const composed = slices
      .map((s): MissionSliceEntry | null => {
        const inputs = this.gatherSlice(s.name, s.missionId);
        if (!inputs) return null;
        return {
          review: composeSliceReview(inputs),
          green: composeRecordedGreenForSlice(inputs.artifacts).green,
        };
      })
      .filter((s): s is MissionSliceEntry => s !== null);
    const missionMeta = this.readMissionMeta(mission);
    return composeMissionReview({
      readiness: readMissionReadiness(path.join(this.indexer.slicesRoot, mission), proofFsFromReviewFiles(this.files)),
      mission: { name: mission, id: missionMeta.id, title: missionMeta.title, intent: missionMeta.intent },
      slices: composed,
      missionAttention: this.attentionForTag(`mission:${mission}`, `slice:`),
      agents: this.agentsForSlices(slices.map((s) => s.name), { missionName: mission }),
      nowIso,
    });
  }

  /**
   * OPR.0.4.4.22 — the composed rig-agents read root (FR-1..FR-4): NEEDS
   * YOU + AGENTS (health line) + SETTLED at rig scope. Pure projection over
   * queue + hook-activity; nothing contacts an agent. The roster is
   * active-holders UNION recently-holding (transitions-on-scope-TODAY — the
   * plan-review-ruled display window, named in provenance).
   */
  composeRig(): ComposedRigAgents {
    const nowIso = this.now();
    const todayStart = `${nowIso.slice(0, 10)}T00:00:00.000Z`;
    const agents = this.withTelemetry(this.rigRoster(todayStart), nowIso);
    const attention = this.attentionAll();
    const overdue = this.overdueWork(nowIso);
    const { settled, handoffsToday } = this.settledToday(todayStart);
    return composeRigAgents({
      agents,
      overdue,
      attention,
      settled,
      handoffsToday,
      overdueCount: overdue.length,
      rosterWindow: "today",
      workflows: this.gatherWorkflowExceptions(nowIso),
      nowIso,
    });
  }

  /** The scope-parameterized agents projection — ONE contract, all consumers. */
  composeAgents(scope: AgentsScope, missionId?: string | null): AgentsBand | null {
    const nowIso = this.now();
    if (scope === "rig") {
      return composeAgentsBand(this.agentsForSlices(null), scope, [], nowIso);
    }
    if (scope.startsWith("slice:")) {
      const name = scope.slice("slice:".length);
      if (this.indexer.ambiguousMissions(name, missionId) !== null) return null;
      const slice = this.indexer.get(name, missionId);
      if (!slice) return null;
      return composeAgentsBand(
        this.agentsForSlices([name], { sliceMission: slice.missionId }),
        scope,
        [],
        nowIso,
      );
    }
    const mission = scope.slice("mission:".length);
    const slices = this.indexer.list().filter((s) => s.missionId === mission);
    if (slices.length === 0 && !this.missionDirExists(mission)) return null;
    // C3 (pm ruling i): mission-tag-DIRECT membership — `mission:X`-tagged
    // active work counts even when its slice tag isn't indexed, so a
    // dir-exists/zero-indexed mission no longer composes a confident-empty
    // band from an always-empty name list.
    return composeAgentsBand(
      this.agentsForSlices(slices.map((s) => s.name), { missionName: mission }),
      scope,
      [],
      nowIso,
    );
  }

  // -------------------------------------------------------------------------

  gatherSlice(name: string, missionId?: string | null): SliceComposeInputs | null {
    const slice = this.indexer.get(name, missionId);
    if (!slice) return null;

    const nodeFile = resolveNodeFileVia(slice.slicePath, (p) => this.readFile(p));
    const readme = nodeFile?.content ?? null;
    const prd = this.readFile(path.join(slice.slicePath, "IMPLEMENTATION-PRD.md"));
    const proofMd = this.readFile(path.join(slice.slicePath, "PROOF.md"));

    const artifacts = readProofArtifacts(this.files, slice.slicePath);
    const attention = this.attentionForTag(`slice:${name}`, undefined, slice.missionId);
    const agents = this.agentsForSlices([name], { sliceMission: slice.missionId });
    const frontmatter = this.parseFrontmatter(readme);
    const approval = this.gatherApproval(slice, frontmatter);
    const candidateRef = deriveCandidateSha(artifacts);

    return {
      slice: {
        name: slice.name,
        id: typeof frontmatter["id"] === "string" ? frontmatter["id"] : null,
        title: slice.displayName,
        missionId: slice.missionId,
      },
      readme,
      nodeFileName: nodeFile ? path.basename(nodeFile.path) as "SPEC.md" | "README.md" : undefined,
      prd,
      proofMd,
      artifacts,
      readiness: readSliceReadiness(slice.slicePath, proofFsFromReviewFiles(this.files)),
      lockedArtifacts: this.parseLockedArtifacts(frontmatter),
      mediaRefs: this.collectMediaRefs([readme, prd, proofMd]),
      proofDirExists: this.files.exists(path.join(slice.slicePath, "proof")),
      attention,
      agents,
      workflows: this.gatherWorkflowExceptions(this.now()),
      activeQitemPresent: this.hasActiveQitem(name, undefined, slice.missionId),
      git: this.gatherGitFacts(frontmatter, candidateRef),
      approval,
      nowIso: this.now(),
    };
  }

  /** §3.1's ONLY genuinely new datum: the pinned plan set, a frontmatter READ
   *  (`locked-artifacts:` list on the slice README — the scope-fs pattern,
   *  zero new file kinds, zero new write machinery). Malformed entries are
   *  skipped, never invented. */
  private parseLockedArtifacts(fm: Record<string, unknown>): LockedArtifact[] {
    const raw = fm["locked-artifacts"];
    if (!Array.isArray(raw)) return [];
    const out: LockedArtifact[] = [];
    for (const entry of raw) {
      if (entry === null || typeof entry !== "object") continue;
      const e = entry as Record<string, unknown>;
      const p = typeof e["path"] === "string" ? e["path"].trim() : "";
      if (!p) continue;
      out.push({
        name: typeof e["name"] === "string" && e["name"].trim() ? e["name"].trim() : p,
        path: p,
        kind: typeof e["kind"] === "string" && e["kind"].trim() ? e["kind"].trim() : "artifact",
      });
    }
    return out;
  }

  private readFile(p: string): string | null {
    try {
      return this.files.readText(p);
    } catch {
      return null;
    }
  }

  private missionDirExists(mission: string): boolean {
    // The indexer knows slices; a slice-less mission still composes (empty board).
    return this.indexer.list().some((s) => s.missionId === mission);
  }

  private readMissionMeta(mission: string): { id: string | null; title: string; intent: string | null; missionDir: string | null } {
    const anySlice = this.indexer.list().find((s) => s.missionId === mission);
    if (anySlice) {
      const missionDir = path.dirname(path.dirname(anySlice.slicePath));
      const readme = resolveNodeFileVia(missionDir, (p) => this.readFile(p))?.content ?? null;
      const fm = this.parseFrontmatter(readme);
      // FR-8: the brief's "What & why" projects VERBATIM as the intent opener.
      const brief = this.readFile(path.join(missionDir, "MISSION_BRIEF.md"));
      return {
        id: typeof fm["id"] === "string" ? fm["id"] : null,
        title: typeof fm["title"] === "string" ? fm["title"] : mission,
        intent: extractSection(brief, "What & why"),
        missionDir,
      };
    }
    return { id: null, title: mission, intent: null, missionDir: null };
  }

  /** FR-8 freeze-moment brief write target: {absolute path, current content}. */
  missionBriefTarget(mission: string): { briefPath: string; content: string } | null {
    const meta = this.readMissionMeta(mission);
    if (!meta.missionDir) return null;
    const briefPath = path.join(meta.missionDir, "MISSION_BRIEF.md");
    const content = this.readFile(briefPath);
    return content === null ? null : { briefPath, content };
  }

  private parseFrontmatter(content: string | null): Record<string, unknown> {
    if (!content) return {};
    const m = /^---\n([\s\S]*?)\n---/.exec(content);
    const body = m?.[1];
    if (body === undefined) return {};
    try {
      return (YAML.parse(body) ?? {}) as Record<string, unknown>;
    } catch {
      return {};
    }
  }

  // VM-006 (A1): readProofArtifacts moved VERBATIM to ./proof-io.ts — the one
  // home shared with the slice-detail projector; gather delegates to it.

  /** Markdown image/video refs across the composed sources (FR-5 defect scan). */
  private collectMediaRefs(sources: (string | null)[]): string[] {
    return sources.flatMap((s) => extractMediaRefs(s));
  }


  /** Human-routed attention rows carrying the given tag (the §5 predicate is
   *  Packet 1's; until it lands, human-tier/human-dest/park-on-human rows are
   *  selected with the same shape). */
  /** OPR.0.4.6.WF5 FR-3 — recorded workflow-instance views for the ▲
   *  band: failed + in-flight instances, the WF-1 evaluator verdict
   *  (consumed, never recomputed — the module import IS the single
   *  home), the open exception item by TAG QUERY (never summary
   *  parsing), and the non-open-frontier anomaly check. Read-only;
   *  absent tables (pre-workflow DBs) return []. */
  private gatherWorkflowExceptions(nowIso: string): WorkflowExceptionInput[] {
    try {
      const result = this.records.listActiveWorkflowInstances();
      if (result.kind === "schema_absent") return [];
      const instances = result.instances;
      const now = new Date(nowIso);
      const out: WorkflowExceptionInput[] = [];
      for (const row of instances) {
        // OF-146: a frontier that cannot be read is NOT an empty frontier. Read as `[]` the instance would yield no deadline
        // verdict and no anomaly and vanish from the attention band. It is marked instead: the band names the instance.
        let frontier: string[] = [];
        let frontierUnreadable = false;
        try {
          const parsed: unknown = JSON.parse(row.currentFrontierJson);
          if (Array.isArray(parsed) && parsed.every((id) => typeof id === "string")) frontier = parsed;
          else frontierUnreadable = true;
        } catch {
          frontierUnreadable = true;
        }
        const packets = frontier.map(id => this.queueItems.reviewFrontierPacketOf(mintQitemId(id)));
        const frontierRefsNonOpenPacket =
          (row.status === "active" || row.status === "waiting") &&
          packets.some((p) => p && !["pending", "in-progress", "blocked"].includes(p.state));
        const verdict = evaluateStepDeadline(
          {
            instanceId: row.instanceId,
            status: row.status,
            currentFrontier: frontier,
            currentStepId: row.currentStepId,
          },
          packets.map((p) =>
            p
              ? {
                  qitemId: p.qitemId,
                  state: p.state,
                  destinationSession: p.destinationSession,
                  tsCreated: p.createdAt?.text ?? null,
                  claimedAt: p.claimedAt?.text ?? null,
                  closureRequiredAt: p.closureRequiredAt?.text ?? null,
                }
              : null,
          ),
          now,
        );
        // The instance's newest open exception item, by Instant (hxz2 F001): ordering ts_created as text put a SQLite-text time
        // behind every ISO time on its day.
        const items = this.queueItems.reviewWorkflowExceptionCandidates(row.instanceId);
        const item = items.reduce<(typeof items)[number] | undefined>((acc, r) => (!acc || storedLater(r.createdAt?.text, acc.createdAt?.text) ? r : acc), undefined);
        out.push({
          instanceId: row.instanceId,
          workflowName: row.workflowName,
          status: row.status,
          currentStepId: row.currentStepId,
          deadlineState: verdict.state,
          deadlineEvidence: verdict.evidence
            ? `step ${verdict.evidence.stepId ?? "?"} packet ${verdict.evidence.packetId} held by ${verdict.evidence.ownerSession} — ${String(verdict.evidence.overdueBySeconds)}s past the ${verdict.evidence.anchor} anchor`
            : null,
          frontierRefsNonOpenPacket,
          ...(frontierUnreadable ? { unreadable: ["current_frontier_json"] } : {}),
          openItem: item
            ? {
                qitemId: item.qitemId,
                destinationSession: item.destinationSession,
                humanRouted:
                  item.tier === "human-gate" || /^human(?:-[A-Za-z0-9._-]+)?@(kernel|host)$/.test(item.destinationSession),
                createdAtIso: item.createdAt?.text ?? null,
                summary: item.summary,
              }
            : null,
        });
      }
      return out;
    } catch (err) {
      // Pre-workflow DBs (no tables) compose byte-identically to
      // pre-WF-5; anything else fails LOUD (the WF-3 narrowed-catch
      // lesson — a broad catch here would silently blind the band).
      if (this.records.classifyWorkflowReadFailure(err) === "schema_absent") return [];
      throw err;
    }
  }

  private attentionForTag(tag: string, excludeTagPrefix?: string, missionId?: string | null): AttentionInput[] {
    // Canonical membership: parse the queried tag once; the SQL LIKE is an
    // unquoted PREFILTER (now catches comma-legacy rows), and parseScopeTags
    // is the authoritative row-level confirm (rejects the prefilter's
    // substring/suffix over-matches). attentionForTag's real defect was the
    // comma-legacy UNDER-match — the old JSON-quoted `%"slice:X"%` never
    // appears inside a comma-joined element.
    const sliceTagName = tag.startsWith("slice:") ? tag.slice("slice:".length) : null;
    const missionTagName = tag.startsWith("mission:") ? tag.slice("mission:".length) : null;
    const rows = this.queueItems.reviewAttentionCandidates(tag).map(reviewAttentionCandidate).filter(isHumanAttentionCandidate);
    return rows
      .filter((r) => {
        // Row-level canonical confirm (authoritative over the prefilter).
        const scopes = parseScopeTags(r.tags);
        if (missionId != null && !inMissionView(scopes, missionId)) return false;
        if (sliceTagName !== null && !scopes.slices.has(sliceTagName)) return false;
        if (missionTagName !== null && !scopes.missions.has(missionTagName)) return false;
        // d2: excludeTagPrefix aligned to the canonical set (its documented
        // intent — "rows that carry a slice tag") so comma-legacy rows are
        // excluded like clean ones; unknown prefixes keep raw semantics.
        if (excludeTagPrefix === "slice:") return scopes.slices.size === 0;
        if (excludeTagPrefix) {
          try {
            const tags = (JSON.parse(r.tags ?? "[]") as string[] | null | undefined) ?? [];
            return !tags.some((t) => t.startsWith(excludeTagPrefix));
          } catch {
            return true;
          }
        }
        return true;
      })
      .map((r) => {
        // OPR.0.4.6.WF4 Q6 — stamp the ● workflow pointer from the item's own
        // tags; OMITTED for non-workflow rows (byte-identity-by-omission).
        const workflow = workflowRefFromTags(r.tags);
        return {
          qitemId: r.qitemId,
          summary: r.summary,
          leg: r.state === "blocked" ? "park-on-human" : "human-routed",
          where: r.destinationSession,
          createdAtIso: r.createdAt,
          priority: r.priority,
          tier: r.tier,
          evidenceRef: r.evidenceRef ?? null,
          unblocks: r.state === "blocked" ? r.qitemId : null,
          destinationSession: r.destinationSession,
          closureRequiredAtIso: r.closureRequiredAt,
          ...(workflow ? { workflow } : {}),
        };
      });
  }

  /** Sessions holding active work on the named slices (null = rig-wide).
   *  Region membership derives from work-on-scope, never rig co-residency.
   *  Runtime/idle telemetry is honest-unknown at v1 (queue-derived only). */
  private agentsForSlices(
    sliceNames: string[] | null,
    opts: { missionName?: string | null; sliceMission?: string | null } = {},
  ): AgentInput[] {
    const missionName = opts.missionName ?? null;
    if (!this.queueItems.reviewQueuePresent()) return [];
    const rows = this.queueItems.reviewHolderCandidates(ACTIVE_STATES).map(reviewAttentionCandidate);
    const bySession: Map<string, { rows: ReviewQueueCandidate[]; slices: Set<string> }> = new Map();
    for (const r of rows) {
      if (isHumanSeatSession(r.destinationSession)) continue;
      const scopes = parseScopeTags(r.tags);
      const activeMission = opts.sliceMission ?? missionName;
      if (activeMission !== null && !inMissionView(scopes, activeMission)) continue;
      const rowSlices = [...scopes.slices];
      // Membership (canonical): a row belongs when it carries one of the
      // named slices OR — for the mission band (C3, pm ruling i) — the
      // mission tag directly, so `mission:X`-tagged work counts even when
      // its slice tag isn't indexed. missionName is null for rig/slice
      // flows (byte-identical to pre-fix).
      if (
        sliceNames !== null &&
        !rowSlices.some((s) => sliceNames.includes(s)) &&
        !(missionName !== null && scopes.missions.has(missionName))
      )
        continue;
      const entry = bySession.get(r.destinationSession) ?? { rows: [], slices: new Set<string>() };
      entry.rows.push(r);
      for (const s of rowSlices) entry.slices.add(s);
      bySession.set(r.destinationSession, entry);
    }
    return [...bySession.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([session, e]) => {
        const first = e.rows[0];
        if (!first) throw new Error(`agentsForSlices: expected at least one row for session ${session}`);
        const latest = e.rows.reduce((acc, r) => (storedLater(r.updatedAt, acc.updatedAt) ? r : acc), first);
        const parked = e.rows
          .filter((r) => !!r.blockedOn)
          .reduce<ReviewQueueCandidate | null>((acc, r) => (!acc || storedLater(r.updatedAt, acc.updatedAt) ? r : acc), null);
        return {
          agentName: sessionMemberLabel(session), // OPR.0.4.6.MH1 FR-8: shared contract
          sessionName: session,
          runtime: "unknown" as const,
          parkedOn: parked?.blockedOn ?? null,
          idle: null, // honest-unknown: queue rows alone cannot prove liveness
          idleSinceIso: null,
          doing: parked?.summary ?? latest.summary,
          holdsCount: e.rows.length,
          lastTransitionIso: (parked ?? latest).updatedAt,
          slices: [...e.slices].sort(),
        };
      });
  }

  // --- OPR.0.4.4.22 rig-scope helpers (all synchronous SQLite reads) ---

  /** FR-1 roster: agents HOLDING active work on any slice-tagged item, UNION
   *  agents RECENTLY holding (their slice-tagged items transitioned today —
   *  the ruled display window). Membership derives from work-on-scope,
   *  never rig co-residency. */
  private rigRoster(todayStartIso: string): AgentInput[] {
    const holders = this.agentsForSlices(null);
    if (!this.queueItems.reviewQueuePresent()) return holders;
    // Recently-holding: destination of a slice-tagged qitem whose latest update landed today but is no longer active.
    const rows = this.queueItems.reviewRecentHolderCandidates(storedDayFloor(instantOf(new Date(todayStartIso))), ACTIVE_STATES).map(reviewAttentionCandidate);
    // workspaces-hxz2 S18: "today" is decided on the update's Instant; SQL only narrows to the day (a superset, storedDayFloor). An update the mint cannot read is not today.
    const todayStartMs = Date.parse(todayStartIso);
    const todays = rows.filter((r) => { const at = storedInstantMs(r.updatedAt); return at !== null && at >= todayStartMs; });
    const known = new Set(holders.map((h) => h.sessionName));
    const recent: Map<string, { latest: ReviewQueueCandidate; slices: Set<string> }> = new Map();
    for (const r of todays) {
      if (isHumanSeatSession(r.destinationSession)) continue;
      if (known.has(r.destinationSession)) continue;
      let tags: string[];
      try {
        tags = (JSON.parse(r.tags ?? "[]") as string[] | null | undefined) ?? [];
      } catch {
        tags = [];
      }
      const rowSlices = tags.filter((t) => t.startsWith("slice:")).map((t) => t.slice("slice:".length));
      if (rowSlices.length === 0) continue;
      const entry = recent.get(r.destinationSession) ?? { latest: r, slices: new Set<string>() };
      // workspaces-hxz2 S18: the latest row is the newest update by Instant, not by text (the filter above admits only readable times).
      if (storedLater(r.updatedAt, entry.latest.updatedAt)) entry.latest = r;
      for (const s of rowSlices) entry.slices.add(s);
      recent.set(r.destinationSession, entry);
    }
    const recentInputs: AgentInput[] = [...recent.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([session, e]) => ({
        agentName: sessionMemberLabel(session), // OPR.0.4.6.MH1 FR-8: shared contract
        sessionName: session,
        runtime: "unknown" as const,
        parkedOn: null,
        idle: null,
        idleSinceIso: null,
        // FR-1: an agent with no tracked ACTIVE item renders the truth —
        // itself a coordination signal; nothing is invented.
        doing: "no tracked work item",
        holdsCount: 0,
        lastTransitionIso: e.latest.updatedAt,
        slices: [...e.slices].sort(),
      }));
    return [...holders, ...recentInputs].sort((a, b) => a.sessionName.localeCompare(b.sessionName));
  }

  /** FR-2 telemetry enrichment: runtime from the sessions/nodes tables, the
   *  active/idle light from recorded hook activity (AgentActivityStore).
   *  Anything unprovable stays honest-unknown — never guessed. */
  private withTelemetry(agents: AgentInput[], nowIso: string): AgentInput[] {
    const runtimes = this.sessionRuntimes();
    return agents.map((a) => {
      const runtime = runtimes.get(a.sessionName) ?? "unknown";
      let idle: boolean | null = a.idle;
      let idleSinceIso: string | null = a.idleSinceIso;
      if (this.activityStore) {
        try {
          const activity = this.activityStore.getLatestForNode({ sessionName: a.sessionName, now: new Date(nowIso) });
          if (activity?.state === "running") {
            idle = false;
            idleSinceIso = null;
          } else if (activity?.state === "idle") {
            idle = true;
            idleSinceIso = activity.eventAt ?? activity.sampledAt;
          }
          // needs_input / unknown / null → stays honest-unknown.
        } catch {
          // Telemetry read failure = unknown, never a guess.
        }
      }
      const normalizedRuntime =
        runtime === "claude-code" || runtime === "codex" || runtime === "terminal" ? runtime : ("unknown" as const);
      return { ...a, runtime: normalizedRuntime, idle, idleSinceIso };
    });
  }

  private sessionRuntimes(): Map<string, string> {
    return this.records.listSessionRuntimes();
  }

  /** Rig-scope NEEDS YOU: ALL human-routed active items (no tag filter). */
  private attentionAll(): AttentionInput[] {
    const rows = this.queueItems.reviewAttentionCandidates(null).map(reviewAttentionCandidate).filter(isHumanAttentionCandidate);
    return rows.map((r) => {
      // OPR.0.4.6.WF4 Q6 — stamp the ● workflow pointer from the item's own
      // tags; OMITTED for non-workflow rows (byte-identity-by-omission).
      const workflow = workflowRefFromTags(r.tags);
      return {
        qitemId: r.qitemId,
        summary: r.summary,
        leg: r.state === "blocked" ? "park-on-human" : "human-routed",
        where: r.destinationSession,
        createdAtIso: r.createdAt,
        priority: r.priority,
        tier: r.tier,
        evidenceRef: r.evidenceRef ?? null,
        unblocks: r.state === "blocked" ? r.qitemId : null,
        destinationSession: r.destinationSession,
        closureRequiredAtIso: r.closureRequiredAt,
        ...(workflow ? { workflow } : {}),
      };
    });
  }

  /** FR-4: today's closed handoffs from the transitions log — the SETTLED
   *  band and the health line's handoff count come from the SAME query
   *  (two renders, one computation). */
  private settledToday(todayStartIso: string): { settled: SettledRow[]; handoffsToday: number } {
    try {
      const rows = this.queueTransitions.reviewSettledCandidates(storedDayFloor(instantOf(new Date(todayStartIso))));
      // workspaces-hxz2 S18: a handoff is today's by its Instant; SQL only narrows to the day (a superset, storedDayFloor). One the mint cannot read is not today's.
      const todayStartMs = Date.parse(todayStartIso);
      // Newest first by Instant; SQL's ORDER BY t.ts compares text, which puts an ISO time above a later SQLite-text one on the same day.
      const todays = rows.flatMap((r) => { const at = storedInstantMs(r.at.text); return at !== null && at >= todayStartMs ? [{ r, at }] : []; });
      todays.sort((a, b) => b.at - a.at);
      const settled: SettledRow[] = todays.map(({ r }) => ({
        fromSession: r.actorSession,
        toSession: r.closureTarget ?? "unknown",
        summary: r.summary,
        closedAtIso: r.at.text,
        qitemId: r.qitemId,
      }));
      return { settled, handoffsToday: settled.length };
    } catch {
      return { settled: [], handoffsToday: 0 };
    }
  }

  /** FR-3/FR-4: in-progress slice work past closure_required_at, rig-wide.
   *  Feeds both the derived NEEDS YOU exception and the health count. */
  private overdueWork(nowIso: string): AttentionInput[] {
    try {
      const rows = this.queueItems.reviewOverdueCandidates(storedDayCeiling(instantOf(new Date(nowIso)))).map(reviewAttentionCandidate);
      // workspaces-hxz2 S17: overdue is decided on the deadline's Instant; SQL only narrows to deadlines before tomorrow (storedDayCeiling). A deadline
      // the mint cannot read is never overdue (the 8vpk meaning).
      const nowMs = Date.parse(nowIso);
      return rows.filter((r) => { const due = storedInstantMs(r.closureRequiredAt); return due !== null && due < nowMs; }).map((r) => {
        // OPR.0.4.6.WF4 Q6 — stamp the ● workflow pointer from the item's own
        // tags; OMITTED for non-workflow rows (byte-identity-by-omission).
        const workflow = workflowRefFromTags(r.tags);
        return {
          qitemId: r.qitemId,
          summary: r.summary,
          leg: "overdue",
          where: r.destinationSession,
          createdAtIso: r.createdAt,
          priority: r.priority,
          tier: r.tier,
          evidenceRef: null,
          unblocks: null,
          destinationSession: r.destinationSession,
          closureRequiredAtIso: r.closureRequiredAt,
          ...(workflow ? { workflow } : {}),
        };
      });
    } catch {
      return [];
    }
  }

  // The unused second slot keeps the historical slice-record regression probe meaningful; only typed tags decide activity.
  private hasActiveQitem(name: string, _legacy?: unknown, missionId?: string | null): boolean {
    if (!this.queueItems.reviewQueuePresent()) return false;
    // TWO-TIER DOCTRINE: this is a SIGNAL-tier answer (phase / band /
    // attention) — it answers from canonical membership ONLY. The DISPLAY
    // tier (the queue-tab's qitemIds) may carry the gated legacy substring
    // fallback; never promote a display-tier match into a signal. (P3)
    //
    // B1 fix: the qitemIds (leg 2) membership check is DROPPED. It inherited
    // matchQitems' sanctioned legacy substring/body fallback, so in a
    // zero-typed corpus a body-mention-only row promoted activeQitemPresent
    // to true (phase BUILD) while the strict band was empty — the exact
    // one-compose-two-answers divergence this slice kills. Equivalence: any
    // canonically-confirmable row necessarily contains the literal
    // `slice:<name>` substring (P1 construction), so leg 1's UNTRUNCATED
    // prefilter finds every canonical member; leg 2 could only ever ADD
    // non-canonical (display-tier) ids — precisely the class that must not
    // reach the phase signal.
    //
    // Leg 1 streams: iterate() + break on the FIRST canonical confirm. NO SQL
    // LIMIT — a pre-confirmation LIMIT would recreate B2 here (a suffix-storm
    // could hide the true member and flip the phase signal); streaming + break
    // gives the same bounded cost with no truncation hole.
    for (const tags of this.queueItems.reviewSliceTagCandidates(name, ACTIVE_STATES)) {
      const scopes = parseScopeTags(tags);
      if (scopes.slices.has(name) && (missionId == null || inMissionView(scopes, missionId))) return true;
    }
    return false;
  }

  /** §4 — the two staged-approval stamps (arch F-A: the SHIPPED verb's
   *  frontmatter fields), each cross-checked against the pinned
   *  scope-approval audit shape (`approval_scope` inside audit_notes_json).
   *  A stamp with no matching row -> auditVerified false (UNVERIFIED stamp,
   *  rendered loudly — never a block). */
  private gatherApproval(slice: SliceRecord, fm: Record<string, unknown>): ApprovalFacts {
    const str = (k: string): string | null => {
      const v = fm[k];
      if (typeof v === "string" && v.trim()) return v.trim();
      if (v instanceof Date) return v.toISOString();
      return null;
    };
    const sliceId = str("id");

    // An action log that is absent or unreadable has recorded no approval: the port throws and the answer is false, as the missing table answered before.
    const auditRowPresent = (approvalScope: "spec" | "delivery"): boolean => {
      try {
        // The indexer discovers either root/slice or root/mission/slices/slice.
        const sliceRoot = slice.missionId === null ? path.dirname(slice.slicePath)
          : path.dirname(path.dirname(path.dirname(slice.slicePath)));
        const missionsRoot = this.files.realPath(sliceRoot);
        const scopePath = path.relative(sliceRoot, slice.slicePath).split(path.sep).join("/");
        return this.actionQuestions.hasApprovalRecorded({ approvalScope, sliceId, sliceName: slice.name, missionsRoot, scopePath });
      } catch {
        return false;
      }
    };

    const stamp = (byKey: string, atKey: string, approvalScope: "spec" | "delivery"): ApprovalStampFacts | null => {
      const by = str(byKey);
      const at = str(atKey);
      if (!by || !at) return null;
      return { by, at, auditRowPresent: auditRowPresent(approvalScope) };
    };

    return {
      spec: stamp("approved-spec-by", "approved-spec-at", "spec"),
      delivery: stamp("approved-by", "approved-at", "delivery"),
    };
  }

  private gatherGitFacts(fm: Record<string, unknown>, candidateSha: string | null): GitFacts {
    const repo = this.gitRepoPath;
    // No repository named: every git fact degrades to unknown.
    if (!repo) return { mainTip: "unknown", mergeSha: null, mergeIsAncestorOfTip: null, candidateBehindTip: null };
    const mainTip = this.repository.tipShort(repo) ?? "unknown";
    const sliceId = typeof fm["id"] === "string" ? fm["id"] : null;
    const mergeSha = sliceId ? this.repository.findMergeCommit(repo, sliceId) : null;
    const mergeIsAncestorOfTip: boolean | null = mergeSha ? this.repository.isOnTip(repo, mergeSha) : null;
    const candidateBehindTip: number | null = !mergeSha && candidateSha ? this.repository.commitsBehindTip(repo, candidateSha) : null;
    return { mainTip, mergeSha, mergeIsAncestorOfTip, candidateBehindTip };
  }
}
