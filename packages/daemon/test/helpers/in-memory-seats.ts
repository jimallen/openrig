// The in-memory fake of the seat ports (workspaces-pocg.23): a SeatReader and a SeatWriter over a Map, applying the SAME aggregate plans
// (domain/seat/seat.ts) as the SQLite adapters. Domain tests drive the core through it; the contract table (seat-contract.ts) runs the same
// rows against it and against the real SQLite adapters, so the fake cannot drift from them unseen.
import type { RigId } from "../../src/domain/rig-id.js";
import type { SessionName } from "../../src/domain/session-name.js";
import { validateSessionName } from "../../src/domain/session-name.js";
import type { StartupStatus } from "../../src/domain/startup-status.js";
import type { SessionStatus } from "../../src/domain/session-status.js";
import {
  currentOccupant, planBinding, planFreshLaunch, planStartup, planStop, planSupersedeCurrent, seatKey,
  type Seat, type SeatBinding, type SeatId, type SeatIdentity, type SeatMovePlan, type SeatSession, type StopIntent,
} from "../../src/domain/seat/seat.js";
import type { LogicalId } from "../../src/domain/logical-id.js";
import type { SeatReader } from "../../src/domain/seat/seat-reader.js";
import { answeringAttachment, type NameAttachment } from "../../src/domain/seat/name-attachment.js";
import type { SeatLaunchOutcome, SeatWriteOutcome, SeatWriter } from "../../src/domain/seat/seat-writer.js";

type MutableSession = { -readonly [K in keyof SeatSession]: SeatSession[K] };

export class InMemorySeats implements SeatReader, SeatWriter {
  private readonly seats = new Map<string, { seat: Seat; sessions: MutableSession[]; binding: SeatBinding | null }>();
  private readonly identities = new Map<string, SeatIdentity>();
  private nextId = 1;

  /** Seed what the identity reconciler observed about a seat. */
  addIdentity(id: SeatId, identity: SeatIdentity): void {
    this.identities.set(seatKey(id), identity);
  }

  identityOfAllRigs(): ReadonlyMap<RigId, ReadonlyMap<LogicalId, SeatIdentity>> {
    const out = new Map<RigId, Map<LogicalId, SeatIdentity>>();
    for (const h of this.seats.values()) {
      const found = this.identities.get(seatKey(h.seat.id));
      if (!found) continue;
      let seats = out.get(h.seat.id.rig);
      if (!seats) { seats = new Map(); out.set(h.seat.id.rig, seats); }
      seats.set(h.seat.id.logicalId, found);
    }
    return out;
  }

  identityOfRig(rig: RigId): ReadonlyMap<LogicalId, SeatIdentity> {
    const out = new Map<LogicalId, SeatIdentity>();
    for (const h of this.seats.values()) {
      const found = h.seat.id.rig === rig ? this.identities.get(seatKey(h.seat.id)) : undefined;
      if (found) out.set(h.seat.id.logicalId, found);
    }
    return out;
  }

  /** Seed a seat as a test fixture. */
  add(seat: Seat): void {
    this.seats.set(seatKey(seat.id), { seat, sessions: seat.sessions.map((s) => ({ ...s })), binding: seat.binding });
  }

  private snapshot(id: SeatId): Seat | null {
    const held = this.seats.get(seatKey(id));
    return held ? { id: held.seat.id, runtime: held.seat.runtime, sessions: held.sessions.map((s) => ({ ...s })), binding: held.binding } : null;
  }

  seat(id: SeatId): Seat | null {
    return this.snapshot(id);
  }

  seatsOfRig(rig: RigId): readonly Seat[] {
    return [...this.seats.values()]
      .filter((h) => h.seat.id.rig === rig)
      .map((h) => this.snapshot(h.seat.id)!)
      .sort((a, b) => (a.id.logicalId < b.id.logicalId ? -1 : a.id.logicalId > b.id.logicalId ? 1 : 0));
  }

  /** The fake models one seat per session name, every rig live and no composed-name lookup (it holds no rig names): the seats carrying a
   *  session of that name answer, and a binding naming a tmux session is a pane. Composed names and archive state are the SQLite adapter's
   *  rows (seat-name-attachment.test.ts). */
  attachmentAnswering(name: string): NameAttachment {
    if (this.seats.size === 0) return { kind: "no-seats" };
    return answeringAttachment([...this.seats.values()]
      .filter((h) => h.sessions.some((s) => s.sessionName === name))
      .map((h) => ({ archived: false, paneBound: h.binding?.tmuxSession != null })));
  }

  currentOccupant(id: SeatId): SeatSession | null {
    const seat = this.snapshot(id);
    return seat ? currentOccupant(seat) : null;
  }

  launchFreshSession(id: SeatId, name: SessionName): SeatLaunchOutcome {
    const held = this.seats.get(seatKey(id));
    const seat = this.snapshot(id);
    if (!held || !seat) return { kind: "no-seat" };
    if (!validateSessionName(name)) return { kind: "refused", reason: `Invalid session name "${name}"` };
    const { supersede } = planFreshLaunch(seat);
    for (const s of held.sessions) if (supersede.includes(s.sessionId)) this.write(s, "superseded", false);
    const sessionId = `FAKE${String(this.nextId++).padStart(8, "0")}`;
    held.sessions.push({ sessionId, sessionName: name, status: "unknown", startupStatus: "pending", stoppedOnPurpose: false });
    return { kind: "launched", sessionId, superseded: supersede };
  }

  recordStop(id: SeatId, intent: StopIntent): SeatWriteOutcome {
    return this.move(id, (seat) => planStop(seat, intent), (s) => this.write(s, "exited", intent === "on-purpose"));
  }

  supersedeCurrent(id: SeatId): SeatWriteOutcome {
    return this.move(id, planSupersedeCurrent, (s) => this.write(s, "superseded", false));
  }

  markStartup(id: SeatId, to: StartupStatus): SeatWriteOutcome {
    return this.move(id, (seat) => planStartup(seat, to), (s) => { s.startupStatus = to; });
  }

  bindTo(id: SeatId, binding: SeatBinding): SeatWriteOutcome {
    const held = this.seats.get(seatKey(id));
    const seat = this.snapshot(id);
    if (!held || !seat) return { kind: "no-seat" };
    const verdict = planBinding(seat, binding);
    if (verdict.kind === "refused") return { kind: "refused", reason: verdict.reason };
    const old = held.binding;
    held.binding = {
      tmuxSession: binding.tmuxSession ?? old?.tmuxSession ?? null,
      tmuxWindow: binding.tmuxWindow ?? old?.tmuxWindow ?? null,
      tmuxPane: binding.tmuxPane ?? old?.tmuxPane ?? null,
    };
    return { kind: "done" };
  }

  recordIdentityVerdict(id: SeatId, verdict: SeatIdentity): SeatWriteOutcome {
    if (!this.seats.has(seatKey(id))) return { kind: "no-seat" };
    this.identities.set(seatKey(id), verdict);
    return { kind: "done" };
  }

  recordIdentityMismatch(id: SeatId, reason: NonNullable<SeatIdentity["reason"]>): SeatWriteOutcome {
    if (!this.seats.has(seatKey(id))) return { kind: "no-seat" };
    const stored = this.identities.get(seatKey(id));
    if (!stored) return { kind: "noop" };
    this.identities.set(seatKey(id), { ...stored, verdict: "mismatch", reason });
    return { kind: "done" };
  }

  keepIdentityVerdictsOnly(live: readonly SeatId[]): void {
    const keep = new Set(live.map(seatKey));
    for (const key of [...this.identities.keys()]) if (!keep.has(key)) this.identities.delete(key);
  }

  /** The fake has no connection, so it is never on a caller's: a caller that asks refuses it, as it must (a fake never pretends). */
  sharesConnectionWith(): boolean { return false; }

  /** Any status write stamps the stop intent from its own move, as SessionRegistry.transition does. */
  private write(s: MutableSession, to: SessionStatus, onPurpose: boolean): void {
    s.status = to;
    s.stoppedOnPurpose = to === "exited" && onPurpose;
  }

  private move(id: SeatId, plan: (seat: Seat) => SeatMovePlan, apply: (s: MutableSession) => void): SeatWriteOutcome {
    const held = this.seats.get(seatKey(id));
    const seat = this.snapshot(id);
    if (!held || !seat) return { kind: "no-seat" };
    const planned = plan(seat);
    if (planned.kind === "no-occupant") return { kind: "refused", reason: "the seat has no session" };
    if (planned.verdict.kind === "refused") return { kind: "refused", reason: planned.verdict.reason };
    if (planned.verdict.kind === "noop") return { kind: "noop" };
    apply(held.sessions.find((s) => s.sessionId === planned.sessionId)!);
    return { kind: "done" };
  }
}
