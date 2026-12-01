// Adapt the Pi runner protocol to the domain's runner port.

import fs from "node:fs";
import { parsePiRunnerState, piSeatPaths, type PiRunnerState } from "./pi-runner-protocol.js";
import type { PiSeatRunner } from "../domain/runner-ports.js";

export const piSeatRunner: PiSeatRunner<PiRunnerState> = {
  state(stateRoot, seat) {
    try { return parsePiRunnerState(fs.readFileSync(piSeatPaths(stateRoot, seat).runnerStatePath, "utf8")); } catch { return null; }
  },
  seatRoot(stateRoot, seat) {
    return piSeatPaths(stateRoot, seat).seatRoot;
  },
};
