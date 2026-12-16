// workspaces-pocg.9.7.4 (U12c-6c, commit 1): what a registration tells the watchdog auto-registration observer. It is a policy, not a record,
// so it is written once in the domain and both the registry and the SessionRecords adapter call it; neither holds the other.
import type { NodeId } from "./node-id.js";
import type { OccupantKind, WatchdogRegistrationObserver } from "./session-registry.js";
import { formatWatchdogRegistrationError } from "./watchdog-auto-registration.js";

let ensureWarned = false;

function runEnsure(nodeId: NodeId, sessionName: string, ensure: () => unknown): void {
  try {
    ensure();
  } catch (error) {
    if (!ensureWarned) {
      ensureWarned = true;
      console.warn(
        `[session-registry] watchdog auto-registration FAILED for node_id="${nodeId}" ` +
        `session="${sessionName}": ${formatWatchdogRegistrationError(error)} ` +
        `(further ensure failures suppressed this process)`,
      );
    }
  }
}

/** A seat registered a session: ask the observer (when one is wired) to ensure the seat's watchdog job and check its coverage. */
export function observeWatchdogRegistration(observer: WatchdogRegistrationObserver | undefined, nodeId: NodeId, sessionName: string, kind: OccupantKind): void {
  if (!observer) return;
  if (observer.isEligibleSessionName?.(sessionName) === false) {
    if (kind === "handover" && observer.reconcileHandover) {
      runEnsure(nodeId, sessionName, () => observer.reconcileHandover?.(nodeId, sessionName));
    }
    return;
  }
  runEnsure(nodeId, sessionName, () => observer.ensure(nodeId, sessionName));
  try {
    observer.assertCoverage(nodeId, sessionName);
  } catch (error) {
    console.warn(
      `[session-registry] watchdog coverage FAILED for node_id="${nodeId}" ` +
      `session="${sessionName}": ${formatWatchdogRegistrationError(error)}`,
    );
  }
}
