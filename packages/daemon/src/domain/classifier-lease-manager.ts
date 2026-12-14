import { ulid } from "ulid";
import type { EventBus } from "./event-bus.js";

/** All the manager asks of the event bus: tell subscribers after a commit. (Persisting the events is the store's, in the same transaction.) */
export type EventNotifier = Pick<EventBus, "notifySubscribers">;
import type { RigEvent } from "./rig-event-types.js";
import { instantOf, timeTextOf, type StoredTime } from "./time-values.js";
import type { ClassifierLeases, ClassifierOccupants, NewClassifierLease } from "./classification-ports.js";
import { requireCurrentClassifierOccupant } from "./classifier-occupant.js";

/**
 * Classifier lease manager (PL-004 Phase B).
 *
 * Daemon-enforced single-writer lease for the project (classifier) primitive.
 * Per PRD § L2 hard rule + slice IMPL § Guard Checkpoint Focus item 2:
 *
 * - Single-writer: at most one lease in `state='active'` at any time, enforced
 *   via partial UNIQUE index `idx_classifier_leases_active_singleton`.
 * - TTL-based expiry: every lease has an `expires_at` (acquired_at + ttlMs).
 * - Heartbeat: `last_heartbeat` is updated by the lease holder. Stale heartbeat
 *   past TTL signals deadness.
 * - Deadness detection: caller of `evaluateDeadness` is the project verb path
 *   OR a watchdog. The manager itself does NOT auto-reclaim — only marks
 *   `expired` when heartbeat is stale.
 * - Reclaim is OPERATOR-VERB ONLY: `rig project --reclaim-classifier
 *   [--if-dead]`. Daemon does NOT auto-reclaim. The reclaim path takes the
 *   active lease away from the previous holder and emits classifier.reclaimed.
 *
 * Pattern mirrors Phase A's hot-potato-enforcer.ts shape: pure validation +
 * lifecycle methods, no Hono. Routes import this; this does not import routes.
 */

export const LEASE_STATES = ["active", "expired", "reclaimed"] as const;
export type LeaseState = (typeof LEASE_STATES)[number];

export interface ClassifierLease {
  leaseId: string;
  classifierSession: string;
  /** workspaces-pocg.15: stored times, minted by the adapter's row mapping; comparisons and every served form read `text`, as the base did. */
  acquiredAt: StoredTime;
  expiresAt: StoredTime;
  lastHeartbeat: StoredTime;
  state: LeaseState;
  reclaimedBySession: string | null;
  reclaimReason: string | null;
}

/** workspaces-pocg.15: a lease as it is served (every route response, and the worker's port over HTTP): each stored time is the text the
 *  store holds, byte for byte, in the field's own position. */
export type ClassifierLeaseView = Omit<ClassifierLease, "acquiredAt" | "expiresAt" | "lastHeartbeat"> & { acquiredAt: string; expiresAt: string; lastHeartbeat: string };

export function classifierLeaseView(lease: ClassifierLease): ClassifierLeaseView {
  return { ...lease, acquiredAt: lease.acquiredAt.text, expiresAt: lease.expiresAt.text, lastHeartbeat: lease.lastHeartbeat.text };
}

export class ClassifierLeaseError extends Error {
  readonly code: string;
  readonly meta: Record<string, unknown> | undefined;
  constructor(code: string, message: string, meta?: Record<string, unknown>) {
    super(message);
    this.code = code;
    this.meta = meta;
  }
}

/**
 * Default lease TTL: 15 minutes. Per PRD: "TTL-based"; concrete value is
 * implementation choice. 15 min is the operator-friendly midpoint between
 * stale-detection latency (longer = slower deadness signal) and unnecessary
 * heartbeat traffic (shorter = more wake-ups). Configurable via constructor
 * option for tests + future tuning.
 */
const DEFAULT_LEASE_TTL_MS = 15 * 60 * 1000;

export interface ClassifierLeaseManagerOptions {
  ttlMs?: number;
  occupants?: ClassifierOccupants;
  /** For tests: inject a deterministic clock. Defaults to `() => new Date()`. */
  now?: () => Date;
  /**
   * Liveness check (per PRD: via whoami-service / node-inventory). Returns
   * true if the session is still alive. The lease-manager calls this when
   * evaluating deadness; if the function returns false AND the lease's
   * heartbeat is stale, the lease is marked expired.
   *
   * Defaults to `() => true` (no liveness check; tests can stub).
   */
  isAlive?: (classifierSession: string) => boolean;
}

export class ClassifierLeaseManager {
  private readonly leases: ClassifierLeases;
  private readonly eventBus: EventNotifier;
  private readonly ttlMs: number;
  private readonly now: () => Date;
  private readonly occupants: ClassifierOccupants | undefined;
  private isAlive: (classifierSession: string) => boolean;

  constructor(
    leases: ClassifierLeases,
    eventBus: EventNotifier,
    opts?: ClassifierLeaseManagerOptions,
  ) {
    this.leases = leases;
    this.eventBus = eventBus;
    this.ttlMs = opts?.ttlMs ?? DEFAULT_LEASE_TTL_MS;
    this.now = opts?.now ?? (() => new Date());
    this.occupants = opts?.occupants;
    this.isAlive = opts?.isAlive ?? (() => true);
  }

  /**
   * Wire post-construction liveness check (used by startup.ts when
   * whoami-service is constructed later in the dep graph).
   */
  attachIsAlive(check: (classifierSession: string) => boolean): void {
    this.isAlive = check;
  }

  /**
   * Acquire the active lease for a classifier session. Fails with
   * `lease_held` (409) if another session currently holds an active lease
   * AND that session is alive. If the held lease is by a dead session, the
   * caller should first invoke `evaluateDeadness` (which marks it expired)
   * or use the operator reclaim path.
   *
   * Idempotent for the SAME classifier_session while its lease is unexpired:
   * re-calling acquire returns the existing lease unchanged (heartbeat is
   * updated separately via `heartbeat`). If the holder's own lease has passed
   * its TTL, acquire expires it and issues a NEW lease id, so a result bound to
   * the old lease id can no longer be written (S02 P1).
   */
  acquire(classifierSession: string, expectedOccupant?: string): ClassifierLease {
    this.requireOccupant(classifierSession, expectedOccupant);
    const active = this.getActiveLease();
    if (active) {
      if (active.classifierSession === classifierSession) {
        if (!this.isPastTtl(active)) {
          // Idempotent re-acquire by current holder.
          return active;
        }
        return this.replaceExpiredOwnLease(active);
      }
      throw new ClassifierLeaseError(
        "lease_held",
        `classifier lease is held by ${active.classifierSession} until ${active.expiresAt.text}; reclaim via 'rig project --reclaim-classifier' if needed`,
        { holder: active.classifierSession, expiresAt: active.expiresAt.text },
      );
    }

    const leaseId = ulid();
    const fresh = this.mintLease(leaseId, classifierSession);
    const persisted = this.leases.issue(fresh.lease, fresh.acquired);
    this.eventBus.notifySubscribers(persisted);
    return this.getByIdOrThrow(leaseId);
  }

  /** Expire the caller's own TTL-passed lease and issue a fresh one, atomically. */
  private replaceExpiredOwnLease(active: ClassifierLease): ClassifierLease {
    const leaseId = ulid();
    const nowIso = this.now().toISOString();
    const fresh = this.mintLease(leaseId, active.classifierSession);
    const events = this.leases.replaceExpired(
      active.leaseId,
      { type: "classifier.lease_expired", leaseId: active.leaseId, classifierSession: active.classifierSession, expiredAt: nowIso },
      fresh.lease,
      fresh.acquired,
    );
    for (const e of events) this.eventBus.notifySubscribers(e);
    return this.getByIdOrThrow(leaseId);
  }

  /** The lease to issue and its acquired event, from one reading of the clock each for the acquire and the expiry (as the insert always read it). */
  private mintLease(leaseId: string, classifierSession: string): { lease: NewClassifierLease; acquired: RigEvent } {
    const acquiredAt = instantOf(this.now());
    const expiresAt = instantOf(new Date(this.now().getTime() + this.ttlMs));
    return {
      lease: { leaseId, classifierSession, acquiredAt, expiresAt },
      acquired: { type: "classifier.lease_acquired", leaseId, classifierSession, acquiredAt, expiresAt },
    };
  }

  private isPastTtl(lease: ClassifierLease): boolean {
    return instantOf(this.now()) > lease.expiresAt.text;
  }

  /**
   * Heartbeat from the lease holder. Updates `last_heartbeat` and extends
   * `expires_at` by the TTL (sliding-window TTL semantics).
   */
  heartbeat(leaseId: string, classifierSession: string, expectedOccupant?: string): ClassifierLease {
    this.requireOccupant(classifierSession, expectedOccupant);
    const lease = this.getById(leaseId);
    if (!lease) {
      throw new ClassifierLeaseError("lease_not_found", `lease ${leaseId} not found`);
    }
    if (lease.classifierSession !== classifierSession) {
      throw new ClassifierLeaseError(
        "lease_session_mismatch",
        `lease ${leaseId} is held by ${lease.classifierSession}, not ${classifierSession}`,
      );
    }
    if (lease.state !== "active") {
      throw new ClassifierLeaseError(
        "lease_not_active",
        `lease ${leaseId} is in state ${lease.state}; cannot heartbeat`,
      );
    }
    // S02 P1: a lease past its TTL cannot be revived by a heartbeat. The holder
    // must acquire again (which issues a new lease id for its own expired lease).
    if (this.isPastTtl(lease)) {
      throw new ClassifierLeaseError(
        "lease_expired",
        `lease ${leaseId} expired at ${lease.expiresAt.text}; acquire a new lease instead of heartbeating`,
        { expiresAt: lease.expiresAt.text },
      );
    }

    const now = this.now();
    const lastHeartbeat = instantOf(now);
    const expiresAt = instantOf(new Date(now.getTime() + this.ttlMs));

    this.leases.extend(leaseId, lastHeartbeat, expiresAt);

    return this.getByIdOrThrow(leaseId);
  }

  /**
   * Evaluate deadness for the currently-active lease. If the lease's
   * heartbeat is stale (now > expires_at) OR the holder is reported dead
   * by `isAlive`, mark the lease expired and emit classifier.lease_expired
   * + classifier.dead. Returns the (now-expired) lease, or null if no
   * active lease exists or it remains alive.
   *
   * Called by: project verb path (before acquire, to clear dead leases),
   * watchdog (periodic sweep), or operator-driven check.
   *
   * Per PRD: this method does NOT reclaim — it only marks expired. The
   * next `acquire` call by ANY session can then succeed (since the partial
   * UNIQUE on state='active' is now empty).
   */
  evaluateDeadness(): ClassifierLease | null {
    const active = this.getActiveLease();
    if (!active) return null;
    const nowIso = this.now().toISOString();
    const ttlPassed = nowIso > active.expiresAt.text;
    const sessionDead = !this.isAlive(active.classifierSession);
    if (!ttlPassed && !sessionDead) return null;

    const events: RigEvent[] = [{
      type: "classifier.lease_expired",
      leaseId: active.leaseId,
      classifierSession: active.classifierSession,
      expiredAt: nowIso,
    }];
    if (sessionDead) {
      events.push({
        type: "classifier.dead",
        leaseId: active.leaseId,
        classifierSession: active.classifierSession,
        lastHeartbeat: timeTextOf(active.lastHeartbeat.text),
        detectedAt: nowIso,
      });
    }

    for (const e of this.leases.expire(active.leaseId, events)) this.eventBus.notifySubscribers(e);
    return this.getByIdOrThrow(active.leaseId);
  }

  /**
   * Operator-verb reclaim. Per PRD § L2 hard rule: ONLY this path may take
   * an active lease away from its holder. Daemon does NOT auto-reclaim.
   *
   * - If `ifDead`: only succeed when isAlive(holder) returns false. If the
   *   holder is alive, refuse with `lease_still_active`.
   * - If `!ifDead`: take the lease unconditionally.
   *
   * Marks the active lease state='reclaimed', records reclaimed_by_session
   * + reclaim_reason, and emits classifier.reclaimed. The next acquire
   * (by ANY session) can then succeed.
   */
  reclaim(byClassifierSession: string, opts?: { ifDead?: boolean | undefined; reason?: string | undefined }, expectedOccupant?: string): ClassifierLease {
    this.requireOccupant(byClassifierSession, expectedOccupant);
    const active = this.getActiveLease();
    if (!active) {
      throw new ClassifierLeaseError(
        "no_active_lease",
        "no active classifier lease to reclaim",
      );
    }
    if (opts?.ifDead === true && this.isAlive(active.classifierSession)) {
      throw new ClassifierLeaseError(
        "lease_still_active",
        `classifier lease holder ${active.classifierSession} is still alive; --if-dead refuses to reclaim`,
        { holder: active.classifierSession },
      );
    }
    const reason = opts?.reason ?? (opts?.ifDead ? "operator-reclaim --if-dead" : "operator-reclaim");
    const reclaimedAt = this.now().toISOString();

    const persisted = this.leases.reclaim(active.leaseId, byClassifierSession, reason, {
      type: "classifier.reclaimed",
      leaseId: active.leaseId,
      previousClassifierSession: active.classifierSession,
      reclaimedBySession: byClassifierSession,
      reason,
      reclaimedAt,
    });
    this.eventBus.notifySubscribers(persisted);
    return this.getByIdOrThrow(active.leaseId);
  }

  /**
   * Validation hook used by project-classifier: returns the active lease
   * iff the supplied session holds it, else throws. Centralizes the
   * "must hold the lease to project" check.
   *
   * With `leaseId` (S02 P1), the caller must also hold THAT lease: a result
   * computed under a replaced lease is refused with `lease_mismatch`, even when
   * the same session holds the new lease. Safe to call inside a write
   * transaction (reads only).
   */
  requireActiveHolder(classifierSession: string, leaseId?: string, expectedOccupant?: string): ClassifierLease {
    return this.requireHolder(this.getActiveLease(), classifierSession, leaseId, expectedOccupant);
  }

  /**
   * The same rule over a lease the caller already read: the attempt ledger and the classifier read the active lease INSIDE their own write
   * transaction (the decider ports) and judge it here, against this manager's clock, so the check and the write cannot be separated.
   */
  requireHolder(active: ClassifierLease | null, classifierSession: string, leaseId?: string, expectedOccupant?: string): ClassifierLease {
    this.requireOccupant(classifierSession, expectedOccupant);
    return requireActiveHolderOf(active, classifierSession, leaseId, this.now().toISOString());
  }

  /** Shared occupant fence for direct domain callers and HTTP admission. */
  requireOccupant(classifierSession: string, expectedOccupant?: string): void {
    requireCurrentClassifierOccupant(this.occupants, classifierSession, expectedOccupant);
  }

  getActiveLease(): ClassifierLease | null {
    return this.leases.findActive();
  }

  getById(leaseId: string): ClassifierLease | null {
    return this.leases.findById(leaseId);
  }

  list(opts?: { classifierSession?: string; limit?: number }): ClassifierLease[] {
    return this.leases.list({ ...(opts?.classifierSession ? { classifierSession: opts.classifierSession } : {}), limit: opts?.limit ?? 100 });
  }

  private getByIdOrThrow(leaseId: string): ClassifierLease {
    const lease = this.getById(leaseId);
    if (!lease) {
      throw new ClassifierLeaseError("lease_not_found", `lease ${leaseId} not found after write`);
    }
    return lease;
  }
}

/**
 * The lease-holder rule, pure: the active lease iff `classifierSession` holds it (and, with `leaseId`, that very lease) and it has not expired, else the
 * ClassifierLeaseError to throw.
 */
function requireActiveHolderOf(active: ClassifierLease | null, classifierSession: string, leaseId: string | undefined, nowIso: string): ClassifierLease {
  if (!active) {
    throw new ClassifierLeaseError(
      "no_active_lease",
      "no active classifier lease; call acquire first",
    );
  }
  if (active.classifierSession !== classifierSession) {
    throw new ClassifierLeaseError(
      "lease_held",
      `classifier lease is held by ${active.classifierSession}, not ${classifierSession}`,
      { holder: active.classifierSession },
    );
  }
  if (active.expiresAt.text < nowIso) {
    throw new ClassifierLeaseError(
      "lease_expired",
      `classifier lease for ${classifierSession} expired at ${active.expiresAt.text}`,
    );
  }
  if (leaseId !== undefined && active.leaseId !== leaseId) {
    throw new ClassifierLeaseError(
      "lease_mismatch",
      `result is bound to lease ${leaseId}, but the active lease for ${classifierSession} is ${active.leaseId}`,
      { activeLeaseId: active.leaseId, suppliedLeaseId: leaseId },
    );
  }
  return active;
}
