// EdgRunner (workspaces-q0ygw.1.2, workspaces-q0ygw.3.1): the context's inbound use cases, run, resume and inspect, over its outbound
// ports only. The order of one attempt: take the graph's lock (INV-SINGLE-WRITER); ask the scheduler; run what it dispatches (in parallel
// only when every step is parallel_safe), confining cwd for exec steps and resolving $successor_of for rig_action steps; record each
// receipt and, for a step dispatched after a receipt of this attempt, its certificate; save the run after every batch; stop on complete
// or halt; unlock. An interruption (RunInterruption) is a halt too: nothing more is dispatched, and the steps it stopped keep no receipt.
import type { Instant } from "../time-values.js";
import { certificateFor } from "./edg-certificate.js";
import { resolveRigAction } from "./edg-guards.js";
import { canonicalJson } from "./edg-hash.js";
import { completed, fromDocument, halted, interrupted, newRun, recordOf, resumedFrom, runMatchesGraph, toDocument, withCertificate, withRan, withReportIdentity, withSkipped, type GraphRun } from "./edg-run.js";
import { receiptPacket, selectorContextOf } from "./edg-receipt-cap.js";
import { decideNext } from "./edg-scheduler.js";
import { EdgWallPolicy, type BypassedBoundary, type EdgStep, type GraphId, type GraphSpec, type QueueReceiptObservation, type ResolvedRigAction, type StepId, type StepReceipt } from "./edg-types.js";
import { validateGraph, type EdgRefusal } from "./edg-validator.js";
import type { Clock, ConfinedCwd, EdgReporter, GraphStore, RigActionExecutor, RunIdSource, RunInterruption, SeatGuard, SpillTarget, StepExecutor, StepObservation, StepSelector, WorkingDirectory } from "./ports.js";

export interface EdgRunnerPorts {
  readonly executor: StepExecutor;
  readonly store: GraphStore;
  readonly workingDirectory: WorkingDirectory;
  /** The seat's guard (workspaces-q0ygw.6): every exec step's argv is put to it before a run or resume runs anything. */
  readonly seatGuard: SeatGuard;
  readonly clock: Clock;
  readonly ids: RunIdSource;
  readonly reporter?: EdgReporter;
  readonly reportFailure?: (error: unknown) => void;
  /** Captured only for a new graph or a legacy run without an owner; null is an absent seat identity. */
  readonly reportOwner?: string | null;
  /** Only when the seat opted in (--allow-jev); without it an ambiguous choice halts. */
  readonly selector?: StepSelector;
  /** Outbound port for Phase 3 rig_action steps. Without it, dispatching a rig_action step halts fail-closed. */
  readonly actionExecutor?: RigActionExecutor;
  /** Optional read-only queue receipt lookup for Phase 3 queue_exit_eq / acceptance_verdict_in guards. */
  readonly queueReceiptOf?: (qitemId: string) => QueueReceiptObservation | undefined;
  /** Bypassed boundary recorded on certificates (defaults to "in_seat_turn"). */
  readonly bypassedBoundary?: BypassedBoundary;
  /** The host's wall ceiling (workspaces-egtav, INV-WALL-CEILING), read on every run and resume; without it, the 30-minute default. */
  readonly wallPolicy?: () => EdgWallPolicy;
  /** Without it nothing interrupts the run (the daemon's workflows stop their steps themselves). */
  readonly interruption?: RunInterruption;
}

/** One exec step the seat guard refused, with the guard's reason (workspaces-q0ygw.6). */
export interface GuardedStepRefusal {
  readonly step: StepId;
  readonly reason: string;
}

export type RunnerRefusal =
  | { readonly kind: "refused"; readonly code: "invalid_graph"; readonly refusals: readonly EdgRefusal[] }
  | { readonly kind: "refused"; readonly code: "guard_refused"; readonly refusals: readonly GuardedStepRefusal[] }
  | { readonly kind: "refused"; readonly code: "locked" | "exists" | "unknown_graph" | "unknown_step" | "spec_changed" | "unreadable_run"; readonly message: string };

export type RunnerResult =
  | RunnerRefusal
  | { readonly kind: "finished"; readonly graphId: GraphId; readonly run: GraphRun; readonly packet: string };

type PreparedStep =
  | { readonly kind: "exec"; readonly step: Extract<EdgStep, { kind: "exec" }>; readonly cwd: ConfinedCwd }
  | { readonly kind: "rig_action"; readonly step: Extract<EdgStep, { kind: "rig_action" }>; readonly resolvedAction: ResolvedRigAction };

export class EdgRunner {
  private readonly ports: EdgRunnerPorts;
  constructor(ports: EdgRunnerPorts) { this.ports = ports; }

  /** Validate a seat's graph (its parsed wire form) and run it as a new graph. */
  async run(input: unknown): Promise<RunnerResult> {
    const checked = validateGraph(input, this.wallPolicy());
    if (!checked.ok) return { kind: "refused", code: "invalid_graph", refusals: checked.refusals };
    const spec = checked.spec;
    const guarded = await this.guardRefusal(spec);
    if (guarded) return guarded;
    const graphId = spec.graphId ?? this.ports.ids.mint();
    const { store } = this.ports;
    if (!store.lock(graphId)) return { kind: "refused", code: "locked", message: `graph ${graphId} is running elsewhere` };
    try {
      if (store.read(graphId, "run") !== null) return { kind: "refused", code: "exists", message: `graph ${graphId} already has a run; resume it, or give a new graph_id` };
      store.write(graphId, "spec", canonicalJson(input));
      const start = newRun(spec, graphId, this.ports.clock.now());
      return await this.attempt(graphId, spec, this.withReportOwner(start));
    } finally { store.unlock(graphId); }
  }

  /** The next attempt of a stored graph, from `from`: it and its descendants run again. */
  async resume(graphId: GraphId, from: StepId): Promise<RunnerResult> {
    const { store } = this.ports;
    if (!store.lock(graphId)) return { kind: "refused", code: "locked", message: `graph ${graphId} is running elsewhere` };
    try {
      const loaded = this.load(graphId, this.wallPolicy());
      if (loaded.kind === "refused") return loaded;
      const { spec, run } = loaded;
      if (!spec.steps.some((s) => s.id === from)) return { kind: "refused", code: "unknown_step", message: `"${from}" is not a step of graph ${graphId}` };
      // The guard is asked again on every resume: a stored graph is held to the guard installed now, not the one it first ran under.
      const guarded = await this.guardRefusal(spec);
      if (guarded) return guarded;
      return await this.attempt(graphId, spec, resumedFrom(spec, this.withReportOwner(run), from, this.ports.clock.now()));
    } finally { store.unlock(graphId); }
  }

  /** The stored run and its packet, read-only (no lock: a reader never changes the run). */
  inspect(graphId: GraphId): RunnerResult {
    const loaded = this.load(graphId, null);
    if (loaded.kind === "refused") return loaded;
    return { kind: "finished", graphId, run: loaded.run, packet: receiptPacket(loaded.spec, loaded.run) };
  }

  /** Every exec step's argv put to the seat guard, at the working directory it would run in; one refusal refuses the whole graph
   *  before anything is locked, written or run. A cwd that cannot be confined is passed as null: that step is refused when it runs. */
  private async guardRefusal(spec: GraphSpec): Promise<RunnerRefusal | null> {
    const refusals: GuardedStepRefusal[] = [];
    for (const step of spec.steps) {
      if (step.kind !== "exec") continue;
      const confined = this.ports.workingDirectory.confine(step.cwd);
      const verdict = await this.ports.seatGuard.verdictOn(step.argv, { cwd: confined.ok ? confined.cwd : null });
      if (verdict.kind === "refused") refusals.push({ step: step.id, reason: verdict.reason });
    }
    return refusals.length > 0 ? { kind: "refused", code: "guard_refused", refusals } : null;
  }

  private interruptedBy(): string | null { return this.ports.interruption?.interruptedBy() ?? null; }

  private wallPolicy(): EdgWallPolicy { return this.ports.wallPolicy?.() ?? EdgWallPolicy.default; }

  /** The stored graph, matched to its run under the widest ceiling any host may set (a stored spec is what ran, not a new admission);
   *  then, when wall is given (a resume), held to the ceiling in force now: over it, the graph is refused as invalid with its limit. */
  private load(graphId: GraphId, wall: EdgWallPolicy | null): RunnerRefusal | { readonly kind: "loaded"; readonly spec: GraphSpec; readonly run: GraphRun } {
    const { store } = this.ports;
    const runText = store.read(graphId, "run");
    const specText = store.read(graphId, "spec");
    if (runText === null || specText === null) return { kind: "refused", code: "unknown_graph", message: `no stored graph ${graphId}` };
    const run = fromDocument(runText);
    if (!run) return { kind: "refused", code: "unreadable_run", message: `the stored run of graph ${graphId} is not a run document this version reads` };
    let wire: unknown;
    try { wire = JSON.parse(specText) as unknown; } catch { return { kind: "refused", code: "spec_changed", message: `the stored spec of graph ${graphId} is not JSON` }; }
    const checked = validateGraph(wire, EdgWallPolicy.absolute);
    if (!checked.ok || checked.spec.graphHash !== run.graphHash || (checked.spec.graphId !== undefined && checked.spec.graphId !== graphId)) {
      return { kind: "refused", code: "spec_changed", message: `the stored spec of graph ${graphId} no longer matches its stored run; it is not resumed` };
    }
    const match = runMatchesGraph(run, graphId, checked.spec);
    if (!match.ok) return { kind: "refused", code: "unreadable_run", message: `${match.reason}; it is not resumed` };
    if (wall !== null) {
      const held = validateGraph(wire, wall);
      if (!held.ok) return { kind: "refused", code: "invalid_graph", refusals: held.refusals };
    }
    return { kind: "loaded", spec: checked.spec, run };
  }

  private async attempt(graphId: GraphId, spec: GraphSpec, start: GraphRun): Promise<RunnerResult> {
    const { store, clock } = this.ports;
    const bypassedBoundary: BypassedBoundary = this.ports.bypassedBoundary ?? "in_seat_turn";
    let run = start;
    let receiptsThisAttempt = 0;
    const save = (): void => { store.write(graphId, "run", toDocument(run)); };
    save();
    for (;;) {
      const decision = decideNext(spec, run, this.ports.queueReceiptOf);
      if (decision.kind === "complete") { run = completed(run); break; }
      if (decision.kind === "halt") {
        if (decision.reason.kind === "guard_miss") run = withSkipped(run, decision.reason.step);
        run = halted(run, decision.reason);
        break;
      }
      let signal = this.interruptedBy();
      if (signal !== null) { run = interrupted(run, signal, []); break; }
      let batch: readonly StepId[];
      let selectorKind: "deterministic" | "jev" = "deterministic";
      if (decision.kind === "choose") {
        const chosen = this.ports.selector ? await this.ports.selector.choose(decision.eligible, selectorContextOf(spec, run)) : null;
        signal = this.interruptedBy();
        if (signal !== null) { run = interrupted(run, signal, []); break; }
        if (chosen?.kind !== "chose" || !decision.eligible.includes(chosen.step)) {
          run = halted(run, { kind: "ambiguous", eligible: decision.eligible,
            detail: chosen === null ? "no selector (conflict_policy jev needs --allow-jev)" : chosen.kind === "abstained" ? `the selector abstained: ${chosen.reason}` : "the selector named a step that is not eligible" });
          break;
        }
        batch = [chosen.step];
        selectorKind = "jev";
      } else batch = decision.steps;

      const remaining = spec.limits.maxWallMs - elapsedMs(run.attemptStartedAt, clock.now());
      if (remaining <= 0) { run = halted(run, { kind: "wall_budget" }); break; }

      const receiptOf = (stepId: StepId): StepReceipt | undefined => {
        const rec = recordOf(run, stepId);
        return rec?.state === "ran" ? rec.receipt : undefined;
      };

      const prepared: PreparedStep[] = [];
      let preHalt = false;
      for (const id of batch) {
        const step = stepOf(spec, id);
        if (step.kind === "exec") {
          const cwd = this.ports.workingDirectory.confine(step.cwd);
          if (!cwd.ok) {
            run = halted(run, { kind: "cwd_refused", step: step.id, detail: cwd.reason });
            preHalt = true;
            break;
          }
          prepared.push({ kind: "exec", step, cwd: cwd.cwd });
        } else {
          if (!this.ports.actionExecutor) {
            run = halted(run, { kind: "action_executor_unavailable", step: step.id });
            preHalt = true;
            break;
          }
          const resolved = resolveRigAction(step.action, receiptOf);
          if (!resolved.ok) {
            run = halted(run, { kind: "unresolved_successor", step: step.id, missingStep: resolved.missingStep });
            preHalt = true;
            break;
          }
          prepared.push({ kind: "rig_action", step, resolvedAction: resolved.action });
        }
      }
      if (preHalt) break;

      const afterReceipt = receiptsThisAttempt > 0;
      const observed = await Promise.all(prepared.map(async (p): Promise<{
        readonly step: EdgStep;
        readonly resolvedAction?: ResolvedRigAction;
        readonly seen: StepObservation;
        readonly spill?: SpillTarget;
      }> => {
        if (p.kind === "exec") {
          const spill = store.spillTarget(graphId, p.step.id, run.attempt);
          const seen = await this.ports.executor.execute({
            argv: p.step.argv, cwd: p.cwd,
            env: p.step.envAllowlist ? { kind: "allowlist", names: p.step.envAllowlist } : { kind: "inherit" },
            timeoutMs: Math.min(p.step.timeoutMs, remaining), tailBytes: spec.limits.maxOutputBytes,
          }, spill);
          return { step: p.step, seen, spill };
        }
        const actionExecutor = this.ports.actionExecutor;
        if (!actionExecutor) throw new Error("unreachable: missing actionExecutor handled above");
        const obs = await actionExecutor.executeAction(p.resolvedAction, {
          graphId, stepId: p.step.id, attempt: run.attempt, timeoutMs: Math.min(p.step.timeoutMs, remaining),
        });
        const seen: StepObservation = {
          outcome: obs.outcome, stdoutTail: "", stderrTail: "", stdoutComplete: true, stderrComplete: true,
          stdoutBytes: 0, stderrBytes: 0, startedAt: obs.startedAt, finishedAt: obs.finishedAt,
        };
        return { step: p.step, resolvedAction: p.resolvedAction, seen };
      }));

      let stoppedBy: string | null = null;
      const stopped: StepId[] = [];
      let timedOut: StepId | null = null;
      let actionFailed: { readonly step: StepId; readonly detail: string } | null = null;
      for (const { step, resolvedAction, seen, spill } of observed) {
        if (seen.interruptedBy !== undefined) { stoppedBy ??= seen.interruptedBy; stopped.push(step.id); continue; }
        run = withRan(run, step.id, seen, spill);
        receiptsThisAttempt += 1;
        const record = recordOf(run, step.id);
        if (afterReceipt && record?.receipt) {
          run = withCertificate(run, certificateFor({
            graphId: run.graphId, graphHash: run.graphHash, step,
            ...(resolvedAction !== undefined ? { resolvedAction } : {}),
            attempt: run.attempt, receipt: record.receipt,
            predecessorReceipts: step.dependsOn.map((d) => recordOf(run, d)?.receipt).filter((r): r is StepReceipt => r !== undefined),
            bypassedBoundary, selectorKind, createdAt: clock.now(),
          }));
        }
        if (seen.outcome.kind === "timed_out" && timedOut === null) timedOut = step.id;
        if (seen.outcome.kind === "action_failed" && actionFailed === null) {
          actionFailed = { step: step.id, detail: seen.outcome.reason };
        }
      }
      if (stoppedBy !== null) { run = interrupted(run, stoppedBy, stopped); break; }
      if (timedOut !== null) { run = halted(run, { kind: "timed_out", step: timedOut }); break; }
      if (actionFailed !== null) { run = halted(run, { kind: "action_failed", step: actionFailed.step, detail: actionFailed.detail }); break; }
      save();
    }
    save();
    if (this.ports.reporter) {
      try {
        const specJson = store.read(graphId, "spec");
        if (specJson === null) throw new Error("saved graph spec unavailable for reporting");
        await this.ports.reporter.report({ specJson, run, reportedAt: clock.now() });
      } catch (error) {
        try { this.ports.reportFailure?.(error); } catch { /* Reporting cannot change the local outcome. */ }
      }
    }
    return { kind: "finished", graphId, run, packet: receiptPacket(spec, run) };
  }

  private withReportOwner(run: GraphRun): GraphRun {
    if (!this.ports.reporter) return run;
    return withReportIdentity(run, this.ports.reportOwner ?? null);
  }
}

function stepOf(spec: GraphSpec, id: StepId): EdgStep {
  const step = spec.steps.find((s) => s.id === id);
  if (!step) throw new Error(`EDG: the scheduler named "${id}", which is not a step of the graph`);
  return step;
}

function elapsedMs(from: Instant, to: Instant): number {
  return Date.parse(to) - Date.parse(from);
}
