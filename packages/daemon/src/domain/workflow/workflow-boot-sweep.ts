// OPR.0.4.6.WF1 FR-4 (G5): the startup resume sweep — the workflow
// twin of the existing rig/session boot reconcile.
//
// Before this slice NOTHING re-examined in-flight workflow instances
// at daemon boot: a nudge lost to the commit-then-crash window stayed
// lost, keepalives armed in a prior process (or never armed, pre-WF-1)
// stayed dead, and a stuck instance surfaced nowhere. The sweep closes
// all three on every boot:
//
//   1. RE-ARM — every active|waiting instance gets its per-instance
//      keepalive ensured (idempotent; heals pre-WF-1 instances that
//      never had one).
//   2. LOST-NUDGE RECOVERY — a PENDING frontier packet whose
//      last_nudge_attempt is NULL was routed but never nudged (the
//      daemon died between the scribe commit and the post-commit
//      nudge — the exact FR-3 window). It is re-nudged NOW, not after
//      a threshold: the potato is provably alive on restart.
//   3. DEADLINE EVALUATION — the FR-2 evaluator runs over each
//      instance's frontier; overdue instances are surfaced (log line +
//      re-nudge with the stuck steering) — never silently parked.
//
// The sweep is observable: ONE summary line naming counts. Zero
// in-flight instances → a no-op (no state side effects).
//
// BR-2 holds: the sweep arms, nudges, and logs — it never advances an
// instance (project() stays the sole advance write path).

import type { Clock } from "../time-values.js";
import type { QueueRepository } from "../queue-repository.js";
import type { WatchdogJobsRepository } from "../watchdog-jobs-repository.js";
import type { WorkflowInstanceStore } from "./workflow-instance-store.js";
import { evaluateStepDeadline } from "./workflow-deadline.js";
import type { EnsureStuckExceptionItem } from "./workflow-exception-escalation.js";
import { ensureWorkflowKeepaliveArmed } from "./workflow-keepalive-arming.js";
import { DAEMON_EDG_ACTOR } from "./workflow-guarded-exec-policy.js";
import type { ProjectStepInput, ProjectStepResult } from "./workflow-projector.js";
import type { WorkflowSpecCache } from "./workflow-spec-cache.js";

export interface WorkflowBootSweepResult {
  instancesSwept: number;
  keepalivesArmed: number;
  lostNudgesReissued: number;
  stuckSurfaced: number;
  /** OPR.0.4.6.WF5 FR-2 class (b): stuck exception items created this
   *  sweep (deduped re-detections not counted). */
  exceptionItemsCreated: number;
  /** EDG P3c (BR-2): orphaned `daemon:edg` guarded_exec packets recovered via `project()` without re-execution. */
  orphanedGuardedExecRecovered?: number;
  /** OF-117: in-flight instances left out of this sweep because their saved JSON columns are damaged, with the columns.
   *  Present only when there were any. They are NOT swept (no keepalive, nudge or deadline decision on an unreadable
   *  frontier); the rest of the instances are. */
  unreadableInstances?: { instanceId: string; columns: string[] }[];
}

export interface WorkflowBootSweepDeps {
  instanceStore: WorkflowInstanceStore;
  queueRepo: QueueRepository;
  watchdogJobsRepo: WatchdogJobsRepository;
  log?: (line: string) => void;
  clock: Clock;
  /** OPR.0.4.6.WF5 FR-2 class (b): when supplied, a non-healthy deadline
   *  verdict ENSURES the durable exception item at detection time (the
   *  crash-surviving never-lost leg — re-detection re-creates a missed
   *  item). Optional so pre-WF-5 embedders keep working; startup wires
   *  the real closure. Failures are non-fatal to the sweep. */
  ensureStuckExceptionItem?: EnsureStuckExceptionItem | undefined;
  reconcileStuckExceptions?: () => number;
  /** EDG P3c (BR-2): spec lookup + project() callback for fail-closed boot recovery of orphaned `daemon:edg` packets (never re-executes commands). */
  specCache?: WorkflowSpecCache | undefined;
  projectStep?: ((input: ProjectStepInput) => Promise<ProjectStepResult>) | undefined;
}

export async function runWorkflowBootSweep(
  deps: WorkflowBootSweepDeps,
): Promise<WorkflowBootSweepResult> {
  const ignoreLog = (): void => undefined;
  const log = deps.log ?? ignoreLog;
  const now = new Date(deps.clock.now());
  const exceptionsClosed = deps.reconcileStuckExceptions?.() ?? 0;
  if (exceptionsClosed) log(`workflow boot sweep: ${String(exceptionsClosed)} resolved overdue exception item(s) closed`);
  const inFlight = [
    ...deps.instanceStore.listByStatus("active", "mark"),
    ...deps.instanceStore.listByStatus("waiting", "mark"),
  ];
  const unreadableInstances = inFlight.flatMap((instance) =>
    instance.unreadable ? [{ instanceId: instance.instanceId, columns: instance.unreadable }] : [],
  );
  for (const skipped of unreadableInstances) log(`workflow boot sweep: instance ${skipped.instanceId} skipped: its saved ${skipped.columns.join(", ")} is not readable JSON (repair or remove the row)`);
  const instances = inFlight.filter((instance) => !instance.unreadable);
  const result: WorkflowBootSweepResult = {
    instancesSwept: instances.length,
    keepalivesArmed: 0,
    lostNudgesReissued: 0,
    stuckSurfaced: 0,
    exceptionItemsCreated: 0,
    ...(unreadableInstances.length > 0 ? { unreadableInstances } : {}),
  };
  if (instances.length === 0) {
    log("workflow boot sweep: 0 in-flight instances (no-op)");
    return result;
  }

  for (const rawInstance of instances) {
    let instance = rawInstance;
    let packets = instance.currentFrontier
      .map((id) => deps.queueRepo.getById(id))
      .filter((p): p is NonNullable<typeof p> => p != null);

    // 0. EDG P3c (BR-2) crash recovery: any frontier packet owned by `daemon:edg` left `in-progress` or `pending`
    //    across a daemon restart MUST fail closed via `project()` with `default_exit` and explicit evidence —
    //    NEVER silently re-executing non-idempotent commands and NEVER mutating state outside `project()`.
    if (deps.projectStep) {
      const orphanedEdg = packets.filter(
        (p) => p.destinationSession === DAEMON_EDG_ACTOR && (p.state === "in-progress" || p.state === "pending"),
      );
      if (orphanedEdg.length > 0) {
        const specRow = deps.specCache?.getByNameVersion(instance.workflowName, instance.workflowVersion) ?? null;
        for (const orphan of orphanedEdg) {
          const binding = deps.instanceStore.getFrontierBinding(instance.instanceId, orphan.qitemId);
          const stepId = binding?.stepId ?? (instance.currentFrontier.length === 1 ? instance.currentStepId : null);
          const step = stepId ? specRow?.spec.steps.find((s) => s.id === stepId) : undefined;
          const recoveryExit = step?.guarded_exec?.default_exit ?? "failed";
          await deps.projectStep({
            instanceId: instance.instanceId,
            currentPacketId: orphan.qitemId,
            exit: recoveryExit,
            actorSession: DAEMON_EDG_ACTOR,
            identityProvenance: null,
            resultNote: "daemon_restarted_mid_guarded_exec",
            closureEvidence: {
              recovery_reason: "daemon_restarted_mid_guarded_exec",
              step_id: stepId,
            },
          });
          result.orphanedGuardedExecRecovered = (result.orphanedGuardedExecRecovered ?? 0) + 1;
          log(
            `workflow boot sweep: recovered orphaned daemon:edg packet ${orphan.qitemId} on instance ${instance.instanceId} (step ${stepId ?? "?"}) via project(exit=${recoveryExit})`,
          );
        }
        const refreshed = deps.instanceStore.getById(instance.instanceId);
        if (!refreshed || (refreshed.status !== "active" && refreshed.status !== "waiting")) {
          continue;
        }
        instance = refreshed;
        packets = instance.currentFrontier
          .map((id) => deps.queueRepo.getById(id))
          .filter((p): p is NonNullable<typeof p> => p != null);
      }
    }

    // 1. Re-arm liveness. Packet-addressed graphs get one job per live
    // frontier packet; legacy serial instances retain one instance job.
    const boundPackets = packets.filter((packet) =>
      deps.instanceStore.getFrontierBinding(instance.instanceId, packet.qitemId) !== null,
    );
    const keepaliveTargets = boundPackets.length > 0
      ? boundPackets.map((packet) => ({ owner: packet.destinationSession, packetId: packet.qitemId }))
      : [{ owner: packets[0]?.destinationSession ?? instance.createdBySession, packetId: undefined }];
    for (const target of keepaliveTargets) {
      if (!target.owner.includes("@")) continue;
      const armed = ensureWorkflowKeepaliveArmed(deps.watchdogJobsRepo, {
        instanceId: instance.instanceId,
        packetId: target.packetId,
        targetSession: target.owner,
        registeredBySession: instance.createdBySession,
      });
      if (armed.newlyArmed) result.keepalivesArmed += 1;
    }

    // 2. Lost-nudge recovery: routed-but-never-nudged pending packets (skip synthetic daemon:edg packets).
    for (const packet of packets) {
      if (packet.destinationSession === DAEMON_EDG_ACTOR) continue;
      if (packet.state === "pending" && packet.lastNudgeAttempt === null) {
        result.lostNudgesReissued += 1;
        await deps.queueRepo.maybeNudge(
          packet.qitemId,
          packet.destinationSession,
          undefined,
          instance.createdBySession,
        );
      }
    }

    // 3. Deadline evaluation (derived; the unclaimed frontier is a
    // FIRST-CLASS case here — never invisible to an in-progress-only
    // scan like findOverdue).
    const verdicts = packets.length > 0
      ? packets.map((packet) => {
          const binding = deps.instanceStore.getFrontierBinding(instance.instanceId, packet.qitemId);
          return evaluateStepDeadline(
            { ...instance, currentFrontier: [packet.qitemId], currentStepId: binding?.stepId ?? instance.currentStepId },
            [packet],
            now,
          );
        })
      : [evaluateStepDeadline(instance, packets, now)];
    for (const verdict of verdicts) {
      if (verdict.state === "healthy" || !verdict.evidence) continue;
      result.stuckSurfaced += 1;
      log(
        `workflow boot sweep: instance ${instance.instanceId} STUCK (${verdict.state}) — step ${verdict.evidence.stepId ?? "?"}, packet ${verdict.evidence.packetId}, owner ${verdict.evidence.ownerSession}, anchor ${verdict.evidence.anchor}@${verdict.evidence.anchorAt}, overdue ${String(verdict.evidence.overdueBySeconds)}s`,
      );
      // Re-nudge the overdue owner (skip synthetic daemon:edg packets).
      if (verdict.evidence.ownerSession !== DAEMON_EDG_ACTOR) {
        await deps.queueRepo.maybeNudge(
          verdict.evidence.packetId,
          verdict.evidence.ownerSession,
          undefined,
          instance.createdBySession,
        );
      }
      // OPR.0.4.6.WF5 FR-2 class (b): ensure the durable exception item
      // at detection. Non-fatal: an item failure must not break the
      // sweep's other legs (the next pass re-detects — the guarantee).
      if (deps.ensureStuckExceptionItem) {
        try {
          const ensured = await deps.ensureStuckExceptionItem({
            workflowName: instance.workflowName,
            workflowVersion: instance.workflowVersion,
            createdBySession: instance.createdBySession,
            verdict,
          });
          if (ensured.outcome === "created") result.exceptionItemsCreated += 1;
        } catch (err) {
          log(
            `workflow boot sweep: exception-item ensure failed (non-fatal) for ${instance.instanceId}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    }
  }

  log(
    `workflow boot sweep: ${String(result.instancesSwept)} in-flight instance(s) — ${String(result.keepalivesArmed)} keepalive(s) armed, ${String(result.lostNudgesReissued)} lost nudge(s) reissued, ${String(result.stuckSurfaced)} stuck surfaced, ${String(result.exceptionItemsCreated)} exception item(s) created`,
  );
  return result;
}
