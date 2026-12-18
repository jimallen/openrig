import { ClassifierLeaseError, classifierLeaseView, type ClassifierLeaseManager, type ClassifierLeaseView } from "./classifier-lease-manager.js";
import {
  ClassificationAttemptError, MAX_ELIGIBLE_PAGE, classificationAttemptView, type ClassificationAttemptLedger, type ClassificationAttemptView,
} from "./classification-attempts.js";
import { ProjectClassifierError, type ProjectClassifier, type ProjectClassifyInput } from "./project-classifier.js";
import type { EventBus } from "./event-bus.js";
import type { StreamStore, StreamItem } from "./stream-store.js";
import type { RegisterWatchdogJobInput } from "./watchdog-jobs-repository.js";
import type { Clock } from "./time-values.js";
import type { MonotonicClock } from "./monotonic-clock.js";

export const LABEL_FIELDS = ["classificationType", "classificationUrgency", "classificationMaturity", "classificationConfidence",
  "classificationDestination", "area", "scopeRef"] as const;
type LabelField = typeof LABEL_FIELDS[number];
export type WorkerLabels = Partial<Record<LabelField, string | null>> & {
  needsHuman?: boolean | null;
  duplicateOfStreamItemId?: string | null;
  /** Positive evidence selected from the supplied duplicate candidates; never a retrieval-miss negative. */
  duplicateEvidenceRef?: string | null;
};
export interface ClassificationCandidates {
  /** Binds taxonomy values, roster and verified scope IDs together. No implicit live lookup. */
  version: string;
  values: Record<LabelField, readonly string[]>;
  duplicateCandidates: readonly { streamItemId: string; evidenceRef: string }[];
  /** Evidence refs (qitem/PR/KI/etc.) are not selectable scope IDs. */
  relatedRefs: readonly string[];
}
export interface ClassificationRequest {
  readonly item: Readonly<StreamItem>;
  readonly attempt: Readonly<ClassificationAttemptView>;
  readonly candidates: Readonly<ClassificationCandidates>;
}
export type ClassificationDecision = { kind: "abstain"; reason: string } | { kind: "classify"; labels: WorkerLabels };
type AsyncPort<T> = { [K in keyof T]: T[K] extends (...args: infer A) => infer R ? (...args: A) => R | Promise<R> : never };
/** workspaces-pocg.15: the worker's lease port speaks the served form (the CLI reaches it over HTTP), never the stored times. */
export interface WorkerLeases {
  evaluateDeadness(): ClassifierLeaseView | null;
  acquire(...args: Parameters<ClassifierLeaseManager["acquire"]>): ClassifierLeaseView;
  requireActiveHolder(...args: Parameters<ClassifierLeaseManager["requireActiveHolder"]>): ClassifierLeaseView;
  heartbeat(...args: Parameters<ClassifierLeaseManager["heartbeat"]>): ClassifierLeaseView;
}
/** workspaces-pocg.15: the worker's attempt port speaks the served form, as WorkerLeases does. */
export interface WorkerAttempts {
  eligible: ClassificationAttemptLedger["eligible"];
  begin(...args: Parameters<ClassificationAttemptLedger["begin"]>): ClassificationAttemptView;
  abstain(...args: Parameters<ClassificationAttemptLedger["abstain"]>): ClassificationAttemptView;
  fail(...args: Parameters<ClassificationAttemptLedger["fail"]>): ClassificationAttemptView;
}
/** The in-process wiring of the worker's ports: each answer in its served form, as the HTTP wiring receives it. */
export function workerLeasesOf(manager: ClassifierLeaseManager): WorkerLeases {
  const view = (lease: Parameters<typeof classifierLeaseView>[0] | null) => (lease ? classifierLeaseView(lease) : null);
  return {
    evaluateDeadness: () => view(manager.evaluateDeadness()),
    acquire: (...args) => classifierLeaseView(manager.acquire(...args)),
    requireActiveHolder: (...args) => classifierLeaseView(manager.requireActiveHolder(...args)),
    heartbeat: (...args) => classifierLeaseView(manager.heartbeat(...args)),
  };
}
export function workerAttemptsOf(ledger: ClassificationAttemptLedger): WorkerAttempts {
  return {
    eligible: (...args) => ledger.eligible(...args),
    begin: (...args) => classificationAttemptView(ledger.begin(...args)),
    abstain: (...args) => classificationAttemptView(ledger.abstain(...args)),
    fail: (...args) => classificationAttemptView(ledger.fail(...args)),
  };
}
export interface WorkerOptions {
  session: string;
  classifierVersion: string;
  taxonomyVersion: string;
  /** Owner-authorized epoch, changed deliberately when new evidence permits another pass. */
  evidenceEpoch: string;
  candidates: ClassificationCandidates;
  classify: (request: ClassificationRequest, signal: AbortSignal) => Promise<ClassificationDecision>;
  leases: AsyncPort<WorkerLeases>;
  attempts: AsyncPort<WorkerAttempts>;
  classifier: AsyncPort<Pick<ProjectClassifier, "classify">>;
  stream: AsyncPort<Pick<StreamStore, "getById">>;
  clock: Clock;
  monotonicClock: MonotonicClock;
  pageSize?: number;
  requestTimeoutMs?: number;
  leaseBackoffMs?: number;
  signal?: AbortSignal;
  /** Occupant-owned experiment switch; never a daemon taxonomy/policy decision. */
  shouldStop?: () => boolean;
}
export interface WakeResult {
  state: "processed" | "busy" | "classifier_pending" | "lease_backoff" | "lease_lost" | "unavailable" | "stopped";
  nextWakeAt: string;
  reason?: string;
  moreEligible: boolean;
  outcomes: { streamItemId: string; status: string; reason?: string | undefined }[];
}

/**
 * Offline/agent-owned worker core. It is NOT instantiated by daemon startup.
 * A selected occupant calls wake() from the existing watchdog/wake cadence.
 * There is no polling loop, scheduler registration, provider or per-item queue here.
 * Notification loss/overflow is harmless: each wake reads one bounded eligible page
 * from its beginning. The durable ledger, not a high-water cursor, excludes done work.
 */
export class StreamClassificationWorker {
  private readonly options: WorkerOptions;
  private readonly clock: Clock;
  private readonly monotonicClock: MonotonicClock;
  private readonly pageSize: number;
  private readonly timeoutMs: number;
  private readonly backoffMs: number;
  private lease: ClassifierLeaseView | null = null;
  private heartbeatAt = 0;
  private acquireAfter = 0;
  private busy = false;
  // One coalesced hint, no buffer of item IDs or automatic per-item work.
  private hinted = false;
  // A deadline bounds wake(), not the injected operation. Never pile up calls when
  // a classifier ignores AbortSignal. A late settlement is discarded and clears this slot.
  private pending = false;

  constructor(options: WorkerOptions) {
    for (const key of ["session", "classifierVersion", "taxonomyVersion", "evidenceEpoch"] as const) nonblank(options[key], key);
    nonblank(options.candidates.version, "candidateSetVersion");
    for (const field of LABEL_FIELDS) {
      if (!Array.isArray(options.candidates.values[field])) throw Error(`missing candidate list: ${field}`);
      for (const value of options.candidates.values[field]) nonblank(value, field);
    }
    const duplicateCandidates: readonly { streamItemId: string; evidenceRef: string }[] = options.candidates.duplicateCandidates;
    if (!Array.isArray(options.candidates.duplicateCandidates) || !Array.isArray(options.candidates.relatedRefs)) throw Error("candidate evidence lists must be arrays");
    for (const c of duplicateCandidates) {
      nonblank(c.streamItemId, "duplicate candidate"); nonblank(c.evidenceRef, "duplicate evidence");
    }
    for (const ref of options.candidates.relatedRefs) nonblank(ref, "relatedRef");
    this.options = { ...options, candidates: freeze(structuredClone(options.candidates)) };
    this.clock = options.clock;
    this.monotonicClock = options.monotonicClock;
    this.pageSize = bounded(options.pageSize ?? 20, 1, MAX_ELIGIBLE_PAGE, "pageSize");
    this.timeoutMs = bounded(options.requestTimeoutMs ?? 30_000, 1, 60_000, "requestTimeoutMs");
    this.backoffMs = bounded(options.leaseBackoffMs ?? 60_000, 1_000, 300_000, "leaseBackoffMs");
  }

  private wallWakeAfter(delayMs: number): string {
    return new Date(Date.parse(this.clock.now()) + delayMs).toISOString();
  }

  /** Optional live/reconnect hint. Calling it a million times stores one boolean. */
  notify(): void { this.hinted = true; }

  /** Subscribe before the first catch-up; events only coalesce a hint, never start work. */
  subscribe(bus: Pick<EventBus, "subscribe">): () => void {
    const unsubscribe = bus.subscribe(event => { if (event.type === "stream.emitted") this.notify(); });
    this.notify(); // reconnect needs durable catch-up even if no new event arrives.
    return unsubscribe;
  }

  /** A descriptor for the EXISTING policy; returning it does not register anything. */
  wakeRegistration(registeredBySession: string, targetGenerationUuid?: string): RegisterWatchdogJobInput {
    nonblank(registeredBySession, "registeredBySession");
    if (!this.lease) throw Error("acquire a lease before selecting the wake cadence");
    const intervalSeconds = Math.floor(this.leasePeriod() / 1000);
    if (intervalSeconds < 1) throw Error("lease TTL is too short for the existing seconds-based scheduler");
    return {
      policy: "periodic-reminder", targetSession: this.options.session, registeredBySession, targetGenerationUuid,
      intervalSeconds,
      specYaml: JSON.stringify({ target: { session: this.options.session }, message: "Run one bounded stream-classification wake; preserve lease and execution fences." }),
    };
  }

  async wake(): Promise<WakeResult> {
    const result: WakeResult = { state: "processed", nextWakeAt: this.clock.now(), moreEligible: false, outcomes: [] };
    if (this.busy) return { ...result, state: "busy" };
    if (this.pending) return { ...result, state: "classifier_pending", nextWakeAt: this.wallWakeAfter(this.backoffMs) };
    const remainingBackoffMs = this.acquireAfter - this.monotonicClock.nowMs();
    if (remainingBackoffMs > 0) return { ...result, state: "lease_backoff", nextWakeAt: this.wallWakeAfter(remainingBackoffMs) };
    this.busy = true;
    this.hinted = false;
    const o = this.options;
    try {
      if (this.stopped()) return { ...result, state: "stopped" };
      if (!this.lease) {
        await o.leases.evaluateDeadness();
        this.lease = await o.leases.acquire(o.session);
        this.heartbeatAt = Date.parse(this.lease.lastHeartbeat) + this.leasePeriod();
      }
      await this.maintainLease();
      const page = await o.attempts.eligible({ classifierVersion: o.classifierVersion, taxonomyVersion: o.taxonomyVersion,
        evidenceEpoch: o.evidenceEpoch, limit: this.pageSize });
      result.moreEligible = page.nextAfterSortKey !== null;
      for (const item of page.items) {
        if (this.stopped()) { result.state = "stopped"; result.moreEligible = true; break; }
        await this.maintainLease();
        let attempt: ClassificationAttemptView;
        try {
          attempt = await o.attempts.begin({ streamItemId: item.streamItemId, classifierVersion: o.classifierVersion,
            taxonomyVersion: o.taxonomyVersion, evidenceEpoch: o.evidenceEpoch, leaseId: this.lease.leaseId, classifierSession: o.session });
        } catch (error) {
          if (!(error instanceof ClassificationAttemptError)) throw error;
          result.outcomes.push({ streamItemId: item.streamItemId, status: error.code });
          continue;
        }
        // Never let the injected classifier rewrite the finishing execution identity.
        const finish = Object.freeze({ attemptId: attempt.attemptId, executionId: attempt.executionId,
          leaseId: attempt.leaseId, classifierSession: o.session });
        try {
          const source = await o.stream.getById(item.streamItemId);
          if (!source) throw Error("stream item unavailable");
          const decision = await this.decide(freeze({ item: structuredClone(source), attempt: { ...attempt }, candidates: o.candidates }));
          await this.maintainLease(); // refuses expiry/replacement before heartbeat; transaction checks again.
          if (this.stopped()) {
            await o.attempts.abstain({ ...finish, reason: "experiment stopped; result not applied" });
            result.outcomes.push({ streamItemId: item.streamItemId, status: "abstained", reason: "stopped" });
            result.state = "stopped"; result.moreEligible = true; break;
          }
          switch (decision.kind) {
            case "abstain":
              nonblank(decision.reason, "abstention reason");
              await o.attempts.abstain({ ...finish, reason: decision.reason });
              result.outcomes.push({ streamItemId: item.streamItemId, status: "abstained" });
              break;
            case "classify": {
              const labels = this.labels(decision.labels);
              await o.classifier.classify({ ...labels, ...finish, streamItemId: item.streamItemId,
                classifierVersion: o.classifierVersion, taxonomyVersion: o.taxonomyVersion, candidateSetVersion: o.candidates.version,
                identityProvenance: "claimed:v1" }); // direct offline caller; no transport claim invented.
              result.outcomes.push({ streamItemId: item.streamItemId, status: "written" });
              break;
            }
            default:
              throw Error("unknown classifier decision");
          }
        } catch (error) {
          if (error instanceof ClassifierLeaseError) throw error;
          const code = error instanceof ProjectClassifierError || error instanceof ClassificationAttemptError ? error.code : null;
          if (code === "idempotency_violation" || code === "already_classified" || code === "attempt_superseded" || code === "attempt_mismatch") {
            result.outcomes.push({ streamItemId: item.streamItemId, status: code });
          } else {
            try {
              const failed = await o.attempts.fail({ ...finish, reason: error instanceof Error ? error.message : "classifier failed" });
              result.outcomes.push({ streamItemId: item.streamItemId, status: failed.status, reason: failed.reason ?? undefined });
            } catch (finishError) {
              if (finishError instanceof ClassifierLeaseError) throw finishError;
              if (!(finishError instanceof ClassificationAttemptError)) throw finishError;
              result.outcomes.push({ streamItemId: item.streamItemId, status: finishError.code });
            }
          }
        }
        if (this.isPending()) { result.moreEligible = true; break; } // cancellation unconfirmed; no second operation.
      }
      result.moreEligible ||= this.hinted;
      result.nextWakeAt = new Date(this.heartbeatAt).toISOString();
      return result;
    } catch (error) {
      if (!(error instanceof ClassifierLeaseError)) {
        this.acquireAfter = this.monotonicClock.nowMs() + this.backoffMs;
        return { ...result, state: "unavailable", reason: error instanceof Error ? error.message : "worker source unavailable", nextWakeAt: this.wallWakeAfter(this.backoffMs) };
      }
      this.lease = null;
      this.acquireAfter = this.monotonicClock.nowMs() + this.backoffMs;
      return { ...result, state: "lease_lost", reason: error.code, nextWakeAt: this.wallWakeAfter(this.backoffMs) };
    } finally { this.busy = false; }
  }

  private leasePeriod(): number {
    const lease = this.lease;
    if (!lease) throw new Error("active lease required to compute lease period");
    return Math.max(1, Math.floor((Date.parse(lease.expiresAt) - Date.parse(lease.lastHeartbeat)) / 3));
  }
  private async maintainLease(): Promise<void> {
    const lease = this.lease;
    if (!lease) throw new Error("active lease required to maintain lease");
    const o = this.options;
    await o.leases.requireActiveHolder(o.session, lease.leaseId);
    if (Date.parse(this.clock.now()) >= this.heartbeatAt) {
      this.lease = await o.leases.heartbeat(lease.leaseId, o.session);
      this.heartbeatAt = Date.parse(this.lease.lastHeartbeat) + this.leasePeriod();
    }
  }
  private async decide(request: ClassificationRequest): Promise<ClassificationDecision> {
    const controller = new AbortController();
    const abort = () => { controller.abort(); };
    this.options.signal?.addEventListener("abort", abort, { once: true });
    if (this.options.signal?.aborted) abort();
    this.pending = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Only this caller consumes the promise; the settled handler never writes a result.
    const operation = Promise.resolve().then(() => this.options.classify(request, controller.signal))
      .finally(() => { this.pending = false; });
    try {
      return await Promise.race([operation, new Promise<never>((_, reject) => {
        timer = setTimeout(() => { reject(Error("classifier deadline exceeded")); controller.abort(); }, Math.max(1, Math.min(this.timeoutMs, this.heartbeatAt - Date.parse(this.clock.now()))));
      })]);
    } finally { if (timer) clearTimeout(timer); this.options.signal?.removeEventListener("abort", abort); }
  }
  private isPending(): boolean { return this.pending; }
  private stopped(): boolean { return !!this.options.signal?.aborted || !!this.options.shouldStop?.(); }
  private labels(rawLabels: unknown): Partial<ProjectClassifyInput> {
    if (!rawLabels || typeof rawLabels !== "object") throw Error("classification labels must be an object");
    const labels = rawLabels as WorkerLabels;
    const out: Partial<ProjectClassifyInput> = {};
    for (const field of LABEL_FIELDS) {
      const value = labels[field];
      if (value === undefined || value === null) continue;
      if (typeof value !== "string" || !this.options.candidates.values[field].includes(value)) throw Error(`unavailable candidate: ${field}`);
      out[field] = value;
    }
    if (labels.needsHuman != null && typeof labels.needsHuman !== "boolean") throw Error("needsHuman must be boolean or unknown");
    out.needsHuman = labels.needsHuman ?? null;
    if (labels.duplicateOfStreamItemId != null) {
      if (!this.options.candidates.duplicateCandidates.some(c => c.streamItemId === labels.duplicateOfStreamItemId && c.evidenceRef === labels.duplicateEvidenceRef && c.evidenceRef.trim())) {
        throw Error("duplicate requires a positive supplied candidate and evidence reference");
      }
      out.duplicateOfStreamItemId = labels.duplicateOfStreamItemId;
    }
    return out;
  }
}
function nonblank(value: unknown, name: string): asserts value is string {
  if (typeof value !== "string" || !value.trim()) throw Error(`${name} must be a non-empty string`);
}
function bounded(value: number, min: number, max: number, name: string): number {
  if (!Number.isInteger(value) || value < min || value > max) throw Error(`${name} must be an integer in ${String(min)}..${String(max)}`);
  return value;
}
function freeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}
