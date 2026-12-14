// EdgRunner (workspaces-q0ygw.1.2, EDG U2): the context's inbound use cases, run, resume and inspect, over its outbound ports only.
// The order of one attempt: take the graph's lock (INV-SINGLE-WRITER); ask the scheduler; run what it dispatches (in parallel only when
// every step is parallel_safe), each in its confined cwd with its timeout cut to the wall budget left; record each receipt and, for a
// step dispatched after a receipt of this attempt, its certificate; save the run after every batch; stop on complete or halt; unlock.
// The stored spec is the seat's own wire form; resume validates it again and requires the hash the run recorded (INV-RESUME-SAME-GRAPH),
// so validateGraph stays the only constructor of a GraphSpec.
import type { Instant } from "../time-values.js";
import { certificateFor } from "./edg-certificate.js";
import { canonicalJson } from "./edg-hash.js";
import { completed, fromDocument, halted, newRun, recordOf, resumedFrom, runMatchesGraph, toDocument, withCertificate, withRan, withSkipped, type GraphRun } from "./edg-run.js";
import { receiptPacket, selectorContextOf } from "./edg-receipt-cap.js";
import { decideNext } from "./edg-scheduler.js";
import type { GraphId, GraphSpec, StepId, StepReceipt } from "./edg-types.js";
import { validateGraph, type EdgRefusal } from "./edg-validator.js";
import type { Clock, GraphStore, RunIdSource, StepExecutor, StepSelector, WorkingDirectory } from "./ports.js";

export interface EdgRunnerPorts {
  readonly executor: StepExecutor;
  readonly store: GraphStore;
  readonly workingDirectory: WorkingDirectory;
  readonly clock: Clock;
  readonly ids: RunIdSource;
  /** Only when the seat opted in (--allow-jev); without it an ambiguous choice halts. */
  readonly selector?: StepSelector;
}

export type RunnerRefusal =
  | { readonly kind: "refused"; readonly code: "invalid_graph"; readonly refusals: readonly EdgRefusal[] }
  | { readonly kind: "refused"; readonly code: "locked" | "exists" | "unknown_graph" | "unknown_step" | "spec_changed" | "unreadable_run"; readonly message: string };

export type RunnerResult =
  | RunnerRefusal
  | { readonly kind: "finished"; readonly graphId: GraphId; readonly run: GraphRun; readonly packet: string };

export class EdgRunner {
  private readonly ports: EdgRunnerPorts;
  constructor(ports: EdgRunnerPorts) { this.ports = ports; }

  /** Validate a seat's graph (its parsed wire form) and run it as a new graph. */
  async run(input: unknown): Promise<RunnerResult> {
    const checked = validateGraph(input);
    if (!checked.ok) return { kind: "refused", code: "invalid_graph", refusals: checked.refusals };
    const spec = checked.spec;
    const graphId = spec.graphId ?? this.ports.ids.mint();
    const { store } = this.ports;
    if (!store.lock(graphId)) return { kind: "refused", code: "locked", message: `graph ${graphId} is running elsewhere` };
    try {
      if (store.read(graphId, "run") !== null) return { kind: "refused", code: "exists", message: `graph ${graphId} already has a run; resume it, or give a new graph_id` };
      store.write(graphId, "spec", canonicalJson(input));
      return await this.attempt(graphId, spec, newRun(spec, graphId, this.ports.clock.now()));
    } finally { store.unlock(graphId); }
  }

  /** The next attempt of a stored graph, from `from`: it and its descendants run again. */
  async resume(graphId: GraphId, from: StepId): Promise<RunnerResult> {
    const { store } = this.ports;
    if (!store.lock(graphId)) return { kind: "refused", code: "locked", message: `graph ${graphId} is running elsewhere` };
    try {
      const loaded = this.load(graphId);
      if (loaded.kind === "refused") return loaded;
      const { spec, run } = loaded;
      if (!spec.steps.some((s) => s.id === from)) return { kind: "refused", code: "unknown_step", message: `"${from}" is not a step of graph ${graphId}` };
      return await this.attempt(graphId, spec, resumedFrom(spec, run, from, this.ports.clock.now()));
    } finally { store.unlock(graphId); }
  }

  /** The stored run and its packet, read-only (no lock: a reader never changes the run). */
  inspect(graphId: GraphId): RunnerResult {
    const loaded = this.load(graphId);
    if (loaded.kind === "refused") return loaded;
    return { kind: "finished", graphId, run: loaded.run, packet: receiptPacket(loaded.spec, loaded.run) };
  }

  private load(graphId: GraphId): RunnerRefusal | { readonly kind: "loaded"; readonly spec: GraphSpec; readonly run: GraphRun } {
    const { store } = this.ports;
    const runText = store.read(graphId, "run");
    const specText = store.read(graphId, "spec");
    if (runText === null || specText === null) return { kind: "refused", code: "unknown_graph", message: `no stored graph ${graphId}` };
    const run = fromDocument(runText);
    if (!run) return { kind: "refused", code: "unreadable_run", message: `the stored run of graph ${graphId} is not a run document this version reads` };
    let wire: unknown;
    try { wire = JSON.parse(specText) as unknown; } catch { return { kind: "refused", code: "spec_changed", message: `the stored spec of graph ${graphId} is not JSON` }; }
    const checked = validateGraph(wire);
    if (!checked.ok || checked.spec.graphHash !== run.graphHash || (checked.spec.graphId !== undefined && checked.spec.graphId !== graphId)) {
      return { kind: "refused", code: "spec_changed", message: `the stored spec of graph ${graphId} no longer matches its stored run; it is not resumed` };
    }
    const match = runMatchesGraph(run, graphId, checked.spec);
    if (!match.ok) return { kind: "refused", code: "unreadable_run", message: `${match.reason}; it is not resumed` };
    return { kind: "loaded", spec: checked.spec, run };
  }

  private async attempt(graphId: GraphId, spec: GraphSpec, start: GraphRun): Promise<RunnerResult> {
    const { store, clock } = this.ports;
    let run = start;
    let receiptsThisAttempt = 0;
    const save = (): void => { store.write(graphId, "run", toDocument(run)); };
    save();
    for (;;) {
      const decision = decideNext(spec, run);
      if (decision.kind === "complete") { run = completed(run); break; }
      if (decision.kind === "halt") {
        if (decision.reason.kind === "guard_miss") run = withSkipped(run, decision.reason.step);
        run = halted(run, decision.reason);
        break;
      }
      let batch: readonly StepId[];
      let selectorKind: "deterministic" | "jev" = "deterministic";
      if (decision.kind === "choose") {
        const chosen = this.ports.selector ? await this.ports.selector.choose(decision.eligible, selectorContextOf(spec, run)) : null;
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
      const prepared: { step: StepId; cwd: ReturnType<WorkingDirectory["confine"]> }[] = batch.map((id) => ({ step: id, cwd: this.ports.workingDirectory.confine(stepOf(spec, id).cwd) }));
      const refusedCwd = prepared.find((p) => !p.cwd.ok);
      if (refusedCwd && !refusedCwd.cwd.ok) { run = halted(run, { kind: "cwd_refused", step: refusedCwd.step, detail: refusedCwd.cwd.reason }); break; }

      const afterReceipt = receiptsThisAttempt > 0;
      const observed = await Promise.all(prepared.map(async (p) => {
        const step = stepOf(spec, p.step);
        const spill = store.spillTarget(graphId, step.id, run.attempt);
        if (!p.cwd.ok) throw new Error("unreachable: refused cwd handled above");
        const seen = await this.ports.executor.execute({
          argv: step.argv, cwd: p.cwd.cwd,
          env: step.envAllowlist ? { kind: "allowlist", names: step.envAllowlist } : { kind: "inherit" },
          timeoutMs: Math.min(step.timeoutMs, remaining), tailBytes: spec.limits.maxOutputBytes,
        }, spill);
        return { step, seen, spill };
      }));
      let timedOut: StepId | null = null;
      for (const { step, seen, spill } of observed) {
        run = withRan(run, step.id, seen, spill);
        receiptsThisAttempt += 1;
        const record = recordOf(run, step.id);
        if (afterReceipt && record?.receipt) {
          run = withCertificate(run, certificateFor({ graphId: run.graphId, graphHash: run.graphHash, step, attempt: run.attempt, receipt: record.receipt,
            predecessorReceipts: step.dependsOn.map((d) => recordOf(run, d)?.receipt).filter((r): r is StepReceipt => r !== undefined),
            selectorKind, createdAt: clock.now() }));
        }
        if (seen.outcome.kind === "timed_out" && timedOut === null) timedOut = step.id;
      }
      if (timedOut !== null) { run = halted(run, { kind: "timed_out", step: timedOut }); break; }
      save();
    }
    save();
    return { kind: "finished", graphId, run, packet: receiptPacket(spec, run) };
  }
}

function stepOf(spec: GraphSpec, id: StepId): GraphSpec["steps"][number] {
  const step = spec.steps.find((s) => s.id === id);
  if (!step) throw new Error(`EDG: the scheduler named "${id}", which is not a step of the graph`);
  return step;
}

function elapsedMs(from: Instant, to: Instant): number {
  return Date.parse(to) - Date.parse(from);
}
