import type { Clock } from "./time-values.js";
// workspaces-ja6y: tell a rig's Chief of Staff when a watched seat has been idle with no work for N minutes, once per idle spell. On 2026-11-22 a CoS
// hold ("start nothing long until I say done") was never released and seven builders sat idle from 06:49Z to 15:00Z; nothing noticed (Jim: "fix the
// root cause"). This is the OF-286 notice path again and nothing new: `rigChiefOfStaff` resolves who, a queue item from `daemon@kernel` carries it
// (the same repository, deterministic ids), and the item waits in the CoS's queue and wakes it (the create path's default nudge). The judgement is the
// pure core in idle-seat-alert.ts; this class feeds it from the daemon's own readers and files what it decides.
//
// Seats come from the node inventory (the live rigs, as `rig ps` reads them). A seat is watched when its logical id starts with a prefix in
// `idle_alert.seats` and the sweep is on when `idle_alert.minutes` is above 0; both are read fresh each pass. Per pass, in the order that keeps a
// quiet pass cheap: running and ready? queue work? what the oracle (rig ps's activity) says now? background jobs? then the seat's recorded history
// gives the spell's start and the threshold is applied.
//
//   - once per spell: the alert id derives from (seat, idleSince), so a daemon restart inside a spell finds its own row (getById) and files nothing.
//     A settled row still counts: the spell was reported.
//   - no notice when the idle seat IS the Chief of Staff (it cannot tell itself); logged once per seat, as OF-286 does.
//   - a failed filing is tried again on the next pass; the failure is logged once until a pass runs clean.
//   - one pass at a time; a pass never throws.
import { claudeSeatBackgroundJobs } from "./seat-background-jobs.js";
import { idleAlertConfigured, sweepIdleSeats, IDLE_SEAT_SWEEP_INTERVAL_MS, type IdleSeat, type IdleSeatAlertConfig, type IdleSeatPorts, type LiveSeatState } from "./idle-seat-alert.js";
import type { NativeProcessRow } from "./native-process-lineage.js";
import type { QueueCreateInput } from "./queue-repository.js";
import { rigChiefOfStaff, type RigTopologyFacts } from "./rig-chief-of-staff.js";
import type { NodeInventoryEntry } from "./node-inventory-types.js";
import type { AgentActivity } from "./agent-activity.js";
import type { NodeId } from "./node-id.js";
import type { SessionName } from "./session-name.js";

export const IDLE_SEAT_NOTICE_SOURCE = "daemon@kernel";

export interface IdleSeatNoticeDeps {
  topology: RigTopologyFacts;
  /** The repository the notice is filed through; `getById` answers whether a spell's alert was ever filed, in any state. */
  queue: { create(input: QueueCreateInput): Promise<unknown>; getById(qitemId: string): unknown };
  /** Every seat of every live rig WITH its activity as `rig ps` reads it (inventoryOfLiveRigsWithActivity): the live-state veto reads `agentActivity`. */
  inventory(): readonly NodeInventoryEntry[] | Promise<readonly NodeInventoryEntry[]>;
  /** A node's recorded activity, newest first (AgentActivityStore.recentRecorded). */
  recentActivity(nodeId: NodeId): readonly (AgentActivity | null | undefined)[];
  /** Queue rows addressed to a session that are pending, in progress or blocked; the count may stop at 1. `nodeId` identifies the live seat so prior-node rows are excluded. */
  ownedWork(sessionName: SessionName, nodeId?: NodeId): number;
  /** A seat's pane pid, as the daemon finds its Claude (the tmux adapter's getPanePid). */
  tmux: { getPanePid(target: string): Promise<number | null> };
  /** One snapshot of the process table; read at most once per pass, and only when a Claude Code seat reaches the job check. */
  listProcesses(): NativeProcessRow[] | Promise<NativeProcessRow[]>;
  /** The settings, read fresh each pass. */
  config(): IdleSeatAlertConfig;
  clock: Clock;
  log?: (line: string) => void;
  intervalMs?: number;
}

/** What `rig ps` shows a seat doing, as the idle judgement reads it. Unknown (no activity, or an unmapped one) is no contradiction of a history. */
export function liveStateOf(activity: AgentActivity | null | undefined): LiveSeatState {
  switch (activity?.state) {
    case "running": return "working";
    case "needs_input": return "needs_input";
    case "idle": return "idle";
    default: return "unknown";
  }
}

export class IdleSeatAlertNotifier {
  private readonly deps: IdleSeatNoticeDeps;
  private readonly log: (line: string) => void;
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  /** Failures already logged, so one that repeats every pass is said once. Cleared by a pass that fails nothing. */
  private readonly told: Set<string> = new Set();

  constructor(deps: IdleSeatNoticeDeps) {
    this.deps = deps;
    this.log = deps.log ?? ((line) => { console.warn(line); });
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => { void this.tick(); }, this.deps.intervalMs ?? IDLE_SEAT_SWEEP_INTERVAL_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private once(key: string, line: string): void {
    if (this.told.has(key)) return;
    this.told.add(key);
    this.log(line);
  }

  /** One pass over the live seats. Never throws; one pass at a time. */
  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const config = this.deps.config();
      // Off is the default, and off means no work: nothing else is read (verify-qa2 N1).
      if (!idleAlertConfigured(config)) return;
      const now = new Date(this.deps.clock.now());
      const inventory = await this.deps.inventory();
      const result = await sweepIdleSeats(this.ports(inventory), config, now);
      for (const failure of result.failed) this.once(`${failure.seat}|${failure.error}`, `[idle-seat-alert] ${failure.seat}: ${failure.error}; trying again next pass`);
      if (result.failed.length === 0) this.told.clear();
    } catch (err) {
      this.once(`pass|${err instanceof Error ? err.message : String(err)}`, `[idle-seat-alert] pass failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      this.running = false;
    }
  }

  private ports(inventory: readonly NodeInventoryEntry[]): IdleSeatPorts {
    const entries: Map<string, NodeInventoryEntry> = new Map();
    let table: Promise<NativeProcessRow[]> | null = null;
    const entryBySession = (sessionName: string): NodeInventoryEntry => {
      const found = entries.get(sessionName);
      if (!found) {
        throw new Error(`[idle-seat-alert] inventory entry missing for session "${sessionName}"`);
      }
      return found;
    };
    const entry = (seat: IdleSeat): NodeInventoryEntry => entryBySession(seat.sessionName);
    return {
      listSeats: () => {
        const seats: IdleSeat[] = [];
        for (const e of inventory) {
          if (!e.canonicalSessionName) continue;
          entries.set(e.canonicalSessionName, e);
          seats.push({
            sessionName: e.canonicalSessionName,
            logicalId: e.logicalId,
            runtime: e.runtime,
            running: e.sessionStatus === "running" && e.startupStatus === "ready" && e.intentionallyStopped !== true,
          });
        }
        return seats;
      },
      activityHistory: (seat) => this.deps.recentActivity(entry(seat).nodeId),
      ownedWorkCount: (sessionName) => this.deps.ownedWork(sessionName, entries.get(sessionName)?.nodeId),
      liveState: (seat) => liveStateOf(entry(seat).agentActivity),
      // Measured for Claude Code only (seat-background-jobs.ts): another runtime says "not observed" and the alert says so.
      backgroundJobs: async (seat) => {
        if (seat.runtime !== "claude-code") return null;
        try {
          table ??= Promise.resolve(this.deps.listProcesses());
          return await claudeSeatBackgroundJobs({ target: seat.sessionName, tmux: this.deps.tmux, rows: await table });
        } catch (err) {
          this.once(`processes|${err instanceof Error ? err.message : String(err)}`, `[idle-seat-alert] the process table could not be read, so background jobs are not observed: ${err instanceof Error ? err.message : String(err)}`);
          return null;
        }
      },
      orchestratorOf: (sessionName) => {
        const cos = rigChiefOfStaff(this.deps.topology, entryBySession(sessionName).rigId);
        if (!cos.ok) { this.once(`no-cos|${sessionName}`, `[idle-seat-alert] no notice for ${sessionName} yet: no Chief of Staff (${cos.reason})`); return null; }
        if (cos.session === sessionName) { this.once(`is-cos|${sessionName}`, `[idle-seat-alert] no notice for ${sessionName}: it is the Chief of Staff`); return null; }
        return cos.session;
      },
      alertRaised: (alertId) => this.deps.queue.getById(alertId) != null,
      raise: async (alert) => {
        const rigName = entries.get(alert.seat)?.rigName;
        await this.deps.queue.create({
          qitemId: alert.alertId,
          sourceSession: IDLE_SEAT_NOTICE_SOURCE,
          destinationSession: alert.orchestrator,
          body: alert.body,
          summary: alert.summary,
          tags: [...alert.tags, ...(rigName ? [`rig:${rigName}`] : [])],
        });
        this.log(`[idle-seat-alert] told ${alert.orchestrator} that ${alert.seat} has been idle ${String(alert.idleMinutes)} min (since ${alert.idleSince})`);
      },
    };
  }
}
