import { systemClock } from "../src/adapters/system-clock.js";
import { describe, expect, it, vi } from "vitest";
import { ensureDeliveryDigestSchedule } from "../src/domain/policies/delivery-digest-schedule.js";
import { SqliteWatchdogJobs } from "../src/adapters/sqlite-watchdog-jobs.js";
import { createFullTestDb } from "./helpers/test-app.js";

describe("delivery digest schedule", () => {
  it("registers the existing two windows with the watchdog job port", () => {
    const ensureAutoRegistration = vi.fn();
    ensureDeliveryDigestSchedule({ ensureAutoRegistration });
    expect(ensureAutoRegistration.mock.calls).toEqual([
      [{ policy: "delivery-digest-flush", targetSession: "delivery-digest-4h@kernel", registeredBySession: "daemon@kernel", intervalSeconds: 14400, activeWakeIntervalSeconds: null, scanIntervalSeconds: null, specYaml: "policy: delivery-digest-flush\ntarget:\n  session: delivery-digest-4h@kernel\ncontext:\n  window: 4h\n" }],
      [{ policy: "delivery-digest-flush", targetSession: "delivery-digest-daily@kernel", registeredBySession: "daemon@kernel", intervalSeconds: 86400, activeWakeIntervalSeconds: null, scanIntervalSeconds: null, specYaml: "policy: delivery-digest-flush\ntarget:\n  session: delivery-digest-daily@kernel\ncontext:\n  window: daily\n" }],
    ]);
  });

  it("reuses registrations and preserves an operator opt-out on restart", () => {
    const db = createFullTestDb();
    try {
      const jobs = new SqliteWatchdogJobs(db, systemClock);
      ensureDeliveryDigestSchedule(jobs);
      const first = jobs.listAll();
      expect(first).toHaveLength(2);
      const stopped = first.find((job) => job.targetSession === "delivery-digest-4h@kernel");
      if (!stopped) throw new Error("missing four-hour digest job");
      jobs.stop(stopped.jobId, "operator stopped");
      ensureDeliveryDigestSchedule(jobs);
      const second = jobs.listAll();
      expect(second.map((job) => job.jobId).sort()).toEqual(first.map((job) => job.jobId).sort());
      expect(second.find((job) => job.jobId === stopped.jobId)?.state).toBe("stopped");
    } finally {
      db.close();
    }
  });
});
