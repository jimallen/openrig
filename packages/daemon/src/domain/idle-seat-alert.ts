// workspaces-ja6y: tell a rig's CoS when a builder seat has been idle with no work for N minutes, once per idle spell.
//
// Bounded context: seat supervision (the daemon watches seats, as the stuck sweep watches queue rows). Aggregate: an IDLE SPELL, one seat's
// unbroken stretch of being idle, identified by (seat, idleSince). Invariant: a spell is reported at most once, however many sweeps see it
// and however often the daemon restarts, because the alert's id is derived from the spell and the alert is a durable queue row.
//
// The domain core: no database, no clock, no queue. It declares the ports it needs (IdleSeatPorts); src/adapters/idle-seat-alert-sqlite.ts
// implements them and the driving side (index.ts) hands them in.

import { createHash } from "node:crypto";
import { pickLatestByOrdering } from "./agent-activity-store.js";
import type { AgentActivity } from "./agent-activity.js";
import { qitemId as mintQitemId, type QitemId } from "./qitem-id.js";
import type { LogicalId } from "./logical-id.js";
import type { SessionName } from "./session-name.js";

/** The sweep's cadence: fixed (CoS ruling 2026-11-22), so the unit adds two settings keys, not three. */
export const IDLE_SEAT_SWEEP_INTERVAL_MS = 60_000;

/** The alert's tags: the first marks every alert, the second names its spell (the dedup tag). */
export const IDLE_SEAT_ALERT_TAG = "idle-seat-alert";

/** The settings the sweep reads: daemon-wide, and the sweep is OFF until both are set. */
export interface IdleSeatAlertConfig {
  /** Idle for at least this many minutes. 0 (the default) means off. */
  readonly minutes: number;
  /** Logical-id prefixes naming the seats to watch ("build.impl" watches build.impl, build.impl2, ...). Empty means off. */
  readonly seatPrefixes: readonly string[];
}

/** A seat the adapter found: its canonical session, its logical id, its runtime, and whether it is running and ready. */
export interface IdleSeat {
  readonly sessionName: SessionName;
  readonly logicalId: LogicalId;
  readonly runtime: string | null;
  readonly running: boolean;
}

/** What the CoS is told: enough to act without a lookup (seat, idle since, minutes). */
export interface IdleSeatAlert {
  /** Derived from (seat, idleSince): the same spell always yields the same id. */
  readonly alertId: QitemId;
  readonly seat: string;
  readonly logicalId: LogicalId;
  readonly idleSince: string;
  readonly idleMinutes: number;
  readonly orchestrator: string;
  readonly summary: string;
  readonly body: string;
  readonly tags: readonly string[];
}

export type IdleSeatNoAlertReason = "not_running" | "not_idle" | "has_work" | "background_job" | "below_threshold" | "no_orchestrator";

/** What the arbitrated activity oracle (SeatActivityService: self-report, hooks and sampling, per runtime) says the seat is doing NOW. History
 *  says when a spell began; this can contradict it (events lost, a runner restarted since). "unknown" is no contradiction. */
export type LiveSeatState = "idle" | "working" | "needs_input" | "unknown";
export type IdleSeatVerdict = { readonly kind: "alert"; readonly alert: IdleSeatAlert } | { readonly kind: "none"; readonly reason: IdleSeatNoAlertReason };

/** "build.impl, build.ux" -> ["build.impl", "build.ux"]: trimmed, empties dropped. Anything that is not a string names no seat. */
export function parseIdleAlertSeats(value: unknown): string[] {
  if (typeof value !== "string") return [];
  return value.split(",").map((prefix) => prefix.trim()).filter((prefix) => prefix.length > 0);
}

/** Off until both settings are set: a positive number of minutes and at least one seat prefix. */
export function idleAlertConfigured(config: IdleSeatAlertConfig): boolean {
  return Number.isFinite(config.minutes) && config.minutes > 0 && config.seatPrefixes.length > 0;
}

/** A seat is watched when its logical id starts with a prefix ("build.impl" watches build.impl, build.impl2, ...). */
export function seatIsWatched(logicalId: LogicalId, prefixes: readonly string[]): boolean {
  return prefixes.some((prefix) => prefix.length > 0 && logicalId.startsWith(prefix));
}

type SpellKind = "idle" | "busy" | "exited";
interface SpellRow { readonly activity: AgentActivity; readonly kind: SpellKind; readonly at: number }

/** A runner that exits posts a Stop whose subtype ends _exited (pi_exited, omp_exited); Claude Code's SessionEnd ends a session. Both record
 *  as idle, and neither is a seat waiting for work: they end a spell and never start one. */
export function endsTheSeat(activity: AgentActivity): boolean {
  if (activity.rawEvent === "SessionEnd") return true;
  return (activity.rawEvent === "Stop" || activity.rawEvent === "stop") && typeof activity.rawSubtype === "string" && activity.rawSubtype.endsWith("_exited");
}

/** What one recorded activity says about idleness, or null when it says nothing: only runtime hooks are read (Claude Code's, and the Pi and OMP
 *  runners', which post hook-named events), and an unmapped one (SessionStart, an unknown notification) is neither idle nor work. */
function spellRow(activity: AgentActivity | null | undefined): SpellRow | null {
  if (!activity || activity.evidenceSource !== "runtime_hook") return null;
  const at = Date.parse(activity.eventAt ?? activity.sampledAt);
  if (!Number.isFinite(at)) return null;
  if (activity.state === "unknown") return null;
  if (endsTheSeat(activity)) return { activity, kind: "exited", at };
  return { activity, kind: activity.state === "idle" ? "idle" : "busy", at };
}

/**
 * When the seat's current idle spell began, or null when the seat is not provably idle. `newestFirst` is the seat's recorded activity as
 * the store reads it (newest arrival first). The seat's latest word is picked as the store picks it (pickLatestByOrdering: an asynchronously
 * relayed tool event is the latest only when it happened after the current latest). It must be idle: a turn that started, a prompt waiting on
 * a person, or a runner that exited is not. The spell began at the earliest idle hook of the unbroken run that ends there, so a Stop and the
 * idle_prompt a minute later are one spell that began at the Stop. A hook recorded eight hours ago still counts: the store's five-minute
 * freshness window reads such a hook as unknown, and that is exactly the stretch this alert exists to report.
 */
export function idleSpellStart(newestFirst: readonly (AgentActivity | null | undefined)[]): string | null {
  const rows = newestFirst.map(spellRow).filter((row): row is SpellRow => row !== null);
  const latest = pickLatestByOrdering(rows);
  if (!latest || latest.kind !== "idle") return null;
  let start = latest.at;
  for (let i = rows.indexOf(latest) + 1; i < rows.length; i += 1) {
    const row = rows[i]!;
    if (row.kind !== "idle") break;
    start = Math.min(start, row.at);
  }
  return new Date(start).toISOString();
}

export interface IdleSeatFacts {
  readonly seat: IdleSeat;
  /** The seat's recorded activity, newest arrival first. */
  readonly history: readonly (AgentActivity | null | undefined)[];
  /** Queue rows addressed to the seat that are pending, in progress or blocked. */
  readonly ownedWork: number;
  /** The oracle's answer now. A seat it says is working, or waiting on a person, is not idle whatever the history says. */
  readonly liveState: LiveSeatState;
  /** Background jobs the seat has running (a Stop hook does not mean nothing is running), or null when they cannot be observed. */
  readonly backgroundJobs: number | null;
  /** The seat's orchestrator session, or null when the topology names none. */
  readonly orchestrator: string | null;
  readonly now: Date;
  readonly thresholdMinutes: number;
}

function alertFor(facts: IdleSeatFacts, idleSince: string, idleMinutes: number, orchestrator: string): IdleSeatAlert {
  const seat = facts.seat.sessionName;
  const alertId = mintQitemId(`qitem-idle-${createHash("sha256").update(JSON.stringify([seat, idleSince])).digest("hex").slice(0, 16)}`);
  return {
    alertId,
    seat,
    logicalId: facts.seat.logicalId,
    idleSince,
    idleMinutes,
    orchestrator,
    summary: `Idle seat: ${seat} has been idle ${String(idleMinutes)} min with no queue work (since ${idleSince})`,
    body: [
      "Idle seat alert (workspaces-ja6y)",
      `Seat: ${seat} (${facts.seat.logicalId})`,
      `Idle since: ${idleSince} (${String(idleMinutes)} min at ${facts.now.toISOString()})`,
      "Queue work addressed to it: none (nothing pending, in progress or blocked).",
      facts.backgroundJobs === 0
        ? "Background jobs: none running."
        : "Background jobs: not observed for this seat (check that it is not waiting on one before reassigning it).",
      "Its latest recorded activity is the end of a turn; nothing has started one since.",
      "This is the only alert for this idle spell. Give the seat a unit, or settle this item; a new alert needs the seat to work and go idle again.",
    ].join("\n"),
    tags: [IDLE_SEAT_ALERT_TAG, `idle-seat:${seat}:${idleSince}`],
  };
}

/** One seat, judged: an alert when it is running, owns no queue work, has been idle for the threshold, and has an orchestrator to tell. */
export function judgeIdleSeat(facts: IdleSeatFacts): IdleSeatVerdict {
  if (!facts.seat.running) return { kind: "none", reason: "not_running" };
  if (facts.ownedWork > 0) return { kind: "none", reason: "has_work" };
  if (facts.liveState === "working" || facts.liveState === "needs_input") return { kind: "none", reason: "not_idle" };
  if (facts.backgroundJobs !== null && facts.backgroundJobs > 0) return { kind: "none", reason: "background_job" };
  const idleSince = idleSpellStart(facts.history);
  if (idleSince === null) return { kind: "none", reason: "not_idle" };
  const idleMs = facts.now.getTime() - Date.parse(idleSince);
  if (!(idleMs >= facts.thresholdMinutes * 60_000)) return { kind: "none", reason: "below_threshold" };
  if (!facts.orchestrator) return { kind: "none", reason: "no_orchestrator" };
  return { kind: "alert", alert: alertFor(facts, idleSince, Math.floor(idleMs / 60_000), facts.orchestrator) };
}

export interface IdleSeatPorts {
  listSeats(): readonly IdleSeat[];
  activityHistory(seat: IdleSeat): readonly (AgentActivity | null | undefined)[];
  ownedWorkCount(sessionName: SessionName): number;
  /** The oracle's live answer for the seat. */
  liveState(seat: IdleSeat): LiveSeatState;
  /** The seat's running background jobs, or null when they cannot be observed (a runtime whose job shape was not measured, an unreadable
   *  process table). */
  backgroundJobs(seat: IdleSeat): number | null | Promise<number | null>;
  orchestratorOf(sessionName: SessionName): string | null;
  /** Whether this spell's alert was ever raised (open or settled). */
  alertRaised(alertId: QitemId): boolean;
  raise(alert: IdleSeatAlert): Promise<void>;
}

export interface IdleSeatSweepResult {
  readonly configured: boolean;
  /** Watched seats looked at. */
  readonly checked: number;
  readonly raised: readonly string[];
  readonly skipped: Readonly<Partial<Record<IdleSeatNoAlertReason | "unwatched" | "already_raised", number>>>;
  readonly failed: readonly { readonly seat: string; readonly error: string }[];
}

/**
 * One sweep: every watched, running seat that owns no queue work is judged on its activity, and each idle spell that has reached the threshold
 * and was never raised is raised once. A seat the sweep has no use for is not read (an unwatched seat, a stopped one, one with queue work), so a
 * quiet sweep stays cheap. One seat's failing read is reported by name and does not stop the others; an alert that could not be raised is not
 * counted raised, so the next sweep tries it again. A failure to list the seats at all throws: the scheduler reports it.
 */
export async function sweepIdleSeats(ports: IdleSeatPorts, config: IdleSeatAlertConfig, now: Date): Promise<IdleSeatSweepResult> {
  if (!idleAlertConfigured(config)) return { configured: false, checked: 0, raised: [], skipped: {}, failed: [] };
  const skipped: Partial<Record<IdleSeatNoAlertReason | "unwatched" | "already_raised", number>> = {};
  const skip = (reason: keyof typeof skipped): void => { skipped[reason] = (skipped[reason] ?? 0) + 1; };
  const raised: string[] = [];
  const failed: { seat: string; error: string }[] = [];
  let checked = 0;
  for (const seat of ports.listSeats()) {
    if (!seatIsWatched(seat.logicalId, config.seatPrefixes)) { skip("unwatched"); continue; }
    checked += 1;
    try {
      if (!seat.running) { skip("not_running"); continue; }
      const ownedWork = ports.ownedWorkCount(seat.sessionName);
      if (ownedWork > 0) { skip("has_work"); continue; }
      const liveState = ports.liveState(seat);
      if (liveState === "working" || liveState === "needs_input") { skip("not_idle"); continue; }
      const backgroundJobs = await ports.backgroundJobs(seat);
      if (backgroundJobs !== null && backgroundJobs > 0) { skip("background_job"); continue; }
      const verdict = judgeIdleSeat({
        seat, ownedWork, liveState, backgroundJobs, now, thresholdMinutes: config.minutes,
        history: ports.activityHistory(seat), orchestrator: ports.orchestratorOf(seat.sessionName),
      });
      if (verdict.kind === "none") { skip(verdict.reason); continue; }
      if (ports.alertRaised(verdict.alert.alertId)) { skip("already_raised"); continue; }
      await ports.raise(verdict.alert);
      raised.push(verdict.alert.alertId);
    } catch (err) {
      failed.push({ seat: seat.sessionName, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return { configured: true, checked, raised, skipped, failed };
}
