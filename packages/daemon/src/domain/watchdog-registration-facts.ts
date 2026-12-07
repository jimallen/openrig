import type { NodeId } from "./node-id.js";
import type { SessionName } from "./session-name.js";

/** A session considered by the startup coverage audit, newest first. */
export interface WatchdogCoverageCandidate {
  nodeId: NodeId;
  sessionName: SessionName;
  status: string;
}

/** Topology and session facts needed to maintain a seat's watchdog registration. */
export interface WatchdogRegistrationFacts {
  rigNameOfSeat(nodeId: NodeId): string | null;
  coverageCandidates(): WatchdogCoverageCandidate[];
  aliasCandidates(nodeId: NodeId): SessionName[];
}
