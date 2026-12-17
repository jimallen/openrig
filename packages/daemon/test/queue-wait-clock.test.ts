import { describe, expect, it, vi } from "vitest";
import { backOffQueueWait, refreshQueueWaits } from "../src/domain/queue/queue-wait-backoff.js";
import type { WatchdogJob, WatchdogJobsRepository } from "../src/domain/watchdog-jobs-repository.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import type { QueueEventJournal, QueuePorts } from "../src/domain/queue-ports.js";
import { qitemId } from "../src/domain/qitem-id.js";
import { parseInstant } from "../src/domain/time-values.js";
import { UNAVAILABLE_PROOF_FS } from "../src/domain/proof/ports.js";

describe("queue wait backoff clock", () => {
  it("stamps the delivery notice and next schedule with the supplied time", () => {
    const spec = { message: "wait", context: { queue_wait: { qitemId: "qitem-one", blocker: null, blockerTransition: null, evidence: null, initialSeconds: 30, maxSeconds: 300, eventPending: true } } };
    const job = stubOf<WatchdogJob>({ jobId: "job", specYaml: JSON.stringify(spec), intervalSeconds: 30 });
    const updateSchedule = vi.fn<WatchdogJobsRepository["updateSchedule"]>();
    const jobs = stubOf<WatchdogJobsRepository>({ getById: () => job, updateSchedule });
    const now = Date.parse("2001-02-03T00:00:00.000Z");
    expect(backOffQueueWait(jobs, "job", "sent", () => now)).toBe(true);
    expect(updateSchedule).toHaveBeenCalledOnce();
    const call = updateSchedule.mock.calls[0];
    expect(call?.[3]).toBe("2001-02-03T00:00:00.000Z");
    expect(call?.[1]).toContain('"at":"2001-02-03T00:00:00.000Z"');
  });
});

it("reads proof at the wait interval, not a millisecond before", () => {
  const start = Date.parse("2001-02-03T00:00:00.000Z");
  const spec = { message: "wait", context: { queue_wait: { qitemId: "qitem-one", blocker: null, blockerTransition: null, evidence: { attention: { scope: "/fixture", revision: "first" } }, initialSeconds: 30, maxSeconds: 300, eventPending: false } } };
  const job = stubOf<WatchdogJob>({ jobId: "job", specYaml: JSON.stringify(spec), intervalSeconds: 30, lastEvaluationAt: parseInstant("2001-02-03T00:00:00.000Z") });
  const jobs = stubOf<WatchdogJobsRepository>({ listActive: () => [job], updateSchedule: () => { return; } });
  const exists = vi.fn(() => false);
  const proofFs = { ...UNAVAILABLE_PROOF_FS, exists };
  const wakes = { waitReminderDisposition: () => "waiting" as const };
  const transitions = { lastMeaningfulOf: () => null };
  refreshQueueWaits(wakes, transitions, jobs, undefined, false, proofFs, () => start + 29_999);
  expect(exists).not.toHaveBeenCalled();
  refreshQueueWaits(wakes, transitions, jobs, undefined, false, proofFs, () => start + 30_000);
  expect(exists).toHaveBeenCalled();
});

it("records a nudge attempt at the injected time", () => {
  const recordNudgeAttempt = vi.fn<QueuePorts["items"]["recordNudgeAttempt"]>();
  const ports = stubOf<QueuePorts>({ items: stubOf<QueuePorts["items"]>({ recordNudgeAttempt }) });
  const repo = new QueueRepository(stubOf<QueueEventJournal>({}), ports, { now: () => Date.parse("2001-02-03T00:00:00.000Z") });
  repo.recordNudgeAttempt(qitemId("qitem-one"), "verified");
  expect(recordNudgeAttempt.mock.calls[0]?.[1]).toBe("2001-02-03T00:00:00.000Z");
});
