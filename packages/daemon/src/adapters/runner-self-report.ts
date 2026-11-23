// workspaces-adn: the self-report rung for seats whose runtime runs under OpenRig's pi-runner (pi and omp). The runner
// publishes the runtime's live state in its sidecar (runner-state.json): `busy` is rewritten on every turn edge, and every
// write stamps `aliveAt`, which a ready runner refreshes on a 60 s tick (PI_SIDECAR_TICK_MS) and piSidecarAlive believes
// for PI_SIDECAR_ALIVE_WINDOW_MS. That is self-dated live state, which the lifecycle hooks are not, so it can hold a seat's
// working/idle between hooks. A seat held as an hc terminal has no sampling rung at all (hc has no activity clock).
// workspaces-9h7: a pda seat's runner publishes the same two fields in its own sidecar and gets the same rung (readPdaRunnerSelfReportEvidence).
//
// A sidecar that exists but is no answer (the runner exited, is not ready, its launch is still pending, or its alive tick
// stopped: a runner that died without an `exited` record or hung, inside a terminal that stays live) is reported as
// activity `unknown` with a fresh seq, so the rung's last answer is replaced at once. No sidecar, an unreadable one, or one
// from a runner too old to publish `busy` or `aliveAt` (before OF-88 / OF-119) is null: the rung has not answered. A null
// cannot retract the last answer, so every answer carries its own bound (staleAfterMs = the alive window from the runner's
// write): a sidecar that vanishes or stops parsing after a busy read lets "working" expire 180 s after the runner wrote it.
// A sidecar with no `aliveAt` is no evidence that the runner lives (piSidecarAlive believes it, for the OF-88 question
// frame; this rung does not), so the seat's hooks decide. The seq is the read clock, kept strictly increasing per seat by
// createSeatSelfReportReader: a wall clock stepped back must not get the reader's newer answer dropped as stale.
import type { ActivityEvidence } from "../domain/activity-taxonomy.js";
import nodePath from "node:path";
import {
  parsePiRunnerState, PI_SIDECAR_ALIVE_WINDOW_MS, piLaunchPending, piSeatPaths, piSidecarAlive, type PiRunnerState,
} from "./pi-runner-protocol.js";
import {
  parsePdaRunnerState, PDA_RUNTIME, PDA_SIDECAR_ALIVE_WINDOW_MS, pdaSeatPaths, pdaSidecarAlive, type PdaRunnerState,
} from "./pda-runner-protocol.js";
import type { NodeId } from "../domain/node-id.js";

/** The runtimes whose seats publish a pi-runner sidecar. */
export const PI_RUNNER_RUNTIMES: ReadonlySet<string> = new Set(["pi", "omp"]);

export function readPiRunnerSelfReportEvidence(input: {
  /** The parsed sidecar (parsePiRunnerState), or null when there is none or it does not parse. */
  state: PiRunnerState | null;
  runtime: string;
  sessionName: string;
  seatNodeId: NodeId;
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
  if (state.exited || !state.ready || piLaunchPending(state)) return noAnswer();
  // A runner older than OF-88 publishes no busy, one older than OF-119 no alive tick: either way the rung is silent.
  if (typeof state.busy !== "boolean" || state.aliveAt === undefined) return null;
  if (!piSidecarAlive(state, input.nowMs)) return noAnswer();
  const at = Date.parse(state.aliveAt);
  return {
    ...base, seq: input.nowMs, observedAt: new Date(at).toISOString(), activity: state.busy ? "working" : "idle-at-prompt",
    staleAfterMs: PI_SIDECAR_ALIVE_WINDOW_MS,
  };
}

/** workspaces-9h7: the same rung for a pda seat, from its runner's sidecar. pda's own rules, not pi's: `parsePdaRunnerState`
 *  admits only a sidecar with `busy` and `aliveAt` (an older runner's parses to null: no evidence), `pdaSidecarAlive` is
 *  the one alive rule every pda reader applies, and a runner that has lost its link to pda (`connected: false`) cannot know
 *  whether pda is running a task, so it is no answer either (the send path says the same: unknown, pda_disconnected). The
 *  runner's held request and open paste are needs-input signals the hooks carry; this rung makes no needs-input claim. */
export function readPdaRunnerSelfReportEvidence(input: {
  /** The parsed sidecar (parsePdaRunnerState), or null when there is none or it does not parse. */
  state: PdaRunnerState | null;
  sessionName: string;
  seatNodeId: NodeId;
  nowMs: number;
}): ActivityEvidence | null {
  const { state } = input;
  if (!state) return null;
  const base = {
    seatNodeId: input.seatNodeId,
    sessionName: input.sessionName,
    rung: "self-report" as const,
    sourceId: `${PDA_RUNTIME}:runner-sidecar`,
  };
  if (state.exited || !state.ready || !state.connected || !pdaSidecarAlive(state, input.nowMs)) {
    return { ...base, seq: input.nowMs, observedAt: new Date(input.nowMs).toISOString(), activity: "unknown" };
  }
  return {
    ...base, seq: input.nowMs, observedAt: new Date(Date.parse(state.aliveAt)).toISOString(),
    activity: state.busy ? "working" : "idle-at-prompt", staleAfterMs: PDA_SIDECAR_ALIVE_WINDOW_MS,
  };
}

/** The daemon's one self-report reader (SeatActivityService's selfReportReader): a pi or omp seat reads its runner's sidecar
 *  under `<openrigHome>/state/<runtime>`, and a pda seat its runner's under `<openrigHome>/state/pda` (workspaces-9h7); a codex seat reads its hc terminal's status (`codex`, workspaces-oqvx; absent when
 *  the daemon has no hc core, and then the rung has not answered); any other seat goes to `claude` (the pid.json rung). The
 *  inventory decides whether the rung is consulted at all, so a runtime whose inventory has no self-report never reaches this. */
export function createSeatSelfReportReader(deps: {
  openrigHome: string;
  runtimeOf: (seatNodeId: NodeId) => string | null;
  readFile: (path: string) => string;
  claude: (sessionName: string, seatNodeId: NodeId) => ActivityEvidence | null;
  codex?: (sessionName: string, seatNodeId: NodeId, nowMs: number) => ActivityEvidence | null;
  now?: () => number;
}): (sessionName: string, seatNodeId: NodeId) => ActivityEvidence | null {
  const now = deps.now ?? Date.now;
  const lastSeq = new Map<string, number>(); // per seat: strictly increasing, whatever the wall clock does
  return (sessionName, seatNodeId) => {
    const runtime = deps.runtimeOf(seatNodeId);
    let evd: ActivityEvidence | null;
    if (runtime === "codex") {
      evd = deps.codex ? deps.codex(sessionName, seatNodeId, now()) : null;
    } else if (runtime === PDA_RUNTIME) {
      const { runnerStatePath } = pdaSeatPaths(nodePath.join(deps.openrigHome, "state", PDA_RUNTIME), sessionName);
      let state: PdaRunnerState | null;
      try { state = parsePdaRunnerState(deps.readFile(runnerStatePath)); } catch { state = null; }
      evd = readPdaRunnerSelfReportEvidence({ state, sessionName, seatNodeId, nowMs: now() });
    } else if (runtime === null || !PI_RUNNER_RUNTIMES.has(runtime)) {
      return deps.claude(sessionName, seatNodeId);
    } else {
      const { runnerStatePath } = piSeatPaths(nodePath.join(deps.openrigHome, "state", runtime), sessionName);
      let state: PiRunnerState | null;
      try { state = parsePiRunnerState(deps.readFile(runnerStatePath)); } catch { state = null; }
      evd = readPiRunnerSelfReportEvidence({ state, runtime, sessionName, seatNodeId, nowMs: now() });
    }
    if (!evd) return null;
    const key = `${evd.sourceId}\0${seatNodeId}\0${sessionName}`;
    const seq = Math.max(evd.seq, (lastSeq.get(key) ?? 0) + 1);
    lastSeq.set(key, seq);
    return { ...evd, seq };
  };
}
