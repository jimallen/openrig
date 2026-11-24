// The SQLite write ACL of the seat context (workspaces-pocg.10.5, D2 of build-arch's pocg.10 D0 design). It implements the domain's SeatWriter
// port: a coarse operation on a SeatId resolves the seat's node row and writes its session, binding and identity rows in ONE transaction, using
// the aggregate's own plans (domain/seat/seat.ts) and the SessionStatus / StartupStatus tables for every move. node_id, snake_case columns and
// row shapes stay inside this file, as in the read ACL beside it.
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
import type { StartupStatus } from "../domain/startup-status.js";
import { nodeOfSeat, SqliteSeatReader } from "./sqlite-seat-reader.js";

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
  private restorePolicyInheritable?: boolean;

  constructor(private readonly db: Database.Database) {
    this.reader = new SqliteSeatReader(db);
  }

  /** TRANSITIONAL (see SeatInventoryFacts.sharesConnectionWith): a caller that runs this writer inside its own db.transaction checks it here. */
  sharesConnectionWith(handle: unknown): boolean { return handle === this.db; }

  launchFreshSession(id: SeatId, name: SessionName): SeatLaunchOutcome {
    return this.db.transaction((): SeatLaunchOutcome => {
      const node = nodeOfSeat(this.db, id);
      const seat = this.reader.seat(id);
      if (node === null || seat === null) return { kind: "no-seat" };
      if (!validateSessionName(name)) return { kind: "refused", reason: `Invalid session name "${name}"` };
      const { supersede } = planFreshLaunch(seat);
      const end = this.db.prepare("UPDATE sessions SET status = 'superseded', intentionally_stopped = 0, last_seen_at = datetime('now') WHERE id = ?");
      for (const sessionId of supersede) end.run(sessionId);
      const sessionId = newId();
      if (this.restorePolicyIsInheritable()) {
        this.db.prepare("INSERT INTO sessions (id, node_id, session_name, restore_policy) VALUES (?, ?, ?, COALESCE((SELECT restore_policy FROM nodes WHERE id = ?), 'resume_if_possible'))")
          .run(sessionId, node, name, node);
      } else {
        this.db.prepare("INSERT INTO sessions (id, node_id, session_name) VALUES (?, ?, ?)").run(sessionId, node, name);
      }
      return { kind: "launched", sessionId, superseded: supersede };
    })();
  }

  recordStop(id: SeatId, intent: StopIntent): SeatWriteOutcome {
    return this.move(id, (seat) => planStop(seat, intent), (sessionId) =>
      this.db.prepare("UPDATE sessions SET status = 'exited', intentionally_stopped = ?, last_seen_at = datetime('now') WHERE id = ?").run(intent === "on-purpose" ? 1 : 0, sessionId));
  }

  supersedeCurrent(id: SeatId): SeatWriteOutcome {
    return this.move(id, planSupersedeCurrent, (sessionId) =>
      this.db.prepare("UPDATE sessions SET status = 'superseded', intentionally_stopped = 0, last_seen_at = datetime('now') WHERE id = ?").run(sessionId));
  }

  markStartup(id: SeatId, to: StartupStatus): SeatWriteOutcome {
    return this.move(id, (seat) => planStartup(seat, to), (sessionId) =>
      this.db.prepare("UPDATE sessions SET startup_status = ? WHERE id = ?").run(to, sessionId));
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
      const written = this.db.prepare("UPDATE seat_identity_verdicts SET verdict = 'mismatch', reason = ? WHERE node_id = ?").run(reason, node);
      return written.changes > 0 ? { kind: "done" } : { kind: "noop" };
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

  private move(id: SeatId, plan: (seat: Seat) => SeatMovePlan, apply: (sessionId: string) => unknown): SeatWriteOutcome {
    return this.db.transaction((): SeatWriteOutcome => {
      const node = nodeOfSeat(this.db, id);
      const seat = this.reader.seat(id);
      if (node === null || seat === null) return { kind: "no-seat" };
      const planned = plan(seat);
      if (planned.kind === "no-occupant") return { kind: "refused", reason: "the seat has no session" };
      if (planned.verdict.kind === "refused") return { kind: "refused", reason: planned.verdict.reason };
      if (planned.verdict.kind === "noop") return { kind: "noop" };
      apply(planned.sessionId);
      return { kind: "done" };
    })();
  }

  private restorePolicyIsInheritable(): boolean {
    if (this.restorePolicyInheritable === undefined) {
      const has = (table: string) => (this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some((c) => c.name === "restore_policy");
      this.restorePolicyInheritable = has("sessions") && has("nodes");
    }
    return this.restorePolicyInheritable;
  }
}
