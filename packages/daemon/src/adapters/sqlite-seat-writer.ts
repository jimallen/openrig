// The SQLite write ACL of the seat context (workspaces-pocg.10.5, D2 of build-arch's pocg.10 D0 design). It implements the domain's SeatWriter
// port: a coarse operation on a SeatId resolves the seat's node row and writes its session, binding and identity rows in ONE transaction, using
// the aggregate's own plans (domain/seat/seat.ts). node_id, snake_case columns and row shapes stay inside this file, as in the read ACL beside it.
//
// This adapter never writes sessions.status or sessions.startup_status (build-arch's ruling on the pocg.6 censuses, 2026-11-24): the Session
// aggregate's write side, SessionRegistry, owns both columns, and every move here is one of its methods (transition, transitionStartup,
// registerSession) called inside this adapter's own transaction, on the same connection, which the constructor checks.
//
// No operation here composes an event: a launch or a stop records its event when its first writing consumer adopts the port, where it can be
// pinned against that consumer's base event (seat-writer.ts header). The identity writes append none, as the store they replace appended none.
import type Database from "better-sqlite3";
import type { Seat, SeatBindingExact, SeatBindingUpdate, SeatId, SeatIdentity, SeatMovePlan, StopIntent } from "../domain/seat/seat.js";
import { mergeSeatBinding, planBinding, planDetach, planFreshLaunch, planOccupantRegistration, planRestoreDuplicateAfterFailedKill, planRestoreSessionRow, planSessionRowsWrite, planSessionRowWrite, planStartup, planStop, planSupersedeCurrent } from "../domain/seat/seat.js";
import type {
  DeclaredRetainedFields, FreshLaunchRecord, SpecLaunchConfig, SpecLaunchConfigOutcome, ManagedLaunchValidation, MarkStartupOptions, OlderSessionEnd, PermissionSelectionResult,
  LaunchAttemptRollback, LaunchAttemptRollbackOutcome, OccupantRegistration, ReconcileClaimedSeatInput, SeatCommandOutcome, SeatRegisterOutcome, SeatLaunchOutcome, SeatReconcileOutcome, SeatSupersedeOutcome, SeatWriteOutcome, SeatWriter,
} from "../domain/seat/seat-writer.js";
import type { PersistedEvent, RigEvent } from "../domain/rig-event-types.js";
import type { NodeId } from "../domain/node-id.js";
import type { NativePermissionSelection } from "../domain/native-permission-selection.js";
import { NativePermissionStore } from "../domain/native-permission-store.js";
import { SqliteNativePermissionRecords } from "./sqlite-native-permission-records.js";
import type { StoredSeatMcpServer } from "../domain/seat-mcp-servers.js";
import { writeSeatMcpServer } from "./sqlite-seat-mcp-servers.js";
import { RigRepository } from "../domain/rig-repository.js";
import { SqliteRigRepositoryRecords } from "./sqlite-rig-repository-records.js";
import { readSeatSkillDrift, skillsDriftEventAfterLaunch } from "../domain/seat-skill-drift.js";
import { freshLaunchedEvent, permissionSelectionChanged, permissionSelectionEvent } from "../domain/seat/seat-lifecycle-decisions.js";
import { appendEventInTransaction, SqliteRigEventLog } from "./sqlite-rig-event-log.js";
import { safeSqliteInteger } from "./sqlite-safe-integer.js";
import type { SessionName } from "../domain/session-name.js";
import { validateSessionName } from "../domain/session-name.js";
import type { SessionRegistry } from "../domain/session-registry.js";
import type { SessionRecords } from "../domain/session-records.js";
import { nodeId as asNodeId } from "../domain/node-id.js";
import type { StartupStatus } from "../domain/startup-status.js";
import { nodeOfSeat, SqliteSeatReader } from "./sqlite-seat-reader.js";
import { deleteSeatBindingRow, replaceSeatBindingRow, upsertSeatBindingRow } from "./sqlite-seat-binding.js";
import { bindSqliteConnection, sqliteConnectionOf } from "./sqlite-connection-identity.js";

const UPSERT_IDENTITY = `
  INSERT INTO seat_identity_verdicts
    (node_id, verdict, evidence_source, reason, registered_pane, observed_pid, observed_command, matched_layer, session_name, observed_at)
  SELECT n.id, @verdict, @evidence_source, @reason, @registered_pane, @observed_pid, @observed_command, @matched_layer, @session_name, @observed_at
  FROM nodes n WHERE n.rig_id = @rig AND n.logical_id = @logical_id
  ON CONFLICT(node_id) DO UPDATE SET
    verdict = excluded.verdict,
    evidence_source = excluded.evidence_source,
    reason = excluded.reason,
    registered_pane = excluded.registered_pane,
    observed_pid = excluded.observed_pid,
    observed_command = excluded.observed_command,
    matched_layer = excluded.matched_layer,
    session_name = excluded.session_name,
    observed_at = excluded.observed_at`;

export class SqliteSeatWriter implements SeatWriter {
  private readonly db: Database.Database;
  private readonly sessions: SessionRegistry;
  private readonly reader: SqliteSeatReader;
  /** The Session aggregate's port the registry holds (the registry's constructor checks it shares this connection). */
  private readonly records: SessionRecords;
  /** The node-row writes the lifecycle commands make; only its own connection and column probe are used (no rig-creation hook, no reservations). */
  private readonly rigs: RigRepository;
  /** The node columns a lifecycle command writes one at a time (workspaces-43k2.34: the per-column writes left the domain repository). */
  private readonly columns: SqliteRigRepositoryRecords;

  /** The registry must be built on the same connection: its writes are only part of this adapter's transaction when it is. A mismatch is a
   *  wiring error and refused here, at construction, not found as a half-written launch. */
  constructor(db: Database.Database, sessions: SessionRegistry) {
    this.db = db;
    this.sessions = sessions;
    if (!sqliteConnectionOf(sessions.sessionRecords).sharesConnectionWith(db)) throw new Error("SqliteSeatWriter: the SessionRegistry is on a different connection than the writer; its status writes would escape the writer's transaction");
    this.reader = new SqliteSeatReader(db);
    this.records = sessions.sessionRecords;
    this.columns = new SqliteRigRepositoryRecords(db);
    this.rigs = new RigRepository(this.columns);
    bindSqliteConnection(this, db);
  }

  launchFreshSession(id: SeatId, name: SessionName): SeatLaunchOutcome {
    try {
      return this.db.transaction((): SeatLaunchOutcome => {
        const node = nodeOfSeat(this.db, id);
        const seat = this.reader.seat(id);
        if (node === null || seat === null) return { kind: "no-seat" };
        if (!validateSessionName(name)) return { kind: "refused", reason: `Invalid session name "${name}"` };
        const { supersede } = planFreshLaunch(seat);
        // A refused move throws, so the supersedes already made roll back with the transaction: a launch is all or nothing.
        for (const sessionId of supersede) this.must(this.sessions.transition(sessionId, "superseded"));
        const session = this.sessions.registerSession(asNodeId(node), name, "fresh");
        return { kind: "launched", sessionId: session.id, superseded: supersede };
      })();
    } catch (error) {
      if (error instanceof RefusedMove) return { kind: "refused", reason: error.message };
      throw error;
    }
  }

  supersedeForFreshLaunch(id: SeatId, opts?: { readonly clearBinding?: boolean; readonly alsoSupersede?: readonly string[] }): SeatSupersedeOutcome {
    try {
      return this.db.transaction((): SeatSupersedeOutcome => {
        const node = nodeOfSeat(this.db, id);
        const seat = this.reader.seat(id);
        if (node === null || seat === null) return { kind: "no-seat" };
        const { supersede } = planFreshLaunch(seat, opts);
        for (const sessionId of supersede) this.must(this.records.transition(sessionId, "superseded"));
        const cleared = opts?.clearBinding === true ? deleteSeatBindingRow(this.db, asNodeId(node)) : false;
        if (supersede.length === 0 && !cleared) return { kind: "noop", superseded: [] };
        return { kind: "done", superseded: supersede };
      })();
    } catch (error) {
      if (error instanceof RefusedMove) return { kind: "refused", reason: error.message };
      throw error;
    }
  }

  reconcileClaimedSeat(id: SeatId, input: ReconcileClaimedSeatInput): SeatReconcileOutcome {
    try {
      return this.db.transaction((): SeatReconcileOutcome => {
        const node = nodeOfSeat(this.db, id);
        const seat = this.reader.seat(id);
        if (node === null || seat === null) return { kind: "no-seat" };
        if (!validateSessionName(input.sessionName)) return { kind: "refused", reason: `Invalid session name "${input.sessionName}"` };
        const { supersede } = planFreshLaunch(seat);
        for (const sessionId of supersede) this.must(this.records.transition(sessionId, "superseded"));
        const session = this.records.registerClaimedSession(asNodeId(node), input.sessionName, {
          origin: input.origin,
          launchedClaudeHome: input.launchedClaudeHome,
          launchedCodeMode: input.launchedCodeMode,
        });
        const postRegisterSeat = this.reader.seat(id);
        if (postRegisterSeat === null) throw new RefusedMove(`Seat ${id.logicalId} disappeared during reconcile`);
        const verdict = planBinding(postRegisterSeat, input.binding);
        if (verdict.kind === "refused") throw new RefusedMove(verdict.reason);
        const merged = mergeSeatBinding(postRegisterSeat.binding, input.binding);
        upsertSeatBindingRow(this.db, asNodeId(node), merged, {
          preserveExistingAttachmentType: input.binding.attachmentKind === undefined && postRegisterSeat.binding !== null,
        });
        if (input.identityVerdict) {
          this.recordIdentityVerdict(id, input.identityVerdict);
        }
        const persistedEvent = input.event ? appendEventInTransaction(this.db, input.event) : null;
        return { kind: "reconciled", sessionId: session.id, superseded: supersede, persistedEvent };
      })();
    } catch (error) {
      if (error instanceof RefusedMove) return { kind: "refused", reason: error.message };
      throw error;
    }
  }

  recordStop(id: SeatId, intent: StopIntent): SeatWriteOutcome {
    return this.move(id, (seat) => planStop(seat, intent), (sessionId) => this.sessions.transition(sessionId, "exited", { stopIntent: intent === "on-purpose" }));
  }

  recordDetached(id: SeatId, opts?: { readonly clearBinding?: boolean }): SeatWriteOutcome {
    return this.db.transaction((): SeatWriteOutcome => {
      const node = nodeOfSeat(this.db, id);
      const seat = this.reader.seat(id);
      if (node === null || seat === null) return { kind: "no-seat" };
      const planned = planDetach(seat);
      if (planned.kind === "no-occupant") return { kind: "refused", reason: "the seat has no session" };
      if (planned.verdict.kind === "refused") return { kind: "refused", reason: planned.verdict.reason };
      let changed = false;
      if (planned.verdict.kind !== "noop") {
        const written = this.records.transition(planned.sessionId, "detached");
        if (!written.ok) return { kind: "refused", reason: written.reason };
        changed = true;
      }
      if (opts?.clearBinding === true && deleteSeatBindingRow(this.db, asNodeId(node))) {
        changed = true;
      }
      return changed ? { kind: "done" } : { kind: "noop" };
    })();
  }

  /** SEAT-INV-1 and SEAT-INV-3, checked against the seat read inside this transaction (a savepoint inside the
   *  caller's): the row the registry registers, and for a launched occupant its move to running, exactly as the launch wrote them before. */
  registerOccupant(id: SeatId, registration: OccupantRegistration): SeatRegisterOutcome {
    try {
      return this.registerOccupantInTransaction(id, registration);
    } catch (error) {
      // A refused supersede throws, so the supersedes already made roll back with the transaction: a registration is all or nothing.
      if (error instanceof RefusedMove) return { kind: "refused", reason: error.message };
      throw error;
    }
  }

  private registerOccupantInTransaction(id: SeatId, registration: OccupantRegistration): SeatRegisterOutcome {
    return this.db.transaction((): SeatRegisterOutcome => {
      const node = nodeOfSeat(this.db, id);
      const seat = this.reader.seat(id);
      if (node === null || seat === null) return { kind: "no-seat" };
      // SEAT-INV-3: a node launch supersedes the seat's parked rows in this transaction (workspaces-5rq6); a claimed successor finds them gone.
      const verdict = planOccupantRegistration(seat, { supersedeParked: registration.kind === "launched" });
      if (verdict.kind === "refused") return verdict;
      for (const sessionId of verdict.supersede) this.must(this.records.transition(sessionId, "superseded"));
      if (registration.kind === "claimed") {
        return { kind: "registered", session: this.records.registerClaimedSession(asNodeId(node), registration.sessionName, registration.options) };
      }
      const session = this.records.registerSession(asNodeId(node), registration.sessionName, registration.options);
      this.records.transition(session.id, "running");
      return { kind: "registered", session };
    })();
  }

  detachSessionRow(id: SeatId, sessionId: string): SeatWriteOutcome {
    return this.rowWrite(id, sessionId, () => this.records.markDetached(sessionId));
  }

  stopSessionRow(id: SeatId, sessionId: string): SeatWriteOutcome {
    return this.rowWrite(id, sessionId, () => this.records.markIntentionallyStopped(sessionId));
  }

  restoreSessionRow(id: SeatId, sessionId: string, status: string): SeatWriteOutcome {
    return this.db.transaction((): SeatWriteOutcome => {
      const seat = this.reader.seat(id);
      if (seat === null) return { kind: "no-seat" };
      const planned = planRestoreSessionRow(seat, sessionId, status);
      if (planned.kind === "refused") return planned;
      const written = this.records.restoreStatus(planned.sessionId, planned.status);
      if (!written.ok) return { kind: "refused", reason: written.reason };
      return written.noop === true ? { kind: "noop" } : { kind: "done" };
    })();
  }

  restoreDuplicateAfterFailedKill(id: SeatId, sessionId: string, status: string): SeatWriteOutcome {
    return this.db.transaction((): SeatWriteOutcome => {
      const seat = this.reader.seat(id);
      if (seat === null) return { kind: "no-seat" };
      const planned = planRestoreDuplicateAfterFailedKill(seat, sessionId, status);
      if (planned.kind === "refused") return planned;
      const written = this.records.restoreStatus(planned.sessionId, planned.status, { allowDuplicateLiveSameName: true });
      if (!written.ok) return { kind: "refused", reason: written.reason };
      return written.noop === true ? { kind: "noop" } : { kind: "done" };
    })();
  }

  supersedeCurrent(id: SeatId): SeatWriteOutcome {
    return this.move(id, planSupersedeCurrent, (sessionId) => this.sessions.transition(sessionId, "superseded"));
  }

  markStartup(id: SeatId, to: StartupStatus, opts?: MarkStartupOptions): SeatWriteOutcome {
    return this.move(
      id,
      (seat) => planStartup(seat, to, opts),
      (sessionId) => (opts !== undefined ? this.records.transitionStartup(sessionId, to, opts) : this.records.transitionStartup(sessionId, to)),
    );
  }

  bindTo(id: SeatId, binding: SeatBindingUpdate): SeatWriteOutcome {
    return this.db.transaction((): SeatWriteOutcome => {
      const node = nodeOfSeat(this.db, id);
      const seat = this.reader.seat(id);
      if (node === null || seat === null) return { kind: "no-seat" };
      const verdict = planBinding(seat, binding);
      if (verdict.kind === "refused") return { kind: "refused", reason: verdict.reason };
      const merged = mergeSeatBinding(seat.binding, binding);
      upsertSeatBindingRow(this.db, asNodeId(node), merged, {
        preserveExistingAttachmentType: binding.attachmentKind === undefined && seat.binding !== null,
      });
      return { kind: "done" };
    })();
  }

  clearBinding(id: SeatId): SeatWriteOutcome {
    return this.db.transaction((): SeatWriteOutcome => {
      const node = nodeOfSeat(this.db, id);
      if (node === null) return { kind: "no-seat" };
      return deleteSeatBindingRow(this.db, asNodeId(node)) ? { kind: "done" } : { kind: "noop" };
    })();
  }

  replaceBinding(id: SeatId, binding: SeatBindingExact | null, opts?: { readonly rollbackOfSessionId?: string }): SeatWriteOutcome {
    return this.db.transaction((): SeatWriteOutcome => {
      const node = nodeOfSeat(this.db, id);
      const seat = this.reader.seat(id);
      if (node === null || seat === null) return { kind: "no-seat" };
      if (binding !== null) {
        const seatForCheck: Seat = opts?.rollbackOfSessionId
          ? { ...seat, sessions: seat.sessions.filter((s) => s.sessionId !== opts.rollbackOfSessionId) }
          : seat;
        const verdict = planBinding(seatForCheck, binding);
        if (verdict.kind === "refused") return { kind: "refused", reason: verdict.reason };
      }
      const changed = replaceSeatBindingRow(this.db, asNodeId(node), binding);
      return changed ? { kind: "done" } : { kind: "noop" };
    })();
  }

  /** workspaces-bfhvm: one outer transaction over the seat's own commands (each a savepoint that keeps its own plan), so a fault at any
   *  step rolls the supersede back too and the seat is never left bound to the superseded launch. */
  rollbackLaunchAttempt(id: SeatId, rollback: LaunchAttemptRollback): LaunchAttemptRollbackOutcome {
    return this.db.transaction((): LaunchAttemptRollbackOutcome => {
      if (nodeOfSeat(this.db, id) === null) return { kind: "no-seat" };
      if (rollback.supersedeCurrent) {
        const superseded = this.supersedeCurrent(id);
        if (superseded.kind === "no-seat") return { kind: "no-seat" };
        if (superseded.kind === "refused") return { kind: "refused", reason: superseded.reason };
      }
      const sessionRefusals: string[] = [];
      // review-285 F1: a modelled refusal is reported and the rest still lands; a thrown storage fault is NOT caught here, so it leaves
      // the transaction and rolls the whole rollback back (the seat stays exactly as it was).
      for (const prior of rollback.priorSessions) {
        const restored = this.restoreSessionRow(id, prior.sessionId, prior.status);
        if (restored.kind === "refused") sessionRefusals.push("session " + prior.sessionId + ": " + restored.reason);
      }
      let bindingRefusal: string | null = null;
      if (rollback.priorBinding !== undefined) {
        const replaced = this.replaceBinding(id, rollback.priorBinding, rollback.rolledBackSessionId !== undefined ? { rollbackOfSessionId: rollback.rolledBackSessionId } : undefined);
        if (replaced.kind === "refused") {
          bindingRefusal = replaced.reason;
          this.clearBinding(id);
        }
      }
      return { kind: "done", sessionRefusals, bindingRefusal };
    })();
  }

  /** The node is resolved inside the statement (nodes is unique on (rig_id, logical_id)), so no node id is read, held or passed. An absent
   *  verdict table throws, as the store's upsert did: this is a write, and a write that cannot land is never a silent skip. */
  recordIdentityVerdict(id: SeatId, v: SeatIdentity): SeatWriteOutcome {
    const written = this.db.prepare(UPSERT_IDENTITY).run({
      rig: id.rig,
      logical_id: id.logicalId,
      verdict: v.verdict,
      evidence_source: v.evidenceSource,
      reason: v.reason,
      registered_pane: v.evidence.registeredPane,
      observed_pid: v.evidence.observedPid === null ? null : safeSqliteInteger(v.evidence.observedPid, "seat_identity_verdicts.observed_pid"),
      observed_command: v.evidence.observedCommand,
      matched_layer: v.evidence.matchedLayer === null ? null : safeSqliteInteger(v.evidence.matchedLayer, "seat_identity_verdicts.matched_layer"),
      session_name: v.sessionName,
      observed_at: v.observedAt,
    });
    return written.changes > 0 ? { kind: "done" } : { kind: "no-seat" };
  }

  recordIdentityMismatch(id: SeatId, reason: NonNullable<SeatIdentity["reason"]>): SeatWriteOutcome {
    return this.db.transaction((): SeatWriteOutcome => {
      const node = nodeOfSeat(this.db, id);
      if (node === null) return { kind: "no-seat" };
      try {
        const written = this.db.prepare("UPDATE seat_identity_verdicts SET verdict = 'mismatch', reason = ? WHERE node_id = ?").run(reason, node);
        return written.changes > 0 ? { kind: "done" } : { kind: "noop" };
      } catch (error) {
        // An absent table holds no observation: nothing to overwrite, as the store's read answered "none" (restore's proof, workspaces-pocg.10.5.5).
        if (error instanceof Error && /^no such table: seat_identity_verdicts$/.test(error.message)) return { kind: "noop" };
        throw error;
      }
    })();
  }

  /** Global, as the store's prune was: every observation whose node is not a live seat goes, across all rigs, orphans (a node deleted without
   *  its verdict, there is no foreign key) included. Only an absent table is swallowed; any other failure is the caller's to see. */
  keepIdentityVerdictsOnly(live: readonly SeatId[]): void {
    this.db.transaction(() => {
      const nodes: Set<string> = new Set();
      const resolve = this.db.prepare("SELECT id FROM nodes WHERE rig_id = ? AND logical_id = ?");
      for (const seat of live) {
        const row = resolve.get(seat.rig, seat.logicalId) as { id: string } | undefined;
        if (row) nodes.add(row.id);
      }
      let stored: { node_id: string }[];
      try {
        stored = this.db.prepare("SELECT node_id FROM seat_identity_verdicts").all() as { node_id: string }[];
      } catch (error) {
        if (error instanceof Error && error.message.includes('no such table: seat_identity_verdicts')) return;
        throw error;
      }
      const drop = this.db.prepare("DELETE FROM seat_identity_verdicts WHERE node_id = ?");
      for (const row of stored) if (!nodes.has(row.node_id)) drop.run(row.node_id);
    })();
  }

  // --- The seat lifecycle's audited commands (workspaces-pocg.9.25b2). Each mirrors the base transaction it replaces in
  // SeatLifecycleService, write for write and in the same order, and appends the core's event on this connection. Session rows move through the
  // Session aggregate's port (the registry's own SessionRecords, the same connection), never through SessionRegistry's own writes.

  changeModel(id: SeatId, model: string, event: RigEvent): SeatCommandOutcome {
    return this.db.transaction((): SeatCommandOutcome => {
      const node = nodeOfSeat(this.db, id);
      if (node === null) return { kind: "no-seat" };
      this.columns.setNodeModel(asNodeId(node), model); // the base ignored a 0-row write here
      return { kind: "written", event: appendEventInTransaction(this.db, event) };
    })();
  }

  changeClaudeHome(id: SeatId, dir: string | null, event: RigEvent): SeatCommandOutcome {
    return this.db.transaction((): SeatCommandOutcome => {
      const node = nodeOfSeat(this.db, id);
      if (node === null) return { kind: "no-seat" };
      if (!this.rigs.setNodeClaudeConfigDir(asNodeId(node), dir)) return { kind: "not-written" };
      return { kind: "written", event: appendEventInTransaction(this.db, event) };
    })();
  }

  changeEnvPassthrough(id: SeatId, envPassthrough: readonly string[], event: RigEvent): SeatCommandOutcome {
    return this.db.transaction((): SeatCommandOutcome => {
      const node = nodeOfSeat(this.db, id);
      if (node === null) return { kind: "no-seat" };
      if (!this.rigs.setNodeEnvPassthrough(asNodeId(node), envPassthrough)) return { kind: "not-written" };
      return { kind: "written", event: appendEventInTransaction(this.db, event) };
    })();
  }

  changeEffort(id: SeatId, choice: string | null, event: RigEvent): SeatCommandOutcome {
    return this.db.transaction((): SeatCommandOutcome => {
      const node = nodeOfSeat(this.db, id);
      if (node === null) return { kind: "no-seat" };
      if (!this.columns.setNodeEffortChoice(asNodeId(node), choice)) return { kind: "not-written" };
      return { kind: "written", event: appendEventInTransaction(this.db, event) };
    })();
  }

  changeCodeMode(id: SeatId, codeMode: boolean, event: RigEvent): SeatCommandOutcome {
    return this.db.transaction((): SeatCommandOutcome => {
      const node = nodeOfSeat(this.db, id);
      if (node === null) return { kind: "no-seat" };
      if (!this.columns.setNodeCodeMode(asNodeId(node), codeMode)) return { kind: "not-written" };
      return { kind: "written", event: appendEventInTransaction(this.db, event) };
    })();
  }

  changeMcpServer(id: SeatId, server: string, entry: StoredSeatMcpServer | null, event: RigEvent): SeatCommandOutcome {
    return this.db.transaction((): SeatCommandOutcome => {
      const node = nodeOfSeat(this.db, id);
      if (node === null) return { kind: "no-seat" };
      if (!writeSeatMcpServer(this.db, asNodeId(node), server, entry)) return { kind: "not-written" };
      return { kind: "written", event: appendEventInTransaction(this.db, event) };
    })();
  }

  applyDeclaredFields(id: SeatId, retained: DeclaredRetainedFields | null, identityRefs: { agentRef: string | null; profile: string | null } | null, event: RigEvent): SeatCommandOutcome {
    try {
      return this.db.transaction((): SeatCommandOutcome => {
        const node = nodeOfSeat(this.db, id);
        if (node === null) return { kind: "no-seat" };
        const seat = asNodeId(node);
        // As the base: the retained fields first, then the identity refs; either one that matched no row rolls both back.
        if (retained && !this.writeRetained(seat, retained)) throw new NotWritten();
        if (identityRefs && !this.rigs.setNodeIdentityRefs(seat, identityRefs)) throw new NotWritten();
        return { kind: "written", event: appendEventInTransaction(this.db, event) };
      })();
    } catch (error) {
      if (error instanceof NotWritten) return { kind: "not-written" };
      throw error;
    }
  }

  selectPermissions(id: SeatId, input: { runtime: string; to: NativePermissionSelection | null; actor: string; reason: string; validation: ManagedLaunchValidation | null }): PermissionSelectionResult {
    const store = new NativePermissionStore(new SqliteNativePermissionRecords(this.db));
    return this.db.transaction((): PermissionSelectionResult => {
      // The managed launch is validated INSIDE the transaction, before the runtime re-check and any read or write (CoS 02:25Z).
      input.validation?.assertCurrent();
      const node = nodeOfSeat(this.db, id);
      const current = node === null ? undefined : this.db.prepare("SELECT runtime FROM nodes WHERE id = ?").get(node) as { runtime: string } | undefined;
      // A seat that is gone reads no runtime: the base's refusal, word for word.
      if (node === null || current?.runtime !== input.runtime) throw new Error("Seat runtime changed while checking native options; selection was not changed.");
      const seat = asNodeId(node);
      const from = store.read(seat);
      const changed = permissionSelectionChanged(from, input.to);
      if (!changed) return { from, changed, event: null };
      store.write(seat, input.to, input.actor, input.reason);
      const event = appendEventInTransaction(this.db, permissionSelectionEvent({
        rigId: id.rig, nodeId: seat, from, to: input.to, actor: input.actor, reason: input.reason,
      }));
      return { from, changed, event };
    })();
  }

  recordOlderSessionEnds(id: SeatId, ends: readonly OlderSessionEnd[], cleaned: RigEvent | null): PersistedEvent[] {
    return this.db.transaction((): PersistedEvent[] => {
      // SEAT-INV-ROW-OWNERSHIP (workspaces-kf3p5, F260): validate all target rows belong to this seat and require every transition to succeed.
      this.requireOwnedSessionRows(id, ends.map((end) => end.sessionId));
      const persisted: PersistedEvent[] = [];
      for (const end of ends) {
        if (end.outcome === "stopped") {
          this.must(this.records.markIntentionallyStopped(end.sessionId));
          persisted.push(appendEventInTransaction(this.db, end.event));
        } else {
          this.must(this.records.transition(end.sessionId, "exited"));
        }
      }
      if (cleaned) persisted.push(appendEventInTransaction(this.db, cleaned));
      return persisted;
    })();
  }

  cleanStaleOccupants(id: SeatId, sessionIds: readonly string[], event: RigEvent): PersistedEvent {
    return this.db.transaction((): PersistedEvent => {
      const node = this.requireOwnedSessionRows(id, sessionIds);
      for (const sessionId of sessionIds) this.must(this.records.transition(sessionId, "exited"));
      deleteSeatBindingRow(this.db, node);
      return appendEventInTransaction(this.db, event);
    })();
  }

  recordFreshLaunch(id: SeatId, record: FreshLaunchRecord): { launched: PersistedEvent; drift: PersistedEvent | null } {
    return this.db.transaction(() => {
      const node = this.requireOwnedSessionRows(id, [record.sessionId]);
      this.db.prepare(`
        UPDATE nodes SET
          occupant_lifecycle = 'active',
          continuity_outcome = 'fresh',
          handover_result = NULL,
          previous_occupant = ?,
          handover_at = ?
        WHERE id = ?
      `).run(record.previousOccupant, record.launchedAt, node);
      const launched = appendEventInTransaction(this.db, freshLaunchedEvent(record.event, this.records.resumeTokenOf(record.sessionId)));
      // workspaces-o9o.30: the seat's skills against its spec, as this launch found them (a drift, or an in-line launch that clears one).
      const driftEvent = skillsDriftEventAfterLaunch(record.skills.seat, record.skills.after, readSeatSkillDrift(new SqliteRigEventLog(this.db), node) !== null);
      return { launched, drift: driftEvent ? appendEventInTransaction(this.db, driftEvent) : null };
    })();
  }

  recordManagedStop(id: SeatId, sessionId: string, onPurpose: boolean, event: RigEvent): PersistedEvent {
    return this.db.transaction((): PersistedEvent => {
      const node = this.requireOwnedSessionRows(id, [sessionId]);
      if (onPurpose) this.must(this.records.markIntentionallyStopped(sessionId));
      else this.must(this.records.transition(sessionId, "exited")); // an internal replacement stop or an unconfirmed kill must still affect health
      deleteSeatBindingRow(this.db, node);
      return appendEventInTransaction(this.db, event);
    })();
  }

  recordFailedFreshLaunch(id: SeatId, sessionId: string, outcome: "stopped" | "attention", event: RigEvent): PersistedEvent {
    return this.db.transaction((): PersistedEvent => {
      const node = this.requireOwnedSessionRows(id, [sessionId]);
      if (outcome === "stopped") {
        this.must(this.records.transition(sessionId, "exited"));
        deleteSeatBindingRow(this.db, node);
        this.db.prepare("UPDATE nodes SET occupant_lifecycle = 'unknown', continuity_outcome = 'failed' WHERE id = ?").run(node);
      } else {
        this.must(this.records.transitionStartup(sessionId, "attention_required"));
        this.db.prepare("UPDATE nodes SET occupant_lifecycle = 'active', continuity_outcome = 'fresh' WHERE id = ?").run(node);
      }
      return appendEventInTransaction(this.db, event);
    })();
  }

  /** The seat's node row, inside the command's transaction; a seat that is no longer there writes nothing (the transaction rolls back). */
  recordSpecLaunchConfig(id: SeatId, config: SpecLaunchConfig): SpecLaunchConfigOutcome {
    return this.db.transaction((): SpecLaunchConfigOutcome => {
      const node = nodeOfSeat(this.db, id);
      if (node === null) return { kind: "no-seat" };
      const seat = asNodeId(node);
      this.columns.setNodeResolvedSpec(seat, config.resolvedSpec);
      // The saved-choice clear the domain decided: its event only when the choice was stored (a database without the column stores none).
      const event = config.clearSavedChoice !== null && this.columns.setNodeEffortChoice(seat, null)
        ? appendEventInTransaction(this.db, config.clearSavedChoice)
        : null;
      // The authored effort is always rewritten: a value sets it, its absence clears a stored one, so a spec change takes effect on the next launch.
      if (config.authoredEffort !== null) this.columns.setNodeEffort(seat, config.authoredEffort);
      else this.columns.clearNodeEffort(seat);
      const { remoteControl, chrome, askInModal, codeMode } = config.declarations;
      this.columns.setNodeRemoteControl(seat, remoteControl);
      // A declared Chrome opt-in that this database cannot store is refused, never dropped: the seat would launch without it.
      if (chrome && !this.columns.canStore("chrome")) throw new Error("nodes.chrome is missing; the Chrome declaration cannot be stored");
      this.columns.setNodeChrome(seat, chrome);
      this.columns.setNodeAskInModal(seat, askInModal);
      // workspaces-vf4pb.1: persist tri-state code_mode (`true`->1, `false`->0, `null`->NULL) whenever provided by the domain rule.
      if (codeMode !== undefined) this.columns.setNodeCodeMode(seat, codeMode);
      return { kind: "written", event };
    })();
  }

  private requireSeat(id: SeatId): NodeId {
    const node = nodeOfSeat(this.db, id);
    if (node === null) throw new Error(`Seat ${id.logicalId} in rig ${id.rig} no longer exists; nothing was written.`);
    return asNodeId(node);
  }

  private requireOwnedSessionRows(id: SeatId, sessionIds: readonly string[]): NodeId {
    const node = this.requireSeat(id);
    const seat = this.reader.seat(id);
    if (seat === null) throw new Error(`Seat ${id.logicalId} in rig ${id.rig} no longer exists; nothing was written.`);
    const planned = planSessionRowsWrite(seat, sessionIds);
    if (planned.kind === "refused") throw new RefusedMove(planned.reason);
    return node;
  }

  private writeRetained(node: NodeId, retained: DeclaredRetainedFields): boolean {
    if (retained.runtime === "claude-code") return this.rigs.setNodeClaudeRetainedFields(node, retained.fields);
    if (retained.runtime === "pi") return this.rigs.setNodePiRetainedFields(node, retained.fields);
    if (retained.runtime === "pi-env-only") return this.rigs.setNodeEnvPassthrough(node, retained.envPassthrough);
    return true;
  }

  private must(result: { ok: boolean; reason?: string }): void {
    if (!result.ok) throw new RefusedMove(result.reason ?? "the session registry refused the move");
  }

  /** A write to one named row: the root refuses a row that is not the seat's; the store applies the status table (a noop still stamps
   *  last_seen_at, as the registry always has). */
  private rowWrite(id: SeatId, sessionId: string, apply: () => { ok: boolean; noop?: boolean; reason?: string }): SeatWriteOutcome {
    return this.db.transaction((): SeatWriteOutcome => {
      const seat = this.reader.seat(id);
      if (seat === null) return { kind: "no-seat" };
      const planned = planSessionRowWrite(seat, sessionId);
      if (planned.kind === "refused") return planned;
      const written = apply();
      if (!written.ok) return { kind: "refused", reason: written.reason ?? "the session registry refused the move" };
      return written.noop === true ? { kind: "noop" } : { kind: "done" };
    })();
  }

  private move(id: SeatId, plan: (seat: Seat) => SeatMovePlan, apply: (sessionId: string) => { ok: boolean; reason?: string }): SeatWriteOutcome {
    return this.db.transaction((): SeatWriteOutcome => {
      const node = nodeOfSeat(this.db, id);
      const seat = this.reader.seat(id);
      if (node === null || seat === null) return { kind: "no-seat" };
      const planned = plan(seat);
      if (planned.kind === "no-occupant") return { kind: "refused", reason: "the seat has no session" };
      if (planned.verdict.kind === "refused") return { kind: "refused", reason: planned.verdict.reason };
      if (planned.verdict.kind === "noop") return { kind: "noop" };
      const written = apply(planned.sessionId);
      return written.ok ? { kind: "done" } : { kind: "refused", reason: written.reason ?? "the session registry refused the move" };
    })();
  }
}

class RefusedMove extends Error {}
class NotWritten extends Error {}
