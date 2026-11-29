import { PDA_HELD_CODES } from "../runner-vocabulary.js";

/** The three supported grouped-event detectors. Their values are domain policy; adapters translate them. */
export interface CompactionPolicy {
  readonly kind: "compactions";
  readonly eventType: string;
  readonly windowHours: number;
  readonly sessionStartEvent: string;
  readonly compactSubtype: string;
  readonly piActiveEvent: string;
  readonly piCompactionSubtype: string;
  readonly piRuntimes: readonly string[];
  readonly knownSessionSubtypes: readonly string[];
  readonly piClass: string;
  readonly otherClass: string;
  readonly identityEventType: string;
  readonly identityProvenance: string;
}
export interface PermissionStallPolicy {
  readonly kind: "permission-stalls";
  readonly eventType: string;
  readonly windowHours: number;
  readonly excludedCoordinatorSuffixes: readonly string[];
  readonly excludedRuntimes: readonly string[];
  readonly needsInputState: string;
  readonly notificationEvent: string;
  readonly heldCodes: readonly string[];
  readonly permissionRequestEvent: string;
  readonly modalTool: string;
  readonly answerEvent: string;
  readonly answerWindowSeconds: number;
  readonly knownStates: readonly string[];
  readonly otherClass: string;
}
export interface WatchdogFailurePolicy {
  readonly kind: "watchdog-failures";
  readonly eventType: string;
  readonly windowHours: number;
  readonly failureStatus: string;
  readonly knownStatuses: readonly string[];
  readonly otherClass: string;
}
export type RsiEventPolicy = CompactionPolicy | PermissionStallPolicy | WatchdogFailurePolicy;

/** A damaged or newer policy cannot be treated as a quiet detector. */
export class RsiUnknownEventPolicyError extends Error {
  constructor() { super("Unknown RSI event policy"); this.name = "RsiUnknownEventPolicyError"; }
}

/** The independent SessionStart cross-check requires disjoint event classes. */
export function assertCompactionClassesDistinct(policy: CompactionPolicy): void {
  if (policy.piClass === policy.otherClass || policy.knownSessionSubtypes.includes(policy.piClass)) throw new RsiUnknownEventPolicyError();
}

export const RSI_EVENT_POLICIES = {
  compactions: {
    kind: "compactions", eventType: "agent.activity", windowHours: 24, sessionStartEvent: "SessionStart", compactSubtype: "compact",
    piActiveEvent: "active", piCompactionSubtype: "compaction", piRuntimes: ["pi", "omp"],
    knownSessionSubtypes: ["startup", "resume", "compact", "clear"], piClass: "pi-compaction", otherClass: "other",
    identityEventType: "agent.session_identity", identityProvenance: "hook",
  },
  "permission-stalls": {
    kind: "permission-stalls", eventType: "agent.activity", windowHours: 24, excludedCoordinatorSuffixes: ["/chief-of-staff", ":chief-of-staff"],
    excludedRuntimes: ["pi", "omp"], needsInputState: "needs_input", notificationEvent: "Notification", heldCodes: PDA_HELD_CODES,
    permissionRequestEvent: "PermissionRequest", modalTool: "AskUserQuestion", answerEvent: "PostToolUse", answerWindowSeconds: 12 * 60 * 60,
    knownStates: ["idle", "running", "needs_input", "unknown"], otherClass: "other",
  },
  "watchdog-failures": {
    kind: "watchdog-failures", eventType: "watchdog.evaluation_fired", windowHours: 24 * 7, failureStatus: "failed", knownStatuses: ["ok", "failed", "retained"], otherClass: "other",
  },
} as const satisfies Record<string, RsiEventPolicy>;
