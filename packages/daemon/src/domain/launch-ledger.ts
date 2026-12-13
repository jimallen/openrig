// workspaces-pocg.9.7 U12c-4c: the IN-FLIGHT LAUNCH LEDGER, a domain aggregate (build-arch seam verdict 2026-11-24 19:23Z): which occupant generation each seat is launching right now, and the hook identity
// that launch's Claude or Codex reported before its row existed. It does no I/O, so it has no adapter: the class lives in the domain, is constructed ONCE in the composition root (startup.ts) and is
// injected, so no domain class builds it and no module holds it (ruling D). In memory only: a daemon restart forgets every launch in flight, and that is safe (a hook naming a forgotten generation
// is "foreign", written nowhere, so a restart mid-launch fails closed).
//
// Invariants (each pinned by a row in test/launch-ledger-census.test.ts):
//  1. one in-flight launch per seat: a re-reserve supersedes, and hold, abandon and consume with the OLD generation are rejected;
//  2. abandon and consume touch only the exact generation, and a null generation never matches (nothing changes, null comes back);
//  3. a hold requires the seat's in-flight generation (false otherwise), and a hold after consume is rejected (the entry is gone);
//  4. a consumed entry is gone even when nothing was held;
//  5. seats are independent: no operation on one seat changes another.
import type { NodeId } from "./node-id.js";
import type { SessionRecords } from "./session-records.js";
import type { HookResumeIdentity } from "./session-registry.js";
import { recordHookResumeIdentity, type LaunchStanding } from "./resume-identity.js";

/** What a consumed launch hands back: the identity its hook reported while launching, or null when none was held. */
export interface LaunchConsumed {
  held: HookResumeIdentity | null;
}

export interface LaunchLedger extends LaunchStanding {
  /** Start the seat's launch of this generation; a launch already in flight for the seat is superseded. */
  reserve(seat: NodeId, generation: string): void;
  /** Drop the seat's in-flight launch iff it is exactly this generation (a null generation matches nothing). */
  abandon(seat: NodeId, generation: string | null): void;
  /** Remove the seat's in-flight launch iff it is exactly this generation and return what it held; null when it is not (a null generation never matches). */
  consume(seat: NodeId, generation: string | null): LaunchConsumed | null;
}

export class InMemoryLaunchLedger implements LaunchLedger {
  private readonly launches: Map<NodeId, { generation: string; held: HookResumeIdentity | null }> = new Map();

  reserve(seat: NodeId, generation: string): void {
    this.launches.set(seat, { generation, held: null });
  }

  inFlight(seat: NodeId): string | null {
    return this.launches.get(seat)?.generation ?? null;
  }

  hold(seat: NodeId, generation: string, identity: HookResumeIdentity): boolean {
    const launch = this.launches.get(seat);
    if (!launch || launch.generation !== generation) return false;
    launch.held = identity;
    return true;
  }

  abandon(seat: NodeId, generation: string | null): void {
    if (generation && this.launches.get(seat)?.generation === generation) this.launches.delete(seat);
  }

  consume(seat: NodeId, generation: string | null): LaunchConsumed | null {
    const launch = generation ? this.launches.get(seat) : undefined;
    if (!launch || launch.generation !== generation) return null;
    this.launches.delete(seat);
    return { held: launch.held };
  }
}

/** Where a new occupant generation's id comes from (the composition root supplies a UUID source; a test supplies a counting one). */
export interface LaunchIdSource {
  next(): string;
}

/** workspaces-kpp: reserve the occupant generation the seat's launch will carry. Null when the tenure ledger cannot be read (the launch proceeds with no generation, as before): the probe is a
 *  question for the records, the mint is the id source's, and only the reservation is the ledger's. */
export function reserveLaunchGeneration(records: SessionRecords, ledger: LaunchLedger, ids: LaunchIdSource, seat: NodeId): string | null {
  if (!records.tenureLedgerAvailable()) return null;
  const generation = ids.next();
  ledger.reserve(seat, generation);
  return generation;
}

/** workspaces-sl1: the registration that consumed `generation` (now the seat's current tenure) applies the id its launch's hook reported while launching, onto `session`, through the same decision as a live
 *  hook (the fork-claim rule included). Call it once the row exists and the seat's continuity is recorded. True when an id was written. Never throws. */
export function applyHeldLaunchIdentity(records: SessionRecords, ledger: LaunchLedger, seat: NodeId, session: string, generation: string | null): boolean {
  const consumed = ledger.consume(seat, generation);
  if (!consumed?.held) return false;
  try {
    return recordHookResumeIdentity(records, ledger, { ...consumed.held, sessionId: session, nodeId: seat, generation });
  } catch {
    return false;
  }
}

/** The one object the launch paths (NodeLauncher, SeatHandoverService) and the hook route share: the records, the ledger and the id source, built once in the composition root. Sharing one instance
 *  is the point: a reserve that lands in one ledger while the consume reads another is a silent split brain (the hook would read as "foreign" and be written nowhere). */
export class LaunchGenerations {
  private readonly deps: { records: SessionRecords; ledger: LaunchLedger; ids: LaunchIdSource };
  constructor(deps: { records: SessionRecords; ledger: LaunchLedger; ids: LaunchIdSource }) {
    this.deps = deps;
  }

  /** The records port backing this launch ledger's tenure checks. */
  get records(): SessionRecords {
    return this.deps.records;
  }

  /** The ledger the hook decision reads (LaunchStanding): the same instance the launch paths reserve into. */
  get ledger(): LaunchLedger {
    return this.deps.ledger;
  }

  reserve(seat: NodeId): string | null {
    return reserveLaunchGeneration(this.deps.records, this.deps.ledger, this.deps.ids, seat);
  }

  abandon(seat: NodeId, generation: string | null): void {
    this.deps.ledger.abandon(seat, generation);
  }

  applyHeld(seat: NodeId, session: string, generation: string | null): boolean {
    return applyHeldLaunchIdentity(this.deps.records, this.deps.ledger, seat, session, generation);
  }
}
