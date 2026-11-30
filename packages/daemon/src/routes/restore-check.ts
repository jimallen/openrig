import type { StartupReadPorts } from "../domain/seat-startup-records.js";
import type { EventBus } from "../domain/event-bus.js";
import type { RigEventLog } from "../domain/rig-event-log.js";
import type { NativeProcessLister } from "../domain/native-process-lineage.js";
import type { QueueRepository } from "../domain/queue-repository.js";
import { Hono } from "hono";
import { STARTUP_FROM_FORMS, parseStartupFrom, type SeatStartupSpecReader, type StartupFrom } from "../domain/seat-startup-source.js";
import type { SessionRecords } from "../domain/session-records.js";
import type { RuntimeAdapter } from "../domain/runtime-adapter.js";
import { seatInventoryOf } from "./seat-inventory-of.js";
import type { TmuxAdapter } from "../adapters/tmux.js";
import type { RigRepository } from "../domain/rig-repository.js";
import type { SnapshotRepository } from "../domain/snapshot-repository.js";
import { logicalId as mintLogicalId } from "../domain/logical-id.js";
import { createRestoreCheckService } from "../adapters/restore-check-composition.js";
export { createRestoreCheckService, RESTORE_CHECK_PROBE_TIMEOUT_MS } from "../adapters/restore-check-composition.js";

function getDeps(c: { get(key: string): unknown }): {
  rigRepo: RigRepository;
  queueRepo: QueueRepository | undefined;
  snapshotRepo: SnapshotRepository;
  eventLog: RigEventLog;
} {
  return {
    rigRepo: c.get("rigRepo") as RigRepository,
    queueRepo: c.get("queueRepo") as QueueRepository | undefined,
    snapshotRepo: c.get("snapshotRepo") as SnapshotRepository,
    eventLog: (c.get("eventBus") as EventBus).eventLog,
  };
}

export const restoreCheckRoutes = new Hono();

// GET /api/restore-check?rig=<name>&noQueue=true&noHooks=true&compact=1
restoreCheckRoutes.get("/", async (c) => {
  const deps = getDeps(c);
  const rigFilter = c.req.query("rig") ?? undefined;
  const noQueue = c.req.query("noQueue") === "true";
  const noHooks = c.req.query("noHooks") === "true";
  const compact = c.req.query("compact") === "1";
  // OPR.0.4.0.29 FR-2: --ready stays compact but INCLUDES ready-seat detail.
  const includeReady = c.req.query("ready") === "1";

  // OF-32 follow-up: `fresh=a,b` predicts `rig up --existing --fresh a b`; `startupFrom` is its `--startup-from`.
  const freshLogicalIds = (c.req.query("fresh") ?? "").split(",").map((id) => id.trim()).filter((id) => id.length > 0).map((id) => mintLogicalId(id));
  // A restore targets one rig (`rig up <rig> --fresh <seats>`); a seat name is looked up in the rigs being checked, so
  // without a rig filter another rig's seat of the same name would be predicted (and turn red) too.
  if (freshLogicalIds.length > 0 && !rigFilter) {
    return c.json({ error: "fresh needs rig=<name>: a restore targets one rig, and the same seat name in another rig would be predicted too.", code: "fresh_requires_rig" }, 400);
  }
  const startupFromQuery = c.req.query("startupFrom");
  const startupFrom: StartupFrom | undefined = startupFromQuery === undefined ? undefined : parseStartupFrom(startupFromQuery) ?? undefined;
  if (startupFromQuery !== undefined && startupFrom === undefined) {
    return c.json({ error: `startupFrom must be ${STARTUP_FROM_FORMS}.`, code: "invalid_startup_from" }, 400);
  }

  try {
    const service = createRestoreCheckService(deps.rigRepo, (c.get("sessionRegistry" as never) as import("../domain/session-registry.js").SessionRegistry).sessionRecords, seatInventoryOf(c), deps.snapshotRepo, deps.eventLog, c.get("tmuxAdapter" as never) as TmuxAdapter | undefined, {
      runtimeAdapters: (c.get("runtimeAdapters" as never) as Record<string, RuntimeAdapter> | undefined) ?? {},
      specReader: (c.get("podInstantiator" as never) as SeatStartupSpecReader | undefined) ?? null,
      listProcesses: c.get("listProcesses" as never) as NativeProcessLister | undefined,
      sessionRecords: c.get("sessionRecords" as never) as SessionRecords | undefined,
      startupStore: c.get("startupReadPorts" as never) as StartupReadPorts,
      continuityStates: c.get("continuityStates" as never) as import("../domain/continuity-states.js").ContinuityStates,
      queueItems: deps.queueRepo?.itemReads,
    });
    const result = await service.checkWithLiveness({
      rig: rigFilter, noQueue, noHooks, compact, includeReady,
      ...(freshLogicalIds.length > 0 ? { freshLogicalIds } : {}),
      ...(startupFrom ? { startupFrom } : {}),
    });

    if (compact) {
      const compactResult = {
        verdict: result.verdict,
        readiness: result.readiness,
        counts: result.counts,
        classCounts: result.classCounts,
        rigs: result.rigs.map((r) => ({
          rigId: r.rigId,
          rigName: r.rigName,
          status: r.status,
          verdict: r.verdict,
          expectedNodes: r.expectedNodes,
          runningReadyNodes: r.runningReadyNodes,
          blockedNodes: r.blockedNodes,
          caveatNodes: r.caveatNodes,
        })),
        // --ready (ready=1) keeps the ready-seat checks in compact mode;
        // default compact drops the green (ready) checks for token safety.
        checks: includeReady ? result.checks : result.checks.filter((ch) => ch.status !== "green"),
        recovery: {
          status: result.recovery.status,
          summary: result.recovery.summary,
          actions: result.recovery.actions,
          blocked: result.recovery.blocked,
        },
      };
      return c.json(compactResult);
    }

    return c.json(result);
  } catch (err) {
    const evidence = `Service error: ${err instanceof Error ? err.message : String(err)}`;

    return c.json({
      verdict: "unknown",
      readiness: {
        status: "unknown",
        reason: "unknown_probe_state",
        blockingRigCount: 0,
        caveatRigCount: 0,
        unknownRigCount: 0,
      },
      continuity: {
        status: "not_proven",
        evidence: "Strict same-session/provider-context resume is not verified by restore-check v1.",
        provenCapabilities: [],
        unprovenCapabilities: ["provider_session_resume", "context_window_preservation", "interrupted_work_functional_resume"],
      },
      rigs: [],
      hostInfra: {
        status: "unknown",
        evidence: "Host bootstrap/autostart source could not be inspected because restore-check route failed",
      },
      recovery: {
        status: "unknown",
        summary: "Recovery status could not be inspected because the restore-check route failed.",
        actions: [],
        blocked: [],
        unknown: [{
          scope: "host",
          reason: evidence,
        }],
      },
      counts: { red: 0, yellow: 0, green: 0 },
      checks: [{
        check: "probe.error",
        status: "red",
        evidence,
        remediation: "Check daemon logs with: rig daemon logs",
      }],
      repairPacket: [{
        step: 1,
        command: "Check daemon logs with: rig daemon logs",
        rationale: evidence,
        safe: true,
        blocking: true,
      }],
    }, 500);
  }
});
