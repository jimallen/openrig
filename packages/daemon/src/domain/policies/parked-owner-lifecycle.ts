// workspaces-k5id — Parked-owner supervisor job lifecycle reconciliation.
//
// Invariant: an active `parked-owner-consumer@<rigName>` watchdog job exists ONLY for a rig
// that currently has at least one running seat on an unarchived rig record. Stopped, empty,
// archived, and deleted rigs are never polled every 120 s.
//
// Stopping a rig marks its active parked-owner job `terminal` with `PARKED_OWNER_STOPPED_REASON`
// (`"rig_stopped"`), NEVER `stopped`: `stopped` is reserved as an operator opt-out that
// `ensureAutoRegistration` honors across restarts. When a stopped rig starts running again,
// `findAutoRegistration` sees only terminal history and arms a fresh active job while still
// respecting any explicit operator opt-out.
import type { WatchdogJobs } from "../watchdog-jobs.js";
import { makeRigAnchor, PARKED_OWNER_POLICY_NAME, rigFromAnchor } from "./parked-owner-consumer.js";

export const PARKED_OWNER_INTERVAL_SECONDS = 120;
export const PARKED_OWNER_STOPPED_REASON = "rig_stopped";

/** Outbound port: which unarchived rigs currently have at least one running seat. */
export interface ParkedOwnerRigSource {
  listRunningRigNames(): readonly string[];
}

export interface ParkedOwnerReconcileResult {
  armed: string[];
  terminated: string[];
}

export function reconcileParkedOwnerJobs(
  jobsRepo: WatchdogJobs,
  rigs: ParkedOwnerRigSource,
): ParkedOwnerReconcileResult {
  const runningRigs = new Set(rigs.listRunningRigNames());
  const terminated: string[] = [];
  const armed: string[] = [];

  for (const job of jobsRepo.listActive()) {
    if (job.policy !== PARKED_OWNER_POLICY_NAME) continue;
    const rigName = rigFromAnchor(job.targetSession);
    if (!runningRigs.has(rigName)) {
      jobsRepo.markTerminal(job.jobId, PARKED_OWNER_STOPPED_REASON);
      terminated.push(rigName);
    }
  }

  for (const rigName of [...runningRigs].sort()) {
    const anchor = makeRigAnchor(rigName);
    if (jobsRepo.findAutoRegistration(PARKED_OWNER_POLICY_NAME, anchor, null) !== null) continue;
    jobsRepo.ensureAutoRegistration({
      policy: PARKED_OWNER_POLICY_NAME,
      targetSession: anchor,
      registeredBySession: "daemon@kernel",
      intervalSeconds: PARKED_OWNER_INTERVAL_SECONDS,
      activeWakeIntervalSeconds: null,
      scanIntervalSeconds: null,
      specYaml: `policy: ${PARKED_OWNER_POLICY_NAME}\ntarget:\n  session: ${anchor}\ncontext:\n  rig: ${rigName}\n`,
    });
    armed.push(rigName);
  }

  return { armed, terminated };
}
