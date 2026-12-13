// workspaces-43k2.43 (F303, F304): the bootstrap run's lifecycle, in one place. A run is opened (plan) or started (apply), then settled
// exactly once: its outcome and the event that publishes it are committed together, and a later attempt to settle it again (a route's
// catch after the run already completed, say) commits nothing. Subscribers are told only after the commit.
import { ulid } from "ulid";
import type { BootstrapRepository, BootstrapRunSettlement } from "./bootstrap-repository.js";
import type { BootstrapRun, BootstrapStatus } from "./bootstrap-types.js";
import type { PersistedEvent } from "./rig-event-types.js";
import type { RigId } from "./rig-id.js";

/** Tells event subscribers about an event already committed (the EventBus in production). */
export interface BootstrapRunNotices {
  notifySubscribers(event: PersistedEvent): void;
}

/** What a bootstrap reached, as far as its run's outcome needs it. */
export interface BootstrapOutcome {
  status: BootstrapStatus;
  stages: ReadonlyArray<{ status: string }>;
  rigId?: RigId | undefined;
  errors: readonly string[];
}

export type BootstrapMode = "plan" | "apply";

/** The settlement a run's outcome commits: its status, its rig, and the one event that publishes it. */
export function settlementOf(run: Pick<BootstrapRun, "id" | "sourceRef">, outcome: BootstrapOutcome, mode: BootstrapMode): BootstrapRunSettlement {
  const runId = run.id;
  const sourceRef = run.sourceRef;
  switch (outcome.status) {
    case "planned":
      return { status: "planned", rigId: null, applied: false, event: { type: "bootstrap.planned", runId, sourceRef, stages: outcome.stages.length } };
    case "completed":
      if (outcome.rigId) {
        return { status: "completed", rigId: outcome.rigId, applied: true, event: { type: "bootstrap.completed", runId, rigId: outcome.rigId, sourceRef } };
      }
      return failedSettlement(runId, sourceRef, "bootstrap completed without a rig");
    case "partial": {
      const completed = outcome.stages.filter((stage) => stage.status === "ok").length;
      const failed = outcome.stages.filter((stage) => stage.status === "failed" || stage.status === "blocked").length;
      return {
        status: "partial",
        rigId: outcome.rigId ?? null,
        applied: true,
        event: { type: "bootstrap.partial", runId, sourceRef, rigId: outcome.rigId, completed, failed },
      };
    }
    case "failed":
    case "running":
      return failedSettlement(runId, sourceRef, outcome.errors[0] ?? (mode === "plan" ? "plan failed" : "bootstrap failed"));
  }
}

function failedSettlement(runId: string, sourceRef: string, error: string): BootstrapRunSettlement {
  // A failed run, plan or apply, records when it ended (as the status writes it replaces did).
  return { status: "failed", rigId: null, applied: true, event: { type: "bootstrap.failed", runId, sourceRef, error } };
}

export class BootstrapRuns {
  private readonly repo: BootstrapRepository;
  private readonly notices: BootstrapRunNotices;

  constructor(repo: BootstrapRepository, notices: BootstrapRunNotices) {
    this.repo = repo;
    this.notices = notices;
  }

  /** An apply run: recorded as running with its `bootstrap.started` event, in one commit. */
  start(sourceKind: string, sourceRef: string): BootstrapRun {
    const id = ulid();
    const started = this.repo.bootstrapRecords.startRun(id, sourceKind, sourceRef, { type: "bootstrap.started", runId: id, sourceRef });
    this.notices.notifySubscribers(started);
    return this.recorded(id);
  }

  /** A plan run: recorded as planned, with no event until it settles. */
  open(sourceKind: string, sourceRef: string): BootstrapRun {
    return this.repo.createRun(sourceKind, sourceRef);
  }

  /** Settles the run at the outcome its bootstrap reached. False when the run was already settled: nothing was written. */
  settle(run: BootstrapRun, outcome: BootstrapOutcome, mode: BootstrapMode): boolean {
    return this.commit(run, settlementOf(run, outcome, mode));
  }

  /** Settles the run as failed. False when the run was already settled: its outcome stands and nothing was written. */
  fail(run: BootstrapRun, error: string): boolean {
    return this.commit(run, failedSettlement(run.id, run.sourceRef, error));
  }

  private commit(run: BootstrapRun, settlement: BootstrapRunSettlement): boolean {
    const event = this.repo.bootstrapRecords.settleRun(run.id, settlement);
    if (!event) return false;
    this.notices.notifySubscribers(event);
    return true;
  }

  private recorded(id: string): BootstrapRun {
    const run = this.repo.getRun(id);
    if (!run) throw new Error(`bootstrap run ${id} was not recorded`);
    return run;
  }
}
