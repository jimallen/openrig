// workspaces-adn: the self-report rung for seats whose runtime runs under OpenRig's pi-runner (pi and omp). The runner
// publishes the runtime's live state in its sidecar (runner-state.json): `busy` is rewritten on every turn edge, and every
// write stamps `aliveAt`, which a ready runner refreshes on a 60 s tick (PI_SIDECAR_TICK_MS) and piSidecarAlive believes
// for PI_SIDECAR_ALIVE_WINDOW_MS. That is self-dated live state, which the lifecycle hooks are not, so it can hold a seat's
// working/idle between hooks. A seat held as an hc terminal has no sampling rung at all (hc has no activity clock).
//
// A sidecar that exists but is no answer (the runner exited, is not ready, its launch is still pending, or its alive tick
// stopped: a runner that died without an `exited` record or hung, inside a terminal that stays live) is reported as
// activity `unknown` with a fresh seq. Returning null there would leave the rung's LAST answer standing, so a dead runner's
// "working" would outlive it. No sidecar, an unreadable one, or one from a runner too old to publish `busy` is null: the rung
// has not answered.
import type { ActivityEvidence } from "../domain/activity-taxonomy.js";
import nodePath from "node:path";
import { parsePiRunnerState, piLaunchPending, piSeatPaths, piSidecarAlive, type PiRunnerState } from "./pi-runner-protocol.js";

/** The runtimes whose seats publish a pi-runner sidecar. */
export const PI_RUNNER_RUNTIMES: ReadonlySet<string> = new Set(["pi", "omp"]);

export function readPiRunnerSelfReportEvidence(input: {
  /** The parsed sidecar (parsePiRunnerState), or null when there is none or it does not parse. */
  state: PiRunnerState | null;
  runtime: string;
  sessionName: string;
  seatNodeId: string;
  nowMs: number;
}): ActivityEvidence | null {
  const { state } = input;
  if (!state) return null;
  const base = {
    seatNodeId: input.seatNodeId,
    sessionName: input.sessionName,
    rung: "self-report" as const,
    sourceId: `${input.runtime}:runner-sidecar`,
  };
  // seq is the read clock: each read is a new observation of the runner. A seq taken from aliveAt could fall below an
  // earlier no-answer read's (a read just before the runner's first ready write), and the newer answer would be dropped.
  const noAnswer = (): ActivityEvidence => ({
    ...base, seq: input.nowMs, observedAt: new Date(input.nowMs).toISOString(), activity: "unknown",
  });
  if (state.exited || !state.ready || piLaunchPending(state) || !piSidecarAlive(state, input.nowMs)) return noAnswer();
  if (typeof state.busy !== "boolean") return null; // a runner older than OF-88 publishes no busy: the rung is silent
  const at = Date.parse(state.aliveAt ?? state.updatedAt);
  if (!Number.isFinite(at)) return noAnswer();
  return { ...base, seq: input.nowMs, observedAt: new Date(at).toISOString(), activity: state.busy ? "working" : "idle-at-prompt" };
}

/** The daemon's one self-report reader (SeatActivityService's selfReportReader): a pi or omp seat reads its runner's sidecar
 *  under `<openrigHome>/state/<runtime>`; any other seat goes to `claude` (the pid.json rung). The inventory decides
 *  whether the rung is consulted at all, so a runtime whose inventory has no self-report never reaches this. */
export function createSeatSelfReportReader(deps: {
  openrigHome: string;
  runtimeOf: (seatNodeId: string) => string | null;
  readFile: (path: string) => string;
  claude: (sessionName: string, seatNodeId: string) => ActivityEvidence | null;
  now?: () => number;
}): (sessionName: string, seatNodeId: string) => ActivityEvidence | null {
  const now = deps.now ?? Date.now;
  return (sessionName, seatNodeId) => {
    const runtime = deps.runtimeOf(seatNodeId);
    if (runtime === null || !PI_RUNNER_RUNTIMES.has(runtime)) return deps.claude(sessionName, seatNodeId);
    const { runnerStatePath } = piSeatPaths(nodePath.join(deps.openrigHome, "state", runtime), sessionName);
    let state: PiRunnerState | null;
    try { state = parsePiRunnerState(deps.readFile(runnerStatePath)); } catch { state = null; }
    return readPiRunnerSelfReportEvidence({ state, runtime, sessionName, seatNodeId, nowMs: now() });
  };
}
