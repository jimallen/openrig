// workspaces-gy8r PR-C (Jim, 2026-11-30: "Act: prompt the CoS"): feed the unrepresented-seat sweep (domain/seat-tasks/unrepresented-seat-prompt.ts,
// pure) from the daemon's own readers and file what it decides. This is the OF-286 / ja6y notice path again and nothing new: `rigChiefOfStaff` resolves
// who, a queue item from `daemon@kernel` carries it, and the item waits in the CoS's queue and wakes it (the create path's default nudge).
//
//   - seats come from the node inventory (the live rigs, as `rig ps` reads them); a seat is supervised when it is running, ready and not stopped on
//     purpose;
//   - the task sources are the ones the representation report reads (OpenRig's open queue rows, and the tracker command when one is set);
//   - `seat_tasks.prompt_minutes` is read fresh each pass; 0 (the default) is off, and off reads nothing;
//   - a prompt still open for the seat (pending, in progress, blocked; tag `unrepresented-seat:<seat>`) stops another, so a restart inside a spell
//     does not prompt again until the CoS settles the first; a spell's own prompt id is never filed twice (getById, any state);
//   - a failed filing is tried again on the next pass and logged once until a pass runs clean; one pass at a time; a pass never throws;
//   - OpenRig removes nothing.
import { rigChiefOfStaff, type TopologyDb } from "../domain/rig-chief-of-staff.js";
import { ACTIVE_QUEUE_STATES, type QueueCreateInput, type QueueListOptions } from "../domain/queue-repository.js";
import type { NodeInventoryEntry } from "../domain/types.js";
import type { QitemId } from "../domain/qitem-id.js";
import { runTimerTask } from "../domain/timer-edge.js";
import type { SeatTasks } from "../domain/seat-tasks/seat-tasks.js";
import {
  UNREPRESENTED_SEAT_SWEEP_INTERVAL_MS,
  UnrepresentedSeatSweep,
  unrepresentedPromptConfigured,
  unrepresentedNodeTag,
  unrepresentedSeatTag,
  type SupervisedSeat,
  type UnrepresentedSeatPorts,
  type UnrepresentedSeatPromptConfig,
} from "../domain/seat-tasks/unrepresented-seat-prompt.js";

export const UNREPRESENTED_SEAT_NOTICE_SOURCE = "daemon@kernel";

export interface UnrepresentedSeatNoticeDeps {
  db: TopologyDb;
  /** The repository the prompt is filed through. `getById` answers whether a spell's prompt was ever filed (any state); `list` finds open ones by tag. */
  queue: {
    create(input: QueueCreateInput): Promise<unknown>;
    getById(qitemId: QitemId): unknown;
    list(opts: QueueListOptions & { compact?: false }): readonly unknown[];
  };
  /** Every seat of every live rig (inventoryOfLiveRigs). */
  inventory(): readonly NodeInventoryEntry[] | Promise<readonly NodeInventoryEntry[]>;
  /** The task sources, as the representation report reads them. */
  sources(): readonly SeatTasks[];
  /** The setting, read fresh each pass. */
  config(): UnrepresentedSeatPromptConfig;
  now?: () => Date;
  log?: (line: string) => void;
  intervalMs?: number;
}

export class UnrepresentedSeatPromptNotifier {
  private readonly log: (line: string) => void;
  private readonly sweep = new UnrepresentedSeatSweep();
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  /** Lines already logged, so one that repeats every pass is said once. Failures are cleared by a pass that fails nothing. */
  private readonly told = new Set<string>();

  constructor(private readonly deps: UnrepresentedSeatNoticeDeps) {
    this.log = deps.log ?? ((line) => console.warn(line));
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => runTimerTask("unrepresented-seat", () => this.tick(), this.log), this.deps.intervalMs ?? UNREPRESENTED_SEAT_SWEEP_INTERVAL_MS);
    this.timer.unref?.();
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
      // Off is the default, and off means no work: nothing else is read.
      if (!unrepresentedPromptConfigured(config)) return;
      const now = (this.deps.now ?? (() => new Date()))();
      const inventory = await this.deps.inventory();
      const result = await this.sweep.sweep(this.ports(inventory), config, now);
      for (const failure of result.failed) {
        this.once(`fail|${failure.seat}|${failure.error}`, `[unrepresented-seat] ${failure.seat}: ${failure.error}; trying again next pass`);
      }
      if (result.failed.length === 0) for (const key of [...this.told]) if (key.startsWith("fail|")) this.told.delete(key);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.once(`fail|pass|${message}`, `[unrepresented-seat] pass failed: ${message}`);
    } finally {
      this.running = false;
    }
  }

  private ports(inventory: readonly NodeInventoryEntry[]): UnrepresentedSeatPorts {
    const entries = new Map<string, NodeInventoryEntry>();
    return {
      listSeats: () => {
        const seats: SupervisedSeat[] = [];
        for (const e of inventory) {
          if (!e.canonicalSessionName) continue;
          entries.set(e.canonicalSessionName, e);
          seats.push({
            sessionName: e.canonicalSessionName,
            nodeId: e.nodeId,
            rigName: e.rigName,
            logicalId: e.logicalId,
            running: e.sessionStatus === "running" && e.startupStatus === "ready" && e.intentionallyStopped !== true,
          });
        }
        return seats;
      },
      sources: () => this.deps.sources(),
      chiefOfStaffOf: (seat) => {
        const cos = rigChiefOfStaff(this.deps.db, entries.get(seat.sessionName)!.rigId);
        if (!cos.ok) {
          this.once(`no-cos|${seat.sessionName}`, `[unrepresented-seat] no prompt for ${seat.sessionName} yet: no Chief of Staff (${cos.reason})`);
          return { ok: false, reason: cos.reason };
        }
        if (cos.session === seat.sessionName) {
          this.once(`is-cos|${seat.sessionName}`, `[unrepresented-seat] ${seat.sessionName} is not supervised: it is the Chief of Staff`);
        }
        return { ok: true, session: cos.session };
      },
      promptOpen: (sessionName) => this.deps.queue.list({ tag: unrepresentedSeatTag(sessionName), state: [...ACTIVE_QUEUE_STATES], limit: 1 }).length > 0,
      promptFiled: (promptId) => this.deps.queue.getById(promptId) != null,
      promptedOnNode: (nodeId) => this.deps.queue.list({ tag: unrepresentedNodeTag(nodeId), limit: 1 }).length > 0,
      file: async (prompt) => {
        await this.deps.queue.create({
          qitemId: prompt.promptId,
          sourceSession: UNREPRESENTED_SEAT_NOTICE_SOURCE,
          destinationSession: prompt.chiefOfStaff,
          body: prompt.body,
          summary: prompt.summary,
          tags: [...prompt.tags],
        });
        this.log(`[unrepresented-seat] told ${prompt.chiefOfStaff} that ${prompt.seat} has had no open task for ${prompt.minutes} min (since ${prompt.since})`);
      },
    };
  }
}
