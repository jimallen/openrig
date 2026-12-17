import { systemClock } from "../src/adapters/system-clock.js";
import { FakeHistory } from "./helpers/fake-watchdog-history.js";
import type { WatchdogHistory } from "../src/domain/watchdog-history-log.js";
import { timeTextOf } from "../src/domain/time-values.js";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { Hono } from "hono";
import { setContextValue } from "./helpers/context.js";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { watchdogJobsSchema } from "../src/db/migrations/031_watchdog_jobs.js";
import { watchdogHistorySchema } from "../src/db/migrations/032_watchdog_history.js";
import { EventBus } from "../src/domain/event-bus.js";

import { SqliteWatchdogJobs as WatchdogJobsRepository } from "../src/adapters/sqlite-watchdog-jobs.js";
import { SqliteWatchdogHistory as WatchdogHistoryLog } from "../src/adapters/sqlite-watchdog-history.js";
import { watchdogRoutes } from "../src/routes/watchdog.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { must } from "./helpers/must.js";

function buildApp(opts: {
  eventBus: EventBus;
  jobsRepo: WatchdogJobsRepository;
  historyLog: WatchdogHistory;
}): Hono {
  const app = new Hono();
  app.use("*", async (c, next) => {
    setContextValue(c, "eventBus", opts.eventBus);
    setContextValue(c, "watchdogJobsRepo", opts.jobsRepo);
    setContextValue(c, "watchdogHistoryLog", opts.historyLog);
    await next();
  });
  app.route("/api/watchdog", watchdogRoutes());
  return app;
}

describe("watchdog routes (PL-004 Phase C)", () => {
  let db: Database.Database;
  let bus: EventBus;
  let jobsRepo: WatchdogJobsRepository;
  let log: WatchdogHistoryLog;
  let app: Hono;

  const validRegisterBody = {
    policy: "periodic-reminder",
    specYaml:
      "policy: periodic-reminder\ntarget: alice@rig\ninterval_seconds: 60\ncontext:\n  target:\n    session: alice@rig\n  message: ping\n",
    targetSession: "alice@rig",
    intervalSeconds: 60,
    registeredBySession: "ops@kernel",
  };

  beforeEach(() => {
    db = createDb();
    migrate(db, [coreSchema, eventsSchema, watchdogJobsSchema, watchdogHistorySchema]);
    bus = new EventBus(new SqliteRigEventLog(db));
    jobsRepo = new WatchdogJobsRepository(db, systemClock);
    log = new WatchdogHistoryLog(db);
    app = buildApp({ eventBus: bus, jobsRepo, historyLog: log });
  });

  afterEach(() => db.close());

  it("keeps stored time spellings on the HTTP surface without exposing port metadata", async () => {
    const job = jobsRepo.register(validRegisterBody);
    db.prepare("UPDATE watchdog_jobs SET registered_at = ?, last_evaluation_at = ? WHERE job_id = ?")
      .run("2026-01-01 00:00:00", "damaged", job.jobId);
    const response = await app.request(`/api/watchdog/${job.jobId}`);
    expect(response.status).toBe(200);
    const body: unknown = await response.json();
    expect(body).toMatchObject({ registeredAt: "2026-01-01 00:00:00", lastEvaluationAt: "damaged" });
    expect(body).not.toHaveProperty("registeredAtText");
    expect(body).not.toHaveProperty("lastEvaluationAtText");
    expect(body).not.toHaveProperty("lastEvaluationUnreadable");
    expect(body).not.toHaveProperty("lastEvaluationMatchesLastFire");
  });

  it.each([[], [[1]], false, true])("POST /register rejects an unbindable scan cadence before insertion or overwrite: %j", async value => {
    const send = () => app.request("/api/watchdog/register", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...validRegisterBody, scanIntervalSeconds: value }),
    });
    const first = await send();
    expect(first.status).toBe(400);
    expect(await first.json()).toMatchObject({ error: "interval_invalid", message: expect.stringContaining("scan_interval_seconds") as string });
    expect(jobsRepo.listAll()).toEqual([]);
    const original = jobsRepo.register({ ...validRegisterBody, scanIntervalSeconds: 7 });
    const retry = await send();
    expect(retry.status).toBe(400);
    expect(jobsRepo.listAll()).toEqual([original]);
  });

  // workspaces-emqy9 (CoS rulings 2026-12-14 22:51Z, 23:13Z & 2026-12-15 06:35Z):
  // replaces the permissive #1131 coercion contract with positive safe-integer validation
  // for scan_interval_seconds and safe-integer validation for active_wake_interval_seconds.
  it("POST /register accepts a single-element positive safe-integer scan array and refuses non-integer/null elements", async () => {
    const ok = await app.request("/api/watchdog/register", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...validRegisterBody, scanIntervalSeconds: [1] }),
    });
    expect(ok.status).toBe(201);
    expect(((await ok.json()) as { scanIntervalSeconds: unknown }).scanIntervalSeconds).toBe(1);
    expect(jobsRepo.listAll()[0]?.scanIntervalSeconds).toBe(1);

    for (const value of ["1.5", "", null]) {
      const bad = await app.request("/api/watchdog/register", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...validRegisterBody, scanIntervalSeconds: [value] }),
      });
      expect(bad.status, `scanIntervalSeconds=[${String(value)}]`).toBe(400);
      expect(await bad.json()).toMatchObject({ error: "interval_invalid" });
    }
    expect(jobsRepo.listAll()).toHaveLength(1);
  });

  it("direct registration keeps a named validation error for an invalid bigint array", () => {
    const target: object = jobsRepo;
    const register = Reflect.get(target, "register") as (input: Record<string, unknown>) => unknown;
    expect(() => register.call(jobsRepo, { ...validRegisterBody, scanIntervalSeconds: [1n, 2n] }))
      .toThrow(/scan_interval_seconds.*1,2/);
    expect(jobsRepo.listAll()).toEqual([]);
  });

  it("POST /register rejects an uncomputable scan cadence with a named error", async () => {
    const response = await app.request("/api/watchdog/register", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...validRegisterBody, scanIntervalSeconds: "invalid" }),
    });
    expect(response.status).toBe(400);
    expect(((await response.json()) as { message?: string }).message).toMatch(/scan_interval_seconds.*invalid/);
    expect(jobsRepo.listActive()).toHaveLength(0);
  });

  it("POST /register accepts valid optional scanIntervalSeconds and refuses non-positive or non-integer values", async () => {
    for (const [value, expected] of [[1, 1], [30, 30], [null, null], [undefined, null]] as const) {
      const response = await app.request("/api/watchdog/register", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...validRegisterBody, scanIntervalSeconds: value }),
      });
      expect(response.status, `scanIntervalSeconds=${String(value)}`).toBe(201);
      expect(((await response.json()) as { scanIntervalSeconds: unknown }).scanIntervalSeconds).toBe(expected);
    }
    for (const bad of [1.5, 0, -1, "1.5", "0", ""]) {
      const response = await app.request("/api/watchdog/register", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...validRegisterBody, scanIntervalSeconds: bad }),
      });
      expect(response.status, `scanIntervalSeconds=${String(bad)}`).toBe(400);
      expect(await response.json()).toMatchObject({ error: "interval_invalid" });
    }
  });

  it("POST /register accepts safe-integer or absent activeWakeIntervalSeconds and refuses non-integer values", async () => {
    for (const [value, expected] of [[30, 30], [0, 0], [-1, -1], [null, null], [undefined, null]] as const) {
      const response = await app.request("/api/watchdog/register", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...validRegisterBody, activeWakeIntervalSeconds: value }),
      });
      expect(response.status, `activeWakeIntervalSeconds=${String(value)}`).toBe(201);
      expect(((await response.json()) as { activeWakeIntervalSeconds: unknown }).activeWakeIntervalSeconds).toBe(expected);
    }
    for (const bad of [1.5, "1.5", "0", "", "invalid"]) {
      const response = await app.request("/api/watchdog/register", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...validRegisterBody, activeWakeIntervalSeconds: bad }),
      });
      expect(response.status, `activeWakeIntervalSeconds=${String(bad)}`).toBe(400);
      expect(await response.json()).toMatchObject({ error: "interval_invalid" });
    }
  });

  it("POST /register returns 201 + persists job + emits watchdog.job_registered", async () => {
    const captured: { type: string }[] = [];
    bus.subscribe((e) => captured.push(e));
    const res = await app.request("/api/watchdog/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(validRegisterBody),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { jobId: string; policy: string; state: string };
    expect(body.jobId).toMatch(/^[0-9A-Z]{26}$/);
    expect(body.policy).toBe("periodic-reminder");
    expect(body.state).toBe("active");
    expect(captured.some((e) => e.type === "watchdog.job_registered")).toBe(true);
  });

  // PL-004 Phase D: registration-rejection for workflow-keepalive REPLACED
  // with positive registration-accept.
  it("POST /register accepts workflow-keepalive (Phase D enum extension)", async () => {
    const res = await app.request("/api/watchdog/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...validRegisterBody, policy: "workflow-keepalive" }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { policy: string; state: string };
    expect(body.policy).toBe("workflow-keepalive");
    expect(body.state).toBe("active");
  });

  it("POST /register rejects unknown policy with 400 + policy_unknown", async () => {
    const res = await app.request("/api/watchdog/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...validRegisterBody, policy: "totally-bogus" }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("policy_unknown");
  });

  it("POST /register rejects missing required field with 400", async () => {
    const res = await app.request("/api/watchdog/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ policy: "periodic-reminder" }),
    });
    expect(res.status).toBe(400);
  });

  it.each([
    ["malformed YAML", "message: [unterminated", "invalid YAML"],
    ["non-string message", "message: 42\n", "message"],
    ["non-mapping context", "context: nope\n", "context"],
    ["non-string target", "target: 42\nmessage: ping\n", "target"],
  ])("POST /register rejects %s before storing a job", async (_case, specYaml, messagePart) => {
    const res = await app.request("/api/watchdog/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...validRegisterBody, specYaml }),
    });

    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string; message: string };
    expect(body.error).toBe("spec_invalid");
    expect(body.message).toContain(messagePart);
    expect(jobsRepo.listAll()).toHaveLength(0);
  });

  it("GET /list lists all jobs", async () => {
    jobsRepo.register({ ...validRegisterBody, targetSession: "a@rig" });
    jobsRepo.register({ ...validRegisterBody, targetSession: "b@rig" });
    const res = await app.request("/api/watchdog/list");
    expect(res.status).toBe(200);
    const list = (await res.json()) as { targetSession: string }[];
    expect(list).toHaveLength(2);
  });

  it("GET /:job_id returns job by id", async () => {
    const job = jobsRepo.register(validRegisterBody);
    const res = await app.request(`/api/watchdog/${job.jobId}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { jobId: string };
    expect(body.jobId).toBe(job.jobId);
  });

  it("GET /:job_id returns 404 for unknown id", async () => {
    const res = await app.request("/api/watchdog/unknown-id");
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("job_not_found");
  });

  it("GET /:job_id/status reads the injected history and preserves stored timestamp text", async () => {
    const job = jobsRepo.register(validRegisterBody);
    const history = new FakeHistory();
    history.record({ jobId: job.jobId, evaluatedAt: timeTextOf("2026-05-03 07:00:00"), outcome: "sent" });
    const response = await buildApp({ eventBus: bus, jobsRepo, historyLog: history }).request(`/api/watchdog/${job.jobId}/status`);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ recentHistory: [{ outcome: "sent", evaluatedAt: "2026-05-03 07:00:00" }] });
    expect(log.countForJob(job.jobId)).toBe(0);
  });

  it("GET /:job_id/status returns job + recent history", async () => {
    const job = jobsRepo.register(validRegisterBody);
    log.record({
      jobId: job.jobId,
      evaluatedAt: timeTextOf("2026-05-03T07:00:00.000Z"),
      outcome: "sent",
      deliveryTargetSession: "alice@rig",
      deliveryStatus: "ok",
      deliveryMessage: "ping",
    });
    const res = await app.request(`/api/watchdog/${job.jobId}/status`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { job: { jobId: string }; recentHistory: { outcome: string }[] };
    expect(body.job.jobId).toBe(job.jobId);
    expect(body.recentHistory).toHaveLength(1);
    expect(body.recentHistory[0]?.outcome).toBe("sent");
  });

  it("POST /:job_id/stop stops job + emits watchdog.job_stopped", async () => {
    const captured: { type: string }[] = [];
    bus.subscribe((e) => captured.push(e));
    const job = jobsRepo.register(validRegisterBody);
    const res = await app.request(`/api/watchdog/${job.jobId}/stop`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ reason: "tester stopped" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { state: string };
    expect(body.state).toBe("stopped");
    expect(captured.some((e) => e.type === "watchdog.job_stopped")).toBe(true);
  });

  it("workspaces-pocg.43 (F608): stopping an already-stopped job twice records and broadcasts exactly one watchdog.job_stopped with the original reason", async () => {
    const captured: { type: string; reason?: string }[] = [];
    bus.subscribe((e) => {
      if (e.type === "watchdog.job_stopped") captured.push({ type: e.type, reason: e.reason });
    });
    const job = jobsRepo.register(validRegisterBody);

    const first = await app.request(`/api/watchdog/${job.jobId}/stop`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ reason: "first stop" }),
    });
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as { state: string; terminalReason: string | null };
    expect(firstBody.state).toBe("stopped");
    expect(firstBody.terminalReason).toBe("first stop");

    const second = await app.request(`/api/watchdog/${job.jobId}/stop`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ reason: "contradicting second stop" }),
    });
    expect(second.status).toBe(200);
    const secondBody = (await second.json()) as { state: string; terminalReason: string | null };
    expect(secondBody.state).toBe("stopped");
    expect(secondBody.terminalReason).toBe("first stop");

    const rows = db
      .prepare<[], { payload: string }>("SELECT payload FROM events WHERE type = 'watchdog.job_stopped' ORDER BY seq")
      .all();
    expect(rows).toHaveLength(1);
    expect(JSON.parse(must(rows[0]).payload)).toMatchObject({ type: "watchdog.job_stopped", jobId: job.jobId, reason: "first stop" });
    expect(captured).toEqual([{ type: "watchdog.job_stopped", reason: "first stop" }]);
  });

  it("POST /:job_id/stop on terminal job returns 409 + job_terminal", async () => {
    const job = jobsRepo.register(validRegisterBody);
    jobsRepo.markTerminal(job.jobId, "done");
    const res = await app.request(`/api/watchdog/${job.jobId}/stop`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("job_terminal");
  });

  it("R1 SSE pattern: GET /api/watchdog/sse returns 200 + content-type text/event-stream", async () => {
    const res = await app.request("/api/watchdog/sse");
    try {
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type") ?? "").toContain("text/event-stream");
    } finally {
      await res.body?.cancel();
    }
  });

  it("R1 SSE pattern: GET /api/watchdog/watch returns 200 + content-type text/event-stream", async () => {
    const res = await app.request("/api/watchdog/watch");
    try {
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type") ?? "").toContain("text/event-stream");
    } finally {
      await res.body?.cancel();
    }
  });

  it("R1 SSE pattern: GET /api/watchdog/sse does NOT return job_not_found (route-order regression guard)", async () => {
    const res = await app.request("/api/watchdog/sse");
    try {
      expect(res.status).not.toBe(404);
      expect(res.headers.get("content-type") ?? "").not.toContain("application/json");
    } finally {
      await res.body?.cancel();
    }
  });
});
