// workspaces-gy8r PR-C (Jim, 2026-11-30: "Act: prompt the CoS"): feed the unrepresented-seat sweep (domain/seat-tasks/unrepresented-seat-prompt.ts,
// pure) from the daemon's own readers and file what it decides. This is the OF-286 / ja6y notice path again and nothing new: `rigChiefOfStaff` resolves
// who, a queue item from `daemon@kernel` carries it, and the item waits in the CoS's queue and wakes it (the create path's default nudge).
//
//   - seats come from the node inventory (the live rigs, as `rig ps` reads them); a seat is supervised when it is running, ready and not stopped on
//     purpose;
//   - the task sources are the ones the representation report reads (OpenRig's open queue rows, and the tracker command when one is set);
//   - `seat_tasks.prompt_minutes` is read fresh each pass; 0 (the default) is off, and off reads nothing;
//   - a prompt still open for the seat (pending, in progress, blocked; tag `unrepresented-seat:<seat>`) stops another; a spell's own prompt id is
//     never filed twice (getById, any state);
//   - a spell outlives a restart through its node's latest prompt (tag `unrepresented-node:<node>`, any state); a represented reading that ends it
//     appends one note-only transition to that prompt's row (SPELL_ENDED_NOTE, the row's state unchanged), and a prompt carrying it is no current
//     spell. No schema change: the transition log already holds notes on any row, settled ones included. Only the daemon's own write counts (PR-C
//     fix review 2, F1): the text, the actor daemon@kernel AND no identity provenance. The queue's update route always records a provenance
//     (transport, claimed, relay or origin-unknown), so `rig queue update --note`, by a person or a seat under any actor, never makes that form. The
//     residual: forging the daemon@kernel identity on a path that records no provenance (a cross-host handoff close, a workflow result note) could
//     still write it; each also closes the row, and it is out of the ruling's scope (a note written by a person or a seat);
//   - a failed filing is tried again on the next pass and logged once until a pass runs clean; one pass at a time; a pass never throws;
//   - OpenRig removes nothing.
import { rigChiefOfStaff, type RigTopologyFacts } from "../domain/rig-chief-of-staff.js";
import { ACTIVE_QUEUE_STATES, type QueueCreateInput, type QueueListOptions, type QueueUpdateInput } from "../domain/queue-repository.js";
import type { NodeInventoryEntry } from "../domain/node-inventory-types.js";
import type { QitemId } from "../domain/qitem-id.js";
import type { Clock } from "../domain/time-values.js";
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
/** The note a represented reading appends to the prompt whose spell it ended (PR-C fix review). */
export const SPELL_ENDED_NOTE = "unrepresented-spell-ended: a represented reading ended this spell";

export interface UnrepresentedSeatNoticeDeps {
  topology: RigTopologyFacts;
  /** The repository the prompt is filed through. `getById` answers whether a spell's prompt was ever filed (any state); `list` finds prompts by tag,
   *  newest first; `listTransitions` and a note-only `update` read and record a spell's end on its prompt's row. */
  queue: {
    create(input: QueueCreateInput): Promise<unknown>;
    getById(qitemId: QitemId): unknown;
    list(opts: QueueListOptions & { compact?: false }): readonly { readonly qitemId: QitemId }[];
    listTransitions(qitemId: QitemId): readonly { readonly transitionNote: string | null; readonly actorSession: string; readonly identityProvenance: string | null }[];
    update(input: QueueUpdateInput): unknown;
  };
  /** Every seat of every live rig (inventoryOfLiveRigs). */
  inventory(): readonly NodeInventoryEntry[] | Promise<readonly NodeInventoryEntry[]>;
  /** The task sources, as the representation report reads them. */
  sources(): readonly SeatTasks[];
  /** The setting, read fresh each pass. */
  config(): UnrepresentedSeatPromptConfig;
  clock: Clock;
  log?: (line: string) => void;
  intervalMs?: number;
}

export class UnrepresentedSeatPromptNotifier {
  private readonly deps: UnrepresentedSeatNoticeDeps;
  private readonly log: (line: string) => void;
  private readonly sweep = new UnrepresentedSeatSweep();
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  /** Lines already logged, so one that repeats every pass is said once. Failures are cleared by a pass that fails nothing. */
  private readonly told: Set<string> = new Set();

  constructor(deps: UnrepresentedSeatNoticeDeps) {
    this.deps = deps;
    this.log = deps.log ?? ((line) => { console.warn(line); });
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => { runTimerTask("unrepresented-seat", () => this.tick(), this.log); }, this.deps.intervalMs ?? UNREPRESENTED_SEAT_SWEEP_INTERVAL_MS);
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
      // Off is the default, and off means no work: nothing else is read.
      if (!unrepresentedPromptConfigured(config)) return;
      const now = new Date(this.deps.clock.now());
      const inventory = await this.deps.inventory();
      const result = await this.sweep.sweep(this.ports(inventory), config, now);
      for (const failure of result.failed) {
        this.once(`fail|${failure.seat}|${failure.error}`, `[unrepresented-seat] ${failure.seat}: ${failure.error}; trying again next pass`);
      }
      if (result.failed.length === 0) for (const key of [...this.told]) if (key.startsWith("fail|")) this.told.delete(key);
      for (const entry of result.unknown) {
        const summary = entry.reasons.join("; ");
        this.once(`unknown|${entry.seat}|${summary}`, `[unrepresented-seat] ${entry.seat}: representation unknown (${summary})`);
      }
      if (result.unknown.length === 0) for (const key of [...this.told]) if (key.startsWith("unknown|")) this.told.delete(key);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.once(`fail|pass|${message}`, `[unrepresented-seat] pass failed: ${message}`);
    } finally {
      this.running = false;
    }
  }

  private latestPromptOnNode(nodeId: string): QitemId | null {
    return this.deps.queue.list({ tag: unrepresentedNodeTag(nodeId), limit: 1 })[0]?.qitemId ?? null;
  }

  /** Whether the daemon itself recorded this prompt's end: the marker text, written in-process by daemon@kernel, so with no identity provenance. A
   *  note with the same text from the update route (a person or a seat, under whatever actor) carries a provenance and ends nothing. */
  private spellEndRecorded(qitemId: QitemId): boolean {
    return this.deps.queue.listTransitions(qitemId).some((t) =>
      t.transitionNote === SPELL_ENDED_NOTE && t.actorSession === UNREPRESENTED_SEAT_NOTICE_SOURCE && t.identityProvenance === null);
  }

  private ports(inventory: readonly NodeInventoryEntry[]): UnrepresentedSeatPorts {
    const entries: Map<string, NodeInventoryEntry> = new Map();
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
        const entry = entries.get(seat.sessionName);
        if (!entry) throw new Error(`unrepresented-seat: missing inventory entry for ${seat.sessionName}`);
        const cos = rigChiefOfStaff(this.deps.topology, entry.rigId);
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
      spellPromptedOnNode: (nodeId) => {
        const latest = this.latestPromptOnNode(nodeId);
        return latest != null && !this.spellEndRecorded(latest);
      },
      recordSpellEnded: (nodeId) => {
        const latest = this.latestPromptOnNode(nodeId);
        if (latest == null || this.spellEndRecorded(latest)) return;
        this.deps.queue.update({ qitemId: latest, actorSession: UNREPRESENTED_SEAT_NOTICE_SOURCE, viaDaemonInternal: true, transitionNote: SPELL_ENDED_NOTE });
      },
      file: async (prompt) => {
        await this.deps.queue.create({
          qitemId: prompt.promptId,
          sourceSession: UNREPRESENTED_SEAT_NOTICE_SOURCE,
          destinationSession: prompt.chiefOfStaff,
          body: prompt.body,
          summary: prompt.summary,
          tags: [...prompt.tags],
        });
        this.log(`[unrepresented-seat] told ${prompt.chiefOfStaff} that ${prompt.seat} has had no open task for ${String(prompt.minutes)} min (since ${prompt.since})`);
      },
    };
  }
}
