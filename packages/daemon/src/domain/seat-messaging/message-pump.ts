import { parseFarSeat, UNBOUND_REMOTE_CLOSED_REASON } from "./far-seat.js";
import type { NodeId } from "../node-id.js";
import { targetNodeAtAdmission, type TargetNode } from "./target-node.js";
import { partId } from "./long-message.js";
import { PREVIOUS_OCCUPANT_LABEL } from "./message-label.js";
import { messageId, type GateLookup, type GateLookupMode, type GateRecord, type LastHopResult, type MessageId, type SeatGate, type SeatMessage } from "./ports.js";
import { MESSAGE_LANES, type MessageAcceptInput, type MessageOutcome, type SeatMessages, type StoredMessage } from "./message-store.js";
import type { HeldMessages, MessageObligations, SeatDirectory, SeatMessagingPorts, SenderReturn } from "./pump-ports.js";
import { HC_HELD_SEND_CAP_MS, TRANSPORT_MARGIN_MS } from "../../transport-budget.js";
import type { Supersession } from "./supersession.js";
import type { Clock } from "../time-values.js";
import type { SleepPort, TimerHandle, TimerPort } from "../timer-edge.js";
import { WAKE_INTENT_PREFIX } from "../outbox-handler.js";
import { ATTEMPT_BACKOFF_MS, PUMP_PAUSE_RECHECK_MS, PUMP_TICK_MS } from "./pump-timing.js";

/**
 * The pump (census-delivery-guarantees-20261101, part 2): the one retry owner. One timer; per seat, only the oldest open message, one
 * attempt at a time; every decision read from the row, so a restart resumes where the database says. An attempt is free because the
 * gate drops a repeat, so nothing here works out what happened to a send, and nothing here ever needs a person: a row leaves only on a
 * gate record, or when its target node is removed or its seat is gone for good. A same-node occupant change keeps the labelled successor behavior.
 *
 * The values are the design's, to be tuned on M7.
 */
export { PREVIOUS_OCCUPANT_LABEL };
export { ATTEMPT_BACKOFF_MS, PUMP_PAUSE_RECHECK_MS, PUMP_TICK_MS };
/** How often a waiter reads its row. */
const AWAIT_POLL_MS = 100;

export interface MessagePumpTiming { tickMs: number; pauseRecheckMs: number; backoffMs: readonly number[] }

export interface MessagePumpDeps {
  store: SeatMessages;
  ports: SeatMessagingPorts;
  directory: SeatDirectory;
  held: HeldMessages;
  senders: SenderReturn;
  /** Absent: every message is wanted until a gate records it. */
  obligations?: MessageObligations | undefined;
  retiredTargets?: import("./retired-target-handler.js").RetiredTargetHandler | undefined;
  clock: Clock;
  /** Injectable async sleep seam for awaitReceived polling (workspaces-h0tmy, F220). */
  sleep: SleepPort;
  /** Injectable timer port for pump tick interval scheduling (workspaces-h0tmy, F220). */
  timers: TimerPort;
  timing?: Partial<MessagePumpTiming> | undefined;
  log?: (line: string) => void;
}

/** The wait after `attemptsMade` attempts. */
export function nextAttemptDelayMs(attemptsMade: number, backoffMs: readonly number[] = ATTEMPT_BACKOFF_MS): number {
  const delay = backoffMs[Math.min(attemptsMade, backoffMs.length) - 1];
  if (delay === undefined) {
    throw new Error(`nextAttemptDelayMs: invalid attemptsMade=${String(attemptsMade)} for backoffMs length ${String(backoffMs.length)}`);
  }
  return delay;
}

type Visit = "next" | "stop" | "uncertain";

/** Older rows have no cap-based deadline; bounded rows carry one in nextAttemptAtMs. */
function isUnknownDelivery(message: StoredMessage): boolean {
  return message.lastRefusal === "delivery_outcome_unknown" || message.lastRefusal === "delivery_outcome_unknown:bounded";
}

/** An accepted message's id, and what its replace key superseded (workspaces-eb1z.1). */
export interface PumpAccepted {
  readonly id: MessageId;
  readonly supersession: Supersession | null;
}

export class MessagePump {
  private readonly deps: MessagePumpDeps;
  private readonly timing: MessagePumpTiming;
  private readonly clock: Clock;
  private readonly sleep: SleepPort;
  private readonly timers: TimerPort;
  private readonly log: (line: string) => void;
  /** Seats with a pass running, and how it ends. It guards this process only: across a restart, the row's committed next time does the same job. */
  private readonly inFlight: Map<string, Promise<void>> = new Map();
  /** Seats whose content lane is held, and by how many. In memory by design: see `MessageHandOff.holdContentLane`. */
  private readonly contentLaneHolds: Map<string, number> = new Map();
  private timer: TimerHandle | null = null;
  private stopped = false;

  constructor(deps: MessagePumpDeps) {
    this.deps = deps;
    this.timing = { tickMs: PUMP_TICK_MS, pauseRecheckMs: PUMP_PAUSE_RECHECK_MS, backoffMs: ATTEMPT_BACKOFF_MS, ...deps.timing };
    this.clock = deps.clock;
    this.sleep = deps.sleep;
    this.timers = deps.timers;
    this.log = deps.log ?? ((line) => { console.warn(`[message-pump] ${line}`); });
  }

  private nowMs(): number {
    return Date.parse(this.clock.now());
  }

  /** At boot: a pass at once, then the one timer. It does not keep the process alive. */
  start(): void {
    this.stopped = false;
    this.deps.retiredTargets?.sweep();
    void this.tick();
    this.timer = this.timers.repeat(() => { void this.tick(); }, this.timing.tickMs);
  }

  stop(): void {
    this.stopped = true;
    this.timer?.cancel();
    this.timer = null;
  }

  /** Commits the message (invariant 1) and starts a pass, so a first attempt does not wait for the timer. Idempotent on the id. */
  accept(input: MessageAcceptInput & { freezeBody?: boolean }, target?: TargetNode): PumpAccepted {
    // Read before: a superseded head may have text in the seat's spool, which goes with it, as a cancelled head's does. Another row's never does.
    const headBefore = input.replaceKey === undefined ? null : this.deps.store.headOf(input.seat)?.id ?? null;
    const accepted = this.deps.store.accept(input, target ?? targetNodeAtAdmission(this.deps.directory, input.seat));
    if (headBefore !== null && accepted.supersession?.superseded.includes(headBefore)) this.forgetText(input.seat);
    void this.ask(input.seat);
    return { id: messageId(accepted.id), supersession: accepted.supersession };
  }

  targetAtAdmission(seat: string): TargetNode { return targetNodeAtAdmission(this.deps.directory, seat); }

  /** Waits up to `waitMs` for the message to end, then says where it stands. `open` is not a failure: the pump goes on. */
  async awaitReceived(id: MessageId, waitMs: number): Promise<MessageOutcome> {
    const start = this.nowMs();
    let sleptMs = 0;
    for (;;) {
      const outcome = this.deps.store.outcomeOf(id);
      const elapsed = Math.max(this.nowMs() - start, sleptMs);
      if (outcome !== "open" || elapsed >= waitMs) return outcome;
      const step = Math.min(AWAIT_POLL_MS, Math.max(waitMs - elapsed, 1));
      await this.sleep(step);
      sleptMs += step;
    }
  }

  /** Ends a row nobody should still deliver. False when it was not open. Only the head can have text in the seat's spool. */
  cancel(id: MessageId, reason: string, actor: string | null = null): boolean {
    const seat = this.deps.store.seatOf(id);
    const head = seat === null ? null : this.deps.store.headOf(seat);
    const at = this.clock.now();
    const cancelled = this.deps.retiredTargets ? this.deps.retiredTargets.cancel(id, reason, at, actor) : this.deps.store.cancel(id, reason, at, actor);
    if (cancelled && seat !== null && head?.id === id) this.forgetText(seat, head.targetNode);
    return cancelled;
  }

  private recordReceived(record: GateRecord, gateVersion: number): boolean {
    return this.deps.retiredTargets ? this.deps.retiredTargets.receive(record, gateVersion) : this.deps.store.recordReceived(record, gateVersion);
  }

  /** Lane 2 waits on `seat` until the returned function is called. Calling it again changes nothing. */
  holdContentLane(seat: string): () => void {
    this.contentLaneHolds.set(seat, (this.contentLaneHolds.get(seat) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const current = this.contentLaneHolds.get(seat);
      if (current === undefined) throw new Error(`content lane hold missing for seat ${seat}`);
      const left = current - 1;
      if (left > 0) this.contentLaneHolds.set(seat, left);
      else this.contentLaneHolds.delete(seat);
      void this.ask(seat);
    };
  }

  /** The timer's pass. A seat whose last pass is still running is skipped, so one slow hop holds up only its own seat. */
  tick(): Promise<void> {
    return this.pass((seat) => (this.inFlight.has(seat) ? Promise.resolve() : this.driveSeat(seat, false)));
  }

  /** A pass someone asked for, in the caller's context: a caller under a lifecycle lease has its own attempts made under that lease. Unlike the
   *  timer's, it is never skipped. A seat's running pass may be outside that lease, in which case it can only pause, so this one waits for it and
   *  then runs, and a pause does not make it wait out the recheck: a pause spent no attempt. It never shortens a backoff. It is for one seat: every
   *  other seat keeps its own recheck. */
  ask(only: string): Promise<void> {
    return this.pass(async (seat) => {
      if (seat !== only) return;
      while (this.inFlight.has(seat)) await this.inFlight.get(seat);
      await this.driveSeat(seat, true);
    });
  }

  private async pass(drive: (seat: string) => Promise<void>): Promise<void> {
    try {
      this.rejoinHeld();
      await Promise.all(this.deps.store.seatsWithOpenMessages().map(drive));
      // Other delivery paths may have closed a cohort's last sibling since the previous pass.
      this.deps.retiredTargets?.sweep();
    } catch (error) {
      if (!this.deps.store.isOpen) { this.stop(); return; }  // the daemon closed its database: nothing here can run again
      this.log(`pass failed: ${(error as Error).message}`);
    }
  }

  /** No message stays held waiting for a person: it leaves the guard when the guard lifts, and at once when its seat is gone for good
   *  (removed from a live rig per workspaces-k5id / Jim 2026-12-07, its rig archived, replaced, or never present on a live rig).
   *  A seat with no gate keeps its held rows while it lives, as it keeps everything else. */
  private rejoinHeld(): void {
    const at = this.clock.now();
    for (const held of this.deps.store.listHeld()) {
      const admitted: TargetNode | undefined = held.binding ? { kind: "node", nodeId: held.binding.nodeId } : undefined;
      const fate = this.deps.directory.fate(held.seat, held.binding ? { generation: held.binding.occupant, acceptedAt: null, admitted } : undefined);
      if (fate.kind === "gone" || fate.kind === "removed") { this.deps.store.adoptHeld(held.id, at, fate.kind === "removed" ? held.binding?.occupant ?? null : null); continue; }
      if (!this.deps.ports.gateFor(held.seat, admitted)) continue;
      const status = this.deps.held.status(held.binding, held.seat);
      if (status === "occupant_changed") this.deps.store.adoptHeld(held.id, at, held.binding?.occupant ?? "unknown");
      else if (status === "lifted") this.deps.store.adoptHeld(held.id, at, null);
    }
  }

  private driveSeat(seat: string, asked: boolean): Promise<void> {
    const running = this.walkSeat(seat, asked).finally(() => { this.inFlight.delete(seat); });
    this.inFlight.set(seat, running);
    return running;
  }

  private async walkSeat(seat: string, asked: boolean): Promise<void> {
    await Promise.resolve();  // so `inFlight` names this pass before any of it runs
    try {
      let passed = false;
      for (;;) {
        const head = this.stopped ? null : this.deps.store.headOf(seat);
        if (!head) return;
        // A bounded urgent send must expire even when the routine head cannot read its gate.
        const bounded = !passed && head.urgency === "routine" && head.attempts > 0 ? this.deps.store.urgentBehind(head) : null;
        if (bounded?.lastRefusal === "delivery_outcome_unknown:bounded") {
          passed = true;
          if (await this.visit(bounded, asked, undefined, true) !== "next") return;
          continue;
        }
        const visited = await this.visit(head, asked, () => {
          const pending = !passed && !this.stopped && head.urgency === "routine" && head.attempts > 0 ? this.deps.store.urgentBehind(head) : null;
          const urgent = pending?.lastRefusal === "delivery_outcome_unknown:bounded" ? pending : passed || this.stopped ? null : this.urgentPast(head, true);
          if (!urgent) return;
          passed = true;
          return this.visit(urgent, asked, undefined, true);
        });
        if (visited === "next") continue;
        if (visited === "uncertain") return;
        // workspaces-xzle: once a pass, an urgent row behind the head that stopped the pass gets its own visit.
        const urgent = passed || this.stopped ? null : this.urgentPast(head);
        passed = true;
        if (!urgent || await this.visit(urgent, asked) !== "next") return;
      }
    } catch (error) {
      this.log(`seat ${seat}: ${(error as Error).message}`);
    }
  }

  /** The urgent row that may pass `stopped`, or null. Only while `stopped` is still the head, and is a routine row already
   *  attempted (waiting for its record or its backoff), with no text in the seat's spool (a long row's parts are marked before its spool is
   *  written), and the hop says the urgent text puts none there. The head is never passed over for its own Enter: it stays the head, and goes
   *  when due (invariant 5). A head that changed during a visit ends the pass; the next pass starts from the new head. */
  private urgentPast(stopped: StoredMessage, includeUncertain = false): StoredMessage | null {
    const head = this.deps.store.headOf(stopped.seat);
    if (head?.id !== stopped.id) return null;
    if (head.urgency !== "routine" || head.attempts === 0 || head.parts !== null) return null;
    // The oldest open urgent row, attempted or not: one already attempted (typed or refused) may have its text on the screen, so it is not
    // passed again, and it holds every later urgent row, so urgent rows keep their order (verify-sec F1).
    const urgent = this.deps.store.urgentBehind(head);
    if (!urgent || (urgent.attempts !== 0 && !(includeUncertain && (isUnknownDelivery(urgent) || urgent.pauseReason === "guard_held")))) return null;
    const hop = this.deps.ports.hopFor(urgent.seat, urgent.targetNode);
    return hop?.goesWithoutSpool?.(this.seatMessage(this.deps.store.groupOf(urgent))) === true ? urgent : null;
  }

  /** Only an urgent Codex no-spool write enters the bounded path; other unknown writes keep their existing retry behavior. */
  private canBoundUnknown(message: StoredMessage): boolean {
    return message.urgency === "urgent" && this.deps.ports.hopFor(message.seat, message.targetNode)?.goesWithoutSpool?.(this.seatMessage(this.deps.store.groupOf(message))) === true;
  }

  private expireBounded(message: StoredMessage, now: number, fullChecked = true): Visit | undefined {
    if (message.lastRefusal !== "delivery_outcome_unknown:bounded") return undefined;
    if (message.nextAttemptAtMs === null) {
      this.deps.store.recordUnknown(message.id, now + HC_HELD_SEND_CAP_MS + TRANSPORT_MARGIN_MS);
      return "uncertain";
    }
    if (now < message.nextAttemptAtMs) return "uncertain";
    if (!fullChecked) return "uncertain";
    const detail = `outcome unknown after ${String(HC_HELD_SEND_CAP_MS + TRANSPORT_MARGIN_MS)}ms`;
    for (const row of this.deps.store.groupOf(message)) {
      if (!this.deps.store.expireUnknown(row.id, now, detail)) return "uncertain";
    }
    return "next";
  }

  private isAttemptDue(message: StoredMessage, asked: boolean, now: number): boolean {
    return message.nextAttemptAtMs === null || now >= message.nextAttemptAtMs || (asked && message.pauseReason !== null);
  }

  private settleRetired(message: StoredMessage): Visit | null {
    if (!message.pumpOwned || !this.deps.retiredTargets) return null;
    const fate = this.deps.directory.fate(message.seat, { generation: message.occupantGeneration, acceptedAt: message.acceptedAt, admitted: message.targetNode, previousOccupant: message.previousOccupant, guardNodeId: message.guardNodeId });
    const unwanted = this.unwantedReason(message);
    if (fate.kind !== "removed" && !(fate.kind === "gone" && (fate.removedFromRig !== undefined || message.id.startsWith(WAKE_INTENT_PREFIX)))) return null;
    const result = this.deps.retiredTargets.settle(message, unwanted, fate);
    if (result === "hold") return "stop";
    if (result === "settled") { this.forgetText(message.seat, message.targetNode); return "next"; }
    return null;
  }

  private async visit(message: StoredMessage, asked: boolean, beforeAttempt?: () => Promise<Visit> | undefined, urgentPrevisit = false): Promise<Visit> {
    const visitNow = this.nowMs();
    const retiredBeforeGate = this.settleRetired(message);
    if (retiredBeforeGate !== null) return retiredBeforeGate;
    const gate = this.deps.ports.gateFor(message.seat, message.targetNode);
    if (!gate) {
      const fate = message.pumpOwned ? this.deps.directory.fate(message.seat, { generation: message.occupantGeneration, acceptedAt: message.acceptedAt, admitted: message.targetNode, previousOccupant: message.previousOccupant, guardNodeId: message.guardNodeId }) : null;
      const unwanted = this.unwantedReason(message);
      if (fate && this.deps.retiredTargets && (unwanted !== null || fate.kind === "removed" || (fate.kind === "gone" && (fate.removedFromRig !== undefined || message.id.startsWith(WAKE_INTENT_PREFIX))))) {
        const result = this.deps.retiredTargets.settle(message, unwanted, fate);
        if (result === "settled") { this.forgetText(message.seat, message.targetNode); return "next"; }
        if (result === "hold") return "stop";
      }
      const bounded = this.expireBounded(message, visitNow);
      if (bounded !== undefined) return bounded;
      // Only a row the pump took can be ended when its target is gone or replaced.
      if (fate?.kind === "removed") return this.end(message, fate.reason, true, "target_replaced");
      if (fate?.kind === "gone") return this.end(message, fate.reason);
      // Null may mean an ambiguous name rather than a gateless seat. Hold that seat without ending or returning its rows.
      if (fate?.kind === "ambiguous" || this.deps.directory.fate(message.seat).kind === "ambiguous") {
        this.deps.store.recordGateUnavailable(message.id, this.nowMs() + this.timing.pauseRecheckMs, "target_ambiguous");
      }
      return "stop";
    }
    if (gate.family !== undefined) {
      for (const row of this.deps.store.groupOf(message)) {
        const retired = this.settleRetired(row);
        if (retired === "stop") return "stop";
        if (retired === null) this.deps.store.recordGateFamily?.(row.id, gate.family);
      }
    }
    const attemptDue = this.isAttemptDue(message, asked, visitNow);
    let lookup = await this.readGate(gate, message, attemptDue ? "full" : "record_only");
    const retiredAfterGate = this.settleRetired(message);
    if (retiredAfterGate !== null) return retiredAfterGate;
    let fullChecked = attemptDue;
    // First, ahead of the seat's fate: a record means the message arrived, whatever became of the seat since.
    if (lookup.kind === "ended") return this.end(message, lookup.reason);
    if (lookup.kind === "unverifiable") return this.deps.store.recordUnverifiable?.(message.id, lookup.reason, this.clock.now()) ? "next" : "stop";
    if (lookup.kind === "seen") {
      // Read first: the seat was sent the whole group, and a blocked repeat in its composer is that text.
      const sent = message.attempts > 1 ? this.deps.store.groupOf(message) : [];
      if (!this.recordReceived(lookup.record, gate.version)) return "stop";
      if (sent.length > 0) await this.tidyAfterReceived(sent);
      this.forgetText(message.seat, message.targetNode);
      return "next";
    }
    // Before ending, cancelling, or rebinding a message whose crash-open fallback scan was deferred
    // during backoff, run one authoritative full lookup so a prompt that landed without a gate record
    // is never falsely returned, cancelled, or resent to another occupant.
    const confirmBeforeStateChange = async (): Promise<Visit | null> => {
      fullChecked = true;
      lookup = await this.readGate(gate, message, "full");
      const retired = this.settleRetired(message);
      if (retired !== null) return retired;
      if (lookup.kind === "ended") return this.end(message, lookup.reason);
      if (lookup.kind === "unverifiable") return this.deps.store.recordUnverifiable?.(message.id, lookup.reason, this.clock.now()) ? "next" : "stop";
      if (lookup.kind === "seen") {
        const sent = message.attempts > 1 ? this.deps.store.groupOf(message) : [];
        if (!this.recordReceived(lookup.record, gate.version)) return "stop";
        if (sent.length > 0) await this.tidyAfterReceived(sent);
        this.forgetText(message.seat, message.targetNode);
        return "next";
      }
      if (lookup.kind === "unavailable") {
        this.deps.store.recordGateUnavailable(message.id, this.nowMs() + this.timing.pauseRecheckMs);
        return "stop";
      }
      if (lookup.kind === "waiting") {
        this.deps.store.recordGateUnavailable(message.id, this.nowMs() + this.timing.pauseRecheckMs, lookup.reason);
        return "stop";
      }
      return null;
    };
    if (message.lastRefusal === "delivery_outcome_unknown:bounded") {
      if (message.nextAttemptAtMs !== null && visitNow >= message.nextAttemptAtMs && !fullChecked && lookup.kind === "not_seen") {
        const guard = await confirmBeforeStateChange();
        if (guard !== null) return guard;
      }
      const bounded = this.expireBounded(message, visitNow, fullChecked);
      if (bounded !== undefined) return bounded;
    }
    const unwanted = this.unwantedReason(message);
    if (unwanted !== null) {
      if (!fullChecked && lookup.kind === "not_seen") {
        const guard = await confirmBeforeStateChange();
        if (guard !== null) return guard;
      }
      if (this.cancel(message.id, unwanted)) return "next";
    }
    // A pre-binding source row may be settled from a proven remote receipt above,
    // but it cannot be rebound to whichever node happens to exist now.
    if (parseFarSeat(message.seat) && message.targetNode.kind !== "node" && !message.farBindingMode) {
      // A receipt was already settled above. Only an authoritative absence proves it safe to return the head.
      if (lookup.kind === "not_seen") {
        if (!fullChecked) {
          const guard = await confirmBeforeStateChange();
          if (guard !== null) return guard;
        }
        return this.end(message, UNBOUND_REMOTE_CLOSED_REASON, false, "far_unbound");
      }
      this.deps.store.recordGateUnavailable(message.id, this.nowMs() + this.timing.pauseRecheckMs,
        lookup.kind === "waiting" ? lookup.reason : "gate_unavailable");
      return "stop";
    }
    // A deliberately unbound compatibility row can still go to an old receiver, but must not be rebound after it upgrades.
    if (lookup.kind === "not_seen" && message.farBindingMode === "far_unbound" && message.targetNode.kind !== "node"
      && await this.deps.ports.hopFor(message.seat)?.legacyReceiverNowBound?.(message.seat) === true) {
      if (!fullChecked) {
        const guard = await confirmBeforeStateChange();
        if (guard !== null) return guard;
      }
      return this.end(message, UNBOUND_REMOTE_CLOSED_REASON, false, "far_unbound");
    }
    const fate = this.deps.directory.fate(message.seat, { generation: message.occupantGeneration, acceptedAt: message.acceptedAt, admitted: message.targetNode, previousOccupant: message.previousOccupant, guardNodeId: message.guardNodeId });
    if (fate.kind === "removed") {
      if (!fullChecked && lookup.kind === "not_seen") {
        const guard = await confirmBeforeStateChange();
        if (guard !== null) return guard;
      }
      return this.end(message, fate.reason, true, "target_replaced");
    }
    // workspaces-k5id (Jim, 2026-12-07 "Return at once"): every open or guard-held message for a seat removed from a live rig
    // ends undeliverable immediately with the removed-seat reason (`seat X was removed from rig Y`), superseding OF-209's vacant wait.
    if (fate.kind === "gone" && fate.removedFromRig !== undefined) {
      if (!fullChecked && lookup.kind === "not_seen") {
        const guard = await confirmBeforeStateChange();
        if (guard !== null) return guard;
      }
      return this.end(message, fate.reason);
    }
    const bound = message.occupantGeneration;
    // Lifecycle text stays with the occupant it was for: a held copy goes back to its sender, never on to the new occupant.
    if (message.messageClass === "lifecycle" && message.previousOccupant !== null) {
      if (!fullChecked && lookup.kind === "not_seen") {
        const guard = await confirmBeforeStateChange();
        if (guard !== null) return guard;
      }
      return this.end(message, `occupant ${message.previousOccupant} of ${message.seat} has ended`);
    }
    if (bound !== null) {
      // Lifecycle text is for one occupant, and every launch is a new one. Anything else is for the agent it was sent to: a launch that resumes the
      // conversation changes the generation and not the conversation, so it is not a different agent and gets no label. A row bound to a generation
      // by its producer (not a conversation) is judged by the generation, as before.
      const sameAgent = fate.kind === "live" && (message.messageClass === "lifecycle" ? [fate.occupantGeneration] : [fate.conversation ?? fate.occupantGeneration, fate.occupantGeneration]).includes(bound);
      const changed = fate.kind === "successor" || fate.kind === "gone" || (fate.kind === "live" && fate.occupantGeneration !== null && !sameAgent);
      if (fate.kind === "live" && fate.occupantGeneration === null) return "stop";
      if (changed && message.messageClass === "lifecycle") {
        if (!fullChecked && lookup.kind === "not_seen") {
          const guard = await confirmBeforeStateChange();
          if (guard !== null) return guard;
        }
        return this.end(message, `occupant ${bound} of ${message.seat} has ended`);
      }
      // Only lifecycle text stays with its occupant (Jim's rule): the rest goes on, labelled.
      if (changed && fate.kind !== "gone") {
        if (!fullChecked && lookup.kind === "not_seen") {
          const guard = await confirmBeforeStateChange();
          if (guard !== null) return guard;
        }
        return this.deps.store.rebindToNewOccupant(message.id, bound) ? "next" : "stop";
      }
    }
    if (fate.kind === "successor") {
      if (!fullChecked && lookup.kind === "not_seen") {
        const guard = await confirmBeforeStateChange();
        if (guard !== null) return guard;
      }
      return this.deps.store.moveToSuccessor(message.id, fate.seat, this.targetAtAdmission(fate.seat)) ? "next" : "stop";
    }
    if (fate.kind === "gone") {
      if (!fullChecked && lookup.kind === "not_seen") {
        const guard = await confirmBeforeStateChange();
        if (guard !== null) return guard;
      }
      return this.end(message, fate.reason);
    }
    if (lookup.kind === "unavailable") {
      this.deps.store.recordGateUnavailable(message.id, this.nowMs() + this.timing.pauseRecheckMs);
      return "stop";
    }
    if (lookup.kind === "waiting") {
      this.deps.store.recordGateUnavailable(message.id, this.nowMs() + this.timing.pauseRecheckMs, lookup.reason);
      return "stop";
    }
    if (message.lane === MESSAGE_LANES.content && this.contentLaneHolds.has(message.seat)) {
      this.deps.store.recordLaneHeld(message.id);
      return "stop";
    }
    // A legacy unknown row has no safe expiry; start a full cap from its first observation.
    if (message.lastRefusal === "delivery_outcome_unknown" && this.canBoundUnknown(message)) {
      this.deps.store.recordUnknown(message.id, this.nowMs() + HC_HELD_SEND_CAP_MS + TRANSPORT_MARGIN_MS);
      return "uncertain";
    }
    // A part arrived: the next one is due now, on a fresh backoff, not at the end of the last one's.
    if (lookup.nextPart !== undefined && lookup.nextPart - 1 > message.partsDone) {
      // A blocked repeat of the part that just arrived would read as a draft to the next one.
      if (message.attempts > 1) await this.tidyAfterReceived([message], lookup.nextPart - 1);
      return this.deps.store.recordPartsDone(message, lookup.nextPart - 1) ? "next" : "stop";
    }
    // Give an eligible urgent row its serialized visit before a due routine retry can block in input.
    if (beforeAttempt) {
      const urgentVisit = beforeAttempt();
      if (urgentVisit) {
        if (await urgentVisit === "uncertain") return "uncertain";
        if (this.stopped || this.deps.store.headOf(message.seat)?.id !== message.id) return "stop";
      }
    }
    if (this.isAttemptDue(message, asked, visitNow) && !fullChecked) {
      const guard = await confirmBeforeStateChange();
      if (guard !== null) return guard;
    }
    return this.attempt(gate, message, lookup.nextPart, asked, message.targetNode.kind === "node" ? message.targetNode.nodeId : fate.kind === "live" ? fate.nodeId : undefined, urgentPrevisit, visitNow, fullChecked);
  }

  /** The message's own id, then, for a long message, each of its numbered parts. All of them seen is the message seen. */
  private async readGate(gate: SeatGate, message: StoredMessage, mode: GateLookupMode = "full"): Promise<GateLookup & { nextPart?: number }> {
    if (message.parts === null || message.parts < 2) return this.readOne(gate, message, message.id, mode);
    return this.readParts(gate, message, message.parts, mode);
  }

  private async readParts(gate: SeatGate, message: StoredMessage, parts: number, mode: GateLookupMode): Promise<GateLookup & { nextPart?: number }> {
    const whole = await this.readOne(gate, message, message.id, mode);
    if (whole.kind !== "not_seen") return whole;
    let last: GateLookup = whole;
    for (let index = 1; index <= parts; index += 1) {
      last = await this.readOne(gate, message, partId(message.id, index, parts), mode);
      if (last.kind === "not_seen") return { kind: "not_seen", nextPart: index };
      if (last.kind !== "seen") return last;
    }
    return last.kind === "seen" ? { kind: "seen", record: { ...last.record, id: message.id } } : last;
  }

  /** The obligation is read before every attempt. A check that throws proves nothing, so the message stays wanted. */
  private unwantedReason(message: StoredMessage): string | null {
    try {
      return this.deps.obligations?.whyNoLongerWanted(message) ?? null;
    } catch (error) {
      this.log(`message ${message.id}: its obligation could not be read: ${(error as Error).message}`);
      return null;
    }
  }

  private endIfNoLongerWanted(message: StoredMessage): boolean {
    const reason = this.unwantedReason(message);
    return reason !== null && this.cancel(message.id, reason);
  }

  /** Anything but a record of this very id proves nothing, so it never moves a row. */
  private async readOne(gate: SeatGate, message: StoredMessage, id: MessageId, mode: GateLookupMode): Promise<GateLookup> {
    let lookup: GateLookup;
    try {
      lookup = await gate.lookup(message.seat, id, message.id, mode);
    } catch (error) {
      return { kind: "unavailable", cause: (error as Error).message };
    }
    if (lookup.kind === "seen" && lookup.record.id !== id) return { kind: "unavailable", cause: `the gate answered with a record of ${lookup.record.id}` };
    // A marker with another nonce is forged: the real message has not arrived.
    if (lookup.kind === "seen" && lookup.record.nonce !== null && lookup.record.nonce !== this.deps.store.nonceOf(message.id)) return { kind: "not_seen" };
    return lookup;
  }

  /** The head and the rows of its group still to go. A row the gate recorded is settled here and stays out of the text: a copy of its id would
   *  be a repeat, and the rest would go out without it. Null when a member's gate cannot be read: the text cannot be known, so nothing goes. */
  private async rowsToSend(gate: SeatGate, head: StoredMessage): Promise<StoredMessage[] | null> {
    const rows: StoredMessage[] = [];
    for (const member of this.deps.store.groupOf(head)) {
      if (member.id === head.id) { rows.push(member); continue; }
      // A far group may have been admitted across a node replacement or on different
      // compatibility modes. Never send another row under the head's binding.
      if (parseFarSeat(head.seat) && (member.farBindingMode !== head.farBindingMode
        || member.targetNode.kind !== head.targetNode.kind
        || (member.targetNode.kind === "node" && head.targetNode.kind === "node" && member.targetNode.nodeId !== head.targetNode.nodeId))) continue;
      const retiredBeforeGate = this.settleRetired(member);
      if (retiredBeforeGate === "stop") return null;
      if (retiredBeforeGate === "next") continue;
      const lookup = await this.readGate(gate, member);
      const retiredAfterGate = this.settleRetired(member);
      if (retiredAfterGate === "stop") return null;
      if (retiredAfterGate === "next") continue;
      if (lookup.kind === "unavailable") {
        this.deps.store.recordGateUnavailable(head.id, this.nowMs() + this.timing.pauseRecheckMs);
        return null;
      }
      if (lookup.kind === "seen") this.recordReceived(lookup.record, gate.version);
      else {
        const fate = this.deps.directory.fate(member.seat, { generation: member.occupantGeneration, acceptedAt: member.acceptedAt, admitted: member.targetNode, previousOccupant: member.previousOccupant, guardNodeId: member.guardNodeId });
        if (fate.kind === "removed") {
          if (await this.end(member, fate.reason, false, "target_replaced") === "stop") return null;
        } else if (fate.kind === "gone") {
          if (await this.end(member, fate.reason, false) === "stop") return null;
        } else if (!this.endIfNoLongerWanted(member)) rows.push(member);
      }
    }
    return rows;
  }

  private async attempt(gate: SeatGate, message: StoredMessage, part: number | undefined, asked: boolean, expectedNodeId: NodeId | undefined, urgentPrevisit: boolean, visitNow: number, fullChecked: boolean): Promise<Visit> {
    const hop = this.deps.ports.hopFor(message.seat, message.targetNode);
    if (!hop) return "stop";
    if (!this.isAttemptDue(message, asked, visitNow)) return urgentPrevisit && message.pauseReason === "guard_held" ? "uncertain" : "stop";
    if (!fullChecked) return "stop";
    const rows = await this.rowsToSend(gate, message);
    if (rows === null || rows.length === 0) return "stop";
    const custody = this.deps.store.claimAttempts(rows, this.nowMs() + nextAttemptDelayMs(message.attempts + 1, this.timing.backoffMs));
    if (!custody) return "stop";
    let result: LastHopResult;
    try {
      result = await hop.attempt({ ...this.seatMessage(rows), ...(expectedNodeId === undefined ? {} : { expectedNodeId }), ...(message.targetNode.kind === "node" ? { nodeAddressed: true } : {}), ...(part === undefined ? {} : { part }) }, custody);
    } catch (error) {
      result = { kind: "refused", reason: `the hop threw: ${(error as Error).message}` };
    }
    if (result.kind === "gone") return this.end(message, result.reason);
    if (result.kind === "target_replaced") {
      for (const row of rows) this.deps.store.recordRefusal(row.id, result.reason);
      if (this.deps.retiredTargets) {
        const settled = this.deps.retiredTargets.settle(message, this.unwantedReason(message), { kind: "removed", reason: result.reason });
        if (settled === "settled") { this.forgetText(message.seat, message.targetNode); return "next"; }
        if (settled === "hold") return "stop";
      }
      return this.end(message, result.reason, true, "target_replaced");
    }
    for (const row of rows) {
      const { id } = row;
      if (result.kind === "sent") {
        if (result.carried && !result.carried.includes(id)) this.deps.store.releaseClaim(id);
        else this.deps.store.recordSent(id, result.delivery, row.state === "accepted" && row.attempts === 0 && row.pauseReason === null && row.partsDone === 0, result.pauseReason);
      } else if (result.kind === "refused") {
        if (result.reason === "delivery_outcome_unknown" && this.canBoundUnknown(message)) this.deps.store.recordUnknown(id, this.nowMs() + HC_HELD_SEND_CAP_MS + TRANSPORT_MARGIN_MS);
        else this.deps.store.recordRefusal(id, result.reason);
      }
      // What only a person on the far host can change — or a message already held in a seat's native queue — is asked again at the cap, not every recheck.
      else {
        if (result.writeUncertain) this.deps.store.markPathUncertain(id);
        let delayMs = this.timing.pauseRecheckMs;
        if (result.reason === "far_not_gated" || result.reason === "native_queued") {
          const cap = this.timing.backoffMs.at(-1);
          if (cap === undefined) throw new Error("timing.backoffMs must not be empty");
          delayMs = cap;
        }
        this.deps.store.recordHopPause(id, result.reason, this.nowMs() + delayMs);
        if (result.socketRefusal !== undefined) this.deps.store.recordRefusal(id, result.socketRefusal);
      }
    }
    return (result.kind === "refused" && result.reason === "delivery_outcome_unknown" && this.canBoundUnknown(message)) || (urgentPrevisit && result.kind === "paused" && result.reason === "guard_held") ? "uncertain" : "stop";
  }

  /** One text however many rows: the group's is every body in staging order, as a drain wrote it. */
  private seatMessage(rows: readonly StoredMessage[]): SeatMessage {
    const [head, ...rest] = rows as [StoredMessage, ...StoredMessage[]];
    const text = (row: StoredMessage) => (row.previousOccupant === null ? row.body : `${PREVIOUS_OCCUPANT_LABEL} ${row.body}`);
    return {
      ids: [head.id, ...rest.map((row) => row.id)], seat: head.seat, body: rows.map(text).join("\n"), bodies: rows.map(text),
      occupantGeneration: head.occupantGeneration, messageClass: head.messageClass, lane: head.lane, urgency: head.urgency,
      ...(head.farBindingMode ? { farBindingMode: head.farBindingMode } : {}),
    };
  }

  private forgetText(seat: string, target?: TargetNode): void {
    try {
      this.deps.ports.hopFor(seat, target)?.forget?.(seat);
    } catch (error) {
      this.log(`seat ${seat}: clearing its spool failed: ${(error as Error).message}`);
    }
  }

  private async tidyAfterReceived(rows: readonly StoredMessage[], part?: number): Promise<void> {
    const message = rows[0];
    if (!message) throw new Error("tidyAfterReceived requires at least one row");
    try {
      await this.deps.ports.hopFor(message.seat, message.targetNode)?.afterReceived?.({ ...this.seatMessage(rows), ...(message.targetNode.kind === "node" ? { expectedNodeId: message.targetNode.nodeId, nodeAddressed: true } : {}), ...(part === undefined ? {} : { part }) });
    } catch (error) {
      this.log(`message ${message.id}: tidying the seat after it arrived failed: ${(error as Error).message}`);
    }
  }

  private async end(message: StoredMessage, reason: string, clearSpool = true, evidence: "seat_gone" | "target_replaced" | "far_unbound" = "seat_gone"): Promise<Visit> {
    let returned;
    try {
      returned = await this.deps.senders.returnToSender(message, reason, evidence);
    } catch (error) {
      this.log(`message ${message.id} could not go back to ${message.sender} now: ${(error as Error).message}`);
      return "stop";
    }
    const at = this.clock.now();
    const closed = returned.kind === "returned"
      ? this.deps.store.recordUndeliverable(message.id, reason, returned.qitemId, at, evidence)
      : this.deps.store.recordUndeliverable(message.id, `${reason}; not returned: ${returned.reason}`, null, at, evidence);
    if (closed && clearSpool) this.forgetText(message.seat, message.targetNode);
    return closed ? "next" : "stop";
  }
}
