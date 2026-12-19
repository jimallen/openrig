import { DEFAULT_HEALTH_POLICY, type EffectiveHealthPolicy, type HealthPolicy } from "./health-policy.js";
import type { UsageSamples } from "../usage-samples.js";
import {
  adaptContextUsageEvidence,
  boundHealthEvidence,
  canonicalHealthJson,
  deriveHealthSourceFreshness,
  projectHealthRecord,
  type BoundedHealthEvidence,
  type HealthConfidence,
  type HealthEvidenceReference,
  type HealthRecord,
  type PassiveCeremony,
  type HealthScope,
  type HealthSeverity,
  type HealthStatus,
} from "./health-projection.js";
import type { ContextUsageStore } from "../context-usage-store.js";
import type { RigRepository } from "../rig-repository.js";
import type { SessionRecords } from "../session-records.js";
import { queryUsageSeries } from "../usage-series.js";
import { parseSqliteUtcMs } from "../sqlite-time.js";
import { freshSeatLaunchCommand, shellWord } from "../active-occupant.js";
import { MODEL_ERROR_LOOP_THRESHOLD, MODEL_ERROR_LOOP_WINDOW_MS, MODEL_ERROR_FAILED_TURNS_THRESHOLD, MODEL_ERROR_LOOP_RULE_TEXT, providerRejectedText } from "../model-error-loop-rule.js";
import type { QitemId } from "../qitem-id.js";
import type { LogicalId } from "../logical-id.js";
import type { RigId } from "../rig-id.js";
import { timeTextOf, type Clock } from "../time-values.js";

const CONTEXT_PRESSURE_PERCENT = 95;
const CONTEXT_CRITICAL_PERCENT = 99;
const LIVE_CONTEXT_RETENTION_SECONDS = 86_400;
const LIVE_CONTEXT_FRESHNESS_SECONDS = 600;
export const HEALTH_LIST_SCHEMA = "openrig.health-list/v0alpha1" as const;

interface ObservationBase {
  episodeKey?: string;
  ceremony?: PassiveCeremony;
  conditionCleared?: boolean;
  confidence?: HealthConfidence;
  sourceDescription?: string;
  scope: HealthScope;
  episodeStartedAt: string;
  lastObservedAt: string;
  source: BoundedHealthEvidence;
}

export type HealthDetectorObservation =
  | (ObservationBase & {
      kind: "coordination-lineage";
      lineageId: QitemId;
      coordinationTransitions: number;
      productStateChanges: number | null;
      boundedAuthority: boolean;
      reviewReturns: number;
      candidateChanges: number;
      newRiskClasses: number;
    })
  | (ObservationBase & {
      kind: "wake-lineage";
      lineageId: QitemId;
      wakeCount: number;
      rescueWakeCount: number;
      existingNextAction: boolean;
    })
  | (ObservationBase & {
      kind: "directive";
      directiveId: string;
      declaredPhase: string | null;
      currentPhase: string | null;
      declaredRigor: string | null;
      currentRigor: string | null;
      conflictSourceAddress: string | null;
    })
  | (ObservationBase & {
      kind: "scope-admission";
      sliceId: string;
      missionActive: boolean;
      buildable: boolean;
      requiredAuthority: string | null;
      admissionAuthority: string | null;
      admissionState: "present" | "missing" | "contradictory" | "unavailable";
      authoritySourceAddress: string | null;
    })
  | (ObservationBase & {
      kind: "context-pressure";
      sourceName: string | null;
      continuity: string | null;
      warningPercent?: number;
      criticalPercent?: number;
    })
  /** A seat recorded running whose terminal is gone, with no supported stop behind it (OF-200: the agent is the terminal's own program, so a
   *  crash ends the terminal and leaves no pane to look at). `waiting` is what the message pump holds for it. */
  | (ObservationBase & {
      kind: "seat-lost";
      rigId: RigId;
      rigName: string;
      logicalId: LogicalId;
      sessionName: string;
      waiting: { open: number; headId: string | null } | null;
    })
  /** A Pi or OMP seat looping on model errors (OF-286): `failedRequests` failed model requests since the flag was raised, the latest error
   *  text, and when the runtime gave up (its retries ran out), if it did. `episodeStartedAt` is the first failure of the flagging window. */
  | (ObservationBase & {
      kind: "seat-model-error-loop";
      rigId: RigId;
      rigName: string;
      logicalId: LogicalId;
      sessionName: string;
      runtime: "pi";
      failedRequests: number;
      lastError: string;
      gaveUpAt: string | null;
      /** True when the turn that last gave up ended on a non-retryable provider 4xx (the flag's reason "provider-rejected"). */
      providerRejected?: boolean;
    })
  /** workspaces-vf4pb.1: a running seat whose live session's Code Mode (`sessions.code_mode`) disagrees with its effective declared Code Mode. */
  | (ObservationBase & {
      kind: "seat-code-mode-drift";
      rigId: RigId;
      rigName: string;
      logicalId: LogicalId;
      sessionName: string;
      runtime: string;
      declared: boolean;
      launched: boolean;
      declarationSource: "explicit" | "default";
    })
  /** One counted telemetry finding. Counts and class live in the `telemetry-span` evidence;
   * `fingerprint` is the finding's stable identity (rsi/fingerprint.ts). */
  | (ObservationBase & {
      kind: "telemetry-finding";
      detectorId: string;
      fingerprint: string;
      summary: string;
      threshold: string;
      explanation: string;
      suggestedInspection: string;
    });

/** How much of its input a source actually evaluated on its latest read. Omitted
 * items were not evaluated; their absence from the findings is not a healthy verdict. */
export type HealthSourceCoverage = {
  source: string;
  evaluatedAt: string;
  status: "unavailable";
  partial: true;
  reason: string;
} | {
  /** The source assessed its input and has something to tell the operator that is not a finding (the RSI pipeline never
   * sees it). Not a failed source and not partial: readers that look for `unavailable` or `partial` rows skip it. */
  status: "notice";
  source: string;
  evaluatedAt: string;
  partial: false;
  reason: string;
} | {
  status?: "available";
  source: string;
  evaluatedAt: string;
  unit: string;
  limit: number;
  total: number;
  evaluated: number;
  omitted: number;
  partial: boolean;
  order: string;
  /** What the source wants a reader of the coverage row to know beyond the counts (RSI: the
   * known-fix anchors' effect and the detector's controls). Served verbatim. */
  note?: string;
};

export interface HealthObservationSource {
  readonly name?: string;
  /** All detectors this reader can supply. Skip the read when all are disabled. */
  readonly detectors?: readonly string[];
  read(): readonly HealthDetectorObservation[];
  /** Coverage of the latest read(), when the source bounds its input. */
  coverage?(): readonly HealthSourceCoverage[];
}

export interface HealthListQuery {
  limit?: number;
  scopeType?: HealthScope["type"] | undefined;
  scopeId?: string | undefined;
  severity?: HealthSeverity | undefined;
  status?: HealthStatus | undefined;
}

export interface HealthListProjection {
  schema: typeof HEALTH_LIST_SCHEMA;
  evaluatedAt: string | null;
  total: number;
  limit: number;
  truncated: boolean;
  records: HealthRecord[];
  /** Present when a source bounded its input; see HealthSourceCoverage. */
  coverage?: HealthSourceCoverage[];
}

export function evaluateHealthDetectors(observations: readonly HealthDetectorObservation[], policy: HealthPolicy = DEFAULT_HEALTH_POLICY): HealthRecord[] {
  const records = observations.flatMap((o) => evaluateObservation(o, policy)).filter((r) => !policy.disabledDetectors.includes(r.detector));
  return deduplicateHealthRecords(records);
}

function deduplicateHealthRecords(records: readonly HealthRecord[]): HealthRecord[] {
  const episodes: Map<string, HealthRecord> = new Map();
  for (const record of records) {
    const previous = episodes.get(record.id);
    if (!previous || compareRecordRecency(record, previous) > 0) episodes.set(record.id, record);
  }
  return [...episodes.values()].sort((a, b) =>
    a.detector.localeCompare(b.detector, "en-US") || a.id.localeCompare(b.id, "en-US"));
}

export function canonicalDetectorJson(records: readonly HealthRecord[]): string {
  return canonicalHealthJson(records);
}

export class HealthProjectionService {
  private readonly source: HealthObservationSource | readonly HealthObservationSource[];
  private readonly policy: (() => EffectiveHealthPolicy) | undefined;
  private readonly operatingPosture: ((record: HealthRecord) => NonNullable<HealthRecord["operatingPosture"]>) | undefined;
  private readonly clock: Clock;
  private lastCoverage: HealthSourceCoverage[] = [];

  constructor(source: HealthObservationSource | readonly HealthObservationSource[], policy: (() => EffectiveHealthPolicy) | undefined,
    operatingPosture: ((record: HealthRecord) => NonNullable<HealthRecord["operatingPosture"]>) | undefined, clock: Clock) {
    this.source = source;
    this.policy = policy;
    this.operatingPosture = operatingPosture;
    this.clock = clock;
  }

  records(): HealthRecord[] {
    this.lastCoverage = [];
    // Policy failure still fails the query: there is no trustworthy enable/disable decision.
    const policy = this.policy?.();
    const disabled = policy?.policy.disabledDetectors ?? [];
    const sources: readonly HealthObservationSource[] = Array.isArray(this.source) ? this.source : [this.source as HealthObservationSource];
    const records: HealthRecord[] = [];
    for (const source of sources) {
      if (source.detectors?.length && source.detectors.every((detector) => disabled.includes(detector))) continue;
      try {
        const observations = source.read();
        const coverage = source.coverage?.() ?? [];
        const evaluated = evaluateHealthDetectors(observations, policy?.policy).map((record) => ({
          ...record,
          ...(policy ? { policyVersion: policy.version } : {}),
          ...(this.operatingPosture ? { operatingPosture: this.operatingPosture(record) } : {}),
        }));
        records.push(...evaluated);
        this.lastCoverage.push(...coverage);
      } catch (error) {
        // Discard this source's incomplete read and any earlier census. A limit or
        // genuine failure remains named; it is never fabricated as a zero count.
        this.lastCoverage.push({ source: source.name ?? "health-source", evaluatedAt: this.clock.now(),
          status: "unavailable", partial: true, reason: error instanceof Error ? error.message : String(error) });
      }
    }
    return deduplicateHealthRecords(records);
  }

  coverage(): HealthSourceCoverage[] {
    return [...this.lastCoverage];
  }

  list(query: HealthListQuery = {}): HealthListProjection {
    const limit = query.limit ?? 100;
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
      throw new Error("limit must be an integer from 1 to 200");
    }
    const evaluated = this.records();
    const coverage = this.coverage();
    const filtered = evaluated.filter((record) =>
      (query.scopeType === undefined || record.scope.type === query.scopeType)
      && (query.scopeId === undefined || healthScopeId(record.scope) === query.scopeId)
      && (query.severity === undefined || record.severity === query.severity)
      && (query.status === undefined ? record.status !== "cleared" : record.status === query.status))
      // Reserve visibility for the primary signal before the query cap. A hundred
      // context samples must not hide ceremony from the default CLI/TUI read.
      .sort((a, b) => Number(b.detector === "process.ceremony-amplification") - Number(a.detector === "process.ceremony-amplification"));
    return {
      schema: HEALTH_LIST_SCHEMA,
      evaluatedAt: newestEvaluatedAt(evaluated),
      total: filtered.length,
      limit,
      truncated: filtered.length > limit,
      records: filtered.slice(0, limit),
      ...(coverage.length ? { coverage } : {}),
    };
  }

  get(id: string): HealthRecord | null {
    return this.records().find((record) => record.id === id) ?? null;
  }
}

/** The live v1 adapter intentionally supplies only context observations. The other
 * detectors require structured product-change, directive, or admission facts that
 * current tables cannot express without inference. Replay sources can supply them. */
export class LiveContextHealthSource implements HealthObservationSource {
  private readonly deps: {
    usageSamples: UsageSamples;
    rigRepo: RigRepository;
    sessionRecords: SessionRecords;
    contextUsageStore: ContextUsageStore;
    resolveContextPressurePolicy?: () => { warningPercent: number; criticalPercent: number };
    clock: Clock;
  };
  readonly name = "live-context";
  readonly detectors: string[] = ["context.pressure"];
  constructor(deps: {
    usageSamples: UsageSamples;
    rigRepo: RigRepository;
    sessionRecords: SessionRecords;
    contextUsageStore: ContextUsageStore;
    resolveContextPressurePolicy?: () => { warningPercent: number; criticalPercent: number };
    clock: Clock;
  }) {
    this.deps = deps;
  }

  read(): HealthDetectorObservation[] {
    const evaluatedAt = this.deps.clock.now();
    const startedAt = new Date(Date.parse(evaluatedAt) - LIVE_CONTEXT_RETENTION_SECONDS * 1000).toISOString();
    const observations: HealthDetectorObservation[] = [];
    const contextPressurePolicy = this.deps.resolveContextPressurePolicy?.() ?? {
      warningPercent: CONTEXT_PRESSURE_PERCENT,
      criticalPercent: CONTEXT_CRITICAL_PERCENT,
    };

    for (const rig of this.deps.rigRepo.listRigs()) {
      const detail = this.deps.rigRepo.getRig(rig.id);
      if (!detail) continue;
      const liveByNode = new Map(
        this.deps.sessionRecords.latestLiveSessionsOfRig(rig.id).map((session) => [session.nodeId, session]),
      );
      const liveNodes = detail.nodes.filter((node) => liveByNode.has(node.id));
      const usageByNode = this.deps.contextUsageStore.getForNodes(liveNodes.map((node) => ({
        nodeId: node.id,
        currentSessionName: liveByNode.get(node.id)?.sessionName ?? null,
      })));

      for (const node of liveNodes) {
        const usage = usageByNode.get(node.id);
        if (!usage) continue;
        const currentEvidence = adaptContextUsageEvidence(node.id, usage, 0);
        const liveSession = liveByNode.get(node.id);
        if (!liveSession) continue;
        const tenureStartedAt = this.deps.sessionRecords.currentTenureOf(node.id)?.bootAt.text ?? startedAt;
        const usageSampledAt = usage.sampledAt;
        const evidence = usage.availability === "known"
          && usage.usedPercentage !== null
          && usageSampledAt !== null
          ? selectContextEpisodeEvidence([
              ...queryUsageSeries(this.deps.usageSamples, {
                seatSession: liveSession.sessionName,
                lane: "context",
                sinceIso: timeTextOf(startedAt),
                limit: 10_000,
              })
                .flatMap((sample) => {
                  const sampleAt = sample.sampledAt;
                  if (sample.nodeId !== node.id
                    || sampleAt === null
                    || Date.parse(sampleAt.text) < parseSqliteUtcMs(tenureStartedAt)
                    || Date.parse(sampleAt.text) > Date.parse(usageSampledAt)) {
                    return [];
                  }
                  return [{ sample, sampleAt }];
                })
                .map(({ sample, sampleAt }, sourceOrder): HealthEvidenceReference => ({
                  type: "context-usage",
                  sourceOrder,
                  observedAt: sampleAt.text,
                  nodeId: node.id,
                  sessionId: liveSession.sessionId,
                  usedPercentage: typeof sample.usedPercentage === "number" ? sample.usedPercentage : null,
                  available: sample.usedPercentage === null || typeof sample.usedPercentage === "number",
                  fresh: Date.parse(evaluatedAt) - Date.parse(sampleAt.text)
                    <= LIVE_CONTEXT_FRESHNESS_SECONDS * 1000,
                })),
              { ...currentEvidence, sourceOrder: Number.MAX_SAFE_INTEGER },
            ], contextPressurePolicy.warningPercent)
          : [currentEvidence];
        const freshness = deriveHealthSourceFreshness({
          evaluatedAt,
          newestSourceAt: usage.sampledAt,
          maxAgeSeconds: LIVE_CONTEXT_FRESHNESS_SECONDS,
          available: usage.availability === "known",
        });
        observations.push({
          kind: "context-pressure",
          scope: { type: "seat", rigId: rig.id, seatId: node.id },
          episodeStartedAt: usage.sampledAt ?? startedAt,
          lastObservedAt: usage.sampledAt ?? evaluatedAt,
          sourceName: usage.source,
          continuity: node.continuityOutcome ?? "unavailable",
          warningPercent: contextPressurePolicy.warningPercent,
          criticalPercent: contextPressurePolicy.criticalPercent,
          source: boundHealthEvidence(evidence, {
            source: "context-usage",
            startedAt,
            endedAt: evaluatedAt,
            limit: 3,
            retentionSeconds: LIVE_CONTEXT_RETENTION_SECONDS,
          }, freshness),
        });
      }
    }
    return observations;
  }
}

function selectContextEpisodeEvidence(
  evidence: readonly HealthEvidenceReference[],
  warningPercent = CONTEXT_PRESSURE_PERCENT,
): HealthEvidenceReference[] {
  type DatedContextSample = Extract<HealthEvidenceReference, { type: "context-usage" }> & {
    observedAt: string;
    usedPercentage: number;
  };
  const byTimestamp: Map<string, DatedContextSample> = new Map();
  for (const item of evidence) {
    if (item.type === "context-usage"
      && item.available
      && item.usedPercentage !== null
      && item.observedAt !== null) {
      byTimestamp.set(item.observedAt, {
        ...item,
        observedAt: item.observedAt,
        usedPercentage: item.usedPercentage,
      });
    }
  }
  const samples = [...byTimestamp.values()]
    .sort((a, b) => a.observedAt.localeCompare(b.observedAt, "en-US"));
  const latest = samples.at(-1);
  if (!latest) return [];

  let episodeEnd = latest.usedPercentage >= warningPercent ? samples.length - 1 : samples.length - 2;
  while (episodeEnd >= 0) {
    const candidate = samples[episodeEnd];
    if (!candidate || candidate.usedPercentage >= warningPercent) break;
    episodeEnd -= 1;
  }
  if (episodeEnd < 0) return [latest];
  let episodeStart = episodeEnd;
  while (episodeStart > 0) {
    const prev = samples[episodeStart - 1];
    if (!prev || prev.usedPercentage < warningPercent) break;
    episodeStart -= 1;
  }
  const startSample = samples[episodeStart];
  if (!startSample) return [latest];
  let peak = startSample;
  for (let index = episodeStart + 1; index <= episodeEnd; index += 1) {
    const candidate = samples[index];
    if (candidate && candidate.usedPercentage > peak.usedPercentage) peak = candidate;
  }
  return [...new Set([startSample, peak, latest])]
    .sort((a, b) => a.observedAt.localeCompare(b.observedAt, "en-US"))
    .map((item, sourceOrder) => ({ ...item, sourceOrder }));
}

export function healthScopeId(scope: HealthScope): string {
  switch (scope.type) {
    case "instance": return scope.instanceId;
    case "rig": return scope.rigId;
    case "seat": return scope.seatId;
    case "mission": return scope.missionId;
    case "slice": return scope.sliceId;
  }
}

function evaluateObservation(observation: HealthDetectorObservation, policy: HealthPolicy): HealthRecord[] {
  switch (observation.kind) {
    case "coordination-lineage": return evaluateCoordination(observation, policy);
    case "wake-lineage": return evaluateWake(observation, policy);
    case "directive": return evaluateDirective(observation);
    case "scope-admission": return evaluateAdmission(observation);
    case "context-pressure": return evaluateContext(observation);
    case "telemetry-finding": return evaluateTelemetryFinding(observation);
    case "seat-lost": return evaluateSeatLost(observation);
    case "seat-model-error-loop": return evaluateSeatModelErrorLoop(observation);
    case "seat-code-mode-drift": return evaluateSeatCodeModeDrift(observation);
  }
}

/** The prompt for a lost seat. Nothing restarts it, so the finding says so, names the seat and what waits for it, and gives the two commands. */
function evaluateSeatLost(observation: Extract<HealthDetectorObservation, { kind: "seat-lost" }>): HealthRecord[] {
  const seat = `${observation.logicalId}@${observation.rigName}`;
  const open = observation.waiting?.open ?? 0;
  const waiting = open > 0 ? `${String(open)} message(s) waiting` : null;
  return [record(observation, {
    detector: "seat.lost",
    category: "process",
    severity: open > 0 ? "critical" : "warning",
    summary: `Seat ${seat} lost its terminal: its agent ended and nothing restarts it${waiting ? `; ${waiting}` : ""}.`,
    threshold: "a session recorded running whose terminal the identity reconciler found missing, with no supported stop (rig down, rig seat stop) behind it",
    explanation: `${seat} (session ${observation.sessionName}) is recorded running, but its terminal is gone: its agent ended (a crash, an exit or a kill) and a seat's agent is its terminal's own program, so the terminal ended with it. `
      + `OpenRig does not restart it on its own. `
      + (waiting ? `${waiting}, the head ${observation.waiting?.headId ?? "unknown"}: they are held, not lost, and go once the seat is back. ` : "No message is waiting for it. ")
      + `A seat stopped on purpose is not reported.`,
    // Each command is on its own line with nothing after it, so a copy carries no sentence punctuation, and every id goes through the shared quote rule.
    suggestedInspection: `Bring it back on its own conversation (run this):\n  rig launch ${shellWord(observation.rigId)} ${shellWord(observation.logicalId)}\n`
      + `That resumes from the rig's latest snapshot (taken periodically and at rig down): if it answers that there is no usable snapshot, a rig that only just started has none yet.\n`
      + `Or start only this seat fresh, on a new conversation (run this):\n  ${freshSeatLaunchCommand(observation.logicalId, observation.rigName)}`,
  })];
}

/** The prompt for a seat looping on model errors. The seat reads busy while its runtime retries, so the finding says what is failing, since
 *  when, and what not to do first. */
function evaluateSeatModelErrorLoop(observation: Extract<HealthDetectorObservation, { kind: "seat-model-error-loop" }>): HealthRecord[] {
  const seat = `${observation.logicalId}@${observation.rigName}`;
  const gaveUp = observation.gaveUpAt ? ` The runtime gave up at ${observation.gaveUpAt}: the turn ended on the error and the seat is idle with its task undone.` : "";
  const threshold = `${String(MODEL_ERROR_LOOP_THRESHOLD)} failed model requests within ${String(MODEL_ERROR_LOOP_WINDOW_MS / 60_000)} minutes, whatever succeeded in between, ${String(MODEL_ERROR_FAILED_TURNS_THRESHOLD)} turns in a row that end on a model error, however far apart, or one turn that ends on a non-retryable provider 4xx; kept when the runtime gives up; cleared when a turn completes with no model error`;
  if (observation.providerRejected) {
    // A refusal of the request, not a cut: the next prompt sends the same history, so the relaunch is the remedy, not the last resort.
    const why = providerRejectedText(shellWord(observation.sessionName));
    return [record(observation, {
      detector: "seat.model-error-loop",
      category: "process",
      severity: "warning",
      summary: `Seat ${seat} (${observation.runtime}) is looping on model errors: ${String(observation.failedRequests)} failed model requests since ${observation.episodeStartedAt}; last error: ${observation.lastError}. Why: ${why}.`,
      threshold,
      explanation: `${seat} (session ${observation.sessionName}) has had ${String(observation.failedRequests)} failed model requests since ${observation.episodeStartedAt} (latest ${observation.lastObservedAt}), ${MODEL_ERROR_LOOP_RULE_TEXT}. `
        + `The latest error was: ${observation.lastError}.${gaveUp} Why: ${why}. The relaunch loses the seat's context; re-send its task after it.`,
      suggestedInspection: `Look at the seat's pane and its latest errors (run this):\n  rig capture ${shellWord(observation.sessionName)}\n`
        + `Then relaunch it fresh with the command above (a person decides; nothing here does it).`,
    })];
  }
  return [record(observation, {
    detector: "seat.model-error-loop",
    category: "process",
    severity: "warning",
    summary: `Seat ${seat} (${observation.runtime}) is looping on model errors: ${String(observation.failedRequests)} failed model requests since ${observation.episodeStartedAt}; last error: ${observation.lastError}.${observation.gaveUpAt ? ` The runtime gave up at ${observation.gaveUpAt}.` : ""}`,
    threshold,
    explanation: `${seat} (session ${observation.sessionName}) has had ${String(observation.failedRequests)} failed model requests since ${observation.episodeStartedAt} (latest ${observation.lastObservedAt}), ${MODEL_ERROR_LOOP_RULE_TEXT}. `
      + `The latest error was: ${observation.lastError}. It still reads busy while its runtime retries, and steps may succeed between the failures. The cut is between the runtime and the model provider, not in OpenRig.${gaveUp} `
      + `A fresh relaunch loses the seat's context and starts the same request again, so it is not the first remedy.`,
    suggestedInspection: `Look at the seat's pane and its latest errors (run this):\n  rig capture ${shellWord(observation.sessionName)}\n`
      + `If it keeps failing, end the turn and re-send a smaller step instead of relaunching (a person decides; nothing here stops it).`,
  })];
}

/** workspaces-vf4pb.1: loud alarm when a running seat's live Code Mode launch disagrees with its effective declaration. */
function evaluateSeatCodeModeDrift(observation: Extract<HealthDetectorObservation, { kind: "seat-code-mode-drift" }>): HealthRecord[] {
  const seat = observation.sessionName;
  const declaredLabel = observation.declared ? "ON" : "OFF";
  const launchedLabel = observation.launched ? "ON" : "OFF";
  const toggleTarget = observation.launched ? "on" : "off";
  return [record(observation, {
    detector: "seat.code-mode-drift",
    category: "governance",
    severity: "warning",
    summary: `Seat ${seat} (${observation.runtime}) has Code Mode drift: declared ${declaredLabel} (${observation.declarationSource}), but live session ${observation.sessionName} launched ${launchedLabel}.`,
    threshold: "a running seat on a Code Mode runtime whose live session (sessions.code_mode) disagrees with its effective declared Code Mode (nodes.code_mode / default-on policy)",
    explanation: `${seat} (logical ${observation.logicalId}, runtime ${observation.runtime}) expects Code Mode ${declaredLabel} (${observation.declarationSource} policy), `
      + `but its running session was launched with Code Mode ${launchedLabel}. Because Code Mode is bound to the conversation at launch time, `
      + `this seat will remain drifted until a fresh relaunch (or until its declaration is explicitly aligned). OpenRig does not restart seats automatically.`,
    suggestedInspection: `Relaunch this seat fresh to apply the declared Code Mode (${declaredLabel}):\n  ${freshSeatLaunchCommand(observation.logicalId, observation.rigName)}\n`
      + `Or explicitly align the seat's declaration with its current session:\n  rig seat set-code-mode ${shellWord(seat)} ${toggleTarget} --reason "align code_mode declaration"`,
  })];
}

/** Evaluates a generic telemetry-finding observation (`info` severity keeps telemetry findings out of Attention). */
function evaluateTelemetryFinding(
  observation: Extract<HealthDetectorObservation, { kind: "telemetry-finding" }>,
): HealthRecord[] {
  const span = observation.source.evidence.find((item): item is Extract<HealthEvidenceReference, { type: "telemetry-span" }> => item.type === "telemetry-span");
  if (span?.fingerprint !== observation.fingerprint || span.detectorId !== observation.detectorId) {
    throw new Error(`telemetry finding ${observation.detectorId} lacks matching telemetry-span evidence`);
  }
  return [record(observation, {
    detector: observation.detectorId,
    category: "process",
    severity: "info",
    summary: observation.summary,
    threshold: observation.threshold,
    explanation: observation.explanation,
    suggestedInspection: observation.suggestedInspection,
  })];
}

function evaluateCoordination(
  observation: Extract<HealthDetectorObservation, { kind: "coordination-lineage" }>,
  policy: HealthPolicy,
): HealthRecord[] {
  if (observation.ceremony) return [evaluatePassiveCeremony(observation, observation.ceremony, policy)];
  const records: HealthRecord[] = [];
  const ratio = observation.productStateChanges === null ? null
    : observation.coordinationTransitions / Math.max(observation.productStateChanges, 1);
  if (observation.conditionCleared || (!observation.boundedAuthority
    && observation.coordinationTransitions >= policy.thresholds.ceremonyTransitions
    && (ratio === null || ratio >= policy.thresholds.ceremonyRatio))) {
    records.push(record(ratio === null ? { ...observation, conditionCleared: false } : observation, {
      detector: "process.ceremony-amplification",
      category: "process",
      severity: "warning",
      ...(ratio === null ? { status: "indeterminate" as const } : {}),
      summary: ratio === null
        ? `Ceremony proportionality is indeterminate for ${observation.lineageId}.`
        : `Coordination activity is disproportionate for ${observation.lineageId}.`,
      threshold: `coordinationTransitions >= ${String(policy.thresholds.ceremonyTransitions)} AND coordinationTransitions / max(productStateChanges, 1) >= ${String(policy.thresholds.ceremonyRatio)} AND boundedAuthority = false`,
      explanation: ratio === null || observation.productStateChanges === null
        ? `${String(observation.coordinationTransitions)} coordination transitions in one lineage; product-outcome census unavailable, so no ratio is computed.`
        : `${String(observation.coordinationTransitions)} coordination transitions for ${String(observation.productStateChanges)} product-state change${observation.productStateChanges === 1 ? "" : "s"} in one lineage (${ratio.toFixed(1)}:1).`,
      suggestedInspection: `Inspect queue transitions and product checkpoints for ${observation.lineageId}.`,
    }));
  }
  if (observation.reviewReturns >= policy.thresholds.reviewReturns
    && observation.candidateChanges === 0
    && observation.newRiskClasses === 0) {
    records.push(record(observation, {
      detector: "process.review-carousel",
      category: "process",
      severity: "warning",
      summary: `Review repeatedly returned the unchanged ${observation.lineageId} lineage.`,
      threshold: `reviewReturns >= ${String(policy.thresholds.reviewReturns)} AND candidateChanges = 0 AND newRiskClasses = 0`,
      explanation: `${String(observation.reviewReturns)} review returns occurred with no candidate change and no newly recorded risk class.`,
      suggestedInspection: `Inspect the review return sequence for ${observation.lineageId}.`,
    }));
  }
  return records;
}

function evaluatePassiveCeremony(
  o: Extract<HealthDetectorObservation, { kind: "coordination-lineage" }>,
  ceremony: NonNullable<Extract<HealthDetectorObservation, { kind: "coordination-lineage" }>["ceremony"]>,
  policy: HealthPolicy,
): HealthRecord {
  const c = structuredClone(ceremony);
  const result = c.assessment?.result;
  const current = o.source.freshness.state === "fresh";
  const complete = c.missingFacts.length === 0 && !result?.missingFacts.length;
  const established = current && complete && result?.conclusion === "established" && result.boundedAuthority !== null ? result : null;
  const ratio = established !== null ? o.coordinationTransitions / Math.max(established.outcomes.length, 1) : null;
  const cleared = current && complete && (result?.conclusion === "false-positive" || (established !== null && ratio !== null && (established.boundedAuthority === true || ratio < policy.thresholds.ceremonyRatio)));
  c.stage = cleared ? "cleared" : established !== null ? "confirmed" : !current || c.assessment || c.missingFacts.length ? "indeterminate" : "needs-diagnosis";
  const count = `${String(o.coordinationTransitions)} coordination transitions in the declared ${o.lineageId} handoff family`;
  const explanation = ratio === null || established === null ? `${count}; no ratio is computed. Product progress and the selected SDLC boundary require agent judgment.`
    : `${count} for ${String(established.outcomes.length)} attributed meaningful product outcomes (${ratio.toFixed(1)}:1). Bounded authority: ${String(established.boundedAuthority)}.`;
  return record({ ...o, ceremony: c, conditionCleared: cleared }, {
    detector: "process.ceremony-amplification", category: "process", severity: c.stage === "confirmed" ? "warning" : "info",
    status: c.stage === "confirmed" ? "active" : cleared ? "cleared" : "indeterminate", confidence: "medium",
    summary: `${c.stage === "needs-diagnosis" ? "Needs diagnosis: suspected ceremony amplification" : c.stage === "confirmed" ? "Confirmed ceremony signal from attributed progress" : cleared ? "Ceremony suspicion cleared by agent assessment" : "Ceremony assessment is indeterminate"} for ${o.lineageId}.`,
    threshold: `Candidate: coordinationTransitions >= ${String(policy.thresholds.ceremonyTransitions)}; confirmation requires attributed outcomes, ratio >= ${String(policy.thresholds.ceremonyRatio)}, and boundedAuthority = false. Counts alone never confirm.`,
    explanation: `${explanation}${c.assessment && result ? ` Assessed by ${c.assessment.actor} at ${c.assessment.at}, transition ${String(c.assessment.transitionId)}. Boundary: ${result.boundary}.` : ""} Missing facts: ${[...c.missingFacts, ...result?.missingFacts ?? [], ...(!current ? [`source freshness is ${o.source.freshness.state}`] : [])].join("; ") || (result ? "none declared by assessor" : "semantic outcome/boundary assessment pending")}.`,
    suggestedInspection: `Read the normal scope/proof/workflow evidence and current authority; extend beyond this packet. Record a progress assessment with the existing diagnosis disposition for ${o.lineageId}.`,
  });
}

function evaluateWake(
  observation: Extract<HealthDetectorObservation, { kind: "wake-lineage" }>,
  policy: HealthPolicy,
): HealthRecord[] {
  const redundant = Math.max(0, observation.wakeCount - observation.rescueWakeCount);
  if (!observation.existingNextAction || redundant < policy.thresholds.redundantWakes) return [];
  return [record(observation, {
    detector: "process.redundant-wake-storm",
    category: "process",
    severity: "warning",
    summary: `Repeated wakes duplicated an existing next action for ${observation.lineageId}.`,
    threshold: `wakeCount - rescueWakeCount >= ${String(policy.thresholds.redundantWakes)} AND existingNextAction = true`,
    explanation: `${String(observation.wakeCount)} wakes minus ${String(observation.rescueWakeCount)} liveness rescues left ${String(redundant)} redundant wakes while a next action was already recorded.`,
    suggestedInspection: `Inspect watchdog and queue wake receipts for ${observation.lineageId}.`,
  })];
}

function evaluateDirective(
  observation: Extract<HealthDetectorObservation, { kind: "directive" }>,
): HealthRecord[] {
  if (!observation.conflictSourceAddress) return [];
  const conflicts: string[] = [];
  if (observation.declaredPhase !== null && observation.currentPhase !== null
    && observation.declaredPhase !== observation.currentPhase) {
    conflicts.push(`phase ${observation.declaredPhase} != ${observation.currentPhase}`);
  }
  if (observation.declaredRigor !== null && observation.currentRigor !== null
    && observation.declaredRigor !== observation.currentRigor) {
    conflicts.push(`rigor ${observation.declaredRigor} != ${observation.currentRigor}`);
  }
  if (conflicts.length === 0) return [];
  return [record(observation, {
    detector: "governance.stale-directive",
    category: "governance",
    severity: "warning",
    summary: `Directive ${observation.directiveId} conflicts with current structured state.`,
    threshold: "a declared phase or rigor differs from newer structured state and both sources are addressable",
    explanation: `${conflicts.join("; ")}; current state is addressed by ${observation.conflictSourceAddress}. Age alone was not used.`,
    suggestedInspection: `Compare directive ${observation.directiveId} with ${observation.conflictSourceAddress}.`,
  })];
}

function evaluateAdmission(
  observation: Extract<HealthDetectorObservation, { kind: "scope-admission" }>,
): HealthRecord[] {
  if (!observation.missionActive
    || !observation.buildable
    || !observation.requiredAuthority
    || !observation.authoritySourceAddress
    || observation.admissionState === "unavailable") return [];
  const authorityMismatch = observation.admissionState === "present"
    && observation.admissionAuthority !== observation.requiredAuthority;
  if (observation.admissionState === "present" && !authorityMismatch) return [];
  return [record(observation, {
    detector: "governance.scope-admission-drift",
    category: "governance",
    severity: "warning",
    summary: `Buildable slice ${observation.sliceId} lacks its mission's required admission.`,
    threshold: "missionActive = true AND buildable = true AND a governing authority rule is available AND admission is missing or contradictory",
    explanation: `The mission requires ${observation.requiredAuthority}; admission is ${observation.admissionState}${observation.admissionAuthority ? ` from ${observation.admissionAuthority}` : ""}.`,
    suggestedInspection: `Inspect ${observation.authoritySourceAddress} and the admission record for ${observation.sliceId}.`,
  })];
}

function evaluateContext(
  observation: Extract<HealthDetectorObservation, { kind: "context-pressure" }>,
): HealthRecord[] {
  const samples = observation.source.evidence
    .filter((item): item is Extract<HealthEvidenceReference, { type: "context-usage" }> => item.type === "context-usage")
    .filter((item): item is typeof item & { usedPercentage: number; observedAt: string } =>
      item.available && item.usedPercentage != null && item.observedAt != null)
    .sort((a, b) => a.sourceOrder - b.sourceOrder || a.observedAt.localeCompare(b.observedAt, "en-US"));
  const latest = samples.at(-1);
  if (!latest) return [];
  const warningPercent = observation.warningPercent ?? CONTEXT_PRESSURE_PERCENT;
  const criticalPercent = observation.criticalPercent ?? CONTEXT_CRITICAL_PERCENT;
  const active = latest.usedPercentage >= warningPercent;
  let pressureIndex = active ? samples.length - 1 : samples.length - 2;
  while (pressureIndex >= 0) {
    const candidate = samples[pressureIndex];
    if (!candidate || candidate.usedPercentage >= warningPercent) break;
    pressureIndex -= 1;
  }
  if (pressureIndex < 0) return [];
  while (pressureIndex > 0) {
    const prev = samples[pressureIndex - 1];
    if (!prev || prev.usedPercentage < warningPercent) break;
    pressureIndex -= 1;
  }
  const firstPressure = samples[pressureIndex];
  if (!firstPressure) return [];
  const status: HealthStatus = active ? "active" : "cleared";
  const severity: HealthSeverity = Math.max(...samples.slice(pressureIndex).map((sample) => sample.usedPercentage)) >= criticalPercent
    ? "critical"
    : "warning";
  return [record({
    ...observation,
    episodeStartedAt: firstPressure.observedAt,
    lastObservedAt: latest.observedAt,
  }, {
    detector: "context.pressure",
    category: "context",
    severity,
    status,
    summary: active
      ? `Seat context utilization reached ${String(latest.usedPercentage)}%.`
      : `Seat context pressure cleared naturally at ${String(latest.usedPercentage)}%.`,
    threshold: `fresh context utilization >= ${String(warningPercent)}% (critical at >= ${String(criticalPercent)}%)`,
    explanation: `The latest ${observation.sourceName ?? "unknown"} sample reports ${String(latest.usedPercentage)}% utilization; source freshness is ${observation.source.freshness.state}; continuity is ${observation.continuity ?? "unavailable"}.`,
    suggestedInspection: "Inspect the seat's context source, recency, and continuity state.",
  })];
}

function record(
  observation: ObservationBase,
  fields: {
    detector: string;
    category: "process" | "governance" | "context";
    severity: HealthSeverity;
    status?: HealthStatus;
    confidence?: HealthConfidence;
    summary: string;
    threshold: string;
    explanation: string;
    suggestedInspection: string;
  },
): HealthRecord {
  return projectHealthRecord({
    episodeKey: observation.episodeKey,
    ceremony: observation.ceremony,
    detector: fields.detector,
    category: fields.category,
    scope: observation.scope,
    severity: fields.severity,
    confidence: fields.confidence ?? observation.confidence ?? "high",
    status: observation.conditionCleared ? "cleared" : fields.status ?? "active",
    startedAt: observation.episodeStartedAt,
    lastObservedAt: observation.lastObservedAt,
    summary: fields.summary,
    threshold: fields.threshold,
    explanation: [fields.explanation, observation.sourceDescription].filter(Boolean).join(" "),
    suggestedInspection: fields.suggestedInspection,
    source: observation.source,
  });
}

function compareRecordRecency(a: HealthRecord, b: HealthRecord): number {
  const time = Date.parse(a.lastObservedAt ?? "") - Date.parse(b.lastObservedAt ?? "");
  if (Number.isFinite(time) && time !== 0) return time;
  return canonicalHealthJson([a]).localeCompare(canonicalHealthJson([b]), "en-US");
}

function newestEvaluatedAt(records: readonly HealthRecord[]): string | null {
  return records.map((record) => record.freshness.evaluatedAt).sort().at(-1) ?? null;
}
