// The guard evaluator (workspaces-q0ygw.1.1): decides a guard over receipts already observed, never over a prediction. Fail-closed
// throughout: a step with no receipt yet, an exit code that is not an exit (a signal, a timeout, a failed spawn), a stdout that was cut
// or is not JSON, a path that is not there: each makes a positive test false. Pure; the regex scans at most the guard's own byte bound.
import type { EdgGuard, GuardScalar, StepId, StepReceipt } from "./edg-types.js";

/** What a guard may look at: the receipts of this attempt, and the step's own dependencies (for all_deps_exit_code). */
export interface GuardView {
  receiptOf(step: StepId): StepReceipt | undefined;
  readonly dependencies: readonly StepId[];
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

function scalarEquals(a: unknown, b: GuardScalar): boolean {
  return a === b;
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
    case "json_field_eq": { const v = jsonFieldOf(view.receiptOf(guard.step), guard.path); return v !== undefined && scalarEquals(v, guard.value); }
    case "json_field_in": { const v = jsonFieldOf(view.receiptOf(guard.step), guard.path); return v !== undefined && guard.values.some((x) => scalarEquals(v, x)); }
    case "and": return guard.guards.every((g) => evaluateGuard(g, view));
    case "or": return guard.guards.some((g) => evaluateGuard(g, view));
    case "not": return !evaluateGuard(guard.guard, view);
  }
}
