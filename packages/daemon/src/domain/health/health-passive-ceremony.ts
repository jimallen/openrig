import type { CeremonyEvidence, CeremonyLineageMember } from "./ceremony-evidence.js";
import type { HealthEvidenceFiles } from "./health-files.js";
import { dirname, join, relative } from "node:path";
import { parse as parseYaml } from "yaml";
import type { QueueRepository } from "../queue-repository.js";
import { instantOf, storedInstantOf, type Instant } from "../time-values.js";
import type { HealthCheckpointSource } from "./health-checkpoints.js";
import type { OperatingPostureService } from "../rig-mode/ports.js";
import { readHealthArtifact, healthSelectedContext } from "./health-context.js";
import { validateMissionComposition } from "../lifecycle-manifest.js";
import { healthHash, type HealthPolicyStore } from "./health-policy.js";
import type { HealthDetectorObservation, HealthObservationSource, HealthSourceCoverage } from "./health-detectors.js";
import { adaptQueueTransitionEvidence, boundHealthEvidence, deriveHealthSourceFreshness, healthEpisodeId, type HealthScope, type PassiveCeremony, type CeremonyProgressAssessment } from "./health-projection.js";
import { qitemId as mintQitemId, type QitemId } from "../qitem-id.js";

const detector = "process.ceremony-amplification";
const familyLimit = 200;
const excluded = (tags: string[] | null | undefined) => tags?.some((t) => t === "health-diagnosis" || t === "health-human") ?? false;
const one = (values: string[]) => { const unique = [...new Set(values)]; return unique.length === 1 ? unique[0] : undefined; };
const tagged = (tags: string[], prefix: string) => tags.filter((t) => t.startsWith(prefix)).map((t) => t.slice(prefix.length));

/** A read-only question generator. Proof files, closures and acceptance receipts
 * are material for the diagnosing agent, never an automatic outcome counter. */
export class PassiveCeremonySource implements HealthObservationSource {
  private readonly files: HealthEvidenceFiles;
  private readonly workspace: string;
  private readonly queue: QueueRepository;
  private readonly policy: HealthPolicyStore;
  private readonly facts: CeremonyEvidence;
  private readonly now: () => string;
  private readonly checkpoints: HealthCheckpointSource | undefined;
  private readonly posture: { reader: OperatingPostureService; instanceId: string } | undefined;
  readonly name = "passive-ceremony";
  readonly detectors: string[] = ["process.ceremony-amplification"];
  constructor(files: HealthEvidenceFiles, workspace: string, queue: QueueRepository, policy: HealthPolicyStore, facts: CeremonyEvidence,
    now = (): string => new Date().toISOString(), checkpoints?: HealthCheckpointSource,
    posture?: { reader: OperatingPostureService; instanceId: string }) {
    this.files = files;
    this.workspace = workspace;
    this.queue = queue;
    this.policy = policy;
    this.facts = facts;
    this.now = now;
    this.checkpoints = checkpoints;
    this.posture = posture;
  }

  private lastCoverage: HealthSourceCoverage | undefined;
  coverage(): HealthSourceCoverage[] { return this.lastCoverage ? [this.lastCoverage] : []; }

  read(): HealthDetectorObservation[] {
    this.lastCoverage = undefined;
    const now = this.now(); const p = this.policy.read().policy;
    const start = new Date(Date.parse(now) - p.observationWindowSeconds * 1000).toISOString();
    const touched = this.queue.transitionLog.touchedQitemsInWindow(instantOf(new Date(start)), instantOf(new Date(now)), 2001);
    if (touched.length > 2000) throw new Error("health_passive_queue_window_truncated");
    type Member = CeremonyLineageMember;
    const roots: Map<QitemId, Member> = new Map();
    const members: Map<QitemId, Set<QitemId>> = new Map();
    const activity: Map<QitemId, number> = new Map();
    const cached: Map<QitemId, Member | null> = new Map();
    const get = (id: QitemId): Member | null => {
      const existing = cached.get(id);
      if (existing !== undefined) return existing;
      const member = this.facts.lineageMember(id);
      cached.set(id, member);
      return member;
    };
    for (const item of touched) {
      let row = get(item.qitemId); const seen: Set<QitemId> = new Set();
      while (row && !excluded(row.tags)) {
        if (seen.has(row.qitemId) || seen.size >= 1000) throw new Error("health_passive_lineage_cycle_or_limit");
        seen.add(row.qitemId);
        if (!row.handedOffFrom) {
          roots.set(row.qitemId, row);
          let family = members.get(row.qitemId);
          if (!family) {
            family = new Set();
            members.set(row.qitemId, family);
          }
          family.add(item.qitemId);
          activity.set(row.qitemId, (activity.get(row.qitemId) ?? 0) + item.count);
          break;
        }
        row = get(mintQitemId(row.handedOffFrom));
        if (!row) throw new Error("health_passive_lineage_parent_unavailable");
      }
    }
    // Past the limit, evaluate the busiest families instead of none. A family qualifies
    // by its transition count, so ranking by transitions in the window (then lineage ID,
    // for a stable order) keeps every family that could qualify unless more than the
    // limit do. The rest are reported as omitted: unevaluated, never healthy.
    const selectedFamilies = new Set([...roots.keys()]
      .sort((a, b) => (activity.get(b) ?? 0) - (activity.get(a) ?? 0) || (a < b ? -1 : a > b ? 1 : 0))
      .slice(0, familyLimit));
    this.lastCoverage = { source: "passive-ceremony", evaluatedAt: now, unit: "handoff families", limit: familyLimit,
      total: roots.size, evaluated: selectedFamilies.size, omitted: roots.size - selectedFamilies.size, partial: roots.size > familyLimit,
      order: "most queue transitions in the observation window, then lineage ID" };
    // An explicit legacy source already owns this lineage; never route it twice.
    const explicit = new Set(this.checkpoints?.entries().map((x) => x.checkpoint.lineageQitemId) ?? []);
    const observations: HealthDetectorObservation[] = [];
    const contexts: Map<string, PassiveCeremony["context"]> = new Map();
    for (const lineageId of roots.keys()) {
      if (explicit.has(lineageId) || !selectedFamilies.has(lineageId)) continue;
      // Discovery already covered every touched qitem in this exact window.
      // Its parent joins give the complete family without rescanning dormant work.
      const ids = [...(members.get(lineageId) ?? [])];
      if (ids.length > 1000) throw new Error("health_passive_family_member_limit");
      const transitions: ReturnType<QueueRepository["listTransitions"]> = [];
      for (const id of ids) {
        transitions.push(...this.queue.transitionLog.listForQitemWindow(id, instantOf(new Date(start)), instantOf(new Date(now)), 10001 - transitions.length));
        if (transitions.length > 10000) throw new Error("health_passive_transition_window_truncated");
      }
      transitions.sort((a, b) => a.transitionId - b.transitionId);
      if (transitions.length < p.thresholds.ceremonyTransitions) continue;
      const rows = [...new Set(transitions.map((t) => t.qitemId))]
        .map((id) => get(id))
        .filter((row): row is Member => row !== null);
      const tags = rows.flatMap((r) => r.tags);
      let missionId = one(tagged(tags, "mission:"));
      // Normal work linkage is explicit tags. Untagged work has no invented mission.
      const resolved = this.posture?.reader.resolve({ qitemId: lineageId });
      const selected = resolved?.context;
      let workspace = this.workspace, missionRoot: string | undefined;
      let scope: HealthScope;
      const slices = tagged(tags, "slice:");
      if (this.posture) {
        if (resolved?.posture !== "unknown" && selected?.paths) workspace = selected.paths.project;
        if (resolved?.posture !== "unknown" && selected?.projectId && selected.missionId && selected.paths) {
          workspace = selected.paths.project; missionRoot = selected.paths.mission; missionId = selected.missionId;
          const sliceId = selected.workstreamId?.split("/").at(-1);
          scope = sliceId ? { type: "slice", projectId: selected.projectId, missionId, sliceId }
            : { type: "mission", projectId: selected.projectId, missionId };
        } else scope = { type: "instance", instanceId: this.posture.instanceId };
      } else {
        if (!missionId || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(missionId)) continue;
        const project = readHealthArtifact(this.files, workspace, "project.yaml", 65536, true);
        const projectId = project.content ? (parseYaml(project.content) as { metadata?: { id?: unknown } } | null | undefined)?.metadata?.id : undefined;
        if (typeof projectId !== "string" || !projectId) continue;
        const sliceId = one(slices);
        scope = sliceId ? { type: "slice", projectId, missionId, sliceId } : { type: "mission", projectId, missionId };
      }
      const first = this.queue.transitionLog.firstTransitionOf(lineageId);
      if (!first) throw new Error("health_passive_episode_start_unavailable");
      const boundaries = this.closedBoundaries(lineageId);
      const cuts = boundaries.map((b) => b.transitionId);
      const segments: typeof transitions[] = [];
      let remaining = transitions;
      for (const cut of cuts) {
        const part = remaining.filter((t) => t.transitionId <= cut);
        if (part.length) segments.push(part);
        remaining = remaining.filter((t) => t.transitionId > cut);
      }
      if (remaining.length) segments.push(remaining);
      for (const segment of segments) {
        if (segment.length < p.thresholds.ceremonyTransitions) continue;
        const segmentFirst = segment[0];
        const segmentLast = segment.at(-1);
        if (!segmentFirst || !segmentLast) continue;
        const resumed = cuts.some((cut) => cut < segmentFirst.transitionId);
        // The episode starts at a validated moment: the port's Instant, never the stored text (SQLite's UTC spelling has no zone, so Date.parse reads it in the host's).
        const episodeStartedAt = resumed ? segmentFirst.ts : first.ts;
        if (!episodeStartedAt) throw new Error("health_passive_episode_start_unavailable");
        const episodeKey = resumed ? `${lineageId}:${String(segmentFirst.transitionId)}` : lineageId;
        const measuredEnd = boundaries.find((b) => b.transitionId === segmentLast.transitionId)?.endedAt ?? now;
        const scopeKey = healthHash({ scope, workspace });
        let context = contexts.get(scopeKey);
        if (!context) {
          context = scope.type === "mission" || scope.type === "slice"
            ? this.context(scope, workspace, missionRoot)
            : selected?.paths && resolved?.posture !== "unknown"
              ? this.projectContext(workspace)
              : [{ path: this.workspace, state: "unavailable", role: "Scope identity unresolved; inspect operatingPosture.reason" }];
          contexts.set(scopeKey, context);
        }
        const memberIds = [...new Set(segment.map((t) => t.qitemId))];
        const windowStartText = episodeStartedAt > start ? episodeStartedAt : start;
        const workflowReceipts = this.facts.workflowReceipts(memberIds, windowStartText, measuredEnd);
        const transitionIds = segment.map((t) => t.transitionId);
        const basis = healthHash({ lineageId, scope, transitions: segment.map(adaptQueueTransitionEvidence), context, workflowReceipts });
        const id = healthEpisodeId(detector, scope, episodeStartedAt, episodeKey);
        const receipt = this.assessment(id, workspace);
        const missingFacts: string[] = [];
        if (resolved?.posture === "unknown") missingFacts.push("scope identity unresolved: " + resolved.reason);
        if (Date.parse(episodeStartedAt) < Date.parse(start)) missingFacts.push("lineage begins before retained observation window; full interval unavailable");
        if (new Set(slices).size > 1) missingFacts.push("handoff family crosses slice identities; product boundary unresolved");
        if (receipt && receipt.result.basis !== basis) missingFacts.push("normal evidence changed since the attributed assessment; reassess the current basis");
        if (receipt?.evidenceChanged) missingFacts.push("assessment evidence changed or became unavailable");
        const assessment = receipt ? { result: receipt.result, actor: receipt.actor, at: receipt.at, transitionId: receipt.transitionId, identityProvenance: receipt.identityProvenance } : undefined;
        const ceremony: PassiveCeremony = { origin: "passive", stage: "needs-diagnosis", lineageId, basis, transitionIds, context, workflowReceipts, ...(assessment ? { assessment } : {}), missingFacts };
        // The last moment is the maximum of validated moments (canonical ISO, equal length, so string order is time order): a transition's port Instant and a receipt's stored time read through
        // storedInstantOf. A time that is no moment is skipped, never compared as text; with none left the last observation is unavailable, as the episode start is.
        const latest = [...segment.map((t) => t.ts), ...workflowReceipts.map((r) => storedInstantOf(r.at))].filter((m): m is Instant => m !== null).sort().at(-1);
        if (!latest) throw new Error("health_passive_last_observation_unavailable");
        observations.push({ kind: "coordination-lineage", scope, episodeKey, episodeStartedAt,
          lastObservedAt: latest, lineageId, coordinationTransitions: segment.length,
          productStateChanges: null, boundedAuthority: false, reviewReturns: 0, candidateChanges: 0, newRiskClasses: 0, ceremony,
          sourceDescription: `Passively read ${String(rows.length)} declared handoff members. Normal evidence paths and workflow closure receipts are starting points, not proof counts or acceptance judgments. This source performs no writes or agent calls.`,
          source: boundHealthEvidence(segment.map(adaptQueueTransitionEvidence), { source: "mixed", startedAt: start > episodeStartedAt ? start : episodeStartedAt, endedAt: measuredEnd, limit: 10000, retentionSeconds: p.observationWindowSeconds },
            deriveHealthSourceFreshness({ evaluatedAt: now, newestSourceAt: latest, maxAgeSeconds: p.freshnessSeconds, available: true })) });
      }
    }
    return observations;
  }

  private closedBoundaries(lineageId: QitemId): { transitionId: number; endedAt: string }[] {
    const rows = this.queue.list({ tag: `health-lineage:${lineageId}`, limit: 201 });
    if (rows.length > 200) throw new Error("health_passive_episode_history_truncated");
    return rows.flatMap((row) => {
      const transitions = this.queue.listTransitions(row.qitemId);
      if (transitions.length > 1000) throw new Error("health_passive_diagnosis_history_truncated");
      for (const t of [...transitions].reverse()) {
        try {
          const r = JSON.parse(t.transitionNote ?? "null") as { kind?: string; action?: string; episodeCleared?: boolean; finding?: { ceremony?: PassiveCeremony; window: { endedAt: string } } } | null;
          if (r?.kind !== "health-diagnosis" || r.action !== "disposition") continue;
          const finding = r.finding;
          const c = finding?.ceremony;
          return r.episodeCleared && finding && c?.lineageId === lineageId
            ? [{ transitionId: Math.max(...c.transitionIds), endedAt: finding.window.endedAt }]
            : [];
        } catch { /* Not a typed disposition. */ }
      }
      return [];
    }).sort((a, b) => a.transitionId - b.transitionId);
  }

  private assessment(id: string, workspace = this.workspace): (NonNullable<PassiveCeremony["assessment"]> & { evidenceChanged: boolean }) | undefined {
    const qitemId = mintQitemId(`qitem-health-diagnosis-${id}`);
    const row = this.queue.getById(qitemId);
    if (!row?.tags?.includes("health-diagnosis")) return undefined;
    const transitions = this.queue.listTransitions(qitemId);
    if (transitions.length > 1000) throw new Error("health_passive_diagnosis_history_truncated");
    for (const t of [...transitions].reverse()) {
      try {
        const r = JSON.parse(t.transitionNote ?? "null") as { kind?: string; action?: string; disposition?: { progress?: CeremonyProgressAssessment }; progressEvidence?: { path: string; sha256?: string }[] } | null;
        if (r?.kind === "health-diagnosis" && r.action === "disposition" && r.disposition?.progress) {
          return { evidenceChanged: !r.progressEvidence?.length || r.progressEvidence.some((e) => readHealthArtifact(this.files, workspace, e.path).sha256 !== e.sha256), result: r.disposition.progress, actor: t.actorSession, at: t.tsText, transitionId: t.transitionId, identityProvenance: t.identityProvenance };
        }
      } catch { /* Ordinary queue prose is not an assessment. */ }
    }
    return undefined;
  }

  private projectContext(workspace: string, missionRoot?: string): PassiveCeremony["context"] {
    return [
      ...["SPEC.md", "project.yaml"].map(path => ({ ...readHealthArtifact(this.files, workspace, join(workspace, path), 65536), role: "project authority / selected SDLC" })),
      ...healthSelectedContext(this.files, workspace, missionRoot).map((item) => {
        const ref = { ...item, role: item.role ?? "selected context" };
        Reflect.deleteProperty(ref, "content");
        return ref;
      }),
    ];
  }

  private context(scope: Extract<HealthScope, { type: "mission" | "slice" }>, workspace = this.workspace, missionRoot = join(workspace, "missions", scope.missionId)): PassiveCeremony["context"] {
    const result = this.projectContext(workspace, missionRoot);
    const add = (path: string, role: string) => { const r = readHealthArtifact(this.files, workspace, join(workspace, path), 65536); result.push({ ...r, role }); };
    const missionDir = relative(workspace, missionRoot);
    ["SPEC.md", "mission.yaml", "PROGRESS.md"].forEach((name) => { add(join(missionDir, name), "mission authority / selected SDLC / progress"); });
    const manifestPath = join(missionDir, "mission.yaml");
    const manifest = readHealthArtifact(this.files, workspace, manifestPath, 65536, true);
    if (scope.type === "slice" && manifest.content) {
      const members = validateMissionComposition(parseYaml(manifest.content), join(workspace, manifestPath), {
        exists: (p) => this.files.exists(p),
        isSymbolicLink: (p) => this.files.isSymbolicLink(p),
        realpath: (p) => this.files.realPath(p),
      });
      if (members.length > 200) throw new Error("health_passive_scope_membership_limit");
      for (const member of members) {
        const dir = relative(this.files.realPath(workspace), dirname(member.path));
        const spec = readHealthArtifact(this.files, workspace, join(dir, "SPEC.md"), 65536, true);
        const fm = spec.content?.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)?.[1];
        if (!fm || (parseYaml(fm) as { id?: string } | null | undefined)?.id !== scope.sliceId) continue;
        ["SPEC.md", "slice.yaml", "PROGRESS.md", "PROOF.md"].forEach((name) => { add(join(dir, name), "slice authority / selected SDLC / progress / proof"); });
        const entries = this.files.proofEntries(join(workspace, dir, "proof"));
        if (entries !== null) {
          const proofs = entries.filter((entry) => entry.isFile && entry.name.endsWith(".md"));
          if (proofs.length > 100) throw new Error("health_passive_proof_directory_limit");
          proofs.sort((a, b) => a.name.localeCompare(b.name)).forEach((f) => { add(join(dir, "proof", f.name), "proof artifact to inspect, not accepted-outcome count"); });
        }
      }
    }
    return result;
  }
}
