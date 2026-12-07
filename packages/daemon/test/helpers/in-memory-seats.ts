// The in-memory fake of the seat ports (workspaces-pocg.23): a SeatReader and a SeatWriter over a Map, applying the SAME aggregate plans
// (domain/seat/seat.ts) as the SQLite adapters. Domain tests drive the core through it; the contract table (seat-contract.ts) runs the same
// rows against it and against the real SQLite adapters, so the fake cannot drift from them unseen.
import type { RigId } from "../../src/domain/rig-id.js";
import { nodeId } from "../../src/domain/node-id.js";
import { resolveSeatName } from "../../src/domain/seat-name-resolution.js";
import type { SessionName } from "../../src/domain/session-name.js";
import { validateSessionName } from "../../src/domain/session-name.js";
import type { StartupStatus } from "../../src/domain/startup-status.js";
import type { SessionStatus } from "../../src/domain/session-status.js";
import {
  currentOccupant, mergeSeatBinding, planBinding, planDetach, planFreshLaunch, planStartup, planStop, planSupersedeCurrent, seatKey,
  bindingCarriesPane, type Seat, type SeatBinding, type SeatBindingExact, type SeatBindingUpdate, type SeatId, type SeatIdentity, type SeatMovePlan, type SeatSession, type StopIntent,
} from "../../src/domain/seat/seat.js";
import type { LogicalId } from "../../src/domain/logical-id.js";
import type { SeatLaunchDeclaration, SeatReader } from "../../src/domain/seat/seat-reader.js";
import { answeringAttachment, type NameAttachment } from "../../src/domain/seat/name-attachment.js";
import type {
  MarkStartupOptions, ReconcileClaimedSeatInput, SeatLaunchOutcome, SeatReconcileOutcome, SeatSupersedeOutcome, SeatWriteOutcome, SeatWriter,
} from "../../src/domain/seat/seat-writer.js";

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
  changeEnvPassthrough(): never { throw new Error("InMemorySeats does not model the lifecycle command changeEnvPassthrough"); }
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

  /** Apply the same name admission and pane rules as the SQLite reader. */
  attachmentAnswering(name: string): NameAttachment {
    if (this.seats.size === 0) return { kind: "no-seats" };
    const held = [...this.seats.values()];
    const archived = (h: { seat: Seat }) => this.rigs.get(h.seat.id.rig)?.archived === true;
    const resolved = resolveSeatName(name, held.map((h) => ({
      nodeId: nodeId(seatKey(h.seat.id)), rigName: this.rigs.get(h.seat.id.rig)?.name ?? "",
      logicalId: h.seat.id.logicalId, archived: archived(h), bound: h.binding?.tmuxSession ?? null,
      recordedNames: h.sessions.map((session) => session.sessionName),
    })));
    const selected = resolved.kind === "none" ? [] : resolved.kind === "unique" ? [resolved.nodeId] : resolved.nodeIds;
    const answering = held.filter((h) => selected.includes(nodeId(seatKey(h.seat.id))));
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

  supersedeForFreshLaunch(id: SeatId, opts?: { readonly clearBinding?: boolean; readonly alsoSupersede?: readonly string[] }): SeatSupersedeOutcome {
    const held = this.seats.get(seatKey(id));
    const seat = this.snapshot(id);
    if (!held || !seat) return { kind: "no-seat" };
    const { supersede } = planFreshLaunch(seat, opts);
    for (const s of held.sessions) if (supersede.includes(s.sessionId)) this.write(s, "superseded", false);
    const cleared = opts?.clearBinding === true && held.binding !== null;
    if (cleared) held.binding = null;
    if (supersede.length === 0 && !cleared) return { kind: "noop", superseded: [] };
    return { kind: "done", superseded: supersede };
  }

  reconcileClaimedSeat(id: SeatId, input: ReconcileClaimedSeatInput): SeatReconcileOutcome {
    const held = this.seats.get(seatKey(id));
    const seat = this.snapshot(id);
    if (!held || !seat) return { kind: "no-seat" };
    if (!validateSessionName(input.sessionName)) return { kind: "refused", reason: `Invalid session name "${input.sessionName}"` };
    const { supersede } = planFreshLaunch(seat);
    const sessionId = `FAKE${String(this.nextId).padStart(8, "0")}`;
    const nextSessions: SeatSession[] = seat.sessions.map((s) =>
      supersede.includes(s.sessionId) ? { ...s, status: "superseded", stoppedOnPurpose: false } : s,
    );
    nextSessions.push({ sessionId, sessionName: input.sessionName, status: "running", startupStatus: "ready", stoppedOnPurpose: false });
    const postRegisterSeat: Seat = { ...seat, sessions: nextSessions };
    const verdict = planBinding(postRegisterSeat, input.binding);
    if (verdict.kind === "refused") return { kind: "refused", reason: verdict.reason };

    this.nextId++;
    for (const s of held.sessions) if (supersede.includes(s.sessionId)) this.write(s, "superseded", false);
    held.sessions.push({ sessionId, sessionName: input.sessionName, status: "running", startupStatus: "ready", stoppedOnPurpose: false });
    held.binding = mergeSeatBinding(held.binding, input.binding);
    if (input.identityVerdict) this.identities.set(seatKey(id), input.identityVerdict);
    return { kind: "reconciled", sessionId, superseded: supersede, persistedEvent: null };
  }

  recordStop(id: SeatId, intent: StopIntent): SeatWriteOutcome {
    return this.move(id, (seat) => planStop(seat, intent), (s) => this.write(s, "exited", intent === "on-purpose"));
  }

  recordDetached(id: SeatId, opts?: { readonly clearBinding?: boolean }): SeatWriteOutcome {
    const held = this.seats.get(seatKey(id));
    const seat = this.snapshot(id);
    if (!held || !seat) return { kind: "no-seat" };
    const planned = planDetach(seat);
    if (planned.kind === "no-occupant") return { kind: "refused", reason: "the seat has no session" };
    if (planned.verdict.kind === "refused") return { kind: "refused", reason: planned.verdict.reason };
    let changed = false;
    if (planned.verdict.kind !== "noop") {
      this.write(held.sessions.find((s) => s.sessionId === planned.sessionId)!, "detached", false);
      changed = true;
    }
    if (opts?.clearBinding === true && held.binding !== null) {
      held.binding = null;
      changed = true;
    }
    return changed ? { kind: "done" } : { kind: "noop" };
  }

  supersedeCurrent(id: SeatId): SeatWriteOutcome {
    return this.move(id, planSupersedeCurrent, (s) => this.write(s, "superseded", false));
  }

  markStartup(id: SeatId, to: StartupStatus, opts?: MarkStartupOptions): SeatWriteOutcome {
    return this.move(id, (seat) => planStartup(seat, to, opts), (s) => { s.startupStatus = to; });
  }

  bindTo(id: SeatId, binding: SeatBindingUpdate): SeatWriteOutcome {
    const held = this.seats.get(seatKey(id));
    const seat = this.snapshot(id);
    if (!held || !seat) return { kind: "no-seat" };
    const verdict = planBinding(seat, binding);
    if (verdict.kind === "refused") return { kind: "refused", reason: verdict.reason };
    held.binding = mergeSeatBinding(held.binding, binding);
    return { kind: "done" };
  }

  clearBinding(id: SeatId): SeatWriteOutcome {
    const held = this.seats.get(seatKey(id));
    if (!held) return { kind: "no-seat" };
    if (held.binding === null) return { kind: "noop" };
    held.binding = null;
    return { kind: "done" };
  }

  replaceBinding(id: SeatId, binding: SeatBindingExact | null, opts?: { readonly rollbackOfSessionId?: string }): SeatWriteOutcome {
    const held = this.seats.get(seatKey(id));
    const seat = this.snapshot(id);
    if (!held || !seat) return { kind: "no-seat" };
    if (binding === null) {
      if (held.binding === null) return { kind: "noop" };
      held.binding = null;
      return { kind: "done" };
    }
    const seatForCheck: Seat = opts?.rollbackOfSessionId
      ? { ...seat, sessions: seat.sessions.filter((s) => s.sessionId !== opts.rollbackOfSessionId) }
      : seat;
    const verdict = planBinding(seatForCheck, binding);
    if (verdict.kind === "refused") return { kind: "refused", reason: verdict.reason };
    held.binding = { ...binding };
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
