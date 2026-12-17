// In-memory fakes of the EDG ports (workspaces-q0ygw.1.2): the runner's tests run on these, never on a process or a disk.
import type { Instant } from "../../src/domain/time-values.js";
import { instantOf } from "../../src/domain/time-values.js";
import type {
  Clock, ConfinedCwd, GraphId, GraphStore, RunIdSource, SeatGuard, SeatGuardContext, SeatGuardVerdict, SelectorContext, SpillTarget, StepExecution, StepExecutor, StepId, StepObservation, StepOutcome, StepSelector,
  WorkingDirectory,
} from "../../src/domain/edg/ports.js";

/** What one program "does" when the fake executor runs it. */
export interface Scripted { readonly outcome?: StepOutcome; readonly stdout?: string; readonly stderr?: string }

export class FakeExecutor implements StepExecutor {
  readonly calls: StepExecution[] = [];
  private readonly script: ReadonlyMap<string, Scripted>;
  private readonly clock: SteppingClock;
  constructor(script: Record<string, Scripted>, clock: SteppingClock) {
    this.script = new Map(Object.entries(script));
    this.clock = clock;
  }
  /** Programs are keyed by argv joined with spaces. Unknown ones exit 0 with no output. */
  execute(step: StepExecution, spill: SpillTarget): Promise<StepObservation>;
  execute(step: StepExecution): Promise<StepObservation> {
    this.calls.push(step);
    const s = this.script.get(step.argv.join(" ")) ?? {};
    const startedAt = this.clock.now();
    const finishedAt = this.clock.now();
    const stdout = s.stdout ?? "";
    const stderr = s.stderr ?? "";
    return Promise.resolve({ outcome: s.outcome ?? { kind: "exited", code: 0 }, stdoutTail: stdout, stderrTail: stderr, stdoutComplete: true, stderrComplete: true,
      stdoutBytes: new TextEncoder().encode(stdout).length, stderrBytes: new TextEncoder().encode(stderr).length, startedAt, finishedAt });
  }
  /** The argv of each call, in order, as joined text. */
  ran(): string[] { return this.calls.map((c) => c.argv.join(" ")); }
}

/** A clock that moves `stepMs` forward each time it is read, from a fixed start. */
export class SteppingClock implements Clock {
  private ms: number;
  stepMs: number;
  constructor(startIso = "2026-12-14T12:00:00.000Z", stepMs = 1_000) { this.ms = Date.parse(startIso); this.stepMs = stepMs; }
  now(): Instant { const at = instantOf(new Date(this.ms)); this.ms += this.stepMs; return at; }
  jump(ms: number): void { this.ms += ms; }
}

export class MemoryStore implements GraphStore {
  readonly docs: Map<string, string> = new Map();
  readonly locks: Set<GraphId> = new Set();
  lock(graphId: GraphId): boolean { if (this.locks.has(graphId)) return false; this.locks.add(graphId); return true; }
  unlock(graphId: GraphId): void { this.locks.delete(graphId); }
  read(graphId: GraphId, document: "spec" | "run"): string | null { return this.docs.get(`${graphId}/${document}`) ?? null; }
  write(graphId: GraphId, document: "spec" | "run", text: string): void { this.docs.set(`${graphId}/${document}`, text); }
  spillTarget(graphId: GraphId, step: StepId, attempt: number): SpillTarget {
    return { stdoutPath: `/spill/${graphId}/${step}.${String(attempt)}.out`, stderrPath: `/spill/${graphId}/${step}.${String(attempt)}.err` };
  }
}

export class SequenceIds implements RunIdSource {
  private n = 0;
  mint(): GraphId { this.n += 1; return `g${String(this.n)}` as GraphId; }
}

/** Confines every relative path to "/work/<path>"; refuses the literal "escape". */
export class FakeWorkingDirectory implements WorkingDirectory {
  confine(relative: string | undefined): { readonly ok: true; readonly cwd: ConfinedCwd } | { readonly ok: false; readonly reason: string } {
    if (relative === "escape") return { ok: false, reason: "resolves outside the invocation directory" };
    return { ok: true, cwd: (relative ? `/work/${relative}` : "/work") as ConfinedCwd };
  }
}

/** A seat guard that refuses the argv its predicate names (none by default) and records every argv it was asked about. */
export class FakeSeatGuard implements SeatGuard {
  readonly asked: (readonly string[])[] = [];
  private readonly refuses: (argv: readonly string[]) => string | null;
  constructor(refuses: (argv: readonly string[]) => string | null = () => null) { this.refuses = refuses; }
  readonly contexts: SeatGuardContext[] = [];
  verdictOn(argv: readonly string[], context: SeatGuardContext): Promise<SeatGuardVerdict> {
    this.asked.push(argv);
    this.contexts.push(context);
    const reason = this.refuses(argv);
    return Promise.resolve(reason === null ? { kind: "allowed" } : { kind: "refused", reason });
  }
}

export class FakeSelector implements StepSelector {
  readonly asked: (readonly StepId[])[] = [];
  private readonly answer: (eligible: readonly StepId[]) => { readonly kind: "chose"; readonly step: StepId } | { readonly kind: "abstained"; readonly reason: string };
  constructor(answer: FakeSelector["answer"]) { this.answer = answer; }
  choose(eligible: readonly StepId[], context: SelectorContext): Promise<{ readonly kind: "chose"; readonly step: StepId } | { readonly kind: "abstained"; readonly reason: string }>;
  choose(eligible: readonly StepId[]): Promise<{ readonly kind: "chose"; readonly step: StepId } | { readonly kind: "abstained"; readonly reason: string }> {
    this.asked.push(eligible);
    return Promise.resolve(this.answer(eligible));
  }
}
