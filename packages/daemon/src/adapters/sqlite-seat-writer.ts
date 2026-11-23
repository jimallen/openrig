// The SQLite write ACL of the seat context (workspaces-pocg.23, D1). It implements the domain's SeatWriter port: a coarse operation on a
// SeatId resolves the node row, reads the seat, asks the aggregate's plan (SEAT-INV-1..5), and applies it inside ONE transaction through
// SessionRegistry, the sole enforcer of the status tables (session-status-census). It writes no status SQL itself.
import type Database from "better-sqlite3";
import type { SessionRegistry } from "../domain/session-registry.js";
import type { SessionName } from "../domain/session-name.js";
import type { StartupStatus } from "../domain/startup-status.js";
import { planBinding, planFreshLaunch, planStartup, planStop, planSupersedeCurrent, type SeatBinding, type SeatId, type SeatMovePlan, type StopIntent } from "../domain/seat/seat.js";
import type { SeatLaunchOutcome, SeatWriteOutcome, SeatWriter } from "../domain/seat/seat-writer.js";
import { SqliteSeatReader, nodeOfSeat } from "./sqlite-seat-reader.js";

export class SqliteSeatWriter implements SeatWriter {
  private readonly reader: SqliteSeatReader;

  constructor(private readonly db: Database.Database, private readonly registry: SessionRegistry) {
    this.reader = new SqliteSeatReader(db);
  }

  launchFreshSession(id: SeatId, name: SessionName): SeatLaunchOutcome {
    const node = nodeOfSeat(this.db, id);
    const seat = node === null ? null : this.reader.seat(id);
    if (node === null || seat === null) return { kind: "no-seat" };
    try {
      return this.db.transaction((): SeatLaunchOutcome => {
        const { supersede } = planFreshLaunch(seat);
        for (const sessionId of supersede) {
          const moved = this.registry.transition(sessionId, "superseded");
          if (!moved.ok) throw new RefusedMove(moved.reason);
        }
        const created = this.registry.registerSession(node, name, "fresh");
        return { kind: "launched", sessionId: created.id, superseded: supersede };
      })();
    } catch (err) {
      if (err instanceof RefusedMove) return { kind: "refused", reason: err.message };
      if (err instanceof Error && err.message.startsWith("Invalid session name")) return { kind: "refused", reason: err.message };
      throw err;
    }
  }

  recordStop(id: SeatId, intent: StopIntent): SeatWriteOutcome {
    return this.move(id, (seat) => planStop(seat, intent), (sessionId) =>
      intent === "on-purpose" ? this.registry.markIntentionallyStopped(sessionId) : this.registry.transition(sessionId, "exited"));
  }

  supersedeCurrent(id: SeatId): SeatWriteOutcome {
    return this.move(id, planSupersedeCurrent, (sessionId) => this.registry.markSuperseded(sessionId));
  }

  markStartup(id: SeatId, to: StartupStatus): SeatWriteOutcome {
    return this.move(id, (seat) => planStartup(seat, to), (sessionId) => this.registry.transitionStartup(sessionId, to));
  }

  bindTo(id: SeatId, binding: SeatBinding): SeatWriteOutcome {
    const node = nodeOfSeat(this.db, id);
    const seat = node === null ? null : this.reader.seat(id);
    if (node === null || seat === null) return { kind: "no-seat" };
    const verdict = planBinding(seat, binding);
    if (verdict.kind === "refused") return { kind: "refused", reason: verdict.reason };
    this.registry.updateBinding(node, {
      tmuxSession: binding.tmuxSession ?? undefined,
      tmuxWindow: binding.tmuxWindow ?? undefined,
      tmuxPane: binding.tmuxPane ?? undefined,
    });
    return { kind: "done" };
  }

  private move(id: SeatId, plan: (seat: NonNullable<ReturnType<SqliteSeatReader["seat"]>>) => SeatMovePlan, apply: (sessionId: string) => { ok: boolean; noop?: true; reason?: string }): SeatWriteOutcome {
    const seat = this.reader.seat(id);
    if (seat === null) return { kind: "no-seat" };
    const planned = plan(seat);
    if (planned.kind === "no-occupant") return { kind: "refused", reason: "the seat has no session" };
    if (planned.verdict.kind === "refused") return { kind: "refused", reason: planned.verdict.reason };
    if (planned.verdict.kind === "noop") return { kind: "noop" };
    const written = apply(planned.sessionId);
    if (!written.ok) return { kind: "refused", reason: written.reason ?? "the registry refused the move" };
    return { kind: "done" };
  }
}

class RefusedMove extends Error {}
