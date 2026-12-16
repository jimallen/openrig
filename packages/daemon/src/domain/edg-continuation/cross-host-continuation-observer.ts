// workspaces-q0ygw.3.4 (EDG P3e): pure bounded origin-polls-far-daemon observer for cross-host `--on-receipt` continuations.
// Enforces:
//   - INV-ORIGIN-POLLS-ONLY (polls registered far daemon solely through RemoteDaemonClient + HostRegistryLookup; zero callbacks)
//   - INV-CROSSHOST-FAIL-CLOSED (every timeout, unreachable, auth, redirect, spoofed qitemId, invalid payload, past-grace not-found,
//     watch-TTL expiry, or missing host transitions the graph to aborted_fallback with a durable author wake)
//   - INV-BOUNDED-POLLING (bounded interval, per-request deadline, max watch TTL, max concurrency, max graphs per tick,
//     per-graph minimum spacing, single in-flight poll per graph, zero restart poll storms)
import type { QueueReceiptObservation } from "../edg/ports.js";
import {
  resolveHost,
  type HostRegistryLoadResult,
  type RemoteDaemonClient,
  type RemoteHostAnswer,
} from "../hosts/ports.js";
import { isClosedState, QUEUE_STATES, type QueueState } from "../queue/ports.js";
import type { QitemId } from "../qitem-id.js";
import { instantOf, type Instant } from "../time-values.js";
import { runTimerTask } from "../timer-edge.js";
import type {
  ContinuationQueueItemSnapshot,
  EdgContinuationService,
  RemoteWatchTarget,
} from "./edg-continuation-service.js";

export interface CrossHostObserverConfig {
  readonly pollIntervalMs?: number | undefined;
  readonly requestDeadlineMs?: number | undefined;
  readonly maxWatchTtlMs?: number | undefined;
  readonly notFoundGraceMs?: number | undefined;
  readonly maxConcurrency?: number | undefined;
  readonly maxGraphsPerTick?: number | undefined;
  readonly minPollSpacingMs?: number | undefined;
}

export interface ResolvedCrossHostObserverConfig {
  readonly pollIntervalMs: number;
  readonly requestDeadlineMs: number;
  readonly maxWatchTtlMs: number;
  readonly notFoundGraceMs: number;
  readonly maxConcurrency: number;
  readonly maxGraphsPerTick: number;
  readonly minPollSpacingMs: number;
}

export const DEFAULT_CROSS_HOST_OBSERVER_CONFIG: ResolvedCrossHostObserverConfig = {
  pollIntervalMs: 5_000,
  requestDeadlineMs: 10_000,
  maxWatchTtlMs: 3_600_000,
  notFoundGraceMs: 30_000,
  maxConcurrency: 4,
  maxGraphsPerTick: 50,
  minPollSpacingMs: 1_000,
};

function clampInt(raw: number | undefined, fallback: number, min: number, max: number): number {
  if (raw === undefined || !Number.isFinite(raw)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(raw)));
}

export function resolveCrossHostObserverConfig(
  cfg?: CrossHostObserverConfig,
): ResolvedCrossHostObserverConfig {
  return {
    pollIntervalMs: clampInt(cfg?.pollIntervalMs, DEFAULT_CROSS_HOST_OBSERVER_CONFIG.pollIntervalMs, 100, 60_000),
    requestDeadlineMs: clampInt(cfg?.requestDeadlineMs, DEFAULT_CROSS_HOST_OBSERVER_CONFIG.requestDeadlineMs, 500, 30_000),
    maxWatchTtlMs: clampInt(cfg?.maxWatchTtlMs, DEFAULT_CROSS_HOST_OBSERVER_CONFIG.maxWatchTtlMs, 1_000, 86_400_000),
    notFoundGraceMs: clampInt(cfg?.notFoundGraceMs, DEFAULT_CROSS_HOST_OBSERVER_CONFIG.notFoundGraceMs, 0, 300_000),
    maxConcurrency: clampInt(cfg?.maxConcurrency, DEFAULT_CROSS_HOST_OBSERVER_CONFIG.maxConcurrency, 1, 16),
    maxGraphsPerTick: clampInt(cfg?.maxGraphsPerTick, DEFAULT_CROSS_HOST_OBSERVER_CONFIG.maxGraphsPerTick, 1, 200),
    minPollSpacingMs: clampInt(cfg?.minPollSpacingMs, DEFAULT_CROSS_HOST_OBSERVER_CONFIG.minPollSpacingMs, 0, 60_000),
  };
}

export type ParsedRemoteQueueReceipt =
  | {
      readonly ok: true;
      readonly observation: QueueReceiptObservation;
      readonly snapshot: ContinuationQueueItemSnapshot;
    }
  | { readonly ok: false; readonly detail: string };

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((x) => typeof x === "string");
}

/**
 * Strictly validate an untrusted remote queue item payload returned by `GET /api/queue/:qitemId`.
 * Fails closed unless `payload` is a plain object whose `qitemId` matches `expectedQitemId` byte-for-byte
 * and whose `state` is a valid member of `QUEUE_STATES`. Never trusts or invents `acceptanceVerdict`.
 */
export function parseRemoteQueueItemReceipt(
  payload: unknown,
  expectedQitemId: QitemId,
): ParsedRemoteQueueReceipt {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return { ok: false, detail: "remote payload is not a JSON object" };
  }
  const rec = payload as Record<string, unknown>;
  if (typeof rec["qitemId"] !== "string" || rec["qitemId"] !== expectedQitemId) {
    return {
      ok: false,
      detail: `remote payload qitemId mismatch (expected ${expectedQitemId}, got ${String(rec["qitemId"])})`,
    };
  }
  if (typeof rec["state"] !== "string" || !(QUEUE_STATES as readonly string[]).includes(rec["state"])) {
    return {
      ok: false,
      detail: `remote payload carries invalid queue state "${String(rec["state"])}"`,
    };
  }
  const state = rec["state"] as QueueState;
  const body = typeof rec["body"] === "string" ? rec["body"] : "";
  const priority = typeof rec["priority"] === "string" ? rec["priority"] : "routine";
  const tier = typeof rec["tier"] === "string" ? rec["tier"] : null;
  const tags = isStringArray(rec["tags"]) ? [...rec["tags"]] : null;
  const chainOfRecord = isStringArray(rec["chainOfRecord"]) ? [...rec["chainOfRecord"]] : null;
  const targetRepo = typeof rec["targetRepo"] === "string" ? rec["targetRepo"] : null;

  return {
    ok: true,
    // Remote GET /api/queue/:qitemId does not carry workflow acceptance verdicts; leave undefined so acceptance_verdict_in fails closed.
    observation: { state },
    snapshot: {
      qitemId: expectedQitemId,
      state,
      body,
      priority,
      tier,
      tags,
      chainOfRecord,
      targetRepo,
    },
  };
}

export interface CrossHostContinuationObserverOpts {
  readonly continuationService: EdgContinuationService;
  readonly remoteClient: RemoteDaemonClient;
  readonly hostRegistry: () => HostRegistryLoadResult;
  readonly now?: (() => Instant) | undefined;
  readonly config?: CrossHostObserverConfig | undefined;
}

export class CrossHostContinuationObserver {
  private readonly continuationService: EdgContinuationService;
  private readonly remoteClient: RemoteDaemonClient;
  private readonly hostRegistry: () => HostRegistryLoadResult;
  private readonly now: () => Instant;
  private readonly config: ResolvedCrossHostObserverConfig;
  private readonly inFlightGraphs: Set<string> = new Set();
  private readonly lastPolledAtMs: Map<string, number> = new Map();
  private activePoll: Promise<void> | null = null;
  private cursor = 0;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(opts: CrossHostContinuationObserverOpts) {
    this.continuationService = opts.continuationService;
    this.remoteClient = opts.remoteClient;
    this.hostRegistry = opts.hostRegistry;
    this.now = opts.now ?? (() => instantOf(new Date()));
    this.config = resolveCrossHostObserverConfig(opts.config);
  }

  /** Start the bounded periodic polling loop (safe for graceful daemon shutdown via `stop()`). */
  start(): void {
    if (this.timer !== null) return;
    const handle = setInterval(() => {
      runTimerTask("edg-cross-host-continuation-observer", () => this.pollOnce());
    }, this.config.pollIntervalMs);
    handle.unref?.();
    this.timer = handle;
  }

  /** Stop the periodic polling loop. */
  stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** Execute one bounded polling pass across active cross-host watches (coalesces overlapping ticks; respects maxGraphsPerTick, maxConcurrency, single in-flight per graph, and minPollSpacingMs). */
  pollOnce(): Promise<void> {
    if (this.activePoll !== null) return this.activePoll;
    const run = this.runPollTick().finally(() => {
      if (this.activePoll === run) this.activePoll = null;
    });
    this.activePoll = run;
    return run;
  }

  private async runPollTick(): Promise<void> {
    const allWatches = this.continuationService.listActiveRemoteWatches();
    if (allWatches.length === 0) {
      this.lastPolledAtMs.clear();
      return;
    }

    const activeGraphIds = new Set(allWatches.map((w) => w.graphId));
    for (const gid of this.lastPolledAtMs.keys()) {
      if (!activeGraphIds.has(gid)) this.lastPolledAtMs.delete(gid);
    }

    const nowMs = Date.parse(this.now());
    const startIdx = allWatches.length > 0 ? this.cursor % allWatches.length : 0;
    const selected: RemoteWatchTarget[] = [];
    const seenGraphsInTick: Set<string> = new Set();

    for (let offset = 0; offset < allWatches.length && selected.length < this.config.maxGraphsPerTick; offset += 1) {
      const watch = allWatches[(startIdx + offset) % allWatches.length];
      if (watch === undefined) {
        throw new Error("Expected active remote watch at computed poll index");
      }
      if (this.inFlightGraphs.has(watch.graphId) || seenGraphsInTick.has(watch.graphId)) continue;
      const lastMs = this.lastPolledAtMs.get(watch.graphId);
      if (lastMs !== undefined && nowMs - lastMs < this.config.minPollSpacingMs) continue;
      seenGraphsInTick.add(watch.graphId);
      selected.push(watch);
    }
    this.cursor = (startIdx + Math.max(1, selected.length)) % allWatches.length;

    if (selected.length === 0) return;

    let nextIdx = 0;
    const workerCount = Math.min(this.config.maxConcurrency, selected.length);
    const workers = Array.from({ length: workerCount }, async () => {
      while (nextIdx < selected.length) {
        const watch = selected[nextIdx];
        nextIdx += 1;
        if (watch === undefined) {
          throw new Error("Expected selected remote watch at worker index");
        }
        await this.pollSingleWatch(watch);
      }
    });
    await Promise.all(workers);
  }

  private async pollSingleWatch(watch: RemoteWatchTarget): Promise<void> {
    if (this.inFlightGraphs.has(watch.graphId)) return;
    this.inFlightGraphs.add(watch.graphId);
    try {
      const nowMs = Date.parse(this.now());
      this.lastPolledAtMs.set(watch.graphId, nowMs);
      const createdAtMs = Date.parse(watch.graphCreatedAt);
      const totalElapsedMs = Number.isFinite(createdAtMs) ? Math.max(0, nowMs - createdAtMs) : 0;
      const watchStartMs = Date.parse(watch.watchStartedAt);
      const watchElapsedMs = Number.isFinite(watchStartMs) ? Math.max(0, nowMs - watchStartMs) : totalElapsedMs;

      // 1. Watch window TTL check BEFORE any network I/O (bounded by graph.createdAt so multi-hop cannot amplify TTL).
      if (totalElapsedMs >= this.config.maxWatchTtlMs) {
        this.continuationService.abortContinuationWithFallback(
          watch.graphId,
          "remote_watch_expired",
          `aborted_fallback (remote_watch_expired): remote watch for ${watch.qitemId}@${watch.hostId} exceeded max watch window (${String(this.config.maxWatchTtlMs)}ms).`,
        );
        return;
      }

      // 2. Host registry lookup (INV-ORIGIN-POLLS-ONLY: origin only polls registered HTTP hosts).
      const reg = this.hostRegistry();
      if (!reg.ok) {
        this.continuationService.abortContinuationWithFallback(
          watch.graphId,
          "remote_host_unregistered",
          `aborted_fallback (remote_host_unregistered): host registry unavailable while polling ${watch.qitemId}@${watch.hostId}: ${reg.error}`,
        );
        return;
      }
      const resolved = resolveHost(reg.registry, watch.hostId);
      if (!resolved.ok) {
        this.continuationService.abortContinuationWithFallback(
          watch.graphId,
          "remote_host_unregistered",
          `aborted_fallback (remote_host_unregistered): host "${watch.hostId}" not found in hosts.yaml while polling ${watch.qitemId}: ${resolved.error}`,
        );
        return;
      }
      if (resolved.host.transport !== "http") {
        this.continuationService.abortContinuationWithFallback(
          watch.graphId,
          "remote_unsupported_transport",
          `aborted_fallback (remote_unsupported_transport): host "${watch.hostId}" does not use http transport.`,
        );
        return;
      }

      // 3. Bounded daemon->daemon poll via RemoteDaemonClient.
      let answer: RemoteHostAnswer;
      try {
        answer = await this.remoteClient.exchange(resolved.host, {
          kind: "read-far-queue-item",
          qitemId: watch.qitemId,
          deadlineMs: this.config.requestDeadlineMs,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.continuationService.abortContinuationWithFallback(
          watch.graphId,
          "remote_unreachable",
          `aborted_fallback (remote_unreachable): remote poll threw while reading ${watch.qitemId}@${watch.hostId}: ${msg}`,
        );
        return;
      }

      if (!answer.ok) {
        this.handleFailedAnswer(watch, answer, watchElapsedMs);
        return;
      }

      // 4. Strictly validate untrusted remote payload (qitemId echo + closed QUEUE_STATES).
      const parsed = parseRemoteQueueItemReceipt(answer.payload, watch.qitemId);
      if (!parsed.ok) {
        this.continuationService.abortContinuationWithFallback(
          watch.graphId,
          "remote_invalid_receipt",
          `aborted_fallback (remote_invalid_receipt): rejected untrusted receipt for ${watch.qitemId}@${watch.hostId}: ${parsed.detail}`,
        );
        return;
      }

      if (!isClosedState(parsed.observation.state)) {
        return;
      }

      await this.continuationService.onRemoteQueueItemClosed({
        graphId: watch.graphId,
        qitemId: watch.qitemId,
        hostId: watch.hostId,
        observation: parsed.observation,
        snapshot: parsed.snapshot,
      });
    } finally {
      this.inFlightGraphs.delete(watch.graphId);
    }
  }

  private handleFailedAnswer(
    watch: RemoteWatchTarget,
    answer: Extract<RemoteHostAnswer, { ok: false }>,
    elapsedMs: number,
  ): void {
    const target = `${watch.qitemId}@${watch.hostId}`;
    if (answer.kind === "timeout") {
      this.continuationService.abortContinuationWithFallback(
        watch.graphId,
        "remote_timeout",
        `aborted_fallback (remote_timeout): polling ${target} timed out: ${answer.diagnostic}`,
      );
      return;
    }
    if (answer.kind === "unreachable") {
      this.continuationService.abortContinuationWithFallback(
        watch.graphId,
        "remote_unreachable",
        `aborted_fallback (remote_unreachable): host unreachable polling ${target}: ${answer.diagnostic}`,
      );
      return;
    }
    if (answer.reason === "permission-denied") {
      this.continuationService.abortContinuationWithFallback(
        watch.graphId,
        "remote_auth_failed",
        `aborted_fallback (remote_auth_failed): authentication/authorization denied polling ${target}: ${answer.diagnostic}`,
      );
      return;
    }
    if (answer.reason === "redirect-refused") {
      this.continuationService.abortContinuationWithFallback(
        watch.graphId,
        "remote_redirect_refused",
        `aborted_fallback (remote_redirect_refused): far daemon attempted HTTP redirect polling ${target}: ${answer.diagnostic}`,
      );
      return;
    }
    if (answer.reason === "not-found") {
      if (elapsedMs < this.config.notFoundGraceMs) {
        // Still within bounded propagation grace window; keep watching without firing.
        return;
      }
      this.continuationService.abortContinuationWithFallback(
        watch.graphId,
        "remote_not_found",
        `aborted_fallback (remote_not_found): ${target} not found past grace window (${String(this.config.notFoundGraceMs)}ms): ${answer.diagnostic}`,
      );
      return;
    }
    this.continuationService.abortContinuationWithFallback(
      watch.graphId,
      "remote_rejected",
      `aborted_fallback (remote_rejected): far daemon rejected poll of ${target} (${answer.reason}): ${answer.diagnostic}`,
    );
  }
}
