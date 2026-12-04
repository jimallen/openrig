// The in-memory fake of the seat ports (workspaces-pocg.23): a SeatReader and a SeatWriter over a Map, applying the SAME aggregate plans
// (domain/seat/seat.ts) as the SQLite adapters. Domain tests drive the core through it; the contract table (seat-contract.ts) runs the same
// rows against it and against the real SQLite adapters, so the fake cannot drift from them unseen.
import type { RigId } from "../../src/domain/rig-id.js";
import type { SessionName } from "../../src/domain/session-name.js";
import { composeSeatName, validateSessionName } from "../../src/domain/session-name.js";
import type { StartupStatus } from "../../src/domain/startup-status.js";
import type { SessionStatus } from "../../src/domain/session-status.js";
import {
  currentOccupant, planBinding, planFreshLaunch, planStartup, planStop, planSupersedeCurrent, seatKey,
  bindingCarriesPane, type Seat, type SeatBinding, type SeatBindingUpdate, type SeatId, type SeatIdentity, type SeatMovePlan, type SeatSession, type StopIntent,
} from "../../src/domain/seat/seat.js";
import type { LogicalId } from "../../src/domain/logical-id.js";
import type { SeatLaunchDeclaration, SeatReader } from "../../src/domain/seat/seat-reader.js";
import { answeringAttachment, type NameAttachment } from "../../src/domain/seat/name-attachment.js";
import type { SeatLaunchOutcome, SeatWriteOutcome, SeatWriter } from "../../src/domain/seat/seat-writer.js";

type MutableSession = { -readonly [K in keyof SeatSession]: SeatSession[K] };

export class InMemorySeats implements SeatReader, SeatWriter {
  /** This fake has no captured transcript samples. */
  transcriptOfOccupant(): string | null { return null; }
  private readonly seats = new Map<string, { seat: Seat; sessions: MutableSession[]; binding: SeatBinding | null }>();
  private readonly identities = new Map<string, SeatIdentity>();
  /** Each rig's name and archive state, as the rigs table holds them (SEAT-INV-NAME reads both). A rig never added has no name, so no
   *  canonical name composes to its seats, and is live. */
  private readonly rigs = new Map<string, { name: string; archived: boolean }>();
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

  /** Seed a rig's name and archive state as a test fixture. */
  addRig(rig: RigId, facts: { name: string; archived: boolean }): void {
    this.rigs.set(rig, { ...facts });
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

  /** The fake holds a seat's runtime only; the other declared fields read as undeclared. */
  launchDeclaration(id: SeatId): SeatLaunchDeclaration | null {
    const held = this.seats.get(seatKey(id));
    return held ? { runtime: held.seat.runtime, cwd: null, agentRef: null, profile: null } : null;
  }

  // Not modeled by this fake: a domain test that needs one of these drives the SQLite reader instead. Each refuses loudly, never a
  // plausible default.
  effortOf(): never { throw new Error("InMemorySeats does not model effort"); }
  savedEffortOf(): never { throw new Error("InMemorySeats does not model effort"); }
  declaredLaunchPosture(): never { throw new Error("InMemorySeats does not model launch posture"); }
  claudeHomeSupported(): never { throw new Error("InMemorySeats does not model the Claude-home column"); }
  permissionLaunchOverride(): never { throw new Error("InMemorySeats does not model native permission selections"); }
  mcpServersOn(): never { throw new Error("InMemorySeats does not model MCP selections"); }

  // workspaces-pocg.9.25b2: the seat lifecycle's audited commands are SQLite transactions with their events; this fake does not model them, and
  // a domain test that needs one drives the SQLite writer. Each refuses loudly, never a plausible default.
  changeModel(): never { throw new Error("InMemorySeats does not model the lifecycle command changeModel"); }
  changeClaudeHome(): never { throw new Error("InMemorySeats does not model the lifecycle command changeClaudeHome"); }
  changeEffort(): never { throw new Error("InMemorySeats does not model the lifecycle command changeEffort"); }
  changeMcpServer(): never { throw new Error("InMemorySeats does not model the lifecycle command changeMcpServer"); }
  applyDeclaredFields(): never { throw new Error("InMemorySeats does not model the lifecycle command applyDeclaredFields"); }
  selectPermissions(): never { throw new Error("InMemorySeats does not model the lifecycle command selectPermissions"); }
  recordOlderSessionEnds(): never { throw new Error("InMemorySeats does not model the lifecycle command recordOlderSessionEnds"); }
  cleanStaleOccupants(): never { throw new Error("InMemorySeats does not model the lifecycle command cleanStaleOccupants"); }
  recordFreshLaunch(): never { throw new Error("InMemorySeats does not model the lifecycle command recordFreshLaunch"); }
  recordManagedStop(): never { throw new Error("InMemorySeats does not model the lifecycle command recordManagedStop"); }
  recordFailedFreshLaunch(): never { throw new Error("InMemorySeats does not model the lifecycle command recordFailedFreshLaunch"); }

  seatsOfRig(rig: RigId): readonly Seat[] {
    return [...this.seats.values()]
      .filter((h) => h.seat.id.rig === rig)
      .map((h) => this.snapshot(h.seat.id)!)
      .sort((a, b) => (a.id.logicalId < b.id.logicalId ? -1 : a.id.logicalId > b.id.logicalId ? 1 : 0));
  }

  /** SEAT-INV-NAME (seat-reader.ts), the steps the SQLite adapter takes, decided by the same pure rule (answeringAttachment): the seat of the
   *  newest session row of that name, live rigs first (findSessionNameMatches); every seat whose canonical <member>@<rig> composes to the name
   *  (rig name, dash-form logical id: findComposedSeatNodes); live rigs decide, archived ones only when no live seat answers. The binding pane rule lives in the seat domain. */
  attachmentAnswering(name: string): NameAttachment {
    if (this.seats.size === 0) return { kind: "no-seats" };
    const held = [...this.seats.values()];
    const archived = (h: { seat: Seat }) => this.rigs.get(h.seat.id.rig)?.archived === true;
    const rows = held.flatMap((h) => h.sessions.filter((s) => s.sessionName === name).map((s) => ({ h, sessionId: s.sessionId })));
    const liveRows = rows.filter((r) => !archived(r.h));
    const newest = (liveRows.length > 0 ? liveRows : rows).reduce<(typeof rows)[number] | null>((best, r) => (best && best.sessionId > r.sessionId ? best : r), null);
    const answering = newest ? [newest.h] : [];
    const at = name.lastIndexOf("@");
    if (at > 0) {
      const rigName = name.slice(at + 1);
      answering.push(...held.filter((h) => this.rigs.get(h.seat.id.rig)?.name === rigName && composeSeatName(h.seat.id.logicalId, rigName) === name));
    }
    return answeringAttachment(answering.map((h) => ({ archived: archived(h), paneBound: bindingCarriesPane(h.binding) })));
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

  bindTo(id: SeatId, binding: SeatBindingUpdate): SeatWriteOutcome {
    const held = this.seats.get(seatKey(id));
    const seat = this.snapshot(id);
    if (!held || !seat) return { kind: "no-seat" };
    const verdict = planBinding(seat, binding);
    if (verdict.kind === "refused") return { kind: "refused", reason: verdict.reason };
    const old = held.binding;
    held.binding = {
      attachmentKind: old?.attachmentKind ?? "tmux",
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
