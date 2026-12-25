import type { ClaudeCompactionEnforcer } from "./claude-compaction-enforcer.js";
import type { ContextUsageStore } from "./context-usage-store.js";
import {
  isAttentionRequiredReadinessCode,
  type NodeBinding,
  type ReadinessResult,
} from "./runtime-adapter.js";
import type { UsageSamples, ProviderWindowSampleInput } from "./usage-samples.js";
import type { ContextUsage } from "./context-usage-types.js";
import { readFreshStartupPending } from "./startup-orchestrator.js";
import type { RigEventLog } from "./rig-event-log.js";
import type { SeatWriter } from "./seat/ports.js";
import { seatId } from "./seat/ports.js";
import type { EligibleSession, LatestSeatSessionSnapshot, SeatStartupFacts } from "./seat-startup-facts.js";
import type { NodeId } from "./node-id.js";
import type { SessionName } from "./session-name.js";
import { requireLoopYield, type LoopYield } from "./loop-yield.js";
import { runTimerTask } from "./timer-edge.js";
import { timeTextOf, type Clock } from "./time-values.js";

/** Default polling interval: 30 seconds. */
export const DEFAULT_POLL_INTERVAL_MS = 30_000;

/**
 * Pure domain eligibility policy for context-monitor polling (workspaces-43k2.88 / F211):
 * - claude-code and stub seats are polled while running
 * - codex seats are polled when they hold a resume token or need startup-status recovery (failed / attention_required)
 * - archived rigs are skipped unless the latest session is still running
 * - attachments must be tmux or hc (a missing binding row defaults to tmux)
 * - a concrete session name must exist
 */
export function selectEligibleContextSessions(
  snapshots: readonly LatestSeatSessionSnapshot[],
): EligibleSession[] {
  const eligible: EligibleSession[] = [];
  for (const snapshot of snapshots) {
    const runtimeEligible =
      (snapshot.runtime === "claude-code" && snapshot.status === "running") ||
      (snapshot.runtime === "stub" && snapshot.status === "running") ||
      (snapshot.runtime === "codex" &&
        (snapshot.resumeToken !== null ||
          snapshot.startupStatus === "failed" ||
          snapshot.startupStatus === "attention_required"));
    if (!runtimeEligible) continue;
    if (snapshot.rigArchived && snapshot.status !== "running") continue;
    const effectiveAttachment = snapshot.bindingAttachmentType ?? "tmux";
    if (effectiveAttachment !== "tmux" && effectiveAttachment !== "hc") continue;
    if ((snapshot.bindingSession ?? snapshot.sessionName) === null) continue;
    if (snapshot.sessionName === null) continue;
    eligible.push({
      nodeId: snapshot.nodeId,
      rigId: snapshot.rigId,
      logicalId: snapshot.logicalId,
      sessionId: snapshot.sessionId,
      sessionName: snapshot.sessionName,
      runtime: snapshot.runtime,
      resumeToken: snapshot.resumeToken,
      cwd: snapshot.cwd,
      startupStatus: snapshot.startupStatus,
      status: snapshot.status,
      startupCompletedAt: snapshot.startupCompletedAt,
      bindingId: snapshot.bindingId,
      bindingAttachmentType: effectiveAttachment,
      bindingSession: snapshot.bindingSession,
      bindingPane: snapshot.bindingPane,
      bindingWindow: snapshot.bindingWindow,
      bindingUpdatedAt: snapshot.bindingUpdatedAt,
      generationUuid: snapshot.generationUuid,
      startupEventSeq: snapshot.startupEventSeq,
    });
  }
  return eligible;
}

export interface ClaudeContextProvisioner {
  ensureContextCollector(binding: { cwd?: string | null | undefined; tmuxSession?: SessionName | null }): void;
  checkReady?(binding: NodeBinding): Promise<ReadinessResult>;
}

export interface RuntimeReadinessChecker {
  checkReady?(binding: NodeBinding): Promise<ReadinessResult>;
}

export interface ContextMonitorTransaction {
  runImmediateTransaction(fn: () => void): void;
}

/**
 * Polls known managed runtime context sources and persists the latest
 * normalized telemetry. Scheduler-only: no queries, no response shaping,
 * no in-memory truth.
 *
 * Slice 27: optional `compactionEnforcer` participates in each polling
 * tick after persistence so policy-driven /compact triggers fire on the
 * same observation the operator sees in the UI. Without an enforcer
 * provided, polling behavior is unchanged.
 */
export class ContextMonitor {
  private readonly startupFacts: SeatStartupFacts;
  private readonly clock: Clock;
  private readonly loopYield: LoopYield;
  private tx: ContextMonitorTransaction;
  private seatWriter: SeatWriter;
  /** The event log the startup-pending check asks (workspaces-4h0f E1); the composition root builds it over this monitor's own connection. */
  private events: RigEventLog;
  private store: ContextUsageStore;
  private claudeContextProvisioner: ClaudeContextProvisioner | null;
  private compactionEnforcer: ClaudeCompactionEnforcer | null;
  private readinessCheckers: Record<string, RuntimeReadinessChecker | undefined>;
  private usageSamples: UsageSamples | null = null;
  private providerWindowSampler: (() => ProviderWindowSampleInput[]) | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private activePoll: Promise<void> | null = null;

  constructor(
    tx: ContextMonitorTransaction,
    store: ContextUsageStore,
    seatWriter: SeatWriter,
    events: RigEventLog,
    startupFacts: SeatStartupFacts,
    clock: Clock,
    loopYield: LoopYield,
    claudeContextProvisioner?: ClaudeContextProvisioner,
    compactionEnforcer?: ClaudeCompactionEnforcer,
    readinessCheckers?: Record<string, RuntimeReadinessChecker | undefined>,
    usageSamples?: UsageSamples,
    providerWindowSampler?: () => ProviderWindowSampleInput[],
  ) {
    this.startupFacts = startupFacts;
    this.clock = clock;
    this.loopYield = requireLoopYield(loopYield, "ContextMonitor");
    this.tx = tx;
    this.seatWriter = seatWriter;
    this.events = events;
    this.store = store;
    this.usageSamples = usageSamples ?? null;
    this.providerWindowSampler = providerWindowSampler ?? null;
    this.claudeContextProvisioner = claudeContextProvisioner ?? null;
    this.compactionEnforcer = compactionEnforcer ?? null;
    this.readinessCheckers = readinessCheckers ?? {};
    if (claudeContextProvisioner && !this.readinessCheckers["claude-code"]) {
      this.readinessCheckers["claude-code"] = claudeContextProvisioner;
    }
  }

  /** Discover active managed Claude sessions and poll their sidecar files. */
  async pollOnce(): Promise<void> {
    if (this.activePoll) return this.activePoll;
    const poll = this.runPoll();
    this.activePoll = poll;
    try {
      await poll;
    } finally {
      if (this.activePoll === poll) this.activePoll = null;
    }
  }

  private async runPoll(): Promise<void> {
    if (typeof this.compactionEnforcer?.reconcilePreparations === "function") this.compactionEnforcer.reconcilePreparations();
    const sessions = this.getEligibleSessions();
    for (const session of sessions) {
      let observed: ContextUsage | null = null;
      const canReadContextUsage = session.runtime !== "codex" || !!session.resumeToken;
      if (canReadContextUsage) {
        try {
          observed = this.readContextUsage(session);
          this.store.persist(session.nodeId, observed);
          // 51-08 A1: the over-time twin — advance-only append on the SAME tick
          // (PM decision 1: piggyback, no parallel sampler). Known samples only:
          // unknown is a query-side judgment, never a stored zero (Option-A bar
          // + BR-2 absent-never-zero).
          if (this.usageSamples && observed.availability === "known") {
            try {
              this.usageSamples.appendContextSample(
                {
                  nodeId: session.nodeId,
                  seatSession: session.sessionName,
                  source: observed.source,
                  sampledAt: observed.sampledAt === null ? null : timeTextOf(observed.sampledAt),
                  totalInputTokens: observed.totalInputTokens,
                  totalOutputTokens: observed.totalOutputTokens,
                  usedPercentage: observed.usedPercentage,
                  nativeSessionId: observed.sessionId,
                  clientCostEstimateUsd: observed.clientCostEstimateUsd ?? null,
                },
                this.clock.now(),
              );
            } catch { /* series write must never break polling */ }
          }
        } catch {
          observed = null;
          // One bad session must not crash polling for others
          try {
            this.store.persist(session.nodeId, this.store.unknownUsage("parse_error"));
          } catch { /* give up on this session */ }
        }
      }

      await this.normalizeStartupStatus(session);
      await this.maybeAutoCompact(session, observed);
      // Each seat's sources are read from disk in one go: the loop has its turn before the next seat's (workspaces-bh7w0).
      await this.loopYield.yieldToLoop();
    }
    this.drainProviderWindowSamples();
  }

  /** 51-08 A1: drain the provider-window supplier once per tick, advance-only.
   *  Defensive parity with the enforcer seam: a supplier fault never breaks polling. */
  private drainProviderWindowSamples(): void {
    if (!this.usageSamples || !this.providerWindowSampler) return;
    try {
      const capturedAt = this.clock.now();
      for (const sample of this.providerWindowSampler()) {
        this.usageSamples.appendProviderWindowSample(sample, capturedAt);
      }
    } catch { /* series write must never break polling */ }
  }

  /**
   * Slice 27 — invoke the enforcer with the latest observation. The
   * enforcer owns policy + dedup + send; ContextMonitor only relays
   * data and absorbs enforcer errors so a trigger-path fault never
   * crashes telemetry polling.
   *
   * Only a fresh, known sample can start a compaction. A stale or unknown
   * sample still drains a post-compact stage that is already pending: the
   * seat may take no turn after /compact, and only a turn refreshes its
   * sample.
   */
  private async maybeAutoCompact(
    session: EligibleSession,
    usage: ContextUsage | null,
  ): Promise<void> {
    if (!this.compactionEnforcer) return;
    try {
      if (usage?.availability === "known" && usage.fresh && usage.usedPercentage != null) {
        await this.compactionEnforcer.maybeAutoCompact({
          sessionName: session.sessionName,
          cwd: session.cwd,
          runtime: session.runtime,
          usedPercentage: usage.usedPercentage,
          transcriptPath: usage.transcriptPath,
          sessionId: usage.sessionId,
        });
        return;
      }
      if (typeof this.compactionEnforcer.hasPendingPostCompactStage !== "function" || !this.compactionEnforcer.hasPendingPostCompactStage(session.sessionName)) return;
      await this.compactionEnforcer.drainPendingPostCompactStage({
        sessionName: session.sessionName,
        cwd: session.cwd,
        runtime: session.runtime,
        transcriptPath: usage?.transcriptPath ?? null,
        sessionId: usage?.sessionId ?? null,
      });
    } catch {
      // Defensive: enforcer should not throw, but absorb here so the
      // polling loop continues to make progress for remaining sessions.
    }
  }

  /** Start polling at the given interval. Idempotent. */
  start(intervalMs: number = DEFAULT_POLL_INTERVAL_MS): void {
    if (this.timer) return; // Already running
    this.timer = setInterval(() => {
      runTimerTask("context-monitor", () => this.pollOnce());
    }, intervalMs);
    // Unref so the timer doesn't keep the process alive
    this.timer.unref();
  }

  /** Stop polling. Safe to call before start or multiple times. */
  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** Query for managed runtime sessions with readable context sources. */
  private getEligibleSessions(nodeId?: NodeId): EligibleSession[] {
    return selectEligibleContextSessions(this.startupFacts.latestSeatSessions(nodeId));
  }

  private readContextUsage(session: EligibleSession) {
    if (session.runtime === "codex") {
      return this.store.readCodexAndNormalize({
        threadId: session.resumeToken,
        sessionName: session.sessionName,
      });
    }

    // Only claude-code seats get the Claude context collector provisioned into
    // their cwd. A runtime:stub seat self-provides its context sidecar, so the
    // monitor consumes it via readAndNormalize below WITHOUT writing any
    // Claude-specific collector config into the stub's cwd.
    if (session.runtime === "claude-code") {
      this.claudeContextProvisioner?.ensureContextCollector({
        cwd: session.cwd ?? undefined,
        tmuxSession: session.sessionName,
      });
    }
    return this.store.readAndNormalize(session.sessionName);
  }

  private async normalizeStartupStatus(session: EligibleSession): Promise<void> {
    const checker = session.runtime ? this.readinessCheckers[session.runtime] : undefined;
    if (!checker?.checkReady) return;
    if (session.startupStatus !== "failed" && session.startupStatus !== "attention_required") return;

    // A poll snapshot is not a lease: lifecycle work can run before or during
    // the probe. The event sequence also distinguishes same-status retries.
    const isCurrent = () => JSON.stringify(this.getEligibleSessions(session.nodeId)[0]) === JSON.stringify(session);
    try {
      if (!isCurrent()) return;
      const readiness = await checker.checkReady({
        id: `context-monitor:${session.sessionId}`,
        nodeId: session.nodeId,
        attachmentType: session.bindingAttachmentType,
        tmuxSession: session.sessionName,
        tmuxWindow: null,
        tmuxPane: null,
        updatedAt: timeTextOf(""),
        cwd: session.cwd ?? "",
      });
      // Hold no database lock while observing the runtime. Revalidation and
      // the write share an immediate transaction, reserving the writer before the
      // snapshot read so WAL contention cannot fail a later read-to-write upgrade.
      this.tx.runImmediateTransaction(() => {
        if (!isCurrent()) return;
        const seat = seatId(session.rigId, session.logicalId);
        if (readiness.ready) {
          // A live prompt does not deliver saved context. Check after the await:
          // startup may have reached an attention gate while we were observing.
          // An unreadable newest startup event cannot show the saved context was delivered: the seat stays as it is
          // (OF-51, review B3), as it did when the parse threw here at base.
          if (readFreshStartupPending(this.events, session.nodeId, session.sessionId) !== "not_pending") return;
          // The precondition on THIS row (failed or attention_required) is SeatWriter's onlyFrom; the one above, about the NODE's newer
          // startup, is not a fact about this row and stays here.
          this.seatWriter.markStartup(seat, "ready", { completedAt: this.clock.now(), onlyFrom: ["failed", "attention_required"] });
          return;
        }

        if (isAttentionRequiredReadinessCode(readiness.code)) {
          this.seatWriter.markStartup(seat, "attention_required");
        }
      });
    } catch {
      // Best-effort normalization only; telemetry polling still succeeds.
    }
  }
}
