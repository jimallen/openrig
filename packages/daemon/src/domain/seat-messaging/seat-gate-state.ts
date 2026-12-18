import type { Clock } from "../time-values.js";
// workspaces-pocg.40 (F621 / Q607): seat-gate exactly-once delivery state machine (bounded context: seat-messaging).
// Pure domain module: zero node:* or adapter imports, because both the daemon and pane-hosted runners load it.

import { seatMarkerKey, type SeatMarker } from "../seat-gate-marker.js";
import {
  parseGateSessionTarget,
  reconcileGateIntents,
  type GateSessionTarget,
  type OpenGateIntentCustody,
  type SessionFileOffset,
  type SessionReceiptReader,
} from "./seat-gate-custody.js";

/** Last known delivery state of a `(id, nonce)` marker in the gate. Absent or cleared markers may be admitted. */
export type GateMarkerStatus = "intent" | "seen";

/** An admitted delivery intent still open (not yet settled as seen or cleared). */
export interface GateIntent extends OpenGateIntentCustody {
  readonly markers: readonly SeatMarker[];
  readonly textSha: string;
  readonly sessionTarget: GateSessionTarget;
}

/** A parsed entry replayed from a gate journal. */
export type GateLogEntry =
  | { readonly op: "intent"; readonly at: unknown; readonly markers: readonly SeatMarker[]; readonly textSha: string; readonly sessionTarget: GateSessionTarget }
  | { readonly op: "seen"; readonly markers: readonly SeatMarker[]; readonly via: unknown; readonly at: unknown }
  | { readonly op: "cleared"; readonly markers: readonly SeatMarker[]; readonly via: unknown; readonly at: unknown };

/** A well-formed journal record emitted by a domain transition for durable persistence. */
export type GateJournalRecord =
  | { readonly op: "intent"; readonly at: string; readonly markers: readonly SeatMarker[]; readonly textSha: string; readonly sessionFile: string | null; readonly sessionOffset: SessionFileOffset }
  | { readonly op: "seen"; readonly markers: readonly SeatMarker[]; readonly via: string; readonly at: string }
  | { readonly op: "cleared"; readonly markers: readonly SeatMarker[]; readonly via: string; readonly at: string };

/** Immutable snapshot of the seat-gate exactly-once state machine. */
export interface SeatGateState {
  readonly markerStates: ReadonlyMap<string, GateMarkerStatus>;
  readonly openIntents: readonly GateIntent[];
  readonly seenAt: ReadonlyMap<string, string>;
}

/** Outbound port for durably appending domain-decided gate records. */
export interface SeatGateJournal {
  append(record: GateJournalRecord): void;
}

export interface AdmitGateIntentInput {
  readonly markers: readonly SeatMarker[];
  readonly textSha: string;
  readonly sessionFile: string | null;
  readonly sessionOffset: SessionFileOffset;
  readonly at: string;
}

export type AdmitGateIntentOutcome =
  | { readonly admitted: false; readonly reason: "duplicate"; readonly next: SeatGateState }
  | { readonly admitted: true; readonly intent: GateIntent; readonly record: GateJournalRecord; readonly next: SeatGateState };

export type SettleGateIntentOutcome =
  | { readonly changed: false; readonly next: SeatGateState }
  | { readonly changed: true; readonly record: GateJournalRecord; readonly next: SeatGateState };

export function emptySeatGateState(): SeatGateState {
  return {
    markerStates: new Map(),
    openIntents: [],
    seenAt: new Map(),
  };
}

/** Folds replayed gate journal entries into the current state of every `(id, nonce)` marker and open intents (oldest first). */
export function replayGateEntries(entries: readonly GateLogEntry[]): SeatGateState {
  const markerStates: Map<string, GateMarkerStatus> = new Map();
  const seenAt: Map<string, string> = new Map();
  let openIntents: GateIntent[] = [];

  for (const entry of entries) {
    const keys = new Set(entry.markers.map(seatMarkerKey));
    if (entry.op === "intent") {
      openIntents.push({
        markers: entry.markers,
        textSha: entry.textSha,
        sessionTarget: entry.sessionTarget,
      });
      for (const key of keys) markerStates.set(key, "intent");
      continue;
    }
    openIntents = openIntents.filter((intent) => !intent.markers.some((m) => keys.has(seatMarkerKey(m))));
    for (const key of keys) {
      if (entry.op === "seen") {
        markerStates.set(key, "seen");
        if (typeof entry.at === "string") seenAt.set(key, entry.at);
      } else {
        markerStates.delete(key);
      }
    }
  }

  return { markerStates, openIntents, seenAt };
}

/** An untrusted or replayed gate entry checked by `isGateEntryComplete`. */
export interface UncheckedGateLogEntry {
  readonly op: "intent" | "seen" | "cleared";
  readonly at: unknown;
  readonly markers: readonly unknown[];
  readonly sessionTarget?: GateSessionTarget;
}

/** Runtime shape guard for a persisted `(id, nonce)` marker element. */
export function isSeatMarker(value: unknown): value is SeatMarker {
  return value !== null
    && typeof value === "object"
    && !Array.isArray(value)
    && "id" in value
    && "nonce" in value
    && typeof value.id === "string"
    && typeof value.nonce === "string";
}

/** Domain completeness rule for a single replayed gate entry (retired targets cannot prove absence from malformed entries). */
export function isGateEntryComplete(entry: GateLogEntry | UncheckedGateLogEntry): boolean {
  return typeof entry.at === "string"
    && (entry.op !== "intent" || (entry.sessionTarget !== undefined && entry.sessionTarget.kind !== "malformed"))
    && Array.isArray(entry.markers)
    && entry.markers.every(isSeatMarker);
}

/** When a replayed state says this `(id, nonce)` reached the agent, or null. */
export function gateMarkerSeenAt(state: SeatGateState, marker: SeatMarker): { at: string } | null {
  const at = state.seenAt.get(seatMarkerKey(marker));
  return at === undefined ? null : { at };
}

/** A retired target needs the final state, including a later clear, not just an earlier seen time. */
export function retiredGateMarkerSeenAt(state: SeatGateState, marker: SeatMarker): { at: string } | null {
  const key = seatMarkerKey(marker);
  const at = state.markerStates.get(key) === "seen" ? state.seenAt.get(key) : undefined;
  return at === undefined ? null : { at };
}

/** Whether this `(id, nonce)` is currently in flight (`intent` recorded and not yet settled). */
export function isGateMarkerInFlight(state: SeatGateState, marker: SeatMarker): boolean {
  return state.markerStates.get(seatMarkerKey(marker)) === "intent";
}

/** Pure exactly-once admission transition: admits only markers neither in flight nor seen; refuses pure repeats. */
export function admitGateIntent(state: SeatGateState, input: AdmitGateIntentInput): AdmitGateIntentOutcome {
  const fresh = input.markers.filter((marker) => !state.markerStates.has(seatMarkerKey(marker)));
  if (fresh.length === 0) return { admitted: false, reason: "duplicate", next: state };

  const intent: GateIntent = {
    markers: fresh,
    textSha: input.textSha,
    sessionTarget: parseGateSessionTarget(input.sessionFile, input.sessionOffset),
  };
  const record: GateJournalRecord = {
    op: "intent",
    at: input.at,
    markers: fresh,
    textSha: input.textSha,
    sessionFile: input.sessionFile,
    sessionOffset: input.sessionOffset,
  };
  const markerStates = new Map(state.markerStates);
  for (const marker of fresh) markerStates.set(seatMarkerKey(marker), "intent");
  const next: SeatGateState = {
    markerStates,
    openIntents: [...state.openIntents, intent],
    seenAt: state.seenAt,
  };
  return { admitted: true, intent, record, next };
}

/** Pure transition settling an open intent as seen by the agent. No-op when the intent is not open. */
export function markGateIntentSeen(state: SeatGateState, intent: GateIntent, via: string, at: string): SettleGateIntentOutcome {
  if (!state.openIntents.includes(intent)) return { changed: false, next: state };
  const markerStates = new Map(state.markerStates);
  const seenAt = new Map(state.seenAt);
  for (const marker of intent.markers) {
    const key = seatMarkerKey(marker);
    markerStates.set(key, "seen");
    seenAt.set(key, at);
  }
  const next: SeatGateState = {
    markerStates,
    openIntents: state.openIntents.filter((open) => open !== intent),
    seenAt,
  };
  return {
    changed: true,
    record: { op: "seen", markers: intent.markers, via, at },
    next,
  };
}

/** Finds the oldest open intent matching a message body hash. */
export function findOpenGateIntentByTextSha(state: SeatGateState, textSha: string): GateIntent | null {
  return state.openIntents.find((open) => open.textSha === textSha) ?? null;
}

/** Pure transition clearing an open intent so a resend may pass. No-op when the intent is not open. */
export function clearGateIntent(state: SeatGateState, intent: GateIntent, via: string, at: string): SettleGateIntentOutcome {
  if (!state.openIntents.includes(intent)) return { changed: false, next: state };
  const markerStates = new Map(state.markerStates);
  for (const marker of intent.markers) markerStates.delete(seatMarkerKey(marker));
  const next: SeatGateState = {
    markerStates,
    openIntents: state.openIntents.filter((open) => open !== intent),
    seenAt: state.seenAt,
  };
  return {
    changed: true,
    record: { op: "cleared", markers: intent.markers, via, at },
    next,
  };
}

/** Domain coordinator binding the pure exactly-once transitions to a durable journal port. */
export class SeatGate {
  private readonly journal: SeatGateJournal;
  private readonly clock: Clock;
  private state: SeatGateState;

  constructor(journal: SeatGateJournal, initialState: SeatGateState, clock: Clock) {
    this.journal = journal;
    this.state = initialState;
    this.clock = clock;
  }

  static fromEntries(journal: SeatGateJournal, entries: readonly GateLogEntry[], clock: Clock): SeatGate {
    return new SeatGate(journal, replayGateEntries(entries), clock);
  }

  get open(): readonly GateIntent[] {
    return this.state.openIntents;
  }

  snapshot(): SeatGateState {
    return this.state;
  }

  hasUnseen(markers: readonly SeatMarker[]): boolean {
    return markers.some((marker) => !this.state.markerStates.has(seatMarkerKey(marker)));
  }

  /** Durable intent BEFORE state transition: if append fails, nothing was admitted or sent. */
  admit(markers: readonly SeatMarker[], textSha: string, sessionFile: string | null, sessionOffset: SessionFileOffset): GateIntent | null {
    if (!this.hasUnseen(markers)) return null;
    const move = admitGateIntent(this.state, {
      markers,
      textSha,
      sessionFile,
      sessionOffset,
      at: this.clock.now(),
    });
    if (!move.admitted) return null;
    this.journal.append(move.record);
    this.state = move.next;
    return move.intent;
  }

  /** State advances BEFORE append: even if disk append fails, this process keeps refusing repeats while restart reconciles. */
  seen(intent: GateIntent, via: string): void {
    const move = markGateIntentSeen(this.state, intent, via, this.clock.now());
    if (!move.changed) return;
    this.state = move.next;
    this.journal.append(move.record);
  }

  seenByTextSha(textSha: string, via: string): void {
    const intent = findOpenGateIntentByTextSha(this.state, textSha);
    if (intent) this.seen(intent, via);
  }

  clear(intent: GateIntent, via: string): void {
    const move = clearGateIntent(this.state, intent, via, this.clock.now());
    if (!move.changed) return;
    this.state = move.next;
    this.journal.append(move.record);
  }

  reconcile(readSessionShas: SessionReceiptReader): number {
    return reconcileGateIntents([...this.state.openIntents], {
      readSessionShas,
      markSeen: (intent, via) => { this.seen(intent, via); },
      clearIntent: (intent, via) => { this.clear(intent, via); },
    });
  }
}
