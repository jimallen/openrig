// workspaces-bh7w0: what held the daemon main thread. An event_loop_gap line says that the thread was blocked and for how long, never by what; on stu, 2026-12-24,
// about 60% of the blocked time had no name. While the setting daemon.record_blocks is on, a witness outside the main thread notices a block and looks a few
// times at what the thread is doing, and one line per block looked at names it.
//
// Rules, owned here:
//   - WHEN: a block is looked at once it has lasted noticeMs. Shorter blocks are common, so one of them is looked at per spacingMs; a block of alwaysMs always is. Never more than perHour of
//     them in an hour, however many there are.
//   - WHAT: function names and places in the daemon own code, nothing else. All other code (a dependency, Node itself) is one fixed marker, without its name.
//   - WHOSE: what ran after the block is not blamed. When the thread could not be looked at during it, the line says that it ended first, or was not in JavaScript.
//   - a look ENDS: once the thread moves again it has lookEndsWithinMs for it. One that does not would leave the debugger on for good and the later blocks unseen, so the witness stops.
//   - a block that cannot be recorded, or a witness that fails, is told of once and by a fixed reason: the text of an error may quote anything.
import type { SlowOperationInstrumentation } from "./slow-op-recorder.js";
import { instantOf, type Clock } from "./time-values.js";

/** A function in the code of the daemon and where it is written, relative to that code. */
export interface CodePosition { readonly name: string; readonly file: string; readonly line: number }
/** Any run of calls in code that is not the code of the daemon. */
export const OUTSIDE = "(outside the daemon)";
export type Call = CodePosition | typeof OUTSIDE;

/** Why a block is not recorded. */
export type NotRecorded = "worker-not-started" | "worker-error" | "worker-ended" | "message-unreadable" | "look-failed" | "record-failed" | "record-refused";

/** What a whole block cost, from the thread last seen moving to it moving again. */
export interface BlockCost {
  readonly elapsedMs: number;
  /** The processor time the main thread had. Far below elapsedMs: it stood waiting, for a processor, a lock, a disk or a child. Null where Node cannot tell it. */
  readonly cpuMs: number | null;
  /** The processor time of all threads of the process. */
  readonly processCpuMs: number;
}

export interface CaughtBlock {
  /** How long the thread had been stuck when the witness noticed, and how long the witness then waited for its first look. */
  readonly stuckMs: number;
  readonly waitedMs: number;
  /** How long ago the thread was last seen moving, at the time of this report. */
  readonly beganMsAgo: number;
  /** The calls the thread was in at each look during the block, outermost first. */
  readonly looks: readonly (readonly Call[])[];
  /** Null when the witness no longer has it. */
  readonly cost: BlockCost | null;
}

export interface BlockRule { readonly noticeMs: number; readonly alwaysMs: number; readonly spacingMs: number; readonly perHour: number; readonly looks: number; readonly lookEveryMs: number; readonly lookEndsWithinMs: number }
export const BLOCK_RULE: BlockRule = { noticeMs: 1_000, alwaysMs: 3_000, spacingMs: 60_000, perHour: 60, looks: 5, lookEveryMs: 40, lookEndsWithinMs: 5_000 };

export interface BlockReport {
  /** Told of each block looked at, once the thread is free again. */
  caught(block: CaughtBlock): void;
  /** The witness has stopped for good. */
  failed(reason: NotRecorded): void;
}

/** Outbound port: watches the main thread from outside it. */
export interface LoopBlockWitness {
  watch(rule: BlockRule, report: BlockReport): void;
  /** The main thread is moving. */
  beat(): void;
  stop(): Promise<void>;
}

/** What the looks say held the thread. */
export type BlockHolder = "javascript" | "not-javascript" | "ended-first";

/** The first look comes well inside this time while JavaScript runs, so a longer wait means the thread could not be reached: a synchronous child, a long SQL call. */
export const UNREACHABLE_AFTER_MS = 1_000;

/** One look alone may be the first step after the block, before the thread has said that it moves; two are apart enough that it would have. */
export function holderOf(block: CaughtBlock): BlockHolder {
  if (block.waitedMs >= UNREACHABLE_AFTER_MS) return "not-javascript";
  return block.looks.length >= 2 ? "javascript" : "ended-first";
}

/** The most text the calls of one line may take: a record is at most 1 KiB, its other fields and the counters of the writer included. */
export const CALLS_MAX_CHARS = 540;
const PLAIN_NAME = /^[\w$.#<> -]{1,60}$/;
const PLAIN_FILE = /^[\w./-]{1,90}$/;

function callText(call: Call): string {
  if (call === OUTSIDE) return OUTSIDE;
  const shown = PLAIN_NAME.test(call.name) ? call.name : "(anonymous)";
  return PLAIN_FILE.test(call.file) ? shown + " " + call.file + ":" + String(call.line) : shown;
}

/** The calls that at least half of the looks agree on, outermost first, each with the looks it was in. The middle is left out when the line is long: the first calls
 *  name the job, the last ones what it was doing. */
export function commonCalls(looks: CaughtBlock["looks"]): string[] {
  const texts: string[] = [];
  let agreeing = looks;
  for (let depth = 0; ; depth += 1) {
    const byCall: Map<string, (readonly Call[])[]> = new Map();
    for (const calls of agreeing) {
      const at = calls[depth];
      if (at === undefined) continue;
      const text = callText(at);
      byCall.set(text, [...(byCall.get(text) ?? []), calls]);
    }
    const [most] = [...byCall].sort(([, a], [, b]) => b.length - a.length);
    if (most === undefined || most[1].length * 2 < looks.length) break;
    texts.push(most[0] + " " + String(most[1].length) + "/" + String(looks.length));
    agreeing = most[1];
  }
  const first = texts.slice(0, Math.ceil(texts.length / 2));
  const last = texts.slice(first.length);
  const shown = (): string[] => (first.length + last.length < texts.length ? [...first, "...", ...last] : [...first, ...last]);
  while (JSON.stringify(shown()).length > CALLS_MAX_CHARS) {
    if (first.length > last.length) first.pop();
    else last.shift();
  }
  return shown();
}

function wholeMs(ms: number | null | undefined): number | null {
  return ms === null || ms === undefined ? null : Math.round(ms);
}

export interface EventLoopBlockRecorderDeps {
  readonly witness: LoopBlockWitness;
  readonly sink: Pick<SlowOperationInstrumentation, "recordDiagnostic">;
  readonly clock: Clock;
  readonly log: (line: string) => void;
}

export class EventLoopBlockRecorder {
  private readonly deps: EventLoopBlockRecorderDeps;
  private told = false;

  constructor(deps: EventLoopBlockRecorderDeps) {
    this.deps = deps;
  }

  start(): void {
    this.deps.witness.watch(BLOCK_RULE, { caught: (block) => { this.caught(block); }, failed: (reason) => { this.failed(reason); } });
  }

  beat(): void {
    this.deps.witness.beat();
  }

  stop(): Promise<void> {
    return this.deps.witness.stop();
  }

  private caught(block: CaughtBlock): void {
    let taken: boolean | undefined;
    try {
      const heldBy = holderOf(block);
      taken = this.deps.sink.recordDiagnostic?.({
        schema: "openrig.event-loop-block/v1",
        phase: "event_loop_block",
        began: instantOf(new Date(Date.parse(this.deps.clock.now()) - block.beganMsAgo)),
        stuckMs: Math.round(block.stuckMs),
        waitedMs: Math.round(block.waitedMs),
        elapsedMs: wholeMs(block.cost?.elapsedMs),
        cpuMs: wholeMs(block.cost?.cpuMs),
        processCpuMs: wholeMs(block.cost?.processCpuMs),
        looks: block.looks.length,
        heldBy,
        calls: heldBy === "javascript" ? commonCalls(block.looks) : [],
      });
    } catch {
      this.failed("record-failed");
      return;
    }
    // The writer is closed or lost, has too much waiting, or found the record too long.
    if (taken !== true) this.failed("record-refused");
  }

  private failed(reason: NotRecorded): void {
    if (this.told) return;
    this.told = true;
    this.deps.log("[event-loop-block] what blocks the daemon is not being recorded (" + reason + "). This is said once; the daemon itself is not affected.");
  }
}
