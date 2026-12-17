import { systemClock } from "../src/adapters/system-clock.js";
import { afterEach, describe, expect, it } from "vitest";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { watchdogJobsSchema } from "../src/db/migrations/031_watchdog_jobs.js";
import { watchdogHistorySchema } from "../src/db/migrations/032_watchdog_history.js";
import { SqliteWatchdogJobs } from "../src/adapters/sqlite-watchdog-jobs.js";
import { SqliteWatchdogHistory } from "../src/adapters/sqlite-watchdog-history.js";
import type { WatchdogHistory } from "../src/domain/watchdog-history-log.js";
import { timeTextOf } from "../src/domain/time-values.js";
import { FakeHistory } from "./helpers/fake-watchdog-history.js";
import { UnreadableRowError } from "../src/domain/unreadable-row.js";


describe.each(["sqlite", "fake"] as const)("watchdog history contract: %s", kind => {
  const db = createDb();
  migrate(db, [coreSchema, watchdogJobsSchema, watchdogHistorySchema]);
  const jobs = new SqliteWatchdogJobs(db, systemClock);
  const makeJob = () => jobs.register({ policy: "periodic-reminder", specYaml: "policy: periodic-reminder", targetSession: "a@rig", intervalSeconds: 60, registeredBySession: "ops@kernel" }).jobId;
  const fake = new FakeHistory();
  const history: WatchdogHistory = kind === "sqlite" ? new SqliteWatchdogHistory(db) : fake;
  afterEach(() => db.close());
  it("scopes, orders and limits entries; counts each job and marks or refuses damage", () => {
    const a = makeJob(), b = makeJob();
    const first = history.record({ jobId: a, evaluatedAt: timeTextOf("2026-01-01T00:00:00Z"), outcome: "sent", evaluationNotes: { ok: true } });
    const second = history.record({ jobId: a, evaluatedAt: timeTextOf("2026-01-02T00:00:00Z"), outcome: "skipped" });
    history.record({ jobId: b, evaluatedAt: timeTextOf("2026-01-03T00:00:00Z"), outcome: "terminal" });
    expect(history.countForJob(a)).toBe(2);
    expect(history.listForJob(a, 1).map(row => row.historyId)).toEqual([second.historyId]);
    expect(history.listAll(2).map(row => row.jobId)).toEqual([b, a]);
    expect(history.listForJob(a, 10).map(row => row.historyId)).toEqual([second.historyId, first.historyId]);
    const tied = history.record({ jobId: a, evaluatedAt: timeTextOf("2026-01-02T00:00:00Z"), outcome: "sent" });
    expect(history.listForJob(a, 2).map(row => row.historyId)).toEqual([second.historyId, tied.historyId].sort().reverse());
    if (kind === "sqlite") db.prepare("UPDATE watchdog_history SET evaluation_notes = ? WHERE history_id = ?").run("{bad", first.historyId);
    else fake.damaged.add(first.historyId);
    expect(() => history.listForJob(a)).toThrow(UnreadableRowError);
    expect(history.listForJob(a, 10, "mark").find(row => row.historyId === first.historyId)).toMatchObject({ evaluationNotes: null, unreadable: ["evaluation_notes"] });
  });
});
