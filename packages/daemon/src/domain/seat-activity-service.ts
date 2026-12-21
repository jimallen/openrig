import type { Clock } from "./time-values.js";
import type { SeatInventoryFacts } from "./seat/ports.js";
import type { EventBus } from "./event-bus.js";
import type { SeatActivity } from "./types.js";
import type {
  ActivityEvidence,
  ActivityValue,
  AdapterRungInventory,
  ArbitratedSeatState,
  EvidenceRungId,
  RungHealthEvent,
  RungTrust,
  RunnerLiveness,
} from "./activity-taxonomy.js";
import { EVIDENCE_RUNG_RANK, runtimeRungInventory } from "./activity-taxonomy.js";
import type { SeatTerminalSurface } from "./seat-terminal.js";
import type { NodeId } from "./node-id.js";
import type { OccupantGeneration } from "./occupant-generation.js";
import type { SessionName } from "./session-name.js";
import { runTimerTask } from "./timer-edge.js";
import { instantOf } from "./time-values.js";
import type { AgentActivity } from "./agent-activity.js";
import { evidenceFromHookActivity } from "./hook-activity-evidence.js";

/** Default polling cadence: 1Hz. The default silence window is 3s, so
 *  1Hz polling gives at-most ~1s freshness lag on the cached observation. */
export const DEFAULT_POLL_INTERVAL_MS = 1000;

/**
 * Slice 15 — daemon owner of the `terminal-active` primitive.
 *
 * Polls tmux's `#{window_activity}` last-activity timestamp per seat
 * (via PaneObservation.readPaneLastActivity) and keeps the latest
 * observation keyed by canonical session name. Active/idle is derived
 * by comparing the observed timestamp's age against the silence-window
 * threshold. Downstream consumers (ps-projection, node-inventory, UI
 * hooks) read via `getSeatActivity(canonicalSessionName)`.
 *
 * Non-inference contract (slice 15 IMPL-PRD §2.3, HG-4): this service
 * NEVER reads queue/assignment state. Its constructor surface
 * intentionally rejects any queue/assignment-shaped dependency so a
 * future contributor cannot wire one in without first amending the
 * design. The companion `hasAssignedWork` primitive lives in the
 * ps/queue projection and never imports this service either.
 */
export interface SeatActivityServiceDeps {
  tmux: Pick<SeatTerminalSurface, "readPaneLastActivity"> & Partial<Pick<SeatTerminalSurface, "readAllSessionWindowActivity" | "readSessionWindowSnapshot">>;
  defaultWindowSeconds: number;
  eventBus?: EventBus;
  clock: Clock;
  /** S19: the self-report rung producer (Claude pid.json). Consulted per sweep for seats
   *  whose declared inventory staffs self-report; absent = the rung is absent. */
  selfReportReader?: (sessionName: string, seatNodeId: NodeId) => ActivityEvidence | null;
  /** workspaces-knd: the runner's own liveness, consulted per sweep for seats whose declared hook rung is bounded by it
   *  (authorityBound "runner-liveness"); null = no answer this read, absent = no such bound is ever met. */
  runnerLivenessReader?: (sessionName: string, seatNodeId: NodeId) => RunnerLiveness | null;
}

export interface PollSeatOptions {
  silenceWindowSeconds?: number;
}

export class SeatActivityService {
  private readonly tmux: Pick<SeatTerminalSurface, "readPaneLastActivity"> & Partial<Pick<SeatTerminalSurface, "readAllSessionWindowActivity" | "readSessionWindowSnapshot">>;
  private readonly defaultWindowSeconds: number;
  private readonly eventBus: EventBus | null;
  private readonly clock: Clock;
  private readonly latestByPaneId: Map<string, SeatActivity> = new Map();
  // Single-flight guard: one whole-fleet window-activity sweep at a time, mirroring
  // seat-structural-activity-service (MUST-FIX 2). A slowed tmux can never accumulate
  // overlapping whole-fleet sweeps — at most one sweep's worth is ever in flight.
  private sweeping = false;

  private readonly selfReportReader: ((sessionName: string, seatNodeId: NodeId) => ActivityEvidence | null) | null;
  private readonly runnerLivenessReader: ((sessionName: string, seatNodeId: NodeId) => RunnerLiveness | null) | null;

  constructor(deps: SeatActivityServiceDeps) {
    this.tmux = deps.tmux;
    this.defaultWindowSeconds = deps.defaultWindowSeconds;
    this.eventBus = deps.eventBus ?? null;
    this.clock = deps.clock;
    this.selfReportReader = deps.selfReportReader ?? null;
    this.runnerLivenessReader = deps.runnerLivenessReader ?? null;
  }

  /**
   * Read the window's last-activity timestamp for `paneId` once and
   * record an `isActiveWithinWindow` observation by comparing it to
   * the configured silence window.
   *
   * Returns the new SeatActivity record, or null when no signal is
   * available (transient tmux error, blank/unparseable timestamp).
   *
   * Slice 15 BLOCKING-fix: pivoted from reading the runtime's
   * `pane_silence_flag` (observed blank on tmux 3.6a, sticky-alert
   * behavior on others) to computing active/idle ourselves from
   * `window_activity` — the same timestamp tmux's own status-line
   * activity indicators consult.
   */
  async pollSeat(paneId: string, opts?: PollSeatOptions): Promise<SeatActivity | null> {
    return this.observeSeat(paneId, opts, null);
  }

  /** pollSeat with the sweep's batched read: the seat's timestamp comes from `batch` when it has one, and
   *  only a seat missing from it is read per target, so a sweep costs one tmux spawn instead of one per seat. With
   *  `listed` (the sessions the same read named), a seat whose session it lacks does not exist on the server: no
   *  signal, without a read per tick that can only fail (OF-176: 8 such rows cost 8 tmux spawns a second). */
  private async observeSeat(paneId: string, opts: PollSeatOptions | undefined, batch: Map<string, number> | null, listed: Set<string> | null = null): Promise<SeatActivity | null> {
    const silenceWindowSeconds = opts?.silenceWindowSeconds ?? this.defaultWindowSeconds;
    let lastActivityEpochSeconds: number | null = batch?.get(paneId) ?? null;
    if (lastActivityEpochSeconds === null && listed !== null && listed.size > 0 && !listed.has(paneId)) return null;
    if (lastActivityEpochSeconds === null) {
      try {
        lastActivityEpochSeconds = await this.tmux.readPaneLastActivity(paneId);
      } catch {
        lastActivityEpochSeconds = null;
      }
    }
    if (lastActivityEpochSeconds === null) {
      // workspaces-adn: no sampling signal (an hc terminal has no activity clock) does not silence the rungs above it.
      this.consultSelfReport(paneId);
      this.consultRunnerLiveness(paneId);
      return null;
    }

    const observedAt = new Date(this.clock.now());
    const ageSeconds = observedAt.getTime() / 1000 - lastActivityEpochSeconds;
    // Active when the most recent activity is within the silence window.
    // Negative ageSeconds (clock skew) defensively reads as active too —
    // it means tmux reports activity in the (very near) future, which
    // happens when the daemon's monotonic clock lags briefly.
    const isActiveWithinWindow = ageSeconds < silenceWindowSeconds;

    const record: SeatActivity = {
      paneId,
      isActiveWithinWindow,
      silenceWindowSeconds,
      lastObservedAt: observedAt.toISOString(),
      // ARCH RULING 3a947fb1 (FR-7 additive): surface the RAW window_activity
      // timestamp as ISO — the same epoch we just consumed for `ageSeconds`,
      // no longer discarded. RAW, never clamped (skew may put it ahead of
      // lastObservedAt); consumers derive display-age from it + a reader clock.
      lastActivityAt: new Date(lastActivityEpochSeconds * 1000).toISOString(),
    };
    this.latestByPaneId.set(paneId, record);

    // S19: the sampler IS the window-sampling rung — feed the ladder for bound seats,
    // and consult the self-report rung (when declared) in the same pass.
    const seatNodeId = this.sessionToSeat.get(paneId);
    if (seatNodeId) {
      const seq = (this.samplerSeqBySession.get(paneId) ?? 0) + 1;
      this.samplerSeqBySession.set(paneId, seq);
      this.reportEvidence({
        seatNodeId,
        sessionName: paneId,
        rung: "window-sampling",
        sourceId: "tmux:window-activity",
        seq,
        observedAt: record.lastObservedAt,
        activity: isActiveWithinWindow ? "working" : "idle-at-prompt",
      });
    }
    this.consultSelfReport(paneId);
    this.consultRunnerLiveness(paneId);
    return record;
  }

  /** workspaces-knd: the runner's liveness, for a bound seat whose hook rung it bounds. Read on every observation of a live
   *  seat; an answer replaces the last one, and arbitration applies it at once (a stale or exited runner degrades now). */
  private consultRunnerLiveness(paneId: string): void {
    const seatNodeId = this.sessionToSeat.get(paneId);
    if (!seatNodeId || !this.runnerLivenessReader) return;
    const seat = this.ladder.get(seatNodeId);
    if (!seat || !hooksBoundByRunnerLiveness(seat)) return;
    const liveness = this.runnerLivenessReader(paneId, seatNodeId);
    if (liveness) seat.runnerLiveness = liveness; // null = no answer this read: the last one stands until its own bound
    this.arbitrate(seat);
  }

  /** The self-report rung, for a bound seat whose declared inventory staffs it. Read on every observation of a live
   *  seat, whether or not sampling answered (workspaces-adn: an hc seat's sampling never does). */
  private consultSelfReport(paneId: string): void {
    const seatNodeId = this.sessionToSeat.get(paneId);
    if (!seatNodeId || !this.selfReportReader) return;
    const seat = this.ladder.get(seatNodeId);
    if (!seat?.inventory?.rungs.some((r) => r.rung === "self-report")) return;
    const evd = this.selfReportReader(paneId, seatNodeId);
    if (evd) this.reportEvidence(evd); // null = no answer this read: the last one stands until its own bound, if any
  }

  /**
   * Return the latest stored observation for a seat, or null when no
   * observation has been recorded yet (e.g. service hasn't polled this
   * seat). Distinct from `isActiveWithinWindow: false`.
   */
  getSeatActivity(paneId: string): SeatActivity | null {
    return this.latestByPaneId.get(paneId) ?? null;
  }

  /** Retire a session's observation and oracle evidence (used on seat teardown).
   *  Keep the durable seat's state/seq so readers and waiters see it become unknown. */
  forgetSeat(paneId: string): void {
    this.latestByPaneId.delete(paneId);
    this.samplerSeqBySession.delete(paneId);
    const seatNodeId = this.sessionToSeat.get(paneId);
    this.sessionToSeat.delete(paneId);
    const seat = seatNodeId ? this.ladder.get(seatNodeId) : undefined;
    // An old session's teardown must never erase its successor's evidence.
    if (seat?.sessionName !== paneId) return;
    seat.retired = true;
    seat.sources.clear();
    seat.pendingIdle = null;
    seat.contradictionSinceMs = null;
    seat.promotion.clear();
    seat.trust.clear();
    seat.inventory = null;
    seat.runnerLiveness = null;
    seat.livenessDegraded = false;
    this.arbitrate(seat);
  }

  /**
   * Slice 15 — refresh observations for every running tmux-bound seat.
   * Drives the per-tick cadence from `start(intervalMs, db)`; callers
   * can also invoke directly for tests or one-shot refresh.
   */
  async pollAllRunningTmuxSeats(seats: Pick<SeatInventoryFacts, "activitySamplingSeats">): Promise<void> {
    // SINGLE-FLIGHT and HELD until the reads settle: a new sweep never starts while one is in flight,
    // so a slowed/stuck tmux can never accumulate overlapping whole-fleet window-activity sweeps — at
    // most one sweep's worth is ever in flight. This suppresses OVERLAP only; a non-overlapping tick
    // runs unchanged, so cadence and activity-freshness semantics are untouched.
    if (this.sweeping) return;
    this.sweeping = true;
    try {
      const rows = seats.activitySamplingSeats();
      // A seat in an hc terminal is sampled like one in a tmux pane: the adapter answers for both.
      const tmuxRows = rows.filter((r) => r.attachmentType === "tmux" || r.attachmentType === "hc");
      const liveTmux: Set<string> = new Set(tmuxRows.map((r) => r.sessionName));
      for (const pane of this.latestByPaneId.keys()) {
        if (!liveTmux.has(pane)) this.latestByPaneId.delete(pane);
      }

      // Retire bindings as well as terminal observations: hook-only seats may
      // have oracle evidence without ever producing a sampler observation.
      // Running non-tmux seats retain their hook evidence; only sampling is tmux-only.
      const live: Set<string> = new Set(rows.map((r) => r.sessionName));
      const observed = new Set([...this.latestByPaneId.keys(), ...this.sessionToSeat.keys()]);
      for (const pane of observed) {
        if (!live.has(pane)) this.forgetSeat(pane);
      }

      // S19: every running tmux seat gets a ladder binding; undeclared seats are
      // auto-declared from their runtime's inventory (claude authoritative standing,
      // codex hooks-at-trial, generic sampling floor) — production-complete without
      // touching the launch machinery.
      for (const r of tmuxRows) {
        const known = this.ladder.get(r.nodeId);
        if (known?.inventory == null || known.sessionName !== r.sessionName) {
          this.declareRungInventory(
            { seatNodeId: r.nodeId, sessionName: r.sessionName },
            runtimeRungInventory(r.runtime),
          );
        }
      }

      // One tmux call reads every session's window activity for this tick; a seat missing from it (or no
      // batch at all) falls back to its own read, exactly as before.
      let batch: Map<string, number> | null = null;
      let listed: Set<string> | null = null;
      if (tmuxRows.length > 0 && this.tmux.readSessionWindowSnapshot) {
        // A fresh read; it is also the snapshot the other poll loops reuse this tick (OF-176).
        try {
          const snapshot = await this.tmux.readSessionWindowSnapshot(0);
          batch = snapshot?.activity ?? null;
          listed = snapshot?.sessions ?? null;
        } catch { batch = null; listed = null; }
      } else if (tmuxRows.length > 0 && this.tmux.readAllSessionWindowActivity) {
        try { batch = await this.tmux.readAllSessionWindowActivity(); } catch { batch = null; }
      }
      // Best-effort: a single seat's failure does not crash the loop.
      await Promise.all(tmuxRows.map(async (r) => {
        try { await this.observeSeat(r.sessionName, undefined, batch, listed); } catch { /* swallow */ }
      }));
    } finally {
      this.sweeping = false;
    }
  }

  private timer: ReturnType<typeof setInterval> | null = null;

  /**
   * Start the scheduler. Polls every running tmux-bound seat once per
   * `intervalMs`. Idempotent — calling twice is a no-op.
   */
  start(seats: Pick<SeatInventoryFacts, "activitySamplingSeats">, intervalMs: number = DEFAULT_POLL_INTERVAL_MS): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      runTimerTask("seat-activity", () => {
        this.reArbitrateAllSeats();
        return this.pollAllRunningTmuxSeats(seats);
      });
    }, intervalMs);
    this.timer.unref();
  }

  /** Stop the scheduler. Safe to call before start or multiple times. */
  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  // ── S19 (OPR.0.5.5.19): the ranked evidence ladder above the sampler ──
  // The non-inference contract is UNCHANGED: nothing below reads queue/assignment
  // state; the parked join lives in the parked-query surface, never here.

  private readonly ladder: Map<string, SeatLadderState> = new Map();
  private readonly sessionToSeat: Map<string, NodeId> = new Map();
  private readonly healthListeners: ((event: RungHealthEvent) => void)[] = [];
  private readonly samplerSeqBySession: Map<string, number> = new Map();
  /** workspaces-43k2.63 F426: the lifecycle-hooks rung's per-source seq, per seat and hook source (it was a route-module global). */
  private readonly hookSeqBySource: Map<string, number> = new Map();

  /** An adapter (or an occupant swap) declares which rungs this seat's sources staff.
   *  The binding ties the durable seat nodeId to its current pane/session name so the
   *  internal sampler can feed the window-sampling rung for this seat. */
  declareRungInventory(
    binding: { seatNodeId: NodeId; sessionName: SessionName },
    inventory: AdapterRungInventory,
  ): void {
    const prior = this.ladder.get(binding.seatNodeId);
    if (prior && prior.sessionName !== binding.sessionName) this.forgetSeat(prior.sessionName);
    const seat = this.seatLadder(binding.seatNodeId, binding.sessionName);
    seat.sessionName = binding.sessionName;
    seat.retired = false;
    this.sessionToSeat.set(binding.sessionName, binding.seatNodeId);
    seat.inventory = inventory;
    seat.trust.clear();
    for (const decl of inventory.rungs) seat.trust.set(decl.rung, decl.initialTrust);
    seat.promotion.clear();
    seat.runnerLiveness = null; // a (re)declared seat earns its liveness again from its own runner
    seat.livenessDegraded = false;
    this.arbitrate(seat);
  }

  /** The lifecycle-hooks rung's ingest (workspaces-43k2.63 F426): a recorded hook activity becomes evidence here, with
   *  its per-source seq minted by the oracle for every recorded activity, unknown included. Unknown is noise and reports nothing. */
  reportHookActivity(hook: {
    seatNodeId: NodeId;
    sessionName: SessionName;
    runtime: string | null;
    activity: AgentActivity;
    currentSession: { status: string; sessionName: SessionName } | null;
    suppliedSessionName: string | null;
    latestReason: string | null;
  }): void {
    // A recorded historical hook remains in the store, but it cannot staff the
    // current occupant's ladder or restore its rung inventory.
    if (hook.currentSession?.status !== "running" || hook.currentSession.sessionName !== hook.sessionName
      || (hook.suppliedSessionName && hook.suppliedSessionName !== hook.sessionName)
      || (hook.activity.generation != null && hook.latestReason === "generation_mismatch")) return;
    if (!this.hasRungInventory(hook.seatNodeId, hook.sessionName)) {
      this.declareRungInventory({ seatNodeId: hook.seatNodeId, sessionName: hook.sessionName }, runtimeRungInventory(hook.runtime));
    }
    const key = `${hook.seatNodeId}:${hook.runtime ?? "unknown-runtime"}:hooks`;
    const seq = (this.hookSeqBySource.get(key) ?? 0) + 1;
    this.hookSeqBySource.set(key, seq);
    const evidence = evidenceFromHookActivity({ ...hook, seq });
    if (evidence) this.reportEvidence(evidence);
  }

  /** Adapters push rung evidence (hooks, self-report, chrome, sampling). Per-source
   *  monotonic seq: stale or reordered reports are dropped — a late lower-seq event
   *  never revives an idle seat (the SubagentStop class at the service layer). */
  reportEvidence(evidence: ActivityEvidence): void {
    const seat = this.seatLadder(evidence.seatNodeId, evidence.sessionName);
    if (seat.retired || seat.sessionName !== evidence.sessionName) return;
    this.sessionToSeat.set(evidence.sessionName, evidence.seatNodeId);
    const prior = seat.sources.get(evidence.sourceId);
    if (prior && evidence.seq <= prior.latest.seq) return; // stale/reordered — dropped
    seat.sources.set(evidence.sourceId, {
      latest: evidence,
      latestActivity: evidence.activity !== undefined ? evidence : prior?.latestActivity ?? null,
    });
    this.measureTrialAgreement(seat, evidence);
    this.arbitrate(seat);
  }

  /** A handover/generation swap: its OWN visible event, never an activity transition.
   *  Evidence, debounce, contradiction and promotion state are cleared; every known
   *  rung's trust drops to `absent` until the successor's adapter RE-DECLARES its
   *  inventory (AM-1 corollary: a successor never inherits rung authority). */
  declareOccupantSwap(seatNodeId: NodeId, generation: OccupantGeneration): void {
    const seat = this.ladder.get(seatNodeId);
    if (!seat) return;
    seat.sources.clear();
    seat.pendingIdle = null;
    seat.contradictionSinceMs = null;
    seat.promotion.clear();
    for (const rung of seat.trust.keys()) seat.trust.set(rung, "absent");
    seat.inventory = null;
    seat.runnerLiveness = null;
    seat.livenessDegraded = false;
    const at = instantOf(new Date(this.clock.now()));
    seat.arbitrated = {
      ...seat.arbitrated,
      activity: "unknown",
      needsInput: { count: 0, reason: null },
      needsInputEvidence: null,
      decidedBy: null,
      seq: seat.arbitrated.seq + 1, // the swap IS a visible event
      changedAt: at,
      rungs: this.rungsView(seat),
      lastSwap: { generation, at },
    };
    this.resolveWaiters(seat);
    this.emitActivityChanged(seat); // the swap is a visible push too
  }

  /** Whether this seat currently has a DECLARED rung inventory (a swap clears it —
   *  the successor must re-declare before its rungs regain any trust). When supplied,
   *  sessionName also verifies the inventory belongs to that current session. */
  hasRungInventory(seatNodeId: NodeId, sessionName?: SessionName): boolean {
    const seat = this.ladder.get(seatNodeId);
    return seat?.inventory != null && (sessionName === undefined || seat.sessionName === sessionName);
  }

  /** Resolve by CURRENT session name (projection convenience) — state itself stays
   *  keyed by the durable seat nodeId. */
  getSeatStateBySession(sessionName: string): ArbitratedSeatState | null {
    const seatNodeId = this.sessionToSeat.get(sessionName);
    return seatNodeId ? this.getSeatState(seatNodeId) : null;
  }

  /** Re-evaluate time-bound evidence independently of the sampler's I/O. */
  reArbitrateAllSeats(): void {
    for (const seat of this.ladder.values()) {
      if (!seat.retired) this.arbitrate(seat);
    }
  }

  /** The arbitrated, seat-keyed state every surface renders from. */
  getSeatState(seatNodeId: NodeId): ArbitratedSeatState | null {
    return this.ladder.get(seatNodeId)?.arbitrated ?? null;
  }

  /** Wait-after-seq read primitive (T1 seam, exposed not consumed here): resolves when
   *  the arbitrated seq passes `afterSeq` (a fast pass-through transition still
   *  satisfies the wait — the lost-wakeup guard). Timeout resolves null, never throws. */
  waitForSeatState(
    seatNodeId: NodeId,
    opts: { afterSeq: number; timeoutMs: number },
  ): Promise<ArbitratedSeatState | null> {
    const seat = this.ladder.get(seatNodeId);
    if (!seat) return Promise.resolve(null);
    if (seat.arbitrated.seq > opts.afterSeq) return Promise.resolve(seat.arbitrated);
    return new Promise((resolve) => {
      const waiter: SeatWaiter = {
        afterSeq: opts.afterSeq,
        resolve,
        timer: setTimeout(() => {
          seat.waiters = seat.waiters.filter((w) => w !== waiter);
          resolve(null);
        }, opts.timeoutMs),
      };
      if (typeof waiter.timer === "object" && "unref" in waiter.timer) waiter.timer.unref();
      seat.waiters.push(waiter);
    });
  }

  /** Rung-health transitions (AM-1): degradations and promotions are VISIBLE, never silent. */
  onRungHealth(listener: (event: RungHealthEvent) => void): void {
    this.healthListeners.push(listener);
  }

  private seatLadder(seatNodeId: NodeId, sessionName: string): SeatLadderState {
    let seat = this.ladder.get(seatNodeId);
    if (!seat) {
      seat = {
        sessionName,
        retired: false,
        inventory: null,
        sources: new Map(),
        trust: new Map(),
        promotion: new Map(),
        contradictionSinceMs: null,
        pendingIdle: null,
        runnerLiveness: null,
        livenessDegraded: false,
        waiters: [],
        arbitrated: {
          seatNodeId,
          activity: "unknown",
          needsInput: { count: 0, reason: null },
          needsInputEvidence: null,
          decidedBy: null,
          seq: 0,
          changedAt: new Date(this.clock.now()).toISOString(),
          rungs: [],
          lastSwap: null,
        },
      };
      this.ladder.set(seatNodeId, seat);
    }
    return seat;
  }

  /** Trust for a rung: declared trust when an inventory exists; without a declaration
   *  the generic tmux floor (window-sampling) is authoritative and everything else is
   *  identity-only — partial-coverage honesty by default. */
  private rungTrust(seat: SeatLadderState, rung: EvidenceRungId): RungTrust {
    const declared = seat.trust.get(rung);
    if (declared) return declared;
    if (seat.inventory) return "absent"; // declared inventory, undeclared rung
    return rung === "window-sampling" ? "authoritative" : "identity-only";
  }

  /** Latest evidence for a rung. kind "activity" returns the newest ACTIVITY-BEARING
   *  evidence — a needs-input-only event from the same source (e.g. PermissionRequest
   *  mid-turn) must not erase what the source last said about working/idle. */
  private latestByRung(
    seat: SeatLadderState,
    rung: EvidenceRungId,
    kind: "any" | "activity" = "any",
  ): ActivityEvidence | null {
    let best: ActivityEvidence | null = null;
    for (const entry of seat.sources.values()) {
      const evd = kind === "activity" ? entry.latestActivity : entry.latest;
      if (evd?.rung !== rung) continue;
      if (!best || evd.seq > best.seq) best = evd;
    }
    return best;
  }

  /** AM-2: a TRIAL rung's evidence is measured against the current authoritative
   *  CANDIDATE value (raw ladder decision, pre-debounce) — evidence against evidence,
   *  never against the debounced display. Enough agreements over at least the minimum
   *  window promote the rung to authoritative, visibly. */
  private measureTrialAgreement(seat: SeatLadderState, evidence: ActivityEvidence): void {
    if (evidence.activity === undefined) return;
    if (this.rungTrust(seat, evidence.rung) !== "trial") return;
    const authority = this.rawCandidate(seat, { excludeRung: evidence.rung });
    if (authority?.activity === undefined) return;
    const entry = seat.promotion.get(evidence.rung) ?? { agreements: 0, firstAgreementAtMs: null };
    if (authority.activity === evidence.activity) {
      entry.agreements += 1;
      entry.firstAgreementAtMs ??= new Date(this.clock.now()).getTime();
      const spanMs = new Date(this.clock.now()).getTime() - entry.firstAgreementAtMs;
      if (entry.agreements >= RUNG_PROMOTION_AGREEMENT_COUNT && spanMs >= RUNG_PROMOTION_MIN_WINDOW_MS) {
        seat.trust.set(evidence.rung, "authoritative");
        this.emitRungHealth(seat, evidence.rung, evidence.sourceId, "trial", "authoritative",
          `promoted: ${String(entry.agreements)} agreeing observations over ${String(Math.round(spanMs / 60000))}min (threshold ${String(RUNG_PROMOTION_AGREEMENT_COUNT)} over ${String(Math.round(RUNG_PROMOTION_MIN_WINDOW_MS / 60000))}min)`);
        seat.promotion.delete(evidence.rung);
        return;
      }
    } else {
      entry.agreements = 0; // agreement must be consecutive within the measured window
      entry.firstAgreementAtMs = null;
    }
    seat.promotion.set(evidence.rung, entry);
  }

  /** The raw ladder decision for working/idle: highest authoritative rung with usable,
   *  in-window evidence. Hook evidence is TIME-BOUNDED (the one rung that does not
   *  self-date its lifecycle) — expired hook evidence falls through, never errors. Evidence
   *  that states its own bound (staleAfterMs) falls through the same way once past it. */
  private rawCandidate(seat: SeatLadderState, opts: { excludeRung?: EvidenceRungId } = {}): ActivityEvidence | null {
    const nowMs = new Date(this.clock.now()).getTime();
    for (const rung of EVIDENCE_RUNG_RANK) {
      if (rung === opts.excludeRung) continue;
      if (this.rungTrust(seat, rung) !== "authoritative") continue;
      const evd = this.latestByRung(seat, rung, "activity");
      if (evd?.activity === undefined) continue;
      if (rung === "lifecycle-hooks" && !hookHoldsAuthority(seat, evd, nowMs)) continue;
      if (evd.staleAfterMs !== undefined && nowMs - Date.parse(evd.observedAt) > evd.staleAfterMs) continue;
      return evd;
    }
    return null;
  }

  private emitRungHealth(
    seat: SeatLadderState,
    rung: EvidenceRungId,
    sourceId: string,
    from: RungTrust,
    to: RungTrust,
    reason: string,
  ): void {
    const event: RungHealthEvent = {
      seatNodeId: seat.arbitrated.seatNodeId,
      rung,
      sourceId,
      from,
      to,
      reason,
      at: new Date(this.clock.now()).toISOString(),
    };
    for (const listener of this.healthListeners) listener(event);
    this.eventBus?.emit({ type: "seat.rung_health", ...event });
  }

  /** workspaces-knd (AM-1): a hook rung bounded by its runner's liveness degrades to identity-only, VISIBLY, the moment
   *  that liveness is stale or the runner recorded its exit: a dead runner's last hook is never left deciding (nor its
   *  needs-input counting). Liveness that comes back restores it, visibly. No answer yet changes nothing: the window applies. */
  private applyRunnerLiveness(seat: SeatLadderState): void {
    const liveness = seat.runnerLiveness;
    if (!liveness || !hooksBoundByRunnerLiveness(seat)) return;
    const nowMs = new Date(this.clock.now()).getTime();
    const alive = runnerAlive(liveness, nowMs);
    const trust = this.rungTrust(seat, "lifecycle-hooks");
    if (!alive && trust === "authoritative") {
      seat.trust.set("lifecycle-hooks", "identity-only");
      seat.livenessDegraded = true;
      const reason = liveness.exited
        ? "runner recorded its exit: its last hook state is no longer held"
        : `runner liveness stale: last alive stamp ${String(Math.round((nowMs - Date.parse(liveness.observedAt)) / 1000))}s ago, `
          + `believed for ${String(Math.round(liveness.staleAfterMs / 1000))}s: its last hook state is no longer held`;
      this.emitRungHealth(seat, "lifecycle-hooks", liveness.sourceId, "authoritative", "identity-only", reason);
    } else if (alive && seat.livenessDegraded && trust === "identity-only") {
      seat.trust.set("lifecycle-hooks", "authoritative");
      seat.livenessDegraded = false;
      this.emitRungHealth(seat, "lifecycle-hooks", liveness.sourceId, "identity-only", "authoritative",
        "runner liveness restored: a fresh alive stamp");
    }
  }

  /** AM-1: persistent cross-rung contradiction (hook claims working while a lower
   *  authoritative rung sees idle-at-prompt beyond the stated window) degrades the hook
   *  rung to identity-only, VISIBLY — arbitration can never make a silently-dead source
   *  authoritative. */
  private checkContradiction(seat: SeatLadderState): void {
    if (this.rungTrust(seat, "lifecycle-hooks") !== "authoritative") return;
    const hook = this.latestByRung(seat, "lifecycle-hooks", "activity");
    const sampler = this.latestByRung(seat, "window-sampling", "activity");
    const nowMs = new Date(this.clock.now()).getTime();
    const hookFresh = hook?.activity !== undefined && hookHoldsAuthority(seat, hook, nowMs);
    const contradicts = hookFresh && hook.activity === "working"
      && sampler?.activity === "idle-at-prompt"
      && this.rungTrust(seat, "window-sampling") === "authoritative";
    if (!contradicts) {
      seat.contradictionSinceMs = null;
      return;
    }
    if (seat.contradictionSinceMs === null) {
      seat.contradictionSinceMs = nowMs;
      return;
    }
    if (nowMs - seat.contradictionSinceMs > CROSS_RUNG_CONTRADICTION_WINDOW_MS) {
      seat.trust.set("lifecycle-hooks", "identity-only");
      seat.contradictionSinceMs = null;
      this.emitRungHealth(seat, "lifecycle-hooks", hook.sourceId, "authoritative", "identity-only",
        `cross-rung contradiction: hook claims working while window-sampling sees idle-at-prompt beyond ${String(CROSS_RUNG_CONTRADICTION_WINDOW_MS / 1000)}s — degraded to identity-only (a silently-dropping source can never stay authoritative)`);
    }
  }

  private rungsView(seat: SeatLadderState): ArbitratedSeatState["rungs"] {
    const rungIds: Set<EvidenceRungId> = new Set();
    if (seat.inventory) for (const d of seat.inventory.rungs) rungIds.add(d.rung);
    for (const r of seat.trust.keys()) rungIds.add(r);
    return [...rungIds].map((rung) => {
      const evd = this.latestByRung(seat, rung);
      return {
        rung,
        sourceId: evd?.sourceId ?? `${seat.inventory?.adapterId ?? "undeclared"}:${rung}`,
        trust: this.rungTrust(seat, rung),
        lastEvidenceAt: evd?.observedAt ?? null,
      };
    });
  }

  /** Recompute the arbitrated state. Debounce: a sampling-decided working→idle
   *  transition holds until the stated consecutive idle observations or the hard cap;
   *  an authoritative turn boundary (hooks/self-report idle) or idle chrome publishes
   *  instantly. Chosen against our 1Hz/3s cadence: the 3s silence window already
   *  absorbs sub-3s lulls; the 2-tick arbitration debounce absorbs the
   *  window-boundary flap. */
  private arbitrate(seat: SeatLadderState): void {
    this.applyRunnerLiveness(seat);
    this.checkContradiction(seat);
    const candidate = this.rawCandidate(seat);
    let nextActivity: ActivityValue = candidate?.activity ?? "unknown";
    let decidedBy: EvidenceRungId | null = candidate?.rung ?? null;

    // Debounce bookkeeping runs on the SAMPLING OBSERVATIONS themselves (regardless of
    // which rung currently decides): consecutive idle observations while the arbitrated
    // state is working accumulate; any sampling `working` resets. The hold applies only
    // when sampling would DECIDE the flip — an authoritative turn boundary (hooks or
    // self-report idle) or idle chrome bypasses instantly.
    const nowMs = new Date(this.clock.now()).getTime();
    const sampling = this.latestByRung(seat, "window-sampling");
    if (seat.arbitrated.activity === "working" && sampling?.activity === "idle-at-prompt") {
      if (!seat.pendingIdle) {
        seat.pendingIdle = { sinceMs: nowMs, ticks: 1, lastSeq: sampling.seq };
      } else if (sampling.seq > seat.pendingIdle.lastSeq) {
        seat.pendingIdle.ticks += 1;
        seat.pendingIdle.lastSeq = sampling.seq;
      }
    } else if (sampling?.activity === "working" || seat.arbitrated.activity !== "working") {
      seat.pendingIdle = null;
    }
    if (candidate?.rung === "window-sampling" && candidate.activity === "idle-at-prompt"
        && seat.arbitrated.activity === "working" && seat.pendingIdle) {
      const capped = nowMs - seat.pendingIdle.sinceMs >= SAMPLING_IDLE_DEBOUNCE_CAP_MS;
      if (seat.pendingIdle.ticks < SAMPLING_IDLE_DEBOUNCE_TICKS && !capped) {
        nextActivity = "working"; // held — the mid-turn lull must not flip the state
        decidedBy = seat.arbitrated.decidedBy;
      } else {
        seat.pendingIdle = null;
      }
    }

    // needs-input: visible chrome, then self-report while it is live, then hooks.
    // Hooks carry it when a PermissionRequest-class event fired and the next turn boundary
    // clears it. NOT time-bounded like working/idle hook authority — an unanswered block
    // persisting is exactly the founder-observed park cause and must stay visible.
    // workspaces-bode: a live self-report claim outranks hooks, as it does for working/idle.
    // A runtime that reports its own dialog state observes the approval clear the moment the
    // call runs; a hook rung with no per-tool event (Codex) would hold the count until Stop.
    // Live: the latest self-report evidence makes a needs-input claim and is inside its own
    // bound (staleAfterMs). An answer without a claim (Claude's pid.json busy) leaves hooks deciding.
    // The answer records which evidence supplied it: a default zero (no authoritative rung
    // reported needs-input) is not an observed clear.
    const chrome = this.latestByRung(seat, "needs-input-chrome");
    const hooksEv = this.latestByRung(seat, "lifecycle-hooks");
    const selfEv = this.latestByRung(seat, "self-report");
    const selfLive = selfEv?.needsInput !== undefined
      && (selfEv.staleAfterMs === undefined || nowMs - Date.parse(selfEv.observedAt) <= selfEv.staleAfterMs);
    const decider =
      chrome?.needsInput && this.rungTrust(seat, "needs-input-chrome") === "authoritative"
        ? chrome
        : selfLive && this.rungTrust(seat, "self-report") === "authoritative"
          ? selfEv
          : hooksEv?.needsInput && this.rungTrust(seat, "lifecycle-hooks") === "authoritative"
            ? hooksEv
            : null;
    const needsInput: NeedsInputShape = decider?.needsInput ?? { count: 0, reason: null };
    const needsInputEvidence = decider ? { rung: decider.rung, observedAt: decider.observedAt } : null;

    // Which rung answers is part of the answer: default zero → observed zero changes what
    // consumers may conclude, so it advances seq and pushes like a count change.
    const changed = nextActivity !== seat.arbitrated.activity
      || needsInput.count !== seat.arbitrated.needsInput.count
      || needsInput.reason !== seat.arbitrated.needsInput.reason
      || (needsInputEvidence?.rung ?? null) !== (seat.arbitrated.needsInputEvidence?.rung ?? null);
    seat.arbitrated = {
      ...seat.arbitrated,
      activity: nextActivity,
      needsInput,
      needsInputEvidence,
      decidedBy,
      seq: changed ? seat.arbitrated.seq + 1 : seat.arbitrated.seq,
      changedAt: changed ? new Date(this.clock.now()).toISOString() : seat.arbitrated.changedAt,
      rungs: this.rungsView(seat),
    };
    if (changed) {
      this.resolveWaiters(seat);
      this.emitActivityChanged(seat);
    }
  }

  /** AM-R18 push substrate: a change notification (identity + seq) onto the bus — the
   *  SSE stream relays it; consumers REHYDRATE from the projection, so the push itself
   *  never carries derived vocabulary (no second activity mechanism by construction). */
  private emitActivityChanged(seat: SeatLadderState): void {
    this.eventBus?.emit({
      type: "seat.activity_changed",
      seatNodeId: seat.arbitrated.seatNodeId,
      sessionName: seat.sessionName,
      seq: seat.arbitrated.seq,
      at: seat.arbitrated.changedAt,
    });
  }

  private resolveWaiters(seat: SeatLadderState): void {
    const ready = seat.waiters.filter((w) => seat.arbitrated.seq > w.afterSeq);
    seat.waiters = seat.waiters.filter((w) => seat.arbitrated.seq <= w.afterSeq);
    for (const w of ready) {
      clearTimeout(w.timer);
      w.resolve(seat.arbitrated);
    }
  }
}

interface SeatWaiter {
  afterSeq: number;
  resolve: (s: ArbitratedSeatState | null) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface NeedsInputShape {
  count: number;
  reason: string | null;
}

interface SeatLadderState {
  sessionName: string;
  retired: boolean;
  inventory: AdapterRungInventory | null;
  sources: Map<string, { latest: ActivityEvidence; latestActivity: ActivityEvidence | null }>;
  trust: Map<EvidenceRungId, RungTrust>;
  promotion: Map<EvidenceRungId, { agreements: number; firstAgreementAtMs: number | null }>;
  contradictionSinceMs: number | null;
  pendingIdle: { sinceMs: number; ticks: number; lastSeq: number } | null;
  /** workspaces-knd: the runner's last liveness answer, for a seat whose hook rung it bounds; null = none yet. */
  runnerLiveness: RunnerLiveness | null;
  /** True while the hook rung is identity-only BECAUSE its runner's liveness lapsed (so liveness may restore it; a
   *  contradiction degradation is not undone by liveness). */
  livenessDegraded: boolean;
  waiters: SeatWaiter[];
  arbitrated: ArbitratedSeatState;
}

/** workspaces-knd: whether this seat's declared hook rung is bounded by its runner's liveness, not the hook window. */
function hooksBoundByRunnerLiveness(seat: SeatLadderState): boolean {
  return seat.inventory?.rungs.some((r) => r.rung === "lifecycle-hooks" && r.authorityBound === "runner-liveness") === true;
}

/** A runner is alive while its last alive stamp is inside its own bound and it has not recorded its exit. */
function runnerAlive(liveness: RunnerLiveness, nowMs: number): boolean {
  return !liveness.exited && nowMs - Date.parse(liveness.observedAt) <= liveness.staleAfterMs;
}

/** Whether a hook may still decide working/idle: held while its runner is alive where liveness bounds the rung; otherwise
 *  (or with no liveness answer yet) for HOOK_AUTHORITY_WINDOW_MS after it was observed. */
function hookHoldsAuthority(seat: SeatLadderState, hook: ActivityEvidence, nowMs: number): boolean {
  if (hooksBoundByRunnerLiveness(seat) && seat.runnerLiveness && runnerAlive(seat.runnerLiveness, nowMs)) return true;
  return nowMs - Date.parse(hook.observedAt) <= HOOK_AUTHORITY_WINDOW_MS;
}

// S19 arbitration constants — chosen against OUR 1Hz poll / 3s silence window (the SPEC
// requires the numbers recorded; rationale in the GREEN commit + reference doc):
/** Hook evidence older than this no longer decides working/idle (time-bounded authority). */
export const HOOK_AUTHORITY_WINDOW_MS = 15_000;
/** Persistent hook-vs-sampler contradiction beyond this window degrades the hook rung. */
export const CROSS_RUNG_CONTRADICTION_WINDOW_MS = 10_000;
/** Sampling-decided working→idle needs this many consecutive idle evaluations… */
export const SAMPLING_IDLE_DEBOUNCE_TICKS = 2;
/** …bounded by this hard cap; authoritative turn boundaries and idle chrome bypass instantly. */
export const SAMPLING_IDLE_DEBOUNCE_CAP_MS = 2_500;
/** AM-2 promotion: a trial rung earns authority after this many agreeing observations… */
export const RUNG_PROMOTION_AGREEMENT_COUNT = 50;
/** …spread over at least this window of production time. */
export const RUNG_PROMOTION_MIN_WINDOW_MS: number = 60 * 60 * 1000;
