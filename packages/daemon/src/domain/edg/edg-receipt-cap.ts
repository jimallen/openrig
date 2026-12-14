// The receipt packet (workspaces-q0ygw.1.2, EDG U2): what a run hands back to the seat, never more than the graph's max_output_bytes
// (CoS ruling Q3; bytes, since no tokenizer exists). Sections in priority order, each added whole while it fits:
//   1. the status line and, when halted, the exact resume command;
//   2. one line per step: state, outcome, duration;
//   3. every step's argv (Jim, Q7: the harness never sees a step's command, so the packet shows each one);
//   4. the spill file paths of the steps that did not exit 0 (the full output is always there);
//   5. the tails of those steps' stderr and stdout, cut to the space left.
// The status line is cut to the budget rather than dropped (an ambiguity over 32 long ids can outgrow it); every other section is added
// only while it fits, so the packet never exceeds the budget.
import { lastBytes } from "./edg-guards.js";
import { recordOf, type GraphRun, type HaltReason, type RunStatus, type StepRecord, type StepState } from "./edg-run.js";
import type { GraphId, GraphSpec, StepId, StepOutcome } from "./edg-types.js";

const encoder = new TextEncoder();
const bytesOf = (text: string): number => encoder.encode(text).length;

/** At most the first `maxBytes` bytes of `text`, ending on a character boundary. */
export function firstBytes(text: string, maxBytes: number): string {
  if (bytesOf(text) <= maxBytes) return text;
  let out = "";
  let used = 0;
  for (const ch of text) {
    const n = bytesOf(ch);
    if (used + n > maxBytes) break;
    out += ch; used += n;
  }
  return out;
}

function outcomeText(outcome: StepOutcome): string {
  switch (outcome.kind) {
    case "exited": return `exit ${String(outcome.code)}`;
    case "signaled": return `signal ${outcome.signal}`;
    case "timed_out": return "timed out";
    case "spawn_failed": return `could not start (${outcome.reason})`;
  }
}

function haltText(reason: HaltReason): string {
  switch (reason.kind) {
    case "guard_miss": return `guard miss at ${reason.step}`;
    case "ambiguous": return `ambiguous: ${reason.eligible.join(", ")} (${reason.detail})`;
    case "timed_out": return `${reason.step} timed out`;
    case "cwd_refused": return `cwd refused for ${reason.step}: ${reason.detail}`;
    case "wall_budget": return "the wall-clock budget was spent";
    case "no_eligible_step": return "no step could run";
  }
}

function seconds(record: StepRecord): string {
  if (!record.startedAt || !record.finishedAt) return "";
  return ` ${(Math.max(0, Date.parse(record.finishedAt) - Date.parse(record.startedAt)) / 1000).toFixed(1)}s`;
}

function stateText(record: StepRecord | undefined, halt: HaltReason | undefined): string {
  if (!record) return "unknown";
  if (record.state === "ran" && record.receipt) return `${outcomeText(record.receipt.outcome)}${seconds(record)}`;
  if (record.state === "skipped") return halt?.kind === "guard_miss" && halt.step === record.stepId ? "skipped (guard miss)" : "skipped";
  return "not run";
}

/** The step a seat should resume from: the first step that ran and did not exit 0, else the step the attempt halted at, else the first
 *  step that did not run. Null when the run is complete. */
export function resumeStepOf(spec: GraphSpec, run: GraphRun): StepId | null {
  if (run.status !== "halted") return null;
  for (const s of spec.steps) {
    const r = recordOf(run, s.id);
    if (r?.state === "ran" && r.receipt && !(r.receipt.outcome.kind === "exited" && r.receipt.outcome.code === 0)) return s.id;
  }
  const h = run.halt;
  if (h && (h.kind === "guard_miss" || h.kind === "timed_out" || h.kind === "cwd_refused")) return h.step;
  return spec.steps.find((s) => recordOf(run, s.id)?.state !== "ran")?.id ?? null;
}

const ARGV_LINE_BYTES = 240;

const POSIX_SIGNAL_PATTERN = /^SIG[A-Z0-9]{1,16}$/;

/** Typed step outcome handed to a StepSelector: free-form reasons (such as spawn_failed.reason carrying argv[0]) are stripped by type. */
export type SelectorStepOutcome =
  | { readonly kind: "exited"; readonly code: number }
  | { readonly kind: "signaled"; readonly signal: string }
  | { readonly kind: "timed_out" }
  | { readonly kind: "spawn_failed" };

export interface SelectorStepSummary {
  readonly stepId: StepId;
  readonly state: StepState;
  readonly outcome?: SelectorStepOutcome;
  readonly durationMs?: number;
}

/** Typed selector context handed across the StepSelector egress boundary (no argv, spill paths, output tails, or free-form error strings). */
export interface SelectorContext {
  readonly graphId: GraphId;
  readonly attempt: number;
  readonly status: RunStatus;
  readonly steps: readonly SelectorStepSummary[];
}

function selectorOutcomeOf(outcome: StepOutcome): SelectorStepOutcome {
  switch (outcome.kind) {
    case "exited":
      return { kind: "exited", code: outcome.code };
    case "signaled":
      return { kind: "signaled", signal: POSIX_SIGNAL_PATTERN.test(outcome.signal) ? outcome.signal : "UNKNOWN" };
    case "timed_out":
      return { kind: "timed_out" };
    case "spawn_failed":
      return { kind: "spawn_failed" };
  }
}

/** Projects a run into a strictly typed SelectorContext containing only fixed outcome tokens and step states. */
export function selectorContextOf(spec: GraphSpec, run: GraphRun): SelectorContext {
  const steps: SelectorStepSummary[] = spec.steps.map((s) => {
    const rec = recordOf(run, s.id);
    if (!rec) {
      return { stepId: s.id, state: "pending" };
    }
    const durationMs =
      rec.startedAt && rec.finishedAt
        ? Math.max(0, Date.parse(rec.finishedAt) - Date.parse(rec.startedAt))
        : undefined;
    return {
      stepId: s.id,
      state: rec.state,
      ...(rec.state === "ran" && rec.receipt ? { outcome: selectorOutcomeOf(rec.receipt.outcome) } : {}),
      ...(durationMs !== undefined && Number.isFinite(durationMs) ? { durationMs } : {}),
    };
  });
  return {
    graphId: run.graphId,
    attempt: run.attempt,
    status: run.status,
    steps,
  };
}

export function receiptPacket(spec: GraphSpec, run: GraphRun): string {
  const budget = spec.limits.maxOutputBytes;
  const sections: string[] = [];
  let used = 0;
  const add = (text: string): boolean => {
    const n = bytesOf(text);
    if (used + n > budget) return false;
    sections.push(text); used += n;
    return true;
  };
  const resumeFrom = resumeStepOf(spec, run);
  const status = run.status === "halted" && run.halt ? `halted: ${haltText(run.halt)}` : run.status;
  add(firstBytes(`graph ${run.graphId} attempt ${String(run.attempt)}: ${status}\n`, budget));
  if (resumeFrom) add(`resume: rig graph resume ${run.graphId} --from ${resumeFrom}\n`);
  for (const s of spec.steps) add(`  ${s.id}: ${stateText(recordOf(run, s.id), run.halt)}\n`);
  for (const s of spec.steps) add(`  argv ${s.id}: ${firstBytes(JSON.stringify(s.argv), ARGV_LINE_BYTES)}\n`);
  const failed = spec.steps.map((s) => recordOf(run, s.id))
    .filter((r): r is StepRecord => r?.state === "ran" && r.receipt !== undefined && !(r.receipt.outcome.kind === "exited" && r.receipt.outcome.code === 0));
  for (const r of failed) if (r.spill) add(`  spill ${r.stepId}: ${r.spill.stdoutPath} ${r.spill.stderrPath}\n`);
  for (const r of failed) {
    if (!r.receipt) continue;
    for (const [name, tail] of [["stderr", r.receipt.stderrTail], ["stdout", r.receipt.stdoutTail]] as const) {
      if (tail.length === 0) continue;
      const head = `--- ${r.stepId} ${name} (last bytes) ---\n`;
      const room = budget - used - bytesOf(head) - 1;
      if (room <= 0) continue;
      add(`${head}${lastBytes(tail, room)}\n`);
    }
  }
  return sections.join("");
}
