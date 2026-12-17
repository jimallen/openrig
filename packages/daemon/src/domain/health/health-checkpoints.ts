import { join } from "node:path";
import type { HealthCheckpointFiles, HealthEvidenceFiles } from "./health-files.js";
import { randomUUID } from "node:crypto";
import { readHealthArtifact } from "./health-context.js";
import type { QueueRepository } from "../queue-repository.js";
import { instantOf } from "../time-values.js";
import { healthHash, object, type HealthPolicyStore } from "./health-policy.js";
import { adaptQueueTransitionEvidence, adaptLifecycleReceiptEvidence, boundHealthEvidence, deriveHealthSourceFreshness, type HealthScope } from "./health-projection.js";
import type { HealthDetectorObservation, HealthObservationSource } from "./health-detectors.js";
import { qitemId as mintQitemId, type QitemId } from "../qitem-id.js";

/** Authored outcome-boundary census, not a per-edit event feed. Queue references
 * are verified locally; product/authority meaning remains attributed testimony. */
export interface HealthCheckpoint {
  schema: "openrig.health-checkpoint/v0alpha1";
  lineageQitemId: QitemId;
  includeHandoffs?: boolean | undefined;
  scope: HealthScope;
  startedAt: string;
  observedAt: string;
  transitionIds: number[];
  productOutcomes: { id: string; observedAt: string; evidenceRef: string }[];
  productCensusRef: string;
  boundedAuthority: { applies: boolean | null; evidenceRef: string };
  sdlc?: { expectation: string; evidenceRef: string };
  authorityPaths: { project: string[]; mission: string[]; slice: string[] };
}
interface StoredCheckpoint { actor: string; checkpoint: HealthCheckpoint; episodeStartedAt: string; active: boolean; qualifying: HealthCheckpoint | null; }
function text(value: unknown): asserts value is string { if (typeof value !== "string" || !value.trim() || value.length > 4096) throw new Error("Expected a nonempty bounded string"); }
function timestamp(value: unknown): number { text(value); const time = Date.parse(value); if (!Number.isFinite(time)) throw new Error("Invalid checkpoint timestamp"); return time; }
function scope(value: unknown): asserts value is HealthScope {
  const rawType = value && typeof value === "object" ? (value as { type?: unknown }).type : undefined;
  const fieldsByType: Record<string, string[] | undefined> = { instance: ["instanceId"], rig: ["rigId"], seat: ["rigId", "seatId"], mission: ["projectId", "missionId"], slice: ["projectId", "missionId", "sliceId"] };
  const fields = typeof rawType === "string" ? fieldsByType[rawType] : undefined;
  if (!fields) throw new Error("Unknown health scope");
  const s = object(value, ["type", ...fields]); fields.forEach((f) => { text(s[f]); });
}
export class HealthCheckpointSource implements HealthObservationSource {
  private readonly files: HealthCheckpointFiles;
  private readonly evidence: HealthEvidenceFiles;
  private readonly queue: QueueRepository;
  private readonly policy: HealthPolicyStore;
  private readonly now: () => string;
  private readonly workspace: string;
  readonly name = "health-checkpoints";
  readonly detectors: string[] = ["process.ceremony-amplification"];
  constructor(files: HealthCheckpointFiles, evidence: HealthEvidenceFiles, home: string, queue: QueueRepository, policy: HealthPolicyStore, now: () => string = (): string => new Date().toISOString(), workspace: string = join(home, "workspace")) {
    this.files = files;
    this.evidence = evidence;
    this.queue = queue;
    this.policy = policy;
    this.now = now;
    this.workspace = workspace;
  }
  private validate(value: unknown, allowDerive = false): HealthCheckpoint {
    const c = object(value, ["schema", "lineageQitemId", "scope", "startedAt", "observedAt", "transitionIds", "productOutcomes", "productCensusRef", "boundedAuthority", "authorityPaths", ...["includeHandoffs", "sdlc"].filter((key) => Object.hasOwn(value ?? {}, key))]);
    if (c["schema"] !== "openrig.health-checkpoint/v0alpha1") throw new Error("Unsupported checkpoint schema");
    text(c["lineageQitemId"]); text(c["productCensusRef"]); scope(c["scope"]);
    const start = timestamp(c["startedAt"]); const end = timestamp(c["observedAt"]);
    if (end < start || end > Date.parse(this.now())) throw new Error("Checkpoint window is reversed or future");
    if (c["includeHandoffs"] !== undefined && typeof c["includeHandoffs"] !== "boolean") throw new Error("includeHandoffs must be boolean");
    const lineageQitemId = mintQitemId(c["lineageQitemId"]);
    const windowQuery = { lineageQitemId, startedAt: c["startedAt"] as string, observedAt: c["observedAt"] as string, includeHandoffs: c["includeHandoffs"] };
    // Resolve once on explicit submission, then retain exact IDs in the audit.
    // Reads and stored checkpoints never silently acquire later traffic.
    if (allowDerive && c["transitionIds"] === "derive") c["transitionIds"] = this.transitions(windowQuery).map((t) => t.transitionId);
    if (!Array.isArray(c["transitionIds"]) || c["transitionIds"].length > 10000 || !(c["transitionIds"] as unknown[]).every((x): x is number => typeof x === "number" && Number.isInteger(x) && x >= 1) || new Set(c["transitionIds"]).size !== c["transitionIds"].length) throw new Error("Invalid, duplicate, or excessive transition IDs");
    const transitionIds = c["transitionIds"] as number[];
    if (!Array.isArray(c["productOutcomes"]) || c["productOutcomes"].length > 1000) throw new Error("Invalid product outcomes");
    const ids: Set<string> = new Set();
    const productOutcomes: HealthCheckpoint["productOutcomes"] = [];
    for (const outcome of c["productOutcomes"]) {
      const o = object(outcome, ["id", "observedAt", "evidenceRef"]); text(o.id); text(o.evidenceRef);
      const at = timestamp(o.observedAt); if (at < start || at > end || ids.has(o.id)) throw new Error("Product outcome is duplicate or outside the lineage window"); ids.add(o.id);
      productOutcomes.push({ id: o.id, observedAt: o.observedAt as string, evidenceRef: o.evidenceRef });
    }
    const authority = object(c["boundedAuthority"], ["applies", "evidenceRef"]); text(authority.evidenceRef);
    if (authority.applies !== null && typeof authority.applies !== "boolean") throw new Error("Authority must be true, false or unknown");
    let sdlc: HealthCheckpoint["sdlc"];
    if (c["sdlc"] !== undefined) {
      const parsedSdlc = object(c["sdlc"], ["expectation", "evidenceRef"]); text(parsedSdlc.expectation); text(parsedSdlc.evidenceRef);
      sdlc = { expectation: parsedSdlc.expectation, evidenceRef: parsedSdlc.evidenceRef };
    }
    const paths = object(c["authorityPaths"], ["project", "mission", "slice"]);
    const parsePathList = (list: unknown): string[] => {
      if (!Array.isArray(list) || list.length > 10) throw new Error("Invalid authority path list");
      const out: string[] = [];
      for (const item of list) { text(item); out.push(item); }
      return out;
    };
    const authorityPaths: HealthCheckpoint["authorityPaths"] = {
      project: parsePathList(paths.project),
      mission: parsePathList(paths.mission),
      slice: parsePathList(paths.slice),
    };
    const row = this.queue.getById(lineageQitemId);
    if (!row || row.tags?.some((t) => t === "health-diagnosis" || t === "health-human")) throw new Error("Checkpoint must name existing product work, not health traffic");
    const transitions = this.transitions(windowQuery);
    const members = [...new Set(transitions.map((t) => t.qitemId))].map((id) => {
      const member = this.queue.getById(id);
      if (!member) throw new Error(`Checkpoint transition references missing queue item: ${id}`);
      return member;
    });
    if (members.some((member) => member.tags?.some((tag) => tag === "health-diagnosis" || tag === "health-human"))) throw new Error("Checkpoint excludes health traffic");
    if (c["includeHandoffs"]) {
      const expected = c["scope"].type === "slice" ? { "mission:": c["scope"].missionId, "slice:": c["scope"].sliceId }
        : c["scope"].type === "mission" ? { "mission:": c["scope"].missionId } : {};
      if (members.some((member) => member.tags?.some((tag) => Object.entries(expected).some(([prefix, id]) => tag.startsWith(prefix) && tag !== `${prefix}${id}`)))) throw new Error("Handoff lineage crosses the declared checkpoint scope");
    }
    const actual = new Set(transitions.map((t) => t.transitionId));
    if (actual.size !== transitionIds.length || transitionIds.some((id) => !actual.has(id))) throw new Error("Checkpoint transition census does not match this exact lineage/window");
    const validated: HealthCheckpoint = {
      schema: "openrig.health-checkpoint/v0alpha1",
      lineageQitemId,
      ...(c["includeHandoffs"] !== undefined ? { includeHandoffs: c["includeHandoffs"] } : {}),
      scope: c["scope"],
      startedAt: c["startedAt"] as string,
      observedAt: c["observedAt"] as string,
      transitionIds,
      productOutcomes,
      productCensusRef: c["productCensusRef"],
      boundedAuthority: { applies: authority.applies, evidenceRef: authority.evidenceRef },
      ...(sdlc !== undefined ? { sdlc } : {}),
      authorityPaths,
    };
    return structuredClone(validated);
  }
  private transitions(c: Pick<HealthCheckpoint, "startedAt" | "observedAt" | "lineageQitemId" | "includeHandoffs">) {
    const log = this.queue.transitionLog;
    // The checkpoint's own timestamps are validated by Date.parse (timestamp()); the window is that moment, as it was before the port took an Instant.
    const startedAt = instantOf(new Date(c.startedAt));
    const observedAt = instantOf(new Date(c.observedAt));
    return c.includeHandoffs ? log.listForHandoffWindow(c.lineageQitemId, startedAt, observedAt, 10001)
      : log.listForQitemWindow(c.lineageQitemId, startedAt, observedAt, 10001);
  }
  private file(lineage: string): string { return `${healthHash(lineage)}.json`; }
  submit(value: unknown, actor: string): StoredCheckpoint {
    const checkpoint = this.validate(structuredClone(value), true);
    text(actor);
    const file = this.file(checkpoint.lineageQitemId);
    if (!this.files.exists(file) && this.files.directoryExists() && this.files.names().filter((name) => /^[a-f0-9]{64}\.json$/.test(name)).length >= 200) throw new Error("health_checkpoint_source_limit");
    const previous = this.files.exists(file) ? JSON.parse(this.files.read(file)) as StoredCheckpoint : null;
    if (previous && healthHash(previous.checkpoint) === healthHash(checkpoint)) return previous;
    if (previous && Date.parse(checkpoint.observedAt) <= Date.parse(previous.checkpoint.observedAt)) throw new Error("Checkpoint must advance observation time");
    const p = this.policy.read().policy.thresholds;
    const active = checkpoint.boundedAuthority.applies !== true && checkpoint.transitionIds.length >= p.ceremonyTransitions
      && checkpoint.transitionIds.length / Math.max(checkpoint.productOutcomes.length, 1) >= p.ceremonyRatio;
    const stored: StoredCheckpoint = { actor, checkpoint, active,
      episodeStartedAt: previous?.active ? previous.episodeStartedAt : checkpoint.startedAt,
      qualifying: active ? checkpoint : previous?.active ? previous.qualifying : null };
    // Recurrence starts at the first new qualifying checkpoint, not the previous episode's window.
    if (active && previous && !previous.active) stored.episodeStartedAt = checkpoint.observedAt;
    if (Buffer.byteLength(JSON.stringify(stored)) > 1048576) throw new Error("health_checkpoint_too_large");
    const id = randomUUID();
    this.files.publish(id, file, JSON.stringify({ previous, current: stored }, null, 2), JSON.stringify(stored, null, 2));
    return stored;
  }
  entries(): StoredCheckpoint[] {
    if (!this.files.directoryExists()) return [];
    const names = this.files.names().filter((name) => /^[a-f0-9]{64}\.json$/.test(name));
    if (names.length > 200) throw new Error("health_checkpoint_source_limit");
    return names.map((name) => {
      const bytes = this.files.read(name);
      if (Buffer.byteLength(bytes) > 1048576) throw new Error("health_checkpoint_too_large");
      const stored = JSON.parse(bytes) as StoredCheckpoint;
      this.validate(stored.checkpoint);
      text(stored.actor); timestamp(stored.episodeStartedAt);
      if (stored.qualifying) this.validate(stored.qualifying);
      return stored;
    });
  }
  read(): HealthDetectorObservation[] {
    const policy = this.policy.read().policy; const now = this.now();
    return this.entries().flatMap((stored) => {
      const current = stored.checkpoint;
      const thresholds = policy.thresholds;
      const active = current.boundedAuthority.applies !== true && current.transitionIds.length >= thresholds.ceremonyTransitions
        && current.transitionIds.length / Math.max(current.productOutcomes.length, 1) >= thresholds.ceremonyRatio;
      // A missing counter-signal is unknown, even when the authored value would
      // suppress the rule. Keep a potential observation until refs are resolved.
      const c = active ? current : stored.qualifying ?? (current.transitionIds.length >= thresholds.ceremonyTransitions ? current : null);
      if (!c) return [];
      const ids = new Set(c.transitionIds);
      const transitions = this.transitions(c).filter((t) => ids.has(t.transitionId));
      const evidence = transitions.map(adaptQueueTransitionEvidence);
      const refs = [...c.productOutcomes.map((p) => ({ id: p.evidenceRef, at: p.observedAt, outcome: p.id })),
        { id: current.productCensusRef, at: current.observedAt, outcome: `product census by ${stored.actor}: ${String(current.productOutcomes.length)} outcomes` },
        { id: current.boundedAuthority.evidenceRef, at: current.observedAt, outcome: `bounded authority: ${String(current.boundedAuthority.applies)}` },
        ...(current.sdlc ? [{ id: current.sdlc.evidenceRef, at: current.observedAt, outcome: `selected SDLC expectation: ${current.sdlc.expectation}` }] : [])];
      const resolved = new Map([...new Set([...c.productOutcomes, ...current.productOutcomes].map((p) => p.evidenceRef)
        .concat(c.productCensusRef, c.boundedAuthority.evidenceRef, current.productCensusRef, current.boundedAuthority.evidenceRef, current.sdlc?.evidenceRef ?? ""))]
        .map((ref) => [ref, readHealthArtifact(this.evidence, this.workspace, ref)]));
      const missing = [...resolved].filter(([, result]) => result.state !== "available").map(([ref]) => ref);
      const outcomeCount = resolved.get(c.productCensusRef)?.state === "available"
        && c.productOutcomes.every((p) => resolved.get(p.evidenceRef)?.state === "available") ? c.productOutcomes.length : null;
      const receipts = refs.flatMap((r, i) => {
        const result = resolved.get(r.id);
        if (!result) throw new Error(`Missing resolved health artifact for reference: ${r.id}`);
        return result.state === "available" ? [adaptLifecycleReceiptEvidence({ receiptId: r.id, operation: "health-outcome-checkpoint", outcome: `${r.outcome}; sha256:${result.sha256}`, observedAt: r.at, sourceOrder: evidence.length + i })] : [];
      });
      const available = transitions.length === ids.size && current.boundedAuthority.applies !== null && !!current.sdlc && missing.length === 0;
      const gateCounts: Map<string, number> = new Map();
      const rows = new Map([...new Set(transitions.map((t) => t.qitemId))].map((id) => [id, this.queue.getById(id)]));
      for (const t of transitions) {
        const rawTags = rows.get(t.qitemId)?.tags?.filter((tag) => tag.startsWith("gate:")).sort().join("+");
        const tags = rawTags !== undefined && rawTags.length > 0 ? rawTags : "untagged";
        gateCounts.set(tags, (gateCounts.get(tags) ?? 0) + 1);
      }
      const breakdown = [...gateCounts].sort(([a], [b]) => a.localeCompare(b, "en-US")).map(([tag, count]) => `${tag}=${String(count)}`).join(", ");
      return [{ kind: "coordination-lineage" as const, scope: current.scope, episodeStartedAt: stored.episodeStartedAt,
        lastObservedAt: current.observedAt, conditionCleared: !active && stored.qualifying !== null, confidence: "medium" as const, sourceDescription: `Outcome census attributed to ${stored.actor}; latest authored census: ${String(current.transitionIds.length)} transitions, ${String(current.productOutcomes.length)} listed product outcomes, bounded authority ${String(current.boundedAuthority.applies)}. Observed census: ${String(rows.size)} qitems; transition breakdown by literal gate tags: ${breakdown}. Selected SDLC expectation: ${current.sdlc?.expectation ?? "SDLC expectation unavailable"}. Product, authority and expectation meaning are authored evidence, not inferred by the daemon. A known ratio is a signal to inspect proportionality against that expectation, not a verdict that a review was unnecessary. Unavailable references: ${missing.length ? missing.map((ref) => ref || "SDLC expectation unavailable").join(", ") : "none"}.`, lineageId: c.lineageQitemId,
        coordinationTransitions: c.transitionIds.length, productStateChanges: outcomeCount,
        boundedAuthority: available && c.boundedAuthority.applies === true,
        reviewReturns: 0, candidateChanges: 0, newRiskClasses: 0,
        source: boundHealthEvidence([...evidence, ...receipts], { source: "mixed", startedAt: new Date(Math.max(Date.parse(c.startedAt), Date.parse(now) - policy.observationWindowSeconds * 1000)).toISOString(), endedAt: now, limit: 11003, retentionSeconds: policy.observationWindowSeconds }, deriveHealthSourceFreshness({ evaluatedAt: now, newestSourceAt: current.observedAt, maxAgeSeconds: policy.freshnessSeconds, available })) }];
    });
  }
}
