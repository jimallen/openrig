import { jsonBody } from "./json-body.js";
import { statSync } from "node:fs";
import type { Hono, Context } from "hono";
import { createRouteApp } from "../middleware/json-body-error.js";
import { streamSSE } from "hono/streaming";
import type { EventBus } from "../domain/event-bus.js";
import type { WatchdogHistory } from "../domain/watchdog-history-log.js";
import {
  type WatchdogJobsRepository,
  type WatchdogJob,
  WatchdogJobsError,
} from "../domain/watchdog-jobs-repository.js";
import { parseWatchdogSpec } from "../domain/watchdog-policy-engine.js";

/** Preserve the stored spelling on the existing HTTP surface, including damaged rows. */
function jobResponse(job: WatchdogJob): Record<string, unknown> {
  const internal = new Set(["registeredAtText", "lastEvaluationAtText", "lastFireAtText", "lastActionableAtText",
    "lastEvaluationUnreadable", "lastEvaluationMatchesLastFire", "deliveryRetryDueAt", "deliveryRetryCount", "deliveryRetryAnchor"]);
  const rest = Object.fromEntries(Object.entries(job).filter(([key]) => !internal.has(key)));
  return { ...rest, registeredAt: job.registeredAtText, lastEvaluationAt: job.lastEvaluationAtText,
    lastFireAt: job.lastFireAtText, lastActionableAt: job.lastActionableAtText };
}

/**
 * Watchdog HTTP routes (PL-004 Phase C). Backs `rig watchdog` CLI verb.
 *
 * Per Phase A R1 SSE route-order lesson: SSE/static routes mounted
 * BEFORE the bare-param /:job_id catchall so the literal `/sse` and
 * literal action paths win over the param route.
 *
 * Endpoints:
 *   POST /register          register a new watchdog job
 *   GET  /list              list all watchdog jobs (active + stopped + terminal)
 *   GET  /sse               SSE stream of watchdog.* events
 *   GET  /:job_id           show one job
 *   GET  /:job_id/status    job + recent history (compact summary)
 *   POST /:job_id/stop      operator stop
 */
// Known policy keys remain unknown until the type checks in the route.
type WatchdogContext = Record<string, unknown> & Partial<Record<"watched_file" | "threshold_bytes" | "requires", unknown>>;

export function watchdogRoutes(deps?: {
  seatTranscripts: Pick<import("../domain/seat/seat-reader.js").SeatReader, "transcriptOfOccupant">;
  sessionRecords: Pick<import("../domain/session-records.js").SessionRecords, "currentGenerationOfSessionName">;
}): Hono {
  const app = createRouteApp();

  function getJobsRepo(c: Context): WatchdogJobsRepository {
    const jobs = c.get("watchdogJobsRepo");
    if (!jobs) throw new Error("watchdogJobsRepo is not wired into this app");
    return jobs;
  }
  function getHistoryLog(c: Context): WatchdogHistory {
    const history = c.get("watchdogHistoryLog");
    if (!history) throw new Error("watchdogHistoryLog is not wired into this app");
    return history;
  }
  function getEventBus(c: Context): EventBus {
    return c.get("eventBus");
  }

  function errorResponse(
    c: { json: (body: unknown, status?: number) => Response },
    err: unknown,
  ): Response {
    if (err instanceof WatchdogJobsError) {
      const status =
        err.code === "job_not_found" ? 404
        : err.code === "policy_unknown" ? 400
        : err.code === "policy_deferred_to_phase_d" ? 400
        : err.code === "interval_invalid" ? 400
        : err.code === "target_session_invalid" ? 400
        : err.code === "spec_invalid" ? 400
        : err.code === "context_usage_schema_missing" ? 400
        : err.code === "threshold_invalid" ? 400
        : err.code === "watched_file_unresolved" ? 400
        : err.code === "requires_job_not_found" ? 400
        : err.code === "job_terminal" ? 409
        : 500;
      return c.json(
        { error: err.code, message: err.message, ...(err.details ?? {}) },
        status,
      );
    }
    const message = err instanceof Error ? err.message : "internal error";
    return c.json({ error: "internal_error", message }, 500);
  }

  app.post("/register", async (c) => {
    const body = await jsonBody<{
        policy?: string;
        specYaml?: string;
        targetSession?: string;
        intervalSeconds?: number;
        activeWakeIntervalSeconds?: number;
        scanIntervalSeconds?: number;
        registeredBySession?: string;
        watchedFilePath?: string;
        thresholdBytes?: number;
        requiresJobId?: string;
      }>(c);
    if (!body.policy) return c.json({ error: "policy is required" }, 400);
    if (!body.specYaml) return c.json({ error: "specYaml is required" }, 400);
    if (!body.targetSession) return c.json({ error: "targetSession is required" }, 400);
    if (typeof body.intervalSeconds !== "number") {
      return c.json({ error: "intervalSeconds is required" }, 400);
    }
    if (!body.registeredBySession) return c.json({ error: "registeredBySession is required" }, 400);
    try {
      const jobsRepo = getJobsRepo(c);
      const context: WatchdogContext = parseWatchdogSpec(body.specYaml).context;
      const isContextUsageThreshold = body.policy === "context-usage-threshold";
      const specWatchedFile = typeof context.watched_file === "string"
        ? context.watched_file
        : null;
      const specThresholdBytes = typeof context.threshold_bytes === "number"
        ? context.threshold_bytes
        : null;
      const specRequiresJobId = typeof context.requires === "string"
        ? context.requires
        : null;
      let watchedFilePath = isContextUsageThreshold ? (body.watchedFilePath ?? specWatchedFile) : null;
      if (isContextUsageThreshold && !watchedFilePath) {
        if (!deps) throw new Error("watchdog seat transcript reader is not wired");
        watchedFilePath = deps.seatTranscripts.transcriptOfOccupant(body.targetSession, deps.sessionRecords.currentGenerationOfSessionName(body.targetSession));
      }
      if (isContextUsageThreshold) {
        try {
          if (!watchedFilePath || !statSync(watchedFilePath).isFile()) throw new Error("not a file");
        } catch {
          throw new WatchdogJobsError(
            "watched_file_unresolved",
            `no readable transcript file could be resolved for ${body.targetSession}`,
            { targetSession: body.targetSession, watchedFilePath },
          );
        }
      }
      const job = jobsRepo.register({
        policy: body.policy,
        specYaml: body.specYaml,
        targetSession: body.targetSession,
        intervalSeconds: body.intervalSeconds,
        activeWakeIntervalSeconds: body.activeWakeIntervalSeconds,
        scanIntervalSeconds: body.scanIntervalSeconds,
        registeredBySession: body.registeredBySession,
        watchedFilePath,
        thresholdBytes: isContextUsageThreshold
          ? (body.thresholdBytes ?? specThresholdBytes)
          : null,
        requiresJobId: isContextUsageThreshold
          ? (body.requiresJobId ?? specRequiresJobId)
          : null,
      });
      getEventBus(c).emit({
        type: "watchdog.job_registered",
        jobId: job.jobId,
        policy: job.policy,
        targetSession: job.targetSession,
        registeredBy: job.registeredBySession,
      });
      return c.json(jobResponse(job), 201);
    } catch (err) {
      return errorResponse(c, err);
    }
  });

  // GET /list — list all watchdog jobs.
  // Literal path before /:job_id (per Phase A R1 SSE route-order lesson).
  app.get("/list", (c) => {
    const jobs = getJobsRepo(c).listAll();
    return c.json(jobs.map(jobResponse));
  });

  // SSE for watchdog.* events. MUST precede /:job_id so the literal
  // path wins. Per Phase A R1 SSE route-order lesson.
  const sseHandler = (c: Parameters<typeof streamSSE>[0]) => {
    const eventBus = getEventBus(c);
    return streamSSE(c, async (stream) => {
      const unsubscribe = eventBus.subscribe((event) => {
        if (
          event.type !== "watchdog.evaluation_fired" &&
          event.type !== "watchdog.evaluation_skipped" &&
          event.type !== "watchdog.evaluation_terminal" &&
          event.type !== "watchdog.job_registered" &&
          event.type !== "watchdog.job_stopped"
        ) return;
        const sse = { id: String(event.seq), data: JSON.stringify(event) };
        stream.writeSSE(sse).catch(() => {});
      });
      try {
        await new Promise<void>((resolve) => stream.onAbort(() => resolve()));
      } finally {
        unsubscribe();
      }
    });
  };

  app.get("/sse", sseHandler);
  app.get("/watch", sseHandler);

  app.get("/:job_id/status", (c) => {
    const jobId = c.req.param("job_id");
    const job = getJobsRepo(c).getById(jobId);
    if (!job) return c.json({ error: "job_not_found", jobId }, 404);
    // OF-117: one entry with damaged notes is served flagged `unreadable`, not an HTTP 500 for the job's whole history.
    const recentHistory = getHistoryLog(c).listForJob(jobId, 20, "mark")
      .map((entry) => ({ ...entry, evaluatedAt: entry.evaluatedAt.text }));
    return c.json({ job: jobResponse(job), recentHistory });
  });

  app.post("/:job_id/stop", async (c) => {
    const jobId = c.req.param("job_id");
    const body: { reason?: string } = await jsonBody<{ reason?: string }>(c);
    try {
      const job = getJobsRepo(c).stop(jobId, body.reason ?? "operator_stopped");
      getEventBus(c).emit({
        type: "watchdog.job_stopped",
        jobId: job.jobId,
        reason: body.reason ?? "operator_stopped",
      });
      return c.json(jobResponse(job));
    } catch (err) {
      return errorResponse(c, err);
    }
  });

  app.get("/:job_id", (c) => {
    const jobId = c.req.param("job_id");
    const job = getJobsRepo(c).getById(jobId);
    if (!job) return c.json({ error: "job_not_found", jobId }, 404);
    return c.json(jobResponse(job));
  });

  return app;
}
