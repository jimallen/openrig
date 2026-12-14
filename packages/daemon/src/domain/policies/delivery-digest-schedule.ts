import type { EnsureAutoRegistrationInput } from "../watchdog-jobs-repository.js";
import { DELIVERY_DIGEST_FLUSH_POLICY } from "./delivery-digest-flush.js";

/** The scheduler persists these registrations and preserves operator opt-outs. */
export interface DigestScheduleJobs {
  ensureAutoRegistration(input: EnsureAutoRegistrationInput): void;
}

/** Register both recurring digest windows through the watchdog job port. */
export function ensureDeliveryDigestSchedule(jobs: DigestScheduleJobs): void {
  const windows = [["4h", 4 * 60 * 60], ["daily", 24 * 60 * 60]] as const;
  for (const [window, intervalSeconds] of windows) {
    const targetSession = `delivery-digest-${window}@kernel`;
    jobs.ensureAutoRegistration({
      policy: DELIVERY_DIGEST_FLUSH_POLICY,
      targetSession,
      registeredBySession: "daemon@kernel",
      intervalSeconds,
      activeWakeIntervalSeconds: null,
      scanIntervalSeconds: null,
      specYaml: `policy: ${DELIVERY_DIGEST_FLUSH_POLICY}\ntarget:\n  session: ${targetSession}\ncontext:\n  window: ${window}\n`,
    });
  }
}
