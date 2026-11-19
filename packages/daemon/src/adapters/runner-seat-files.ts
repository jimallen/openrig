// The runner ports' adapters (workspaces-31l): src/domain/runner-ports.ts answered with the pda and pi runner
// protocols. The protocol functions stay where they are (pda-runner-protocol.ts and pi-runner-protocol.ts, the latter
// partly upstream's); this file only adapts them to the domain's ports.

import fs from "node:fs";
import { parsePdaRunnerState, pdaSeatPaths, pdaSidecarAlive } from "./pda-runner-protocol.js";
import { parsePiRunnerState, piSeatPaths, type PiRunnerState } from "./pi-runner-protocol.js";
import type { PdaSeatRunner, PiSeatRunner } from "../domain/runner-ports.js";

export const pdaSeatRunner: PdaSeatRunner = {
  paths(stateRoot, sessionName) {
    const { seatRoot, runnerStatePath, releaseRequestPath } = pdaSeatPaths(stateRoot, sessionName);
    return { seatRoot, runnerStatePath, releaseRequestPath };
  },
  sidecar(raw) {
    const state = parsePdaRunnerState(raw);
    if (!state) return null;
    return {
      held: state.held ? { requestId: state.held.requestId, code: state.held.code } : null,
      exited: Boolean(state.exited),
      alive: (nowMs) => pdaSidecarAlive(state, nowMs),
    };
  },
};

export const piSeatRunner: PiSeatRunner<PiRunnerState> = {
  state(stateRoot, seat) {
    try { return parsePiRunnerState(fs.readFileSync(piSeatPaths(stateRoot, seat).runnerStatePath, "utf8")); } catch { return null; }
  },
  seatRoot(stateRoot, seat) {
    return piSeatPaths(stateRoot, seat).seatRoot;
  },
};
