// workspaces-knd: the stub seat's runner liveness, read from the seat's own alive record
// (<cwd>/.openrig/stub/alive/<session, URI-encoded>.json; never the readiness sidecar, which seats sharing a folder share).
// The stub has hooks but no live state of its own, so the activity oracle holds its last hook state only while this says
// the runner is alive (build-arch's bounded (c) on workspaces-adn). The runner stamps `aliveAt` when it is ready and
// refreshes it every STUB_RUNNER_TICK_MS; it is believed for STUB_RUNNER_ALIVE_WINDOW_MS. A recorded exit is an answer
// (exited). No record, an unreadable one, a seat with no recorded folder, or a runner too old to keep one is no answer
// (null): the hook rung then keeps its plain 15 s window.
import type { RunnerLiveness } from "../domain/activity-taxonomy.js";
import {
  parseStubRunnerAlive, STUB_RUNNER_ALIVE_WINDOW_MS, stubSeatAlivePath, type StubRunnerAlive,
} from "./stub-runner-protocol.js";
import type { NodeId } from "../domain/node-id.js";

export const STUB_RUNNER_ALIVE_SOURCE_ID = "stub:runner-alive";

/** One alive record as liveness. Pure. */
export function readStubRunnerLiveness(alive: StubRunnerAlive | null): RunnerLiveness | null {
  if (!alive) return null;
  if (alive.exited) {
    const at = [alive.exited.at, alive.aliveAt].find((v) => typeof v === "string" && !Number.isNaN(Date.parse(v)));
    return { sourceId: STUB_RUNNER_ALIVE_SOURCE_ID, observedAt: at ?? new Date(0).toISOString(),
      staleAfterMs: STUB_RUNNER_ALIVE_WINDOW_MS, exited: true };
  }
  const aliveMs = Date.parse(alive.aliveAt);
  if (Number.isNaN(aliveMs)) return null;
  return { sourceId: STUB_RUNNER_ALIVE_SOURCE_ID, observedAt: new Date(aliveMs).toISOString(),
    staleAfterMs: STUB_RUNNER_ALIVE_WINDOW_MS, exited: false };
}

/** The daemon's runner-liveness reader (SeatActivityService's runnerLivenessReader). The seat's declared inventory decides
 *  whether it is consulted (only the stub's hook rung is bounded by it), so this reads stub alive records only. */
export function createStubRunnerLivenessReader(deps: {
  /** The seat's managed folder (nodes.cwd), or null when none is recorded. */
  cwdOf: (seatNodeId: NodeId) => string | null;
  readFile: (path: string) => string;
}): (sessionName: string, seatNodeId: NodeId) => RunnerLiveness | null {
  return (sessionName, seatNodeId) => {
    const cwd = deps.cwdOf(seatNodeId);
    if (!cwd) return null;
    let alive: StubRunnerAlive | null;
    try { alive = parseStubRunnerAlive(deps.readFile(stubSeatAlivePath(cwd, sessionName))); } catch { alive = null; }
    return readStubRunnerLiveness(alive);
  };
}
