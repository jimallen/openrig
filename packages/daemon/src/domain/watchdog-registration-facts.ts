import type { NodeId } from "./node-id.js";
import type { SessionName } from "./session-name.js";
import type { WatchdogJobsRepository } from "./watchdog-jobs-repository.js";

/** A session considered by the startup coverage audit, newest first. */
export interface WatchdogCoverageCandidate {
  nodeId: NodeId;
  sessionName: SessionName;
  status: string;
}

/** Topology and session facts needed to maintain a seat's watchdog registration. */
export interface WatchdogRegistrationFacts {
  /** Transitional guard: facts and job writes must use the same connection. */
  sharesConnectionWith(jobs: WatchdogJobsRepository): boolean;
  rigNameOfSeat(nodeId: NodeId): string | null;
  coverageCandidates(): WatchdogCoverageCandidate[];
  aliasCandidates(nodeId: NodeId): SessionName[];
}
