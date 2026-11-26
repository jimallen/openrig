import type { ActivityValue, ArbitratedSeatState, NeedsInput } from "./activity-taxonomy.js";
import type { StructuralObservation } from "./seat-structural-activity-service.js";
import type { BackgroundJobs } from "./session-transport.js";

/**
 * OF-34 — THE one rule for "an idle verdict yields to background work". It is called by both node-inventory
 * enrichers (attachAgentActivity's agentActivity and attachTerminalActivityAndWork's activityState), and,
 * through operatorFacingActivity, by the parked diagnosis (workspaces-cit5), so no two operator-facing reads
 * can disagree about a seat that is waiting on its own job. Only an IDLE verdict lifts; a pane that is asking a
 * person something (structural `attention`) keeps its verdict; the job exists only while the cached
 * observation is current (getStructuralActivity ages it out), so the lift expires with the chip.
 * Returns the jobs that lift the verdict, or null when it must stay as it is.
 */
export function backgroundJobsLiftingIdle(
  verdictIsIdle: boolean,
  observation: StructuralObservation | null | undefined,
): BackgroundJobs | null {
  if (!verdictIsIdle || !observation?.backgroundJobs || observation.state === "attention") return null;
  return observation.backgroundJobs;
}

/** A seat's activity as the operator is shown it: the arbitrated state, with OF-34's background-job lift applied. */
export interface OperatorFacingActivity {
  activity: ActivityValue;
  needsInput: NeedsInput;
  /** The rung that decided the arbitrated state, or "background-job" when a job lifted its idle verdict. */
  decidedBy: string | null;
  /** The jobs that lifted an idle verdict, or null when the arbitrated verdict stands. */
  liftedBy: BackgroundJobs | null;
}

/**
 * workspaces-cit5 — the ONE shared activity read for operator-facing verdicts over the arbitrated oracle: the
 * inventory's activityState (what NOW shows) and the parked diagnosis (`rig parked` and the parked-owner consumer).
 * An arbitrated idle-at-prompt with nothing waiting on a person yields to a background job; every other state stands.
 * The oracle itself is not changed: the idle-gate watchdog, execution view and rig-tier ps read its raw state.
 */
export function operatorFacingActivity(
  arbitrated: Pick<ArbitratedSeatState, "activity" | "needsInput" | "decidedBy">,
  observation: StructuralObservation | null | undefined,
): OperatorFacingActivity {
  const jobs = backgroundJobsLiftingIdle(
    arbitrated.activity === "idle-at-prompt" && arbitrated.needsInput.count === 0,
    observation,
  );
  return jobs
    ? { activity: "working", needsInput: arbitrated.needsInput, decidedBy: "background-job", liftedBy: jobs }
    : { activity: arbitrated.activity, needsInput: arbitrated.needsInput, decidedBy: arbitrated.decidedBy, liftedBy: null };
}
