// workspaces-pocg.9.66 (S20, U9 Slice 3): SQLite adapter for WorkflowRuntimeCommitter.
// Owns the 5 multi-aggregate SQLite transactions for WorkflowRuntime (instantiation, stuck-exception
// closure, abort, linear/DAG resume, and route) so domain/workflow/workflow-runtime.ts holds zero
// EventBus.withNotifyEnvelope, EventBus.persistWithinTransaction, or in-txn queue write calls.
import type Database from "better-sqlite3";
import type { QueueRepository } from "../domain/queue-repository.js";
import type { PersistedEvent } from "../domain/rig-event-types.js";
import type { WatchdogJobsRepository } from "../domain/watchdog-jobs-repository.js";
import { requireWorkflowInstanceVersion, type WorkflowInstanceStore } from "../domain/workflow/workflow-instance-store.js";
import {
  disarmAllWorkflowKeepalives,
  disarmWorkflowKeepalive,
  ensureWorkflowKeepaliveArmed,
} from "../domain/workflow/workflow-keepalive-arming.js";
import type {
  StuckExceptionClosuresCommit,
  WorkflowAbortCommit,
  WorkflowInstantiationCommit,
  WorkflowInstantiationCommitResult,
  WorkflowResumeCommit,
  WorkflowResumeCommitResult,
  WorkflowRouteCommit,
  WorkflowRouteCommitResult,
  WorkflowRuntimeCommitter,
} from "../domain/workflow/workflow-runtime-committer.js";
import type { WorkflowStepTrailLog } from "../domain/workflow/workflow-step-trail-log.js";
import { appendEventInTransaction } from "./sqlite-rig-event-log.js";

export class SqliteWorkflowRuntimeCommitter implements WorkflowRuntimeCommitter {
  private readonly db: Database.Database;
  private readonly queueRepo: QueueRepository;
  private readonly instanceStore: WorkflowInstanceStore;
  private readonly trailLog: WorkflowStepTrailLog;
  private readonly watchdogJobsRepo: WatchdogJobsRepository | undefined;
  constructor(
    db: Database.Database,
    queueRepo: QueueRepository,
    instanceStore: WorkflowInstanceStore,
    trailLog: WorkflowStepTrailLog,
    watchdogJobsRepo?: WatchdogJobsRepository,
  ) {
    this.db = db;
    this.queueRepo = queueRepo;
    this.instanceStore = instanceStore;
    this.trailLog = trailLog;
    this.watchdogJobsRepo = watchdogJobsRepo;
  }

  commitInstantiation(commit: WorkflowInstantiationCommit): WorkflowInstantiationCommitResult {
    return this.db.transaction((): WorkflowInstantiationCommitResult => {
      const persistedEvents: PersistedEvent[] = [];
      const instance = this.instanceStore.create(commit.createInstance);
      const created = this.queueRepo.createWithinTransaction({
        qitemId: commit.entryPacket.qitemId,
        sourceSession: commit.entryPacket.sourceSession,
        destinationSession: commit.entryPacket.destinationSession,
        body: commit.entryPacket.body,
        priority: commit.entryPacket.priority,
        tier: commit.entryPacket.tier,
        tags: commit.entryPacket.tags,
        summary: commit.entryPacket.summary,
        evidenceRef: commit.entryPacket.evidenceRef,
        identityProvenance: commit.entryPacket.identityProvenance,
      });
      persistedEvents.push(created.persistedEvent);

      if (commit.bindFrontierStepId) {
        this.instanceStore.bindFrontierPacket({
          instanceId: instance.instanceId,
          packetId: created.qitemId,
          stepId: commit.bindFrontierStepId,
        });
      }

      if (commit.gatePark) {
        const parked = this.queueRepo.updateWithinTransaction({
          qitemId: created.qitemId,
          actorSession: commit.gatePark.actorSession,
          identityProvenance: commit.gatePark.identityProvenance,
          viaDaemonInternal: true,
          state: commit.gatePark.packetState,
          closureReason: commit.gatePark.closureReason,
          closureTarget: commit.gatePark.blockedOn,
          blockedOn: commit.gatePark.blockedOn,
          transitionNote: commit.gatePark.transitionNote,
        });
        persistedEvents.push(parked.persistedEvent);
      }

      this.instanceStore.updateFrontier(instance.instanceId, [created.qitemId], commit.initialStatus, {
        expectedVersion: requireWorkflowInstanceVersion(instance),
      });

      if (this.watchdogJobsRepo) {
        ensureWorkflowKeepaliveArmed(this.watchdogJobsRepo, {
          instanceId: instance.instanceId,
          targetSession: commit.keepalive.targetSession,
          registeredBySession: commit.keepalive.registeredBySession,
          packetId: commit.keepalive.packetId,
        });
      }

      persistedEvents.push(appendEventInTransaction(this.db, commit.event));
      return {
        instanceId: instance.instanceId,
        entryPacket: {
          qitemId: created.qitemId,
          destinationSession: created.destinationSession,
          nudge: created.nudge,
        },
        persistedEvents,
      };
    })();
  }

  commitStuckExceptionClosures(prepare: () => StuckExceptionClosuresCommit): readonly PersistedEvent[] {
    return this.db.transaction((): PersistedEvent[] => {
      const commit = prepare();
      if (commit.closures.length === 0) return [];
      const persistedEvents: PersistedEvent[] = [];
      for (const item of commit.closures) {
        const updated = this.queueRepo.updateWithinTransaction({
          qitemId: item.qitemId,
          actorSession: item.actorSession,
          // workspaces-81xl (Y3): daemon-initiated overdue resolution never inherits the creator's provenance.
          identityProvenance: null,
          viaDaemonInternal: true,
          state: item.packetState,
          closureReason: item.closureReason,
          transitionNote: item.transitionNote,
        });
        persistedEvents.push(updated.persistedEvent);
      }
      return persistedEvents;
    })();
  }

  commitAbort(prepare: () => WorkflowAbortCommit): readonly PersistedEvent[] {
    return this.db.transaction((): PersistedEvent[] => {
      const commit = prepare();
      const persistedEvents: PersistedEvent[] = [];
      const closedPacketIds: string[] = [];
      for (const packet of commit.packets) {
        const closed = this.queueRepo.updateWithinTransaction({
          qitemId: packet.packetId,
          actorSession: commit.actorSession,
          identityProvenance: commit.identityProvenance,
          viaWorkflowVerb: true,
          state: commit.packetState,
          transitionNote: commit.transitionNote,
        });
        persistedEvents.push(closed.persistedEvent);
        this.trailLog.record({
          instanceId: commit.instanceId,
          stepId: packet.stepId,
          stepRole: packet.stepRole,
          closedAt: commit.closedAt,
          closureReason: commit.closureReason,
          closureEvidence: { abort: { reason: commit.reason, actorSession: commit.actorSession } },
          actorSession: commit.actorSession,
          identityProvenance: commit.identityProvenance,
          nextQitemId: null,
          priorQitemId: packet.packetId,
        });
        this.instanceStore.removeFrontierBinding(commit.instanceId, packet.packetId);
        closedPacketIds.push(packet.packetId);
      }
      this.instanceStore.updateFrontier(commit.instanceId, [], commit.instanceStatus, {
        currentStepId: commit.currentStepId,
        completedAt: commit.closedAt,
        expectedVersion: commit.expectedVersion,
        lastContinuationDecision: {
          action: "abort",
          actorSession: commit.actorSession,
          reason: commit.reason,
          closedPacketIds,
        },
      });
      if (this.watchdogJobsRepo) {
        disarmAllWorkflowKeepalives(
          this.watchdogJobsRepo,
          commit.instanceId,
          `workflow_aborted: ${commit.reason}`,
        );
      }
      persistedEvents.push(appendEventInTransaction(this.db, commit.event));
      return persistedEvents;
    })();
  }

  commitResume(prepare: () => WorkflowResumeCommit): WorkflowResumeCommitResult {
    return this.db.transaction((): WorkflowResumeCommitResult => {
      const commit = prepare();
      const persistedEvents: PersistedEvent[] = [];
      const created = this.queueRepo.createWithinTransaction({
        qitemId: commit.redrivePacket.qitemId,
        sourceSession: commit.redrivePacket.sourceSession,
        destinationSession: commit.redrivePacket.destinationSession,
        body: commit.redrivePacket.body,
        priority: commit.redrivePacket.priority,
        tier: commit.redrivePacket.tier,
        tags: commit.redrivePacket.tags,
        chainOfRecord: commit.redrivePacket.chainOfRecord,
        identityProvenance: commit.identityProvenance,
      });
      persistedEvents.push(created.persistedEvent);
      this.queueRepo.stageWakeIntent(
        created.qitemId,
        commit.actorSession,
        created.destinationSession,
        commit.identityProvenance,
        created.nudge,
      );

      if (commit.frontierBinding) {
        this.instanceStore.bindFrontierPacket({
          instanceId: commit.instanceId,
          packetId: created.qitemId,
          stepId: commit.frontierBinding.stepId,
          branchDrive: commit.frontierBinding.branchDrive,
          hopCount: commit.frontierBinding.hopCount,
          hopsBaseline: commit.frontierBinding.hopsBaseline,
        });
      }

      if (commit.resolveOccurrence) {
        this.instanceStore.resolveFailureOccurrence(
          commit.instanceId,
          commit.resolveOccurrence.occurrenceId,
          created.qitemId,
          commit.resolveOccurrence.decision,
        );
      }

      for (const exc of commit.closeExceptionPackets) {
        const closed = this.queueRepo.updateWithinTransaction({
          qitemId: exc.qitemId,
          actorSession: commit.actorSession,
          identityProvenance: commit.identityProvenance,
          viaDaemonInternal: true,
          state: exc.packetState,
          closureReason: exc.closureReason,
          transitionNote: exc.transitionNote,
        });
        persistedEvents.push(closed.persistedEvent);
      }

      const postBindings = commit.frontierBinding
        ? this.instanceStore.listFrontierBindings(commit.instanceId)
        : [];
      const currentStepId = commit.frontierUpdate.decideCurrentStepId(postBindings);

      this.instanceStore.updateFrontier(commit.instanceId, commit.frontierUpdate.nextFrontier, commit.instanceStatus, {
        currentStepId,
        expectedVersion: commit.expectedVersion,
        resumeStamp: {
          resumeCount: commit.frontierUpdate.resumeCount,
          hopsBaseline: commit.frontierUpdate.hopsBaseline,
        },
        ...(commit.frontierUpdate.lastContinuationDecision
          ? { lastContinuationDecision: commit.frontierUpdate.lastContinuationDecision }
          : {}),
      });

      if (this.watchdogJobsRepo) {
        ensureWorkflowKeepaliveArmed(this.watchdogJobsRepo, {
          instanceId: commit.instanceId,
          packetId: commit.keepalive.packetId,
          targetSession: commit.keepalive.targetSession,
          registeredBySession: commit.actorSession,
        });
      }

      persistedEvents.push(appendEventInTransaction(this.db, commit.event));
      return {
        createdPacket: {
          qitemId: created.qitemId,
          destinationSession: created.destinationSession,
          nudge: created.nudge,
        },
        exceptionItemsClosed: commit.closeExceptionPackets.length,
        persistedEvents,
      };
    }).immediate();
  }

  commitRoute(prepare: () => WorkflowRouteCommit): WorkflowRouteCommitResult {
    return this.db.transaction((): WorkflowRouteCommitResult => {
      const commit = prepare();
      const persistedEvents: PersistedEvent[] = [];
      const closed = this.queueRepo.updateWithinTransaction({
        qitemId: commit.oldPacketId,
        actorSession: commit.actorSession,
        identityProvenance: commit.identityProvenance,
        viaWorkflowVerb: true,
        state: commit.closeOldPacket.packetState,
        closureReason: commit.closeOldPacket.closureReason,
        closureTarget: commit.toSession,
        handedOffTo: commit.toSession,
        transitionNote: commit.closeOldPacket.transitionNote,
      });
      persistedEvents.push(closed.persistedEvent);

      const created = this.queueRepo.createWithinTransaction({
        qitemId: commit.newPacket.qitemId,
        sourceSession: commit.newPacket.sourceSession,
        destinationSession: commit.newPacket.destinationSession,
        body: commit.newPacket.body,
        priority: commit.newPacket.priority,
        tier: commit.newPacket.tier,
        tags: commit.newPacket.tags,
        chainOfRecord: commit.newPacket.chainOfRecord,
        summary: commit.newPacket.summary,
        evidenceRef: commit.newPacket.evidenceRef,
        targetRepo: commit.newPacket.targetRepo,
        identityProvenance: commit.identityProvenance,
      });
      persistedEvents.push(created.persistedEvent);

      this.queueRepo.stageWakeIntent(
        created.qitemId,
        commit.actorSession,
        created.destinationSession,
        commit.identityProvenance,
        created.nudge,
      );

      if (commit.repark) {
        const reparked = this.queueRepo.updateWithinTransaction({
          qitemId: created.qitemId,
          actorSession: commit.actorSession,
          identityProvenance: commit.identityProvenance,
          viaDaemonInternal: true,
          state: commit.repark.packetState,
          closureReason: commit.repark.closureReason,
          closureTarget: commit.repark.blockedOn,
          blockedOn: commit.repark.blockedOn,
          transitionNote: commit.repark.transitionNote,
          wakeAfterSeconds: commit.repark.wakeAfterSeconds,
          wakeMaxSeconds: commit.repark.wakeMaxSeconds,
          wakeMessage: commit.repark.wakeMessage,
        });
        persistedEvents.push(reparked.persistedEvent);
      }

      if (commit.rebindFrontier) {
        this.instanceStore.removeFrontierBinding(commit.instanceId, commit.oldPacketId);
        this.instanceStore.bindFrontierPacket({
          instanceId: commit.instanceId,
          packetId: created.qitemId,
          stepId: commit.rebindFrontier.stepId,
          branchDrive: commit.rebindFrontier.branchDrive,
          hopCount: commit.rebindFrontier.hopCount,
          hopsBaseline: commit.rebindFrontier.hopsBaseline,
        });
      }

      const rebound = this.instanceStore.listFrontierBindings(commit.instanceId);
      this.instanceStore.updateFrontier(commit.instanceId, commit.nextFrontier, commit.instanceStatus, {
        currentStepId: commit.decideCurrentStepId(rebound),
        expectedVersion: commit.expectedVersion,
      });

      if (this.watchdogJobsRepo) {
        disarmWorkflowKeepalive(
          this.watchdogJobsRepo,
          commit.instanceId,
          `workflow route: re-targeted to ${commit.toSession}`,
          commit.keepalivePacketScoped ? commit.oldPacketId : undefined,
        );
        ensureWorkflowKeepaliveArmed(this.watchdogJobsRepo, {
          instanceId: commit.instanceId,
          packetId: commit.keepalivePacketScoped ? created.qitemId : undefined,
          targetSession: commit.toSession,
          registeredBySession: commit.actorSession,
        });
      }

      persistedEvents.push(appendEventInTransaction(this.db, commit.event));

      // P34 (site :992): the W1 seam, LAST statement of this transaction.
      this.queueRepo.assertTerminalClosureHasIntent(commit.oldPacketId, created.qitemId, created.nudge);

      return {
        createdPacket: {
          qitemId: created.qitemId,
          destinationSession: created.destinationSession,
          nudge: created.nudge,
        },
        persistedEvents,
      };
    }).immediate();
  }
}
