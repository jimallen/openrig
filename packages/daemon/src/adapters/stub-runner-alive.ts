// workspaces-knd: the stub seat's runner liveness, read from the state file its runner writes (<cwd>/.openrig/stub/state.json).
// The stub has hooks but no live state of its own, so the activity oracle holds its last hook state only while this says
// the runner is alive (build-arch's bounded (c) on workspaces-adn). The runner stamps `aliveAt` on every live write and
// refreshes it every STUB_RUNNER_TICK_MS; it is believed for STUB_RUNNER_ALIVE_WINDOW_MS. A recorded exit is an answer
// (exited). No file, an unreadable one, a seat with no recorded folder, or a runner too old to stamp `aliveAt` is no answer
// (null): the hook rung then keeps its plain 15 s window.
import type { RunnerLiveness } from "../domain/activity-taxonomy.js";
import {
  parseStubRunnerState, STUB_RUNNER_ALIVE_WINDOW_MS, stubSeatSidecarPath, type StubRunnerState,
} from "./stub-runner-protocol.js";

export const STUB_RUNNER_ALIVE_SOURCE_ID = "stub:runner-alive";

/** One reading of the stub runner's state file as liveness. Pure. */
export function readStubRunnerLiveness(state: StubRunnerState | null): RunnerLiveness | null {
  if (!state) return null;
  if (state.exited) {
    const at = [state.exited.at, state.updatedAt].find((v) => typeof v === "string" && !Number.isNaN(Date.parse(v)));
    return { sourceId: STUB_RUNNER_ALIVE_SOURCE_ID, observedAt: at ?? new Date(0).toISOString(),
      staleAfterMs: STUB_RUNNER_ALIVE_WINDOW_MS, exited: true };
  }
  if (typeof state.aliveAt !== "string") return null;
  const aliveMs = Date.parse(state.aliveAt);
  if (Number.isNaN(aliveMs)) return null;
  return { sourceId: STUB_RUNNER_ALIVE_SOURCE_ID, observedAt: new Date(aliveMs).toISOString(),
    staleAfterMs: STUB_RUNNER_ALIVE_WINDOW_MS, exited: false };
}

/** The daemon's runner-liveness reader (SeatActivityService's runnerLivenessReader). The seat's declared inventory decides
 *  whether it is consulted (only the stub's hook rung is bounded by it), so this reads the stub state file only. */
export function createStubRunnerLivenessReader(deps: {
  /** The seat's managed folder (nodes.cwd), or null when none is recorded. */
  cwdOf: (seatNodeId: string) => string | null;
  readFile: (path: string) => string;
}): (sessionName: string, seatNodeId: string) => RunnerLiveness | null {
  return (_sessionName, seatNodeId) => {
    const cwd = deps.cwdOf(seatNodeId);
    if (!cwd) return null;
    let state: StubRunnerState | null;
    try { state = parseStubRunnerState(deps.readFile(stubSeatSidecarPath(cwd))); } catch { state = null; }
    return readStubRunnerLiveness(state);
  };
}
