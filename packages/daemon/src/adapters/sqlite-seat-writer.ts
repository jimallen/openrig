// The SQLite write ACL of the seat context (workspaces-pocg.10.5, D2 of build-arch's pocg.10 D0 design). It implements the domain's SeatWriter
// port: a coarse operation on a SeatId resolves the seat's node row and writes its session, binding and identity rows in ONE transaction, using
// the aggregate's own plans (domain/seat/seat.ts). node_id, snake_case columns and row shapes stay inside this file, as in the read ACL beside it.
//
// This adapter never writes sessions.status or sessions.startup_status (build-arch's ruling on the pocg.6 censuses, 2026-11-24): the Session
// aggregate's write side owns both columns, and every move here is one of the SessionRecords port's verbs (transition, transitionStartup,
// registerSession) called inside this adapter's own transaction, on the same connection, which the constructor checks. The port is built here
// from the registry the constructor is handed; U12c-6c makes the port itself the constructor's argument.
//
// No operation here composes an event: a launch or a stop records its event when its first writing consumer adopts the port, where it can be
// pinned against that consumer's base event (seat-writer.ts header). The identity writes append none, as the store they replace appended none.
import type Database from "better-sqlite3";
import { monotonicFactory } from "ulid";
import type { Seat, SeatBinding, SeatId, SeatIdentity, SeatMovePlan, StopIntent } from "../domain/seat/seat.js";
import { planBinding, planFreshLaunch, planStartup, planStop, planSupersedeCurrent } from "../domain/seat/seat.js";
import type { SeatLaunchOutcome, SeatWriteOutcome, SeatWriter } from "../domain/seat/seat-writer.js";
import type { SessionName } from "../domain/session-name.js";
import { validateSessionName } from "../domain/session-name.js";
import type { SessionRecords } from "../domain/session-records.js";
import type { SessionRegistry } from "../domain/session-registry.js";
import { nodeId as asNodeId } from "../domain/node-id.js";
import type { StartupStatus } from "../domain/startup-status.js";
import { nodeOfSeat, SqliteSeatReader } from "./sqlite-seat-reader.js";
import { SqliteSessionRecords } from "./sqlite-session-records.js";

const newId = monotonicFactory();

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
  private readonly reader: SqliteSeatReader;
  private readonly sessions: SessionRecords;

  /** The registry must be built on the same connection: its writes are only part of this adapter's transaction when it is. A mismatch is a
   *  wiring error and refused here, at construction, not found as a half-written launch. */
  constructor(private readonly db: Database.Database, registry: SessionRegistry) {
    if (registry.db !== db) throw new Error("SqliteSeatWriter: the SessionRegistry is on a different connection than the writer; its status writes would escape the writer's transaction");
    this.sessions = new SqliteSessionRecords(db, registry);
    this.reader = new SqliteSeatReader(db);
  }

  /** TRANSITIONAL (see SeatInventoryFacts.sharesConnectionWith): a caller that runs this writer inside its own db.transaction checks it here. */
  sharesConnectionWith(handle: unknown): boolean { return handle === this.db; }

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
        const session = this.sessions.registerSession(asNodeId(node), name, { kind: "fresh" });
        return { kind: "launched", sessionId: session.id, superseded: supersede };
      })();
    } catch (error) {
      if (error instanceof RefusedMove) return { kind: "refused", reason: error.message };
      throw error;
    }
  }

  recordStop(id: SeatId, intent: StopIntent): SeatWriteOutcome {
    return this.move(id, (seat) => planStop(seat, intent), (sessionId) => this.sessions.transition(sessionId, "exited", { stopIntent: intent === "on-purpose" }));
  }

  supersedeCurrent(id: SeatId): SeatWriteOutcome {
    return this.move(id, planSupersedeCurrent, (sessionId) => this.sessions.transition(sessionId, "superseded"));
  }

  markStartup(id: SeatId, to: StartupStatus): SeatWriteOutcome {
    return this.move(id, (seat) => planStartup(seat, to), (sessionId) => this.sessions.transitionStartup(sessionId, to));
  }

  bindTo(id: SeatId, binding: SeatBinding): SeatWriteOutcome {
    return this.db.transaction((): SeatWriteOutcome => {
      const node = nodeOfSeat(this.db, id);
      const seat = this.reader.seat(id);
      if (node === null || seat === null) return { kind: "no-seat" };
      const verdict = planBinding(seat, binding);
      if (verdict.kind === "refused") return { kind: "refused", reason: verdict.reason };
      const old = seat.binding;
      const merged = {
        tmuxSession: binding.tmuxSession ?? old?.tmuxSession ?? null,
        tmuxWindow: binding.tmuxWindow ?? old?.tmuxWindow ?? null,
        tmuxPane: binding.tmuxPane ?? old?.tmuxPane ?? null,
      };
      if (old) {
        this.db.prepare("UPDATE bindings SET tmux_session = ?, tmux_window = ?, tmux_pane = ?, updated_at = datetime('now') WHERE node_id = ?")
          .run(merged.tmuxSession, merged.tmuxWindow, merged.tmuxPane, node);
      } else {
        this.db.prepare("INSERT INTO bindings (id, node_id, attachment_type, tmux_session, tmux_window, tmux_pane) VALUES (?, ?, 'tmux', ?, ?, ?)")
          .run(newId(), node, merged.tmuxSession, merged.tmuxWindow, merged.tmuxPane);
      }
      return { kind: "done" };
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
      observed_pid: v.evidence.observedPid,
      observed_command: v.evidence.observedCommand,
      matched_layer: v.evidence.matchedLayer,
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
      const nodes = new Set<string>();
      const resolve = this.db.prepare("SELECT id FROM nodes WHERE rig_id = ? AND logical_id = ?");
      for (const seat of live) {
        const row = resolve.get(seat.rig, seat.logicalId) as { id: string } | undefined;
        if (row) nodes.add(row.id);
      }
      let stored: Array<{ node_id: string }>;
      try {
        stored = this.db.prepare("SELECT node_id FROM seat_identity_verdicts").all() as Array<{ node_id: string }>;
      } catch (error) {
        if (error instanceof Error && /no such table: seat_identity_verdicts/.test(error.message)) return;
        throw error;
      }
      const drop = this.db.prepare("DELETE FROM seat_identity_verdicts WHERE node_id = ?");
      for (const row of stored) if (!nodes.has(row.node_id)) drop.run(row.node_id);
    })();
  }

  private must(result: { ok: boolean; reason?: string }): void {
    if (!result.ok) throw new RefusedMove(result.reason ?? "the session registry refused the move");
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
