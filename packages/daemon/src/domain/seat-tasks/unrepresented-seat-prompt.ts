// workspaces-gy8r PR-C (Jim, 2026-11-30: "a seat cannot exist unless it is represented in a task"; his answer to "report or act": "Act: prompt the
// CoS"). OpenRig tells a rig's Chief of Staff, by a queue item, when a live seat has had no open task for a while. It removes nothing: the CoS decides
// (the n7rq rule: the seat records its state and cleans its worktrees, then the CoS removes it; a seat with live work gets its bead first).
//
// Bounded context: seat supervision (as the idle-seat alert, idle-seat-alert.ts). Aggregate: an UNREPRESENTED SPELL, one seat's unbroken stretch of
// being read unrepresented, identified by (seat, node, since). Invariants:
//   (1) a spell is prompted at most once: the prompt's id derives from the spell;
//   (2) while a prompt for the seat is still open, no second one is filed;
//   (2a) a spell outlives a daemon restart: the latest prompt about the node is the node's current spell until a REPRESENTED reading ends it, and
//        that end is recorded on the prompt's own queue row, so a further restart does not revive it (PR-C fix review);
//   (2b) a represented reading's end is never lost while the daemon runs: it is held in memory until its record is written, retried first on
//        every pass, and while it is owed no new prompt is filed for the seat (PR-C fix review 2, F2). A crash before the record lands loses it:
//        the restarted daemon reads the node's latest prompt as the current spell (the accepted residual, CoS 2026-12-01);
//   (3) UNKNOWN is no evidence (seat-tasks.ts): it neither starts nor ends a spell, and never prompts;
//   (4) the rig's Chief of Staff is never prompted about itself (n7rq: it holds the rig's standing coordination task).
// Pure: no database, no clock, no queue. The representation is read through PR-A's representationOf over the SeatTasks sources it is handed.

import { createHash } from "node:crypto";
import { nodeId as mintNodeId } from "../node-id.js";
import { qitemId as mintQitemId, type QitemId } from "../qitem-id.js";
import type { LogicalId } from "../logical-id.js";
import { representationOf, type SeatTasks } from "./seat-tasks.js";

/** The sweep's cadence: fixed, since each pass asks the tracker once per seat. A threshold below it is reached on the first pass past it. */
export const UNREPRESENTED_SEAT_SWEEP_INTERVAL_MS: number = 5 * 60_000;

/** Every prompt carries this tag; `unrepresentedSeatTag(seat)` names the seat it is about (the open-prompt check reads it). */
export const UNREPRESENTED_SEAT_PROMPT_TAG = "unrepresented-seat";
export function unrepresentedSeatTag(sessionName: string): string {
  return `${UNREPRESENTED_SEAT_PROMPT_TAG}:${sessionName}`;
}
/** Names the node a prompt is about, so a restarted daemon can tell that an unbroken spell was already prompted (PR-C review F1). */
export function unrepresentedNodeTag(nodeId: string): string {
  return `unrepresented-node:${nodeId}`;
}

/** The setting the sweep reads fresh each pass: prompt once a seat has been unrepresented this many minutes. 0 (the default) means off. */
export interface UnrepresentedSeatPromptConfig {
  readonly minutes: number;
}

export function unrepresentedPromptConfigured(config: UnrepresentedSeatPromptConfig): boolean {
  return Number.isFinite(config.minutes) && config.minutes > 0;
}

/** A live seat as the sweep sees it. `running` is running, ready and not intentionally stopped. */
export interface SupervisedSeat {
  readonly sessionName: string;
  readonly nodeId: string;
  readonly rigName: string;
  readonly logicalId: LogicalId;
  readonly running: boolean;
}

/** What the CoS receives: enough to act without a lookup. */
export interface UnrepresentedSeatPrompt {
  /** Derived from (seat, node, since): the same spell always yields the same id. */
  readonly promptId: QitemId;
  readonly seat: string;
  readonly rigName: string;
  readonly since: string;
  readonly minutes: number;
  readonly chiefOfStaff: string;
  readonly summary: string;
  readonly body: string;
  readonly tags: readonly string[];
}

/** The seat's Chief of Staff session, or why there is none. */
export type ChiefOfStaffAnswer = { readonly ok: true; readonly session: string } | { readonly ok: false; readonly reason: string };

export interface UnrepresentedSeatPorts {
  listSeats(): readonly SupervisedSeat[] | Promise<readonly SupervisedSeat[]>;
  /** The sources to ask now (the same ones the representation report reads). */
  sources(): readonly SeatTasks[];
  chiefOfStaffOf(seat: SupervisedSeat): ChiefOfStaffAnswer;
  /** Whether a prompt about this seat is still open (pending, in progress or blocked). */
  promptOpen(sessionName: string): boolean;
  /** Whether this spell's prompt was ever filed, in any state. */
  promptFiled(promptId: QitemId): boolean;
  /** Whether the latest prompt about this node (any state) is still its current spell: filed, and its end not recorded. After a restart, such a
   *  spell is carried over, already prompted. */
  spellPromptedOnNode(nodeId: string): boolean;
  /** Record, durably, that a represented reading ended the spell of the latest prompt about this node. No prompt, or an end already recorded: nothing. */
  recordSpellEnded(nodeId: string): void;
  file(prompt: UnrepresentedSeatPrompt): Promise<void>;
}

export type UnrepresentedSkipReason =
  | "not_running" | "is_chief_of_staff" | "represented" | "unknown" | "below_threshold" | "no_chief_of_staff" | "prompt_open" | "already_filed"
  | "end_unrecorded";

export interface UnrepresentedSweepResult {
  readonly configured: boolean;
  readonly checked: number;
  readonly filed: readonly string[];
  readonly skipped: Readonly<Partial<Record<UnrepresentedSkipReason, number>>>;
  readonly failed: readonly { readonly seat: string; readonly error: string }[];
  readonly unknown: readonly { readonly seat: string; readonly reasons: readonly string[] }[];
}

/** `prompted`: a spell carried over from before a restart, whose prompt was already filed; it is never prompted again. `filed`: this process filed
 *  (or found filed) the spell's prompt, so a represented reading that ends it records the end. */
interface Spell { readonly nodeId: string; readonly since: number; readonly prompted?: true; readonly filed?: true }

function promptFor(seat: SupervisedSeat, since: string, minutes: number, chiefOfStaff: string, sources: readonly SeatTasks[], now: Date): UnrepresentedSeatPrompt {
  const promptId = mintQitemId(`qitem-unrep-${createHash("sha256").update(JSON.stringify([seat.sessionName, seat.nodeId, since])).digest("hex").slice(0, 16)}`);
  const asked = sources.map((s) => s.source).join(", ");
  return {
    promptId,
    seat: seat.sessionName,
    rigName: seat.rigName,
    since,
    minutes,
    chiefOfStaff,
    summary: `Unrepresented seat: ${seat.sessionName} has had no open task for ${String(minutes)} min (since ${since})`,
    body: [
      "Unrepresented seat (workspaces-gy8r: a seat exists only while a task represents it)",
      `Seat: ${seat.sessionName} (${seat.logicalId}, rig ${seat.rigName})`,
      `Unrepresented since: ${since} (${String(minutes)} min at ${now.toISOString()})`,
      `Sources asked: ${asked}. Every one answered, and none reports an open task for this seat.`,
      "OpenRig removed nothing. If the seat has live work, give it the bead that work belongs to first. Otherwise the seat records its state",
      `(a bead note or its handoff file) and cleans its worktrees, then remove it: rig remove <rig-id> ${seat.logicalId} --fallback ${chiefOfStaff}.`,
      "This is the only prompt for this spell. Settle this item when the seat is represented or removed.",
    ].join("\n"),
    tags: [UNREPRESENTED_SEAT_PROMPT_TAG, unrepresentedSeatTag(seat.sessionName), unrepresentedNodeTag(seat.nodeId), `rig:${seat.rigName}`],
  };
}

/**
 * The spells, and one pass over the live seats. Per seat, in the order that keeps a pass cheap: running? the rig's CoS (never prompted about itself, and
 * its tracker is not asked)? then its representation: represented ends its spell, unknown changes nothing, unrepresented starts one (or continues it;
 * a new node under the same name is a new spell). A spell that has lasted the threshold is filed once, unless a prompt for the seat is still open.
 * One seat's failure is reported by name and does not stop the others; a prompt that could not be filed is tried again on the next pass.
 *
 * Spells live in memory, so a restart would forget an unbroken spell and prompt it again (PR-C review F1). The CoS rulings (2026-12-01): after a
 * restart, the seat's latest prompt for the same node, in any state, is its current spell until a REPRESENTED reading ends it; UNKNOWN changes
 * nothing; and that end is recorded on the prompt's own queue row, so it survives any later restart. So when a seat has no spell in memory and no
 * represented reading has reached it in this process, its node's latest prompt, unless its end is recorded, makes the spell a carried one, already
 * prompted. A spell on a different node is always new.
 *
 * A represented reading takes effect in memory at once (the spell is forgotten and the seat reconciled), and the end it owes is held per seat
 * until its record is written (PR-C fix review 2, F2: writing first and forgetting after lost the end when the write failed, so a later
 * unrepresented reading revived the old spell). Each pass retries a seat's owed ends before anything else about it. While one is still owed, a
 * new spell's clock runs but nothing is filed for the seat, because the record targets the node's latest prompt and a new prompt would become it.
 */
export class UnrepresentedSeatSweep {
  private readonly spells: Map<string, Spell> = new Map();
  /** Seats a represented reading has reached in this process: whatever spell came before, including one prompted before a restart, has ended. */
  private readonly reconciled: Set<string> = new Set();
  /** Per seat, the nodes whose spell a represented reading ended and whose end is not yet recorded. */
  private readonly owedEnds: Map<string, Set<string>> = new Map();

  /** Write every end this seat owes. One that fails stays owed and the error is thrown after the others are tried. */
  private recordOwedEnds(ports: UnrepresentedSeatPorts, session: string): void {
    const owed = this.owedEnds.get(session);
    if (!owed) return;
    let failure: Error | null = null;
    for (const nodeId of [...owed]) {
      try {
        ports.recordSpellEnded(nodeId);
        owed.delete(nodeId);
      } catch (err) {
        failure ??= err instanceof Error ? err : new Error("recording a spell end failed", { cause: err });
      }
    }
    if (owed.size === 0) this.owedEnds.delete(session);
    if (failure !== null) throw failure;
  }

  async sweep(ports: UnrepresentedSeatPorts, config: UnrepresentedSeatPromptConfig, now: Date): Promise<UnrepresentedSweepResult> {
    if (!unrepresentedPromptConfigured(config)) return { configured: false, checked: 0, filed: [], skipped: {}, failed: [], unknown: [] };
    const skipped: Partial<Record<UnrepresentedSkipReason, number>> = {};
    const skip = (reason: UnrepresentedSkipReason): void => { skipped[reason] = (skipped[reason] ?? 0) + 1; };
    const filed: string[] = [];
    const failed: { seat: string; error: string }[] = [];
    const unknown: { seat: string; reasons: readonly string[] }[] = [];
    const seats = await ports.listSeats();
    // A seat no longer listed has no spell: if it comes back it starts again.
    const listed = new Set(seats.map((s) => s.sessionName));
    for (const session of [...this.spells.keys()]) if (!listed.has(session)) this.spells.delete(session);
    for (const session of [...this.reconciled]) if (!listed.has(session)) this.reconciled.delete(session);
    const sources = ports.sources();
    let checked = 0;
    for (const seat of seats) {
      checked += 1;
      let endOwed = false;
      try {
        // An end a represented reading owes is written before anything else is judged about the seat; a failure is reported, and stays owed.
        try {
          this.recordOwedEnds(ports, seat.sessionName);
        } catch (err) {
          endOwed = true;
          failed.push({ seat: seat.sessionName, error: err instanceof Error ? err.message : String(err) });
        }
        if (!seat.running) { skip("not_running"); continue; }
        const cos = ports.chiefOfStaffOf(seat);
        if (cos.ok && cos.session === seat.sessionName) { skip("is_chief_of_staff"); continue; }
        const representation = await representationOf({ rigName: seat.rigName, logicalId: seat.logicalId, sessionName: seat.sessionName, nodeId: mintNodeId(seat.nodeId) }, sources);
        if (representation.state === "represented") {
          // The first represented reading in this process may end a spell prompted before a restart; a later one ends a spell this process prompted.
          // The reading takes effect in memory first; its end is owed until written, so a failed write cannot revive the spell.
          const ending = this.spells.get(seat.sessionName);
          const owed = this.owedEnds.get(seat.sessionName) ?? new Set<string>();
          if (!this.reconciled.has(seat.sessionName)) owed.add(seat.nodeId);
          if (ending && (ending.prompted || ending.filed)) owed.add(ending.nodeId);
          if (owed.size > 0) this.owedEnds.set(seat.sessionName, owed);
          this.spells.delete(seat.sessionName);
          this.reconciled.add(seat.sessionName);
          skip("represented");
          if (!endOwed) this.recordOwedEnds(ports, seat.sessionName);
          continue;
        }
        if (representation.state === "unknown") { unknown.push({ seat: seat.sessionName, reasons: representation.reasons }); skip("unknown"); continue; }
        let spell = this.spells.get(seat.sessionName);
        if (!spell || spell.nodeId !== seat.nodeId) {
          const carried = !this.reconciled.has(seat.sessionName) && ports.spellPromptedOnNode(seat.nodeId);
          spell = carried ? { nodeId: seat.nodeId, since: now.getTime(), prompted: true } : { nodeId: seat.nodeId, since: now.getTime() };
          this.spells.set(seat.sessionName, spell);
        }
        if (spell.prompted) { skip("already_filed"); continue; }
        const elapsed = now.getTime() - spell.since;
        if (!(elapsed >= config.minutes * 60_000)) { skip("below_threshold"); continue; }
        if (!cos.ok) { skip("no_chief_of_staff"); continue; }
        if (ports.promptOpen(seat.sessionName)) { skip("prompt_open"); continue; }
        if (this.owedEnds.has(seat.sessionName)) { skip("end_unrecorded"); continue; }
        const prompt = promptFor(seat, new Date(spell.since).toISOString(), Math.floor(elapsed / 60_000), cos.session, sources, now);
        if (ports.promptFiled(prompt.promptId)) { this.spells.set(seat.sessionName, { ...spell, filed: true }); skip("already_filed"); continue; }
        await ports.file(prompt);
        this.spells.set(seat.sessionName, { ...spell, filed: true });
        filed.push(prompt.promptId);
      } catch (err) {
        failed.push({ seat: seat.sessionName, error: err instanceof Error ? err.message : String(err) });
      }
    }
    return { configured: true, checked, filed, skipped, failed, unknown };
  }
}
