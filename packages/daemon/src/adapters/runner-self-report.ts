// workspaces-adn: the self-report rung for seats whose runtime runs under OpenRig's pi-runner (pi and omp). The runner
// publishes the runtime's live state in its sidecar (runner-state.json): `busy` is rewritten on every turn edge, and every
// write stamps `aliveAt`, which a ready runner refreshes on a 60 s tick (PI_SIDECAR_TICK_MS) and piSidecarAlive believes
// for PI_SIDECAR_ALIVE_WINDOW_MS. That is self-dated live state, which the lifecycle hooks are not, so it can hold a seat's
// working/idle between hooks. A seat held as an hc terminal has no sampling rung at all (hc has no activity clock).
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
import fs from "node:fs";
import type { ActivityEvidence } from "../domain/activity-taxonomy.js";
import type { RenewalSelfReport } from "../domain/seat-pending-renewal.js";
import nodePath from "node:path";
import {
  parsePiRunnerState, PI_SIDECAR_ALIVE_WINDOW_MS, piLaunchPending, piSeatPaths, piSidecarAlive, type PiRunnerState,
} from "./pi-runner-protocol.js";
import {
  AGY_STATUS_STALE_MS, agySeatPaths, isAgyStatusBound, parseAgyLaunchState, parseAgyStatusState,
  type AgyLaunchState, type AgyStatusState,
} from "./agy-protocol.js";
import type { NodeId } from "../domain/node-id.js";
import type { Clock } from "../domain/time-values.js";

/** The runtimes whose seats publish a pi-runner sidecar. */
export const PI_RUNNER_RUNTIMES: ReadonlySet<string> = new Set(["pi"]);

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

export function readAgySelfReportEvidence(input: {
  state: AgyStatusState | null;
  launch: AgyLaunchState | null;
  sessionName: string;
  seatNodeId: NodeId;
  nowMs: number;
}): ActivityEvidence | null {
  const { state, launch } = input;
  if (!isAgyStatusBound(state, launch, input.sessionName)) return null;
  if (state.pending || !state.ready) return null;
  const base = {
    seatNodeId: input.seatNodeId,
    sessionName: input.sessionName,
    rung: "self-report" as const,
    sourceId: "agy:status-hook",
  };
  if (input.nowMs - state.statusUpdatedAt > AGY_STATUS_STALE_MS) {
    return {
      ...base,
      seq: input.nowMs,
      observedAt: new Date(input.nowMs).toISOString(),
      activity: "unknown",
    };
  }
  if (state.state === "busy") {
    return {
      ...base,
      seq: input.nowMs,
      observedAt: new Date(state.statusUpdatedAt).toISOString(),
      activity: "working",
      staleAfterMs: AGY_STATUS_STALE_MS,
    };
  }
  if (state.state === "idle") {
    return {
      ...base,
      seq: input.nowMs,
      observedAt: new Date(state.statusUpdatedAt).toISOString(),
      activity: "idle-at-prompt",
      staleAfterMs: AGY_STATUS_STALE_MS,
    };
  }
  return {
    ...base,
    seq: input.nowMs,
    observedAt: new Date(state.statusUpdatedAt).toISOString(),
    activity: "unknown",
  };
}

/** Classify a bound agy `status.json` sidecar for deferred-handover agreement (workspaces-van9c F2).
 *  Reuses `isAgyStatusBound` and `AGY_STATUS_STALE_MS`:
 *  - Unbound, pending, or not ready -> `"absent"`.
 *  - Fresh `idle` -> `"idle"`; fresh `error` -> `"error"`.
 *  - Fresh `busy` -> `"busy"`; past `AGY_STATUS_STALE_MS`, an unclosed `PreInvocation`/`PostInvocation`
 *    still reads `"busy"` (even if the HTTP hook POST failed open), while an expired `SessionStart`
 *    alone yields `"absent"` (the quiet-boot state where no turn ever ran). */
export function classifyAgySelfReport(input: {
  state: AgyStatusState | null;
  launch: AgyLaunchState | null;
  sessionName: string;
  nowMs: number;
}): RenewalSelfReport {
  const { state, launch } = input;
  if (!isAgyStatusBound(state, launch, input.sessionName)) return "absent";
  if (state.pending || !state.ready) return "absent";
  const stale = input.nowMs - state.statusUpdatedAt > AGY_STATUS_STALE_MS;
  if (state.state === "idle") return stale ? "absent" : "idle";
  if (state.state === "error") return stale ? "absent" : "error";
  if (state.state === "busy") {
    if (!stale) return "busy";
    if (state.event === "PreInvocation" || state.event === "PostInvocation") return "busy";
    return "absent";
  }
  return "absent";
}

/** Read and classify an agy seat's `status.json` + `launch.json` sidecars for deferred handover.
 *  Missing files (`ENOENT`) return `"absent"`; a present but corrupt/unreadable `status.json` fails closed as `"unreadable"`. */
export function readAgySelfReportForRenewal(
  openrigHome: string,
  sessionName: string,
  nowMs: number,
  readFile: (path: string) => string = (p) => fs.readFileSync(p, "utf-8"),
): RenewalSelfReport {
  const { launchPath, statusPath } = agySeatPaths(nodePath.join(openrigHome, "state", "agy"), sessionName);
  let rawLaunch: string;
  let rawStatus: string;
  try {
    rawLaunch = readFile(launchPath);
    rawStatus = readFile(statusPath);
  } catch (err) {
    if (err && typeof err === "object" && "code" in err && (err as NodeJS.ErrnoException).code === "ENOENT") {
      return "absent";
    }
    return "unreadable";
  }
  const launch = parseAgyLaunchState(rawLaunch);
  if (!launch) return "unreadable";
  const state = parseAgyStatusState(rawStatus);
  if (!state) return "unreadable";
  return classifyAgySelfReport({ state, launch, sessionName, nowMs });
}

/** The daemon's one self-report reader (SeatActivityService's selfReportReader): a pi or omp seat reads its runner's sidecar
 *  under `<openrigHome>/state/<runtime>`; a codex seat reads its hc terminal's status (`codex`, workspaces-oqvx; absent when
 *  the daemon has no hc core, and then the rung has not answered); any other seat goes to `claude` (the pid.json rung). The
 *  inventory decides whether the rung is consulted at all, so a runtime whose inventory has no self-report never reaches this. */
export function createSeatSelfReportReader(deps: {
  openrigHome: string;
  runtimeOf: (seatNodeId: NodeId) => string | null;
  readFile: (path: string) => string;
  claude: (sessionName: string, seatNodeId: NodeId) => ActivityEvidence | null;
  codex?: (sessionName: string, seatNodeId: NodeId, nowMs: number) => ActivityEvidence | null;
  clock: Clock;
}): (sessionName: string, seatNodeId: NodeId) => ActivityEvidence | null {
  const lastSeq: Map<string, number> = new Map(); // per seat: strictly increasing, whatever the wall clock does
  return (sessionName, seatNodeId) => {
    const runtime = deps.runtimeOf(seatNodeId);
    let evd: ActivityEvidence | null;
    if (runtime === "codex") {
      evd = deps.codex ? deps.codex(sessionName, seatNodeId, Date.parse(deps.clock.now())) : null;
    } else if (runtime === "agy") {
      const { launchPath, statusPath } = agySeatPaths(nodePath.join(deps.openrigHome, "state", "agy"), sessionName);
      let launch: AgyLaunchState | null;
      let state: AgyStatusState | null;
      try { launch = parseAgyLaunchState(deps.readFile(launchPath)); } catch { launch = null; }
      try { state = parseAgyStatusState(deps.readFile(statusPath)); } catch { state = null; }
      evd = readAgySelfReportEvidence({ state, launch, sessionName, seatNodeId, nowMs: Date.parse(deps.clock.now()) });
    } else if (runtime === null || !PI_RUNNER_RUNTIMES.has(runtime)) {
      return deps.claude(sessionName, seatNodeId);
    } else {
      const { runnerStatePath } = piSeatPaths(nodePath.join(deps.openrigHome, "state", runtime), sessionName);
      let state: PiRunnerState | null;
      try { state = parsePiRunnerState(deps.readFile(runnerStatePath)); } catch { state = null; }
      evd = readPiRunnerSelfReportEvidence({ state, runtime, sessionName, seatNodeId, nowMs: Date.parse(deps.clock.now()) });
    }
    if (!evd) return null;
    const key = `${evd.sourceId}\0${seatNodeId}\0${sessionName}`;
    const seq = Math.max(evd.seq, (lastSeq.get(key) ?? 0) + 1);
    lastSeq.set(key, seq);
    return { ...evd, seq };
  };
}
