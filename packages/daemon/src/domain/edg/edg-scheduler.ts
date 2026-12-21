// The EDG scheduler (workspaces-q0ygw.1.2, workspaces-q0ygw.3.1): from a validated graph and a run, what happens next. Pure; the runner executes it.
//   - A pending step whose dependencies all ran in this run is DECIDED: its guard true makes it eligible; its guard false is a guard
//     miss, which halts the attempt at once (RFC invariant 4: fail-closed fallback; the seat gets the turn back).
//   - One eligible step, or several that are all parallel_safe: dispatch them.
//   - Several, not all parallel_safe: ambiguous. With conflict_policy "jev" the runner may ask its selector to choose one; otherwise halt.
//   - Nothing pending: complete, unless a step failed and no step's guard read its exit (guardExitReads): then halt as unconsumed_failure
//     naming every such step (workspaces-2d9g9; a sink that failed is the common case). Steps pending but none decided: halt (no_eligible_step; unreachable for an acyclic graph whose
//     skipped steps already halted, kept as the fail-closed default).
import { evaluateGuard, guardExitReads } from "./edg-guards.js";
import { recordOf, type GraphRun, type HaltReason } from "./edg-run.js";
import { outcomeSucceeded, type GraphSpec, type QueueReceiptObservation, type StepId, type StepReceipt } from "./edg-types.js";

export type Decision =
  | { readonly kind: "dispatch"; readonly steps: readonly StepId[] }
  | { readonly kind: "choose"; readonly eligible: readonly StepId[] }
  | { readonly kind: "halt"; readonly reason: HaltReason }
  | { readonly kind: "complete" };

/** The failed steps, in spec order, whose exit no step's guard reads. Called when nothing is pending, so every guard was decided. */
function unconsumedFailures(spec: GraphSpec, run: GraphRun): StepId[] {
  const read: Set<StepId> = new Set();
  for (const step of spec.steps) for (const id of guardExitReads(step.guard, step.dependsOn)) read.add(id);
  return spec.steps.filter((s) => {
    const r = recordOf(run, s.id);
    return r?.state === "ran" && r.receipt !== undefined && !outcomeSucceeded(r.receipt.outcome) && !read.has(s.id);
  }).map((s) => s.id);
}

export function decideNext(
  spec: GraphSpec,
  run: GraphRun,
  queueReceiptOf?: (qitemId: string) => QueueReceiptObservation | undefined,
): Decision {
  const receiptOf = (step: StepId): StepReceipt | undefined => {
    const r = recordOf(run, step);
    return r?.state === "ran" ? r.receipt : undefined;
  };
  const pending = spec.steps.filter((s) => recordOf(run, s.id)?.state === "pending");
  if (pending.length === 0) {
    const unconsumed = unconsumedFailures(spec, run);
    return unconsumed.length === 0 ? { kind: "complete" } : { kind: "halt", reason: { kind: "unconsumed_failure", steps: unconsumed } };
  }
  const eligible: StepId[] = [];
  for (const step of pending) {
    if (!step.dependsOn.every((dep) => recordOf(run, dep)?.state === "ran")) continue;
    const view = queueReceiptOf
      ? { receiptOf, dependencies: step.dependsOn, queueReceiptOf }
      : { receiptOf, dependencies: step.dependsOn };
    if (!evaluateGuard(step.guard, view)) return { kind: "halt", reason: { kind: "guard_miss", step: step.id } };
    eligible.push(step.id);
  }
  if (eligible.length === 0) return { kind: "halt", reason: { kind: "no_eligible_step" } };
  const parallel = eligible.every((id) => spec.steps.find((s) => s.id === id)?.parallelSafe === true);
  if (eligible.length === 1 || parallel) return { kind: "dispatch", steps: eligible };
  if (spec.conflictPolicy === "jev") return { kind: "choose", eligible };
  return { kind: "halt", reason: { kind: "ambiguous", eligible, detail: "more than one step is eligible and not all are parallel_safe; conflict_policy is fail_closed" } };
}
