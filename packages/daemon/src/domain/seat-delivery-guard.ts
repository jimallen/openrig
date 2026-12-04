import { AsyncLocalStorage } from "node:async_hooks";
import type Database from "better-sqlite3";
import { registeredPaneSql } from "./binding-pane.js";
import type { RigId } from "./rig-id.js";
import type { NodeId } from "./node-id.js";
import type { SeatNameResolution } from "./seat-name-resolution.js";

/** A binding is captured before waiting. Never rebind an old operation to a new occupant. */
export interface GuardTarget {
  nodeId: NodeId;
  session: string;
  occupant: string | null;
  pane: string | null;
}

interface Lease {
  target: GuardTarget;
  active: boolean;
  origin: "automatic" | "human";
  lifecycle?: boolean;
}

export class DeliveryGuardError extends Error {
  constructor(readonly code: string, message: string) { super(message); }

  // Hono's error protocol also preserves this typed refusal on lifecycle routes.
  getResponse(): Response {
    return Response.json({ ok: false, code: this.code, error: this.message }, { status: 409 });
  }
}

export interface GuardPreference {
  nodeId: NodeId;
  desired: boolean;
  effective: boolean;
  pending: boolean;
}

/** One serialization domain for preference activation, delivery and writing lifecycle.
 * No timer drains held messages. Async context carries a lease through nested adapters;
 * active=false prevents a detached task from retaining permission after its operation ends.
 */
export class SeatDeliveryGuard {
  private readonly tails = new Map<string, Promise<void>>();
  private readonly scope = new AsyncLocalStorage<Map<string, Lease>>();
  private readonly lifecycleLeases = new Map<string, Lease>();
  private readonly humanLeases = new Set<Lease>();
  /** Socket writes in flight per seat (workspaces-o9o.7): a lifecycle lease waits for these to finish before its body runs. */
  private readonly socketWrites = new Map<string, { count: number; drained: Array<() => void> }>();

  constructor(
    readonly db: Database.Database,
    private readonly resolve: (target: string) => GuardTarget | null,
    private readonly resolveNode: (id: NodeId) => GuardTarget | null = (id) => resolve(id),
    private readonly uniqueTerminal: (id: NodeId, address: string) => boolean = () => false,
  ) {}

  /**
   * workspaces-pocg.9.2: whether `outbox` records on the connection this guard holds. A held message is a guard row (this connection) and an outbox
   * row (the outbox's), so the seat routes that match one to the other read and retire nothing when the two sit on different connections.
   * TRANSITIONAL, like OutboxCustody.sharesConnectionWith, which it asks: it goes when the guard and the outbox share one persistence port.
   */
  servesOutbox(outbox: { sharesConnectionWith(handle: object): boolean }): boolean { return outbox.sharesConnectionWith(this.db); }

  /** Startup-only, before exposing routes or starting writers. A stopped operation cannot
   * retain an in-memory lease. Persisted desired protection applies at the new boundary. */
  recoverActivation(): void {
    this.db.transaction(() => {
      this.db.prepare("UPDATE seat_delivery_guards SET effective = desired WHERE effective != desired").run();
      this.db.prepare("UPDATE seat_delivery_guard_changes SET effective_at = ? WHERE effective_at IS NULL")
        .run(new Date().toISOString());
    })();
  }

  preference(nodeId: NodeId): GuardPreference {
    const row = this.db.prepare("SELECT desired, effective FROM seat_delivery_guards WHERE node_id = ?")
      .get(nodeId) as { desired: number; effective: number } | undefined;
    return { nodeId, desired: !!row?.desired, effective: !!row?.effective, pending: row !== undefined && row.desired !== row.effective };
  }

  maybeTarget(name: string): GuardTarget | null { return this.resolve(name); }

  target(name: string): GuardTarget {
    const target = this.resolve(name);
    if (!target) throw new DeliveryGuardError("guard_target_unknown", `Cannot establish managed input target ${name}; no input written.`);
    return target;
  }

  /** Recorded identity is resolved by node key, never by a matching name. */
  targetOfNode(id: NodeId): GuardTarget {
    let target: GuardTarget | null;
    try { target = this.resolveNode(id); }
    catch { throw new DeliveryGuardError("guard_target_unknown", `Cannot read managed input node ${id}; no input written.`); }
    if (!target || target.nodeId !== id) throw new DeliveryGuardError("guard_target_unknown", `Cannot establish managed input node ${id}; no input written.`);
    return target;
  }

  /** The address must not be claimed by another live node. */
  terminalAddressIsUnique(id: NodeId, address: string): boolean {
    try { return this.uniqueTerminal(id, address); } catch { return false; }
  }

  private same(a: GuardTarget, b: GuardTarget): boolean {
    return a.nodeId === b.nodeId && a.session === b.session && a.occupant === b.occupant && a.pane === b.pane;
  }

  private async serial<T>(nodeId: NodeId, fn: () => Promise<T>): Promise<T> {
    const before = this.tails.get(nodeId) ?? Promise.resolve();
    let release!: () => void;
    const done = new Promise<void>(resolve => { release = resolve; });
    const tail = before.then(() => done);
    this.tails.set(nodeId, tail);
    await before;
    try { return await fn(); }
    finally { release(); if (this.tails.get(nodeId) === tail) this.tails.delete(nodeId); }
  }

  async set(nodeId: NodeId, enabled: boolean, actor: string, reason: string, timeoutMs = 2000): Promise<GuardPreference> {
    if (!actor.trim() || !reason.trim()) throw new DeliveryGuardError("guard_reason_required", "Actor and reason are required.");
    const at = new Date().toISOString();
    const change = this.db.transaction(() => {
      const old = this.preference(nodeId);
      this.db.prepare(`INSERT INTO seat_delivery_guards(node_id, desired, effective, actor, reason, changed_at)
        VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(node_id) DO UPDATE SET
        desired=excluded.desired, actor=excluded.actor, reason=excluded.reason, changed_at=excluded.changed_at`)
        .run(nodeId, Number(enabled), Number(old.effective), actor, reason, at);
      return this.db.prepare(`INSERT INTO seat_delivery_guard_changes(node_id, desired, previous_desired, previous_effective, actor, reason, requested_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)`).run(nodeId, Number(enabled), Number(old.desired), Number(old.effective), actor, reason, at).lastInsertRowid;
    })();
    const activation = this.serial(nodeId, async () => {
      this.db.transaction(() => {
        // Later requests are serialized too. Apply each accepted transition, in order.
        this.db.prepare("UPDATE seat_delivery_guards SET effective = ? WHERE node_id = ?").run(Number(enabled), nodeId);
        this.db.prepare("UPDATE seat_delivery_guard_changes SET effective_at = ? WHERE id = ?")
          .run(new Date().toISOString(), change);
      })();
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([activation, new Promise<void>(resolve => { timer = setTimeout(resolve, timeoutMs); })]);
      return this.preference(nodeId);
    } finally { if (timer) clearTimeout(timer); }
  }

  /** fn must include lifecycle preflight, effects and last write. Retention callbacks
   * execute under this same lease, before any pane capture/paste/submit branch. */
  async operation<T>(name: string, fn: () => Promise<T>, held?: (target: GuardTarget) => Promise<T>, expectedNodeId?: NodeId): Promise<T> {
    const resolve = (): GuardTarget => {
      if (expectedNodeId === undefined) return this.target(name);
      const target = this.targetOfNode(expectedNodeId);
      if (target.session !== name) throw new DeliveryGuardError("guard_target_unknown", `Cannot establish managed input target ${name}; no input written.`);
      return target;
    };
    const bound = resolve();
    const inherited = this.scope.getStore()?.get(bound.nodeId);
    if (inherited?.active && inherited.target.nodeId === bound.nodeId) {
      if (!inherited.active || !this.same(inherited.target, resolve())) throw new DeliveryGuardError("guard_target_changed", "Input target/occupant changed; no input written.");
      return fn();
    }
    return this.serial(bound.nodeId, async () => {
      const current = resolve();
      if (!this.same(bound, current)) throw new DeliveryGuardError("guard_target_changed", "Input target changed while waiting; no input written.");
      const pref = this.preference(bound.nodeId);
      if (pref.effective || pref.desired) {
        if (held) return held(bound);
        throw new DeliveryGuardError("typing_guard_enabled", "Automatic input is paused for this seat. Disable its typing guard explicitly before this writing operation.");
      }
      const lease: Lease = { target: bound, active: true, origin: "automatic" };
      try { return await this.scope.run(new Map([...(this.scope.getStore() ?? []), [lease.target.nodeId, lease]]), fn); }
      finally { lease.active = false; }
    });
  }

  /** Who holds the input lease on this seat in the current async context: a person typing in the viewer (`human`), an
   *  automatic send (`automatic`), or nobody. A transport that must decide whether a dialog may be answered reads it:
   *  only a person's keystrokes may (see defaultBlockedPolicy). Null for a seat with no lease here, and for an unresolved name. */
  leaseOrigin(name: string): "automatic" | "human" | null {
    const target = this.maybeTarget(name);
    if (!target) return null;
    const lease = this.scope.getStore()?.get(target.nodeId);
    return lease?.active ? lease.origin : null;
  }

  /** A lifecycle lease is running on this seat and the caller is not inside it. A wait behind it can last a whole startup, so a caller that can come
   *  back, as the pump's passes can, asks this first rather than queue for it. */
  heldByAnotherLifecycle(name: string): boolean {
    const target = this.maybeTarget(name);
    const lease = target ? this.lifecycleLeases.get(target.nodeId) : undefined;
    return lease !== undefined && this.scope.getStore()?.get(target!.nodeId) !== lease;
  }

  heldByAnotherLifecycleNode(id: NodeId): boolean {
    const lease = this.lifecycleLeases.get(id);
    return lease !== undefined && this.scope.getStore()?.get(id) !== lease;
  }

  /** A lifecycle lease holds this seat right now, whoever asks. `ownsLifecycle` answers only for code running inside the lease's
   *  async context (it reads the AsyncLocalStorage), so a timer-driven poller such as the identity reconciler always gets false
   *  from it. This one reads the lease table itself: true from the moment `lifecycle` holds the seat until it releases it. */
  lifecycleHeld(nodeId: NodeId): boolean {
    return this.lifecycleLeases.get(nodeId)?.active === true;
  }

  /** How many seats lifecycle leases hold right now: a multi-seat operation (restore, `rig down`) holds one per seat for its whole run. */
  lifecycleHeldCount(): number {
    let n = 0;
    for (const lease of this.lifecycleLeases.values()) if (lease.active) n++;
    return n;
  }

  ownsLifecycle(nodeId: NodeId): boolean {
    const lease = this.scope.getStore()?.get(nodeId);
    if (!lease?.active || !lease.lifecycle) return false;
    this.assertCurrent(nodeId, lease);
    return true;
  }

  /** Multi-seat restore takes leases in stable order before any rig mutation.
   * Nested per-seat launch joins these leases; it must not reacquire them. */
  async lifecycle<T>(nodeIds: NodeId[], fn: () => Promise<T>): Promise<T> {
    const ids = [...new Set(nodeIds)].sort();
    const acquire = async (index: number): Promise<T> => {
      const id = ids[index]; if (!id) return fn();
      if (this.ownsLifecycle(id)) return acquire(index + 1);
      return this.operation(id, async () => {
        const lease = this.scope.getStore()!.get(id)!;
        lease.lifecycle = true;
        this.lifecycleLeases.set(id, lease);
        try {
          // workspaces-o9o.7: from here no socket write to this seat starts; one already writing finishes before the operation does anything.
          await this.socketWritesDrained(id);
          return await acquire(index + 1);
        }
        finally { this.lifecycleLeases.delete(id); }
      });
    };
    return acquire(0);
  }

  /** A write that types nothing, the Claude inbox socket, made atomically with respect to lifecycle leases (workspaces-o9o.7). The socket is not a
   *  typing operation, so it never queues on the seat's serial lease and the typing guard does not apply; but it must never write into an occupant a
   *  lifecycle operation (`rig seat launch --fresh --stop`, a handover, a restore) is replacing. Invariant: no socket write runs while a lifecycle
   *  operation's body runs on the seat.
   *  - A lease already held: `held()`, without waiting.
   *  - Otherwise the write is counted in flight in the same synchronous step as the check, and a lease taken later waits for it (`lifecycle`).
   *  - `clear()` is true while no lease has been taken since. Call it with no await between it and the write: a write still deciding when a lease
   *    arrives then writes nothing.
   *  Inside the seat's own lease, `fn` runs as it is: the caller is the operation. An unresolvable seat cannot be leased. */
  async outsideLifecycle<T>(name: string, fn: (clear: () => boolean) => Promise<T>, held: () => Promise<T>, expectedNodeId?: NodeId): Promise<T> {
    const target = expectedNodeId === undefined ? this.maybeTarget(name) : this.targetOfNode(expectedNodeId);
    if (!target || target.session !== name) return expectedNodeId === undefined ? fn(() => true) : held();
    const nodeId = target.nodeId;
    const inherited = this.scope.getStore()?.get(nodeId);
    if (inherited?.active) {
      if (expectedNodeId === undefined) return fn(() => true);
      if (!this.same(inherited.target, target)) return held();
      return fn(() => inherited.active && this.same(inherited.target, this.targetOfNode(expectedNodeId)));
    }
    if (this.lifecycleLeases.has(nodeId)) return held();
    const writes = this.socketWrites.get(nodeId) ?? { count: 0, drained: [] };
    writes.count += 1;
    this.socketWrites.set(nodeId, writes);
    try {
      return await fn(() => !this.lifecycleLeases.has(nodeId) && (expectedNodeId === undefined || this.same(target, this.targetOfNode(expectedNodeId))));
    } finally {
      writes.count -= 1;
      if (writes.count === 0) {
        this.socketWrites.delete(nodeId);
        for (const done of writes.drained.splice(0)) done();
      }
    }
  }

  private socketWritesDrained(nodeId: NodeId): Promise<void> {
    const writes = this.socketWrites.get(nodeId);
    if (!writes) return Promise.resolve();
    return new Promise<void>((resolve) => { writes.drained.push(resolve); });
  }

  /** Called only after an intentional lifecycle binding change, under its lease.
   * Ordinary sends cannot adopt a replacement occupant or recycled pane. */
  rebindLifecycle(nodeId: NodeId): void {
    const lease = this.scope.getStore()?.get(nodeId);
    if (!lease?.active || !lease.lifecycle) throw new DeliveryGuardError("guard_lease_required", "Binding changes require the complete lifecycle lease.");
    lease.target = this.target(nodeId);
  }

  private assertCurrent(name: string, lease: Lease): void {
    if (!lease.active || !this.same(lease.target, this.target(name))) {
      throw new DeliveryGuardError("guard_target_changed", "Input target/occupant changed; no input written.");
    }
  }

  /** Synchronous final-effect check: no await between this and issuing the write. */
  checkInput(name: string): void {
    const target = this.target(name);
    const lease = this.scope.getStore()?.get(target.nodeId);
    if (!lease) throw new DeliveryGuardError("guard_lease_required", "Input requires an active operation lease.");
    this.assertCurrent(name, lease);
  }

  checkInputNode(id: NodeId, address: string): void {
    const target = this.targetOfNode(id);
    const lease = this.scope.getStore()?.get(id);
    if (!lease?.active || !this.same(lease.target, target)) throw new DeliveryGuardError("guard_target_changed", "Input target/occupant changed; no input written.");
    if (target.pane !== address) throw new DeliveryGuardError("guard_target_changed", "The node address changed; no input written.");
    if (!this.terminalAddressIsUnique(id, address)) throw new DeliveryGuardError("guard_target_unknown", "The node address is unavailable or shared; no input written.");
  }

  inputNode<T>(id: NodeId, address: string, fn: () => Promise<T>): Promise<T> {
    this.checkInputNode(id, address);
    return fn();
  }

  /** Reconciliation is a synchronous DB transaction, not a nested input operation.
   * Refuse rather than waiting on a sender that could itself be awaiting this call.
   * Pending activation and explicit human input protect the same occupant boundary. */
  reconcileBinding<T>(expected: GuardTarget, commit: () => T): T {
    if (!this.same(expected, this.target(expected.nodeId))) {
      throw new DeliveryGuardError("guard_target_changed", "Reconciliation target changed during observation; retry with current identity.");
    }
    if (this.tails.has(expected.nodeId) || [...this.humanLeases].some(l => l.active && l.target.nodeId === expected.nodeId)) {
      throw new DeliveryGuardError("guard_operation_in_progress", "Seat operation in progress; reconciliation did not change custody. Retry after it finishes.");
    }
    const pref = this.preference(expected.nodeId);
    if (pref.desired || pref.effective) {
      throw new DeliveryGuardError("typing_guard_enabled", "Reconciliation cannot replace the occupant while typing protection is enabled.");
    }
    return commit();
  }

  async input<T>(name: string, fn: () => Promise<T>): Promise<T> {
    const target = this.target(name);
    const lease = this.scope.getStore()?.get(target.nodeId);
    if (lease?.active) { this.assertCurrent(name, lease); return fn(); }
    return this.operation(name, fn);
  }

  /** Internal broker path only; never an option accepted by the send HTTP route. */
  async humanInput<T>(name: string, fn: () => Promise<T>): Promise<T> {
    const target = this.target(name);
    const lease: Lease = { target, active: true, origin: "human" };
    this.humanLeases.add(lease);
    try { return await this.scope.run(new Map([...(this.scope.getStore() ?? []), [lease.target.nodeId, lease]]), fn); }
    finally { lease.active = false; this.humanLeases.delete(lease); }
  }
}

/** hc cutover: whether `bindings` has the terminal address (migration 121). A curated-migration database may not. */
const addressColumns = new WeakSet<Database.Database>();
function hasTerminalAddressColumn(db: Database.Database): boolean {
  // Only a yes is remembered: a database that gains the column later (a migration run after the first look) is seen.
  if (addressColumns.has(db)) return true;
  const found = (db.prepare("PRAGMA table_info(bindings)").all() as Array<{ name: string }>).some((column) => column.name === "terminal_address");
  if (found) addressColumns.add(db);
  return found;
}

/** Current binding, never a latest historical session-name guess. Unbound seats
 * resolve by node/canonical address for preferences and lifecycle preflight.
 *
 * #174: an archived rig can keep a binding to the same session name as a live
 * seat, so unarchived matches win; archived ones count only when nothing else
 * matches, and then exactly one match is required.
 *
 * Fork note (identity-era regression, observed 2026-09-30): same-name relaunches
 * leave stale rows behind — a stopped rig kept its binding, and clause-5 catches
 * every old unbound node of the same name. The strict ambiguity refusal must not
 * change for pane-duplicates or same-rig collisions (see #141 tests); among
 * unarchived rows, when a SESSION NAME or pane matches bound rows across
 * DIFFERENT rigs (history stacking), resolve to the binding whose session is
 * running — never to the dead row. */
export function resolveGuardTarget(db: Database.Database, name: string, resolved?: SeatNameResolution): GuardTarget | null {
  // An hc seat has no pane (migration 121 clears `tmux_pane`): its terminal address stands in as the pane, so the lease
  // still names exactly one terminal and a seat relaunched under a new address is a changed target, as a recycled pane is.
  const rows = db.prepare(`SELECT n.id AS nodeId, n.rig_id AS rigId, n.logical_id AS logicalId,
      coalesce(b.tmux_session, replace(n.logical_id,'.','-') || '@' || r.name) AS session,
      ${registeredPaneSql(db)} AS pane,
      s.id AS liveSessionId,
      (SELECT generation_uuid FROM occupant_tenures t WHERE t.node_id=n.id ORDER BY generation_ordinal DESC LIMIT 1) AS occupant,
      r.archived_at AS archivedAt
    FROM nodes n JOIN rigs r ON r.id=n.rig_id LEFT JOIN bindings b ON b.node_id=n.id
    LEFT JOIN sessions s ON s.node_id=n.id AND s.status='running'
    WHERE n.id=? OR b.tmux_session=? OR ${registeredPaneSql(db)}=? OR n.logical_id=?
      OR (b.tmux_session IS NULL AND replace(n.logical_id,'.','-') || '@' || r.name=?) OR n.id=?
    ORDER BY (CASE WHEN b.tmux_session = ? AND s.id IS NOT NULL THEN 0 ELSE 1 END),
             (b.tmux_session IS NOT NULL) DESC, r.created_at DESC`)
    .all(name, name, name, name, name, resolved?.kind === "unique" ? resolved.nodeId : null, name) as Array<GuardTarget & { rigId: RigId; logicalId: string; liveSessionId: string | null; archivedAt: string | null }>;
  const strip = (row: (typeof rows)[number]): GuardTarget => {
    return { nodeId: row.nodeId, session: row.session, occupant: row.occupant, pane: row.pane };
  };
  // Node, pane and logical-id lookups retain their existing direct-key rules.
  const direct = rows.some((row) => row.nodeId === name || row.pane === name || row.logicalId === name);
  if (!direct && resolved?.kind === "ambiguous") {
    throw new DeliveryGuardError("seat_identity_ambiguous", `The destination ${name} is ambiguous; no input written.`);
  }
  if (!direct && resolved?.kind === "unique") {
    const row = rows.find((candidate) => candidate.nodeId === resolved.nodeId);
    return row ? { ...strip(row), session: name } : null;
  }
  const originalRows = direct ? rows.filter((row) => row.nodeId === name || row.pane === name || row.logicalId === name || row.session === name) : rows;
  const unarchived = originalRows.filter((row) => row.archivedAt === null);
  if (unarchived.length === 0) return originalRows.length === 1 ? strip(originalRows[0]!) : null;
  if (unarchived.length === 1) return strip(unarchived[0]!);
  const boundBySession = unarchived.filter((r) => r.session === name);
  const boundByPane = unarchived.filter((r) => r.pane === name);
  // Same-rig duplicates stay refused (#141). Cross-rig history stacking — pane
  // ids like %42 recycle across servers/restarts, so a dead rig's pane binding
  // may numerically equal the live one's — disambiguates to the running session.
  for (const set of [boundBySession, boundByPane]) {
    if (set.length <= 1) continue;
    const rigsForSet = new Set(set.map((r) => r.rigId));
    if (rigsForSet.size === 1) return null;
    const live = set.filter((r) => r.liveSessionId !== null);
    const distinctLiveRigs = new Set(live.map((r) => r.rigId));
    if (distinctLiveRigs.size === 1) return strip(live[0]!);
    if (distinctLiveRigs.size > 1) return null;
  }
  // nothing live disambiguates: exactly one match is still required (#174).
  return null;
}
