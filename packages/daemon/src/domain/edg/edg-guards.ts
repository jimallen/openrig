// The guard evaluator (workspaces-q0ygw.1.1, workspaces-q0ygw.3.1): decides a guard over receipts already observed, never over a
// prediction. Fail-closed throughout: a step with no receipt yet, an exit code that is not an exit (a signal, a timeout, a failed spawn,
// or a rig_action), a stdout that was cut or is not JSON, a path that is not there, a missing queue receipt or acceptance verdict, or an
// unresolved $successor_of pointer: each makes a positive test false. Pure; the regex scans at most the guard's own byte bound.
import type {
  EdgGuard, GuardScalar, QueueItemTarget, QueueReceiptObservation, ResolvedRigAction, RigActionSpec, StepId, StepReceipt,
} from "./edg-types.js";

/** What a guard may look at: step receipts of this attempt, the step's dependencies, and optional read-only queue observations. */
export interface GuardView {
  receiptOf(step: StepId): StepReceipt | undefined;
  readonly dependencies: readonly StepId[];
  /** Optional read-only queue receipt lookup for Phase 3 queue_exit_eq / acceptance_verdict_in guards. Absent = fail closed (false). */
  queueReceiptOf?(qitemId: string): QueueReceiptObservation | undefined;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: false });

/** At most the last `maxBytes` bytes of `text` (UTF-8), starting at a character boundary: a character the window would cut is left out
 *  whole, so the result never exceeds the bound and never holds a replacement character. */
export function lastBytes(text: string, maxBytes: number): string {
  const bytes = encoder.encode(text);
  if (bytes.length <= maxBytes) return text;
  let start = bytes.length - maxBytes;
  while (start < bytes.length && ((bytes[start] ?? 0) & 0xc0) === 0x80) start += 1;  // skip a cut character's continuation bytes
  return decoder.decode(bytes.subarray(start));
}

function exitCodeOf(receipt: StepReceipt | undefined): number | null {
  return receipt?.outcome.kind === "exited" ? receipt.outcome.code : null;
}

/** The value at `path` inside the step's stdout parsed as JSON; undefined when the stdout was cut, is not JSON, or has no such path. */
function jsonFieldOf(receipt: StepReceipt | undefined, path: readonly string[]): unknown {
  if (!receipt?.stdoutComplete) return undefined;
  let value: unknown;
  try { value = JSON.parse(receipt.stdoutTail) as unknown; } catch { return undefined; }
  for (const segment of path) {
    if (Array.isArray(value) && /^(0|[1-9][0-9]*)$/.test(segment)) value = (value as readonly unknown[])[Number(segment)];
    else if (typeof value === "object" && value !== null && !Array.isArray(value) && Object.hasOwn(value, segment)) value = Reflect.get(value, segment);
    else return undefined;
  }
  return value;
}

/** Collect every QueueItemTarget referenced anywhere in an EdgGuard (single-owner guard traversal). */
export function guardQueueTargets(guard: EdgGuard): readonly QueueItemTarget[] {
  const out: QueueItemTarget[] = [];
  const walk = (g: EdgGuard): void => {
    switch (g.op) {
      case "queue_exit_eq":
      case "acceptance_verdict_in":
        out.push(g.qitem);
        return;
      case "and":
      case "or":
        for (const child of g.guards) walk(child);
        return;
      case "not":
        walk(g.guard);
        return;
      default:
        return;
    }
  };
  walk(guard);
  return out;
}

/** Resolve a literal qitem id or a $successor_of:<step> pointer from observed receipts only; undefined when unresolved. */
export function resolveQueueItemTarget(
  target: QueueItemTarget,
  receiptOf: (step: StepId) => StepReceipt | undefined,
): string | undefined {
  if (target.kind === "literal") return target.qitemId;
  const receipt = receiptOf(target.step);
  if (receipt?.outcome.kind !== "action_completed") return undefined;
  const id = receipt.outcome.successorQitemId;
  return typeof id === "string" && id.length > 0 ? id : undefined;
}

export type RigActionResolution =
  | { readonly ok: true; readonly action: ResolvedRigAction }
  | { readonly ok: false; readonly missingStep: StepId };

/** Single-owner resolver converting an authored RigActionSpec into a concrete ResolvedRigAction over observed receipts. */
export function resolveRigAction(
  spec: RigActionSpec,
  receiptOf: (step: StepId) => StepReceipt | undefined,
): RigActionResolution {
  if (spec.verb === "seat.send") return { ok: true, action: spec };
  const qitemId = resolveQueueItemTarget(spec.qitem, receiptOf);
  if (qitemId === undefined) {
    if (spec.qitem.kind !== "successor_of") throw new Error("unreachable: literal QueueItemTarget always resolves");
    return { ok: false, missingStep: spec.qitem.step };
  }
  switch (spec.verb) {
    case "queue.handoff": {
      const action = { ...spec, qitemId };
      Reflect.deleteProperty(action, "qitem");
      return { ok: true, action };
    }
    case "queue.close": {
      const action = { ...spec, qitemId };
      Reflect.deleteProperty(action, "qitem");
      return { ok: true, action };
    }
    case "workflow.project": {
      const action = { ...spec, qitemId };
      Reflect.deleteProperty(action, "qitem");
      return { ok: true, action };
    }
  }
}

/** workspaces-2d9g9: the steps whose exit a guard READS, for deciding whether a failure was consumed. always and all_deps_exit_code read
 *  every dependency (always: the author ran the step regardless, so a failure there was accepted); exit_code and exit_code_not read the
 *  step they name; and/or/not read the union of their operands. The output and JSON ops read a step's output, not its exit, and the queue
 *  ops read a queue item: each reads no exit. A new op fails to compile here until it is classified. */
export function guardExitReads(guard: EdgGuard, dependencies: readonly StepId[]): ReadonlySet<StepId> {
  const out: Set<StepId> = new Set();
  const walk = (g: EdgGuard): void => {
    switch (g.op) {
      case "always":
      case "all_deps_exit_code":
        for (const dep of dependencies) out.add(dep);
        return;
      case "exit_code":
      case "exit_code_not":
        out.add(g.step);
        return;
      case "stdout_matches":
      case "stderr_matches":
      case "stdout_not_matches":
      case "json_field_eq":
      case "json_field_in":
      case "queue_exit_eq":
      case "acceptance_verdict_in":
        return;
      case "and":
      case "or":
        for (const child of g.guards) walk(child);
        return;
      case "not":
        walk(g.guard);
        return;
    }
  };
  walk(guard);
  return out;
}

export function evaluateGuard(guard: EdgGuard, view: GuardView): boolean {
  switch (guard.op) {
    case "always": return true;
    case "exit_code": return exitCodeOf(view.receiptOf(guard.step)) === guard.eq;
    case "exit_code_not": { const code = exitCodeOf(view.receiptOf(guard.step)); return code !== null && code !== guard.neq; }
    case "all_deps_exit_code": return view.dependencies.length > 0 && view.dependencies.every((dep) => exitCodeOf(view.receiptOf(dep)) === guard.eq);
    case "stdout_matches": { const r = view.receiptOf(guard.step); return r !== undefined && new RegExp(guard.regex).test(lastBytes(r.stdoutTail, guard.maxBytes)); }
    case "stderr_matches": { const r = view.receiptOf(guard.step); return r !== undefined && new RegExp(guard.regex).test(lastBytes(r.stderrTail, guard.maxBytes)); }
    case "stdout_not_matches": { const r = view.receiptOf(guard.step); return r !== undefined && !new RegExp(guard.regex).test(lastBytes(r.stdoutTail, guard.maxBytes)); }
    // Strict equality: "0" is not 0, and an absent field (undefined) never equals null.
    case "json_field_eq": { const v = jsonFieldOf(view.receiptOf(guard.step), guard.path); return v !== undefined && v === guard.value; }
    case "json_field_in": { const v = jsonFieldOf(view.receiptOf(guard.step), guard.path); return v !== undefined && guard.values.includes(v as GuardScalar); }
    case "queue_exit_eq": {
      const qitemId = resolveQueueItemTarget(guard.qitem, (step) => view.receiptOf(step));
      if (qitemId === undefined || !view.queueReceiptOf) return false;
      const qr = view.queueReceiptOf(qitemId);
      return qr?.state === guard.state;
    }
    case "acceptance_verdict_in": {
      const qitemId = resolveQueueItemTarget(guard.qitem, (step) => view.receiptOf(step));
      if (qitemId === undefined || !view.queueReceiptOf) return false;
      const qr = view.queueReceiptOf(qitemId);
      return qr !== undefined && typeof qr.acceptanceVerdict === "string" && qr.acceptanceVerdict.length > 0
        && guard.verdicts.includes(qr.acceptanceVerdict);
    }
    case "and": return guard.guards.every((g) => evaluateGuard(g, view));
    case "or": return guard.guards.some((g) => evaluateGuard(g, view));
    case "not": return !evaluateGuard(guard.guard, view);
  }
}
