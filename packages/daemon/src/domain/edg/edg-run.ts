// The GraphRun aggregate (workspaces-q0ygw.1.2, workspaces-q0ygw.3.1): one execution history of one validated graph. Its invariants:
//   INV-AT-MOST-ONCE       a step runs at most once per attempt (a step leaves "pending" once, and only resume returns it).
//   INV-ELIGIBILITY        decided by the scheduler over this run's own receipts (edg-scheduler.ts).
//   INV-FAIL-CLOSED        a guard miss, an ambiguous choice, a timeout, a refused cwd, an unavailable/failed action, a spent wall budget, or a failure no guard read (workspaces-2d9g9) halts the attempt.
//   INV-RESUME-SAME-GRAPH  resume runs only the graph whose hash the run recorded (checked by the runner against the stored spec).
//   INV-RECEIPT-OBSERVED   a receipt is made only from what the executor observed (receiptOf below).
//   INV-INTERRUPTED-NO-RECEIPT  a step stopped by the run's interruption stays pending, without a receipt, so every resume runs it again,
//                          whatever step it starts from (workspaces-wp0fx).
// The run's document form (toDocument/fromDocument) is the domain's: the GraphStore keeps it as opaque text.
import { parseInstant, type Instant } from "../time-values.js";
import type { SpillTarget, StepObservation } from "./ports.js";
import {
  BYPASSED_BOUNDARIES, GRAPH_ID_PATTERN, STEP_ID_PATTERN, outcomeSucceeded,
  type BypassedBoundary, type GraphId, type GraphSpec, type StepId, type StepReceipt,
} from "./edg-types.js";
import type { SubstitutionCertificate } from "./edg-certificate.js";

const BYPASSED_BOUNDARY_SET: ReadonlySet<string> = new Set(BYPASSED_BOUNDARIES);

export type RunStatus = "running" | "complete" | "halted";

/** Why an attempt did not complete: it stopped before every step ran, or every step ran and a failure was read by no guard. */
export type HaltReason =
  | { readonly kind: "guard_miss"; readonly step: StepId }
  | { readonly kind: "ambiguous"; readonly eligible: readonly StepId[]; readonly detail: string }
  | { readonly kind: "timed_out"; readonly step: StepId }
  | { readonly kind: "cwd_refused"; readonly step: StepId; readonly detail: string }
  | { readonly kind: "action_executor_unavailable"; readonly step: StepId }
  | { readonly kind: "unresolved_successor"; readonly step: StepId; readonly missingStep: StepId }
  | { readonly kind: "action_failed"; readonly step: StepId; readonly detail: string }
  | { readonly kind: "wall_budget" }
  | { readonly kind: "no_eligible_step" }
  /** workspaces-2d9g9: every step ran, and these failed steps (in spec order) were read by no guard (guardExitReads). Resumable. */
  | { readonly kind: "unconsumed_failure"; readonly steps: readonly StepId[] }
  /** workspaces-wp0fx: a signal stopped the run. steps: the ones it stopped (none when it came between steps). Resumable. */
  | { readonly kind: "interrupted"; readonly signal: string; readonly steps: readonly StepId[] };

const SIGNAL_NAME = /^SIG[A-Z0-9]{1,16}$/;

export type StepState = "pending" | "ran" | "skipped";

export interface StepRecord {
  readonly stepId: StepId;
  readonly state: StepState;
  /** Present when state is "ran". */
  readonly receipt?: StepReceipt;
  readonly startedAt?: Instant;
  readonly finishedAt?: Instant;
  readonly spill?: SpillTarget;
  readonly stdoutBytes?: number;
  readonly stderrBytes?: number;
}

/** The fields of a validated GraphRun. */
export interface GraphRunBody {
  readonly graphId: GraphId;
  readonly graphHash: string;
  /** The owner fixed when reporting is first enabled; null means there was no seat identity. */
  readonly reportOwner?: string | null;
  /** Creation time fixed with the reporting owner, preserved across attempts. */
  readonly reportCreatedAt?: Instant;
  /** 1 for the first run; each resume adds one. */
  readonly attempt: number;
  readonly status: RunStatus;
  readonly halt?: HaltReason;
  /** When this attempt started (the wall budget is per attempt). */
  readonly attemptStartedAt: Instant;
  /** In the spec's step order. */
  readonly steps: readonly StepRecord[];
  readonly certificates: readonly SubstitutionCertificate[];
}

/** A validated GraphRun aggregate. Branded: minted only by edg-run.ts (`newRun`, `fromDocument`, and its state transitions),
 *  so a plain object literal that skipped the aggregate invariants cannot type as a GraphRun. */
export type GraphRun = GraphRunBody & { readonly __edgValidatedRun: unique symbol };

function brandRun(body: GraphRunBody): GraphRun {
  return body as GraphRun; // the brand is minted here and nowhere else
}

export function newRun(spec: GraphSpec, graphId: GraphId, now: Instant): GraphRun {
  return brandRun({ graphId, graphHash: spec.graphHash, attempt: 1, status: "running", attemptStartedAt: now,
    steps: spec.steps.map((s) => ({ stepId: s.id, state: "pending" })), certificates: [] });
}

/** Bind reporting identity once; later attempts keep the original owner and creation time. */
export function withReportIdentity(run: GraphRun, owner: string | null): GraphRun {
  return brandRun({ ...run, reportOwner: run.reportOwner === undefined ? owner : run.reportOwner,
    reportCreatedAt: run.reportCreatedAt ?? run.attemptStartedAt });
}

export function recordOf(run: GraphRun, step: StepId): StepRecord | undefined {
  return run.steps.find((r) => r.stepId === step);
}

/** The receipt a step's observation makes, for this attempt (INV-RECEIPT-OBSERVED: nothing but the observation goes in). */
export function receiptOf(step: StepId, attempt: number, seen: StepObservation): StepReceipt {
  return { stepId: step, attempt, outcome: seen.outcome, stdoutTail: seen.stdoutTail, stderrTail: seen.stderrTail,
    stdoutComplete: seen.stdoutComplete, stderrComplete: seen.stderrComplete };
}

/** The run with `step` ran: refuses a step that already left "pending" in this attempt (INV-AT-MOST-ONCE). */
export function withRan(run: GraphRun, step: StepId, seen: StepObservation, spill?: SpillTarget): GraphRun {
  const record = recordOf(run, step);
  if (record?.state !== "pending") throw new Error(`EDG: step "${step}" is not pending in attempt ${String(run.attempt)}; a step runs at most once per attempt`);
  return replace(run, step, { stepId: step, state: "ran", receipt: receiptOf(step, run.attempt, seen), startedAt: seen.startedAt,
    finishedAt: seen.finishedAt, ...(spill !== undefined ? { spill } : {}), stdoutBytes: seen.stdoutBytes, stderrBytes: seen.stderrBytes });
}

export function withSkipped(run: GraphRun, step: StepId): GraphRun {
  const record = recordOf(run, step);
  if (record?.state !== "pending") throw new Error(`EDG: step "${step}" is not pending in attempt ${String(run.attempt)}; only a pending step can be skipped`);
  return replace(run, step, { stepId: step, state: "skipped" });
}

export function halted(run: GraphRun, reason: HaltReason): GraphRun {
  return brandRun({ ...run, status: "halted", halt: reason });
}

/** The run stopped by `signal`, which stopped `steps` while they ran: they are still pending (INV-INTERRUPTED-NO-RECEIPT). */
export function interrupted(run: GraphRun, signal: string, steps: readonly StepId[]): GraphRun {
  if (!interruptionHolds(signal, steps, run.steps)) throw new Error("EDG: an interruption names its signal and only steps that are still pending");
  return halted(run, { kind: "interrupted", signal, steps });
}

function interruptionHolds(signal: string, stopped: readonly StepId[], records: readonly StepRecord[]): boolean {
  return SIGNAL_NAME.test(signal) && new Set(stopped).size === stopped.length
    && stopped.every((id) => records.some((r) => r.stepId === id && r.state === "pending"));
}

export function completed(run: GraphRun): GraphRun {
  if (run.steps.length === 0 || run.steps.some((s) => s.state !== "ran")) {
    throw new Error("EDG: a run is complete only when every step has ran");
  }
  const rest = { ...run, status: "complete" as const };
  Reflect.deleteProperty(rest, "halt");
  return brandRun(rest);
}

export function withCertificate(run: GraphRun, certificate: SubstitutionCertificate): GraphRun {
  return brandRun({ ...run, certificates: [...run.certificates, certificate] });
}

/** Every step that depends on `step`, directly or not. */
export function descendantsOf(spec: GraphSpec, step: StepId): Set<StepId> {
  const out: Set<StepId> = new Set();
  let grew = true;
  while (grew) {
    grew = false;
    for (const s of spec.steps) {
      if (out.has(s.id)) continue;
      if (s.dependsOn.some((d) => d === step || out.has(d))) { out.add(s.id); grew = true; }
    }
  }
  return out;
}

/**
 * The next attempt, from `from` (resume): `from` and every descendant run again; every other step keeps its receipt if it ran, and
 * returns to pending otherwise. The attempt number grows by one; the wall budget restarts.
 */
export function resumedFrom(spec: GraphSpec, run: GraphRun, from: StepId, now: Instant): GraphRun {
  const rerun = descendantsOf(spec, from);
  rerun.add(from);
  const steps = run.steps.map((r): StepRecord => (r.state === "ran" && !rerun.has(r.stepId)) ? r : { stepId: r.stepId, state: "pending" });
  const rest = { ...run, attempt: run.attempt + 1, status: "running" as const, attemptStartedAt: now, steps };
  Reflect.deleteProperty(rest, "halt");
  return brandRun(rest);
}

function replace(run: GraphRun, step: StepId, record: StepRecord): GraphRun {
  return brandRun({ ...run, steps: run.steps.map((r) => (r.stepId === step ? record : r)) });
}

/** Verify a parsed run belongs to `expectedGraphId`, matches `spec`'s exact step set and order, and satisfies `dependsOn` closure. */
export function runMatchesGraph(
  run: GraphRun,
  expectedGraphId: GraphId,
  spec: GraphSpec,
): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  if (run.graphId !== expectedGraphId) {
    return { ok: false, reason: `the stored run of graph ${expectedGraphId} claims graphId "${run.graphId}" instead of "${expectedGraphId}"` };
  }
  if (run.steps.length !== spec.steps.length || run.steps.some((r, i) => r.stepId !== spec.steps[i]?.id)) {
    return { ok: false, reason: `the stored run of graph ${expectedGraphId} has a step set that does not match its stored spec` };
  }
  const stateById: Map<StepId, StepState> = new Map(run.steps.map((r) => [r.stepId, r.state]));
  for (const step of spec.steps) {
    const state = stateById.get(step.id);
    if (state === "ran" || state === "skipped") {
      const missingDep = step.dependsOn.find((dep) => stateById.get(dep) !== "ran");
      if (missingDep !== undefined) {
        return {
          ok: false,
          reason: `the stored run of graph ${expectedGraphId} marks step "${step.id}" as "${state}" while its dependency "${missingDep}" has not ran`,
        };
      }
    }
  }
  return { ok: true };
}

export function toDocument(run: GraphRun): string {
  return `${JSON.stringify({ edgRun: 1, ...run }, null, 2)}\n`;
}

/** The run a document holds, or null when it is not a well-formed run document this version wrote (never a partial run). */
export function fromDocument(text: string): GraphRun | null {
  let raw: unknown;
  try { raw = JSON.parse(text) as unknown; } catch { return null; }
  try { return parseRun(raw); } catch { return null; }
}

class Malformed extends Error {}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function record(value: unknown): Record<string, unknown> { if (!isRecord(value)) throw new Malformed(); return value; }
function str(value: unknown): string { if (typeof value !== "string") throw new Malformed(); return value; }
function int(value: unknown, min = 0): number { if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min) throw new Malformed(); return value; }
function bool(value: unknown): boolean { if (typeof value !== "boolean") throw new Malformed(); return value; }
function list(value: unknown): readonly unknown[] { if (!Array.isArray(value)) throw new Malformed(); return value; }
function instant(value: unknown): Instant { return parseInstant(str(value), "edg run document"); }
function graphId(value: unknown): GraphId {
  const s = str(value);
  if (GRAPH_ID_PATTERN.exec(s)?.[0] !== s) throw new Malformed();
  return s as GraphId;
}
function stepId(value: unknown): StepId {
  const s = str(value);
  if (STEP_ID_PATTERN.exec(s)?.[0] !== s) throw new Malformed();
  return s as StepId;
}

function parseOutcome(value: unknown): StepReceipt["outcome"] {
  const o = record(value);
  switch (o["kind"]) {
    case "exited": return { kind: "exited", code: int(o["code"], -2_147_483_648) };
    case "signaled": return { kind: "signaled", signal: str(o["signal"]) };
    case "timed_out": return { kind: "timed_out" };
    case "spawn_failed": return { kind: "spawn_failed", reason: str(o["reason"]) };
    case "action_completed": {
      const succ = o["successorQitemId"];
      if (succ !== undefined) {
        const s = str(succ);
        if (s.length === 0) throw new Malformed();
        return { kind: "action_completed", successorQitemId: s };
      }
      return { kind: "action_completed" };
    }
    case "action_failed": return { kind: "action_failed", reason: str(o["reason"]) };
    default: throw new Malformed();
  }
}

function parseReceipt(value: unknown): StepReceipt {
  const r = record(value);
  return { stepId: stepId(r["stepId"]), attempt: int(r["attempt"], 1), outcome: parseOutcome(r["outcome"]), stdoutTail: str(r["stdoutTail"]),
    stderrTail: str(r["stderrTail"]), stdoutComplete: bool(r["stdoutComplete"]), stderrComplete: bool(r["stderrComplete"]) };
}

function parseStep(value: unknown): StepRecord {
  const r = record(value);
  const id = stepId(r["stepId"]);
  const state = r["state"];
  if (state === "pending" || state === "skipped") return { stepId: id, state };
  if (state !== "ran") throw new Malformed();
  const receipt = parseReceipt(r["receipt"]);
  if (receipt.stepId !== id) throw new Malformed();
  const isActionOutcome = receipt.outcome.kind === "action_completed" || receipt.outcome.kind === "action_failed";
  let spill: SpillTarget | undefined;
  if (r["spill"] !== undefined) {
    const rawSpill = record(r["spill"]);
    spill = { stdoutPath: str(rawSpill["stdoutPath"]), stderrPath: str(rawSpill["stderrPath"]) };
  } else if (!isActionOutcome) {
    throw new Malformed();
  }
  return {
    stepId: id, state, receipt, startedAt: instant(r["startedAt"]), finishedAt: instant(r["finishedAt"]),
    ...(spill !== undefined ? { spill } : {}), stdoutBytes: int(r["stdoutBytes"]), stderrBytes: int(r["stderrBytes"]),
  };
}

function parseHalt(value: unknown): HaltReason {
  const h = record(value);
  switch (h["kind"]) {
    case "guard_miss": return { kind: "guard_miss", step: stepId(h["step"]) };
    case "ambiguous": return { kind: "ambiguous", eligible: list(h["eligible"]).map(stepId), detail: str(h["detail"]) };
    case "timed_out": return { kind: "timed_out", step: stepId(h["step"]) };
    case "cwd_refused": return { kind: "cwd_refused", step: stepId(h["step"]), detail: str(h["detail"]) };
    case "action_executor_unavailable": return { kind: "action_executor_unavailable", step: stepId(h["step"]) };
    case "unresolved_successor": return { kind: "unresolved_successor", step: stepId(h["step"]), missingStep: stepId(h["missingStep"]) };
    case "action_failed": return { kind: "action_failed", step: stepId(h["step"]), detail: str(h["detail"]) };
    case "wall_budget": return { kind: "wall_budget" };
    case "no_eligible_step": return { kind: "no_eligible_step" };
    case "unconsumed_failure": return { kind: "unconsumed_failure", steps: list(h["steps"]).map(stepId) };
    case "interrupted": return { kind: "interrupted", signal: str(h["signal"]), steps: list(h["steps"]).map(stepId) };
    default: throw new Malformed();
  }
}

function parseCertificate(value: unknown): SubstitutionCertificate {
  const c = record(value);
  const tokens = c["selectorTokens"];
  const kind = c["selectorKind"];
  const boundary = c["bypassedBoundary"];
  if (kind !== "deterministic" && kind !== "jev") throw new Malformed();
  if (typeof boundary !== "string" || !BYPASSED_BOUNDARY_SET.has(boundary)) throw new Malformed();
  return { certId: str(c["certId"]), graphId: graphId(c["graphId"]), graphHash: str(c["graphHash"]), stepId: stepId(c["stepId"]), attempt: int(c["attempt"], 1),
    predReceiptHashes: list(c["predReceiptHashes"]).map(str), exactArgsHash: str(c["exactArgsHash"]), receiptHash: str(c["receiptHash"]),
    bypassedBoundary: boundary as BypassedBoundary, selectorKind: kind, selectorTokens: tokens === "unmeasured" ? "unmeasured" : int(tokens), createdAt: instant(c["createdAt"]) };
}

function parseRun(raw: unknown): GraphRun {
  const doc = record(raw);
  if (doc["edgRun"] !== 1) throw new Malformed();
  const status = doc["status"];
  if (status !== "running" && status !== "complete" && status !== "halted") throw new Malformed();
  const id = graphId(doc["graphId"]);
  const hash = str(doc["graphHash"]);
  const attempt = int(doc["attempt"], 1);
  const steps = list(doc["steps"]).map(parseStep);
  if (steps.length === 0) throw new Malformed();
  const seenSteps: Set<StepId> = new Set();
  for (const s of steps) {
    if (seenSteps.has(s.stepId)) throw new Malformed();
    seenSteps.add(s.stepId);
    if (s.state === "ran" && (!s.receipt || s.receipt.attempt > attempt)) throw new Malformed();
  }
  if (status === "complete" && steps.some((s) => s.state !== "ran")) throw new Malformed();
  if (status === "running" && steps.some((s) => s.state === "skipped")) throw new Malformed();
  const certificates = list(doc["certificates"]).map(parseCertificate);
  for (const cert of certificates) {
    if (cert.graphId !== id || cert.graphHash !== hash || !seenSteps.has(cert.stepId) || cert.attempt > attempt) throw new Malformed();
  }
  const halt = doc["halt"] !== undefined ? parseHalt(doc["halt"]) : undefined;
  if (status === "halted" && halt === undefined) throw new Malformed();
  if (status !== "halted" && halt !== undefined) throw new Malformed();
  if (halt !== undefined) {
    if ("step" in halt && !seenSteps.has(halt.step)) throw new Malformed();
    if (halt.kind === "unresolved_successor" && !seenSteps.has(halt.missingStep)) throw new Malformed();
    if (halt.kind === "ambiguous" && (halt.eligible.length === 0 || halt.eligible.some((s) => !seenSteps.has(s)))) throw new Malformed();
    if (halt.kind === "interrupted" && !interruptionHolds(halt.signal, halt.steps, steps)) throw new Malformed();
    if (halt.kind === "unconsumed_failure") {
      const failed = (id: StepId): boolean => {
        const s = steps.find((r) => r.stepId === id);
        return s?.state === "ran" && s.receipt !== undefined && !outcomeSucceeded(s.receipt.outcome);
      };
      if (halt.steps.length === 0 || new Set(halt.steps).size !== halt.steps.length || !halt.steps.every(failed)) throw new Malformed();
    }
  }
  return brandRun({ graphId: id, graphHash: hash, attempt, status,
    ...(doc["reportOwner"] !== undefined ? { reportOwner: doc["reportOwner"] === null ? null : str(doc["reportOwner"]) } : {}),
    ...(doc["reportCreatedAt"] !== undefined ? { reportCreatedAt: instant(doc["reportCreatedAt"]) } : {}),
    ...(halt !== undefined ? { halt } : {}),
    attemptStartedAt: instant(doc["attemptStartedAt"]), steps, certificates });
}
