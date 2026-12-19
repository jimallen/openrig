// workspaces-pocg.9.52 (Hex T2f S9): where the workflow runtime is composed over one SQLite connection. Connection identity is a composition fact,
// not a property of the domain service (the 9.51 rule): the runtime and its projector hold no handle. This function checks, in the order the
// runtime's constructor checked them, that every store the runtime runs inside its own transaction reads this connection, then builds the
// rig directory over it and constructs the runtime.
import type Database from "better-sqlite3";
import {
  WorkflowProjector,
  type DependencyGraphProjectionPlan,
  type LinearProjectionPlan,
  type ProjectedFailureException,
  type ProjectedGatePark,
  type ProjectedPacketClose,
  type WorkflowProjectionCommitResult,
  type WorkflowProjectionCommitter,
} from "../domain/workflow/workflow-projector.js";
import { WorkflowRuntime, type WorkflowRuntimeDeps } from "../domain/workflow/workflow-runtime.js";
import { QueueRepositoryError, type QueueRepository } from "../domain/queue-repository.js";
import type { WorkflowInstanceStore } from "../domain/workflow/workflow-instance-store.js";
import type { WorkflowStepTrailLog } from "../domain/workflow/workflow-step-trail-log.js";
import type { WatchdogJobsRepository } from "../domain/watchdog-jobs-repository.js";
import { disarmWorkflowKeepalive, ensureWorkflowKeepaliveArmed } from "../domain/workflow/workflow-keepalive-arming.js";
import { applyEdgSnapshot, type EdgGraphSnapshot, type EdgGraphStore } from "../domain/edg/ports.js";
import { DAEMON_EDG_ACTOR } from "../domain/workflow/workflow-guarded-exec-policy.js";
import type { IdentityProvenance } from "../domain/identity-provenance.js";
import type { PersistedEvent } from "../domain/rig-event-types.js";
import type { QitemId } from "../domain/qitem-id.js";
import { appendEventInTransaction } from "./sqlite-rig-event-log.js";
import { sqliteConnectionOf } from "./sqlite-connection-identity.js";
import { sqliteConnectionForSeatInventory } from "./sqlite-seat-inventory-facts.js";
import { SqliteWorkflowRigDirectory } from "./sqlite-workflow-rig-directory.js";
import { SqliteWorkflowRuntimeCommitter } from "./sqlite-workflow-runtime-committer.js";
import { nodeWorkflowGuidanceFiles } from "./node-workflow-guidance-files.js";
import { nodeLifecycleFiles } from "./node-lifecycle-files.js";

/**
 * Production SQLite adapter for `WorkflowProjectionCommitter` (workspaces-pocg.9.65, S19 / U9 Slice 2).
 * Owns the single SQLite transaction pairing transactional planning (`prepare()`), queue close/create/wake-intent,
 * frontier/trail/failure updates, keepalive arm/disarm, and `appendEventInTransaction` so `domain/workflow/workflow-projector.ts`
 * holds zero transaction seams or `EventBus.persistWithinTransaction` calls while preserving exact linear and DAG order.
 */
export class SqliteWorkflowProjectionCommitter implements WorkflowProjectionCommitter {
  private readonly db: Database.Database;
  private readonly queueRepo: QueueRepository;
  private readonly instanceStore: WorkflowInstanceStore;
  private readonly trailLog: WorkflowStepTrailLog;
  private readonly watchdogJobsRepo: WatchdogJobsRepository | undefined;
  private readonly edgGraphStore: EdgGraphStore | undefined;
  constructor(
    db: Database.Database,
    queueRepo: QueueRepository,
    instanceStore: WorkflowInstanceStore,
    trailLog: WorkflowStepTrailLog,
    watchdogJobsRepo?: WatchdogJobsRepository,
    edgGraphStore?: EdgGraphStore,
  ) {
    this.db = db;
    this.queueRepo = queueRepo;
    this.instanceStore = instanceStore;
    this.trailLog = trailLog;
    this.watchdogJobsRepo = watchdogJobsRepo;
    this.edgGraphStore = edgGraphStore;
  }

  private persistEdgSnapshotInTxn(snapshot: EdgGraphSnapshot | undefined): void {
    if (!snapshot) return;
    if (!this.edgGraphStore) {
      throw new Error("WorkflowProjector: edgGraphStore not wired for guarded_exec CCS persistence");
    }
    const res = applyEdgSnapshot(this.edgGraphStore, snapshot);
    if (res.kind === "invalid") {
      throw new Error(`WorkflowProjector: invalid EDG snapshot during Txn 2 (${res.reason})`);
    }
    if (res.kind === "conflict") {
      throw new Error(`WorkflowProjector: EDG snapshot conflict during Txn 2 (${res.reason})`);
    }
  }

  private closePacket(plan: {
    readonly currentPacketId: QitemId;
    readonly actorSession: string;
    readonly identityProvenance: IdentityProvenance | null;
    readonly closePacket: ProjectedPacketClose;
  }) {
    return this.queueRepo.updateWithinTransaction({
      qitemId: plan.currentPacketId,
      actorSession: plan.actorSession,
      identityProvenance: plan.identityProvenance,
      viaWorkflowVerb: true,
      state: plan.closePacket.state,
      closureReason: plan.closePacket.closureReason,
      closureTarget: plan.closePacket.closureTarget,
      handedOffTo: plan.closePacket.handedOffTo,
      blockedOn: plan.closePacket.blockedOn,
      summary: plan.closePacket.summary,
      evidenceRef: plan.closePacket.evidenceRef,
      transitionNote: plan.closePacket.transitionNote,
      wakeMaxSeconds: plan.closePacket.wakeMaxSeconds,
      wakeProgressEvidence: plan.closePacket.wakeProgressEvidence,
      wakeAfterSeconds: plan.closePacket.wakeAfterSeconds,
      wakeMessage: plan.closePacket.wakeMessage,
    });
  }

  private parkGatePacket(
    actorSession: string,
    identityProvenance: IdentityProvenance | null,
    qitemId: QitemId,
    gatePark: ProjectedGatePark,
  ) {
    return this.queueRepo.updateWithinTransaction({
      qitemId,
      actorSession,
      identityProvenance,
      viaDaemonInternal: true,
      state: gatePark.packetState,
      closureReason: gatePark.closureReason,
      closureTarget: gatePark.blockedOn,
      blockedOn: gatePark.blockedOn,
      transitionNote: gatePark.transitionNote,
    });
  }

  private admitFailureException(
    exc: ProjectedFailureException,
    persistedEvents: PersistedEvent[],
  ): { qitemId: QitemId; destinationSession: string; nudge: boolean | undefined } {
    const createExceptionItem = (destination: string, tier: string) =>
      this.queueRepo.createWithinTransaction({
        sourceSession: exc.sourceSession,
        destinationSession: destination,
        body: exc.body,
        priority: exc.priority,
        tier,
        tags: exc.tags,
        summary: exc.summary,
        evidenceRef: exc.evidenceRef,
        chainOfRecord: exc.chainOfRecord,
        identityProvenance: exc.identityProvenance,
      });
    let createdException;
    try {
      createdException = createExceptionItem(exc.primaryDestination, exc.primaryTier);
    } catch (error) {
      if (!(error instanceof QueueRepositoryError) || error.code !== "unknown_destination_rig" || !exc.fallback) {
        throw error;
      }
      createdException = createExceptionItem(exc.fallback.resolveDestination(), exc.fallback.tier);
    }
    persistedEvents.push(createdException.persistedEvent);
    this.queueRepo.stageWakeIntent(
      createdException.qitemId,
      exc.sourceSession,
      createdException.destinationSession,
      exc.identityProvenance,
      createdException.nudge,
    );
    return {
      qitemId: createdException.qitemId,
      destinationSession: createdException.destinationSession,
      nudge: createdException.nudge,
    };
  }

  commitLinearProjection(prepare: () => LinearProjectionPlan): WorkflowProjectionCommitResult {
    return this.db.transaction((): WorkflowProjectionCommitResult => {
      const plan = prepare();
      const persistedEvents: PersistedEvent[] = [];
      const createdPackets: { qitemId: QitemId; destinationSession: string; nudge: boolean | undefined }[] = [];
      let failureExceptionWake: { qitemId: QitemId; destinationSession: string; nudge: boolean | undefined } | null = null;

      // 1. Close/update the current frontier packet.
      const queueUpdate = this.closePacket(plan);
      persistedEvents.push(queueUpdate.persistedEvent);

      // 2. Optionally create the next-step packet, stage wake intent, and park human gates.
      // Note: createdNext.persistedEvent is added to persistedEvents after workflow.step_closed
      // below to preserve the exact linear emittedEventTypes order while keeping DB seq order identical.
      let createdNext: ReturnType<QueueRepository["createWithinTransaction"]> | null = null;
      if (plan.nextPacket) {
        const pkt = plan.nextPacket;
        const createInput = {
          qitemId: pkt.qitemId,
          sourceSession: pkt.sourceSession,
          destinationSession: pkt.destinationSession,
          body: pkt.body,
          priority: pkt.priority,
          tier: pkt.tier,
          tags: pkt.tags,
          summary: pkt.summary,
          evidenceRef: pkt.evidenceRef,
          chainOfRecord: pkt.chainOfRecord,
          identityProvenance: pkt.identityProvenance,
          ...(pkt.nudge !== undefined ? { nudge: pkt.nudge } : {}),
        };
        if (pkt.daemonInProgress && pkt.destinationSession === DAEMON_EDG_ACTOR) {
          createdNext = this.queueRepo.createDaemonInProgressWithinTransaction({
            ...createInput,
            destinationSession: DAEMON_EDG_ACTOR,
          });
        } else {
          createdNext = this.queueRepo.createWithinTransaction(createInput);
          this.queueRepo.stageWakeIntent(
            createdNext.qitemId,
            plan.actorSession,
            createdNext.destinationSession,
            plan.identityProvenance,
            createdNext.nudge,
          );
        }
        if (pkt.gatePark) {
          const parked = this.parkGatePacket(plan.actorSession, plan.identityProvenance, createdNext.qitemId, pkt.gatePark);
          persistedEvents.push(parked.persistedEvent);
        }
        createdPackets.push({
          qitemId: createdNext.qitemId,
          destinationSession: createdNext.destinationSession,
          nudge: createdNext.nudge,
        });
      }

      // OPR.0.4.6.WF1 FR-1 proof seam: optional test-only mid-txn hold between queue writes and trail/frontier writes.
      const holdMs = plan.txnHoldMs ?? 0;
      if (holdMs > 0) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, holdMs);
      }

      // 3. Append step trail entry BEFORE updating instance frontier/status (exact linear order).
      this.trailLog.record({
        instanceId: plan.instanceId,
        stepId: plan.trailEntry.stepId,
        stepRole: plan.trailEntry.stepRole,
        closedAt: plan.trailEntry.closedAt,
        closureReason: plan.trailEntry.closureReason,
        closureEvidence: plan.trailEntry.closureEvidence,
        actorSession: plan.actorSession,
        identityProvenance: plan.identityProvenance,
        nextQitemId: plan.trailEntry.nextQitemId,
        priorQitemId: plan.currentPacketId,
      });

      // 3b. Optional atomic EDG graph + execution + daemon_workflow_step CCS persistence (EDG P3c Txn 2).
      this.persistEdgSnapshotInTxn(plan.edgSnapshot);

      // 4. Update instance frontier + status (guarded by expectedVersion).
      this.instanceStore.updateFrontier(
        plan.instanceId,
        plan.frontierUpdate.nextFrontier,
        plan.frontierUpdate.nextStatus,
        {
          bumpHopCount: plan.frontierUpdate.bumpHopCount,
          lastContinuationDecision: plan.frontierUpdate.lastContinuationDecision,
          completedAt: plan.frontierUpdate.completedAt,
          currentStepId: plan.frontierUpdate.currentStepId,
          expectedVersion: plan.frontierUpdate.expectedVersion,
        },
      );

      // 5. Optional instance-level keepalive arm/disarm.
      if (this.watchdogJobsRepo && plan.instanceKeepalive) {
        if (plan.instanceKeepalive.action === "arm") {
          ensureWorkflowKeepaliveArmed(this.watchdogJobsRepo, {
            instanceId: plan.instanceId,
            targetSession: plan.instanceKeepalive.targetSession,
            registeredBySession: plan.actorSession,
          });
        } else {
          disarmWorkflowKeepalive(
            this.watchdogJobsRepo,
            plan.instanceId,
            plan.instanceKeepalive.reason,
          );
        }
      }

      // 6. Persist workflow domain events in exact linear order: step_closed -> next_qitem_projected / terminal -> failureException.
      persistedEvents.push(appendEventInTransaction(this.db, plan.stepClosedEvent));
      if (createdNext && plan.nextPacket) {
        persistedEvents.push(createdNext.persistedEvent);
        persistedEvents.push(appendEventInTransaction(this.db, plan.nextPacket.projectedEvent));
      }
      if (plan.terminalEvent) {
        persistedEvents.push(appendEventInTransaction(this.db, plan.terminalEvent));
      }
      if (plan.failureException) {
        failureExceptionWake = this.admitFailureException(plan.failureException, persistedEvents);
      }

      // 7. P34 wake-intent invariant assertion (last statement of the transaction).
      if (createdNext) {
        this.queueRepo.assertTerminalClosureHasIntent(
          plan.currentPacketId,
          createdNext.qitemId,
          createdNext.nudge,
        );
      } else if (failureExceptionWake) {
        this.queueRepo.assertTerminalClosureHasIntent(
          plan.currentPacketId,
          failureExceptionWake.qitemId,
          failureExceptionWake.nudge,
        );
      }

      return { persistedEvents, createdPackets, failureExceptionWake };
    }).immediate();
  }

  commitDependencyGraphProjection(prepare: () => DependencyGraphProjectionPlan): WorkflowProjectionCommitResult {
    return this.db.transaction((): WorkflowProjectionCommitResult => {
      const plan = prepare();
      const persistedEvents: PersistedEvent[] = [];
      const createdPackets: { qitemId: QitemId; destinationSession: string; nudge: boolean | undefined }[] = [];
      let failureExceptionWake: { qitemId: QitemId; destinationSession: string; nudge: boolean | undefined } | null = null;

      // 1. Close/update the current frontier packet.
      const updated = this.closePacket(plan);
      persistedEvents.push(updated.persistedEvent);

      // 2. Optional DAG binding removal + per-packet keepalive disarm.
      if (plan.removeCurrentFrontierBinding) {
        this.instanceStore.removeFrontierBinding(plan.instanceId, plan.currentPacketId);
        if (plan.disarmPacketKeepaliveReason && this.watchdogJobsRepo) {
          disarmWorkflowKeepalive(
            this.watchdogJobsRepo,
            plan.instanceId,
            plan.disarmPacketKeepaliveReason,
            plan.currentPacketId,
          );
        }
      }

      // 3. Create successor packet(s), stage wake intent(s), optional gate park, binding, keepalive, and projected event.
      for (const pkt of plan.nextPackets) {
        const createInput = {
          qitemId: pkt.qitemId,
          sourceSession: pkt.sourceSession,
          destinationSession: pkt.destinationSession,
          body: pkt.body,
          priority: pkt.priority,
          tier: pkt.tier,
          tags: pkt.tags,
          summary: pkt.summary,
          evidenceRef: pkt.evidenceRef,
          chainOfRecord: pkt.chainOfRecord,
          identityProvenance: pkt.identityProvenance,
          ...(pkt.nudge !== undefined ? { nudge: pkt.nudge } : {}),
        };
        const created =
          pkt.daemonInProgress && pkt.destinationSession === DAEMON_EDG_ACTOR
            ? this.queueRepo.createDaemonInProgressWithinTransaction({
                ...createInput,
                destinationSession: DAEMON_EDG_ACTOR,
              })
            : this.queueRepo.createWithinTransaction(createInput);
        persistedEvents.push(created.persistedEvent);
        if (!(pkt.daemonInProgress && pkt.destinationSession === DAEMON_EDG_ACTOR)) {
          this.queueRepo.stageWakeIntent(
            created.qitemId,
            plan.actorSession,
            created.destinationSession,
            plan.identityProvenance,
            created.nudge,
          );
        }
        if (pkt.gatePark) {
          const parked = this.parkGatePacket(plan.actorSession, plan.identityProvenance, created.qitemId, pkt.gatePark);
          persistedEvents.push(parked.persistedEvent);
        }
        if (pkt.frontierBinding) {
          this.instanceStore.bindFrontierPacket({
            instanceId: plan.instanceId,
            packetId: created.qitemId,
            stepId: pkt.frontierBinding.stepId,
            branchDrive: pkt.frontierBinding.branchDrive,
            hopCount: pkt.frontierBinding.hopCount,
            hopsBaseline: pkt.frontierBinding.hopsBaseline,
          });
        }
        if (pkt.armPacketKeepalive && this.watchdogJobsRepo) {
          ensureWorkflowKeepaliveArmed(this.watchdogJobsRepo, {
            instanceId: plan.instanceId,
            packetId: created.qitemId,
            targetSession: pkt.destinationSession,
            registeredBySession: plan.actorSession,
          });
        }
        createdPackets.push({
          qitemId: created.qitemId,
          destinationSession: created.destinationSession,
          nudge: created.nudge,
        });
        persistedEvents.push(appendEventInTransaction(this.db, pkt.projectedEvent));
      }

      // 4. Optional failure occurrence + failure attention item (BEFORE updateFrontier, trailLog.record, and workflow events).
      if (plan.failureOccurrence) {
        this.instanceStore.recordFailureOccurrence({
          instanceId: plan.instanceId,
          failedPacketId: plan.currentPacketId,
          stepId: plan.failureOccurrence.stepId,
          branchDrive: plan.failureOccurrence.branchDrive,
          hopCount: plan.failureOccurrence.hopCount,
          hopsBaseline: plan.failureOccurrence.hopsBaseline,
          failureReason: plan.failureOccurrence.failureReason,
        });
        if (plan.failureException) {
          failureExceptionWake = this.admitFailureException(plan.failureException, persistedEvents);
        }
      }

      // 5. Post-write in-transaction reads for DAG frontier status and singleton step resolution.
      const unresolvedFailureCount = this.instanceStore.listFailureOccurrences(plan.instanceId, "unresolved").length;
      const frontierPacketStates = plan.nextFrontier.map((packetId) => this.queueRepo.getById(packetId)?.state ?? null);
      const nextBindings = this.instanceStore.listFrontierBindings(plan.instanceId);
      const postWrite = plan.decidePostWrite({
        unresolvedFailureCount,
        frontierPacketStates,
        nextBindings,
      });

      // 6. Update instance frontier/status BEFORE recording trail (exact DAG order).
      this.instanceStore.updateFrontier(
        plan.instanceId,
        plan.nextFrontier,
        postWrite.nextStatus,
        {
          bumpHopCount: plan.frontierMeta.bumpHopCount,
          currentStepId: postWrite.currentStepId,
          expectedVersion: plan.frontierMeta.expectedVersion,
          completedAt: postWrite.completedAt,
          lastContinuationDecision: plan.frontierMeta.lastContinuationDecision,
        },
      );
      this.trailLog.record({
        instanceId: plan.instanceId,
        stepId: plan.trailEntry.stepId,
        stepRole: plan.trailEntry.stepRole,
        closedAt: plan.trailEntry.closedAt,
        closureReason: plan.trailEntry.closureReason,
        closureEvidence: plan.trailEntry.closureEvidence,
        actorSession: plan.actorSession,
        identityProvenance: plan.identityProvenance,
        nextQitemId: plan.trailEntry.nextQitemId,
        priorQitemId: plan.currentPacketId,
      });
      this.persistEdgSnapshotInTxn(plan.edgSnapshot);

      // 7. Persist workflow domain events (step_closed, optional terminal).
      persistedEvents.push(appendEventInTransaction(this.db, plan.stepClosedEvent));
      if (postWrite.terminalEvent) {
        persistedEvents.push(appendEventInTransaction(this.db, postWrite.terminalEvent));
      }

      // 8. P34 wake-intent invariant assertion (last statement of the transaction).
      if (failureExceptionWake) {
        this.queueRepo.assertTerminalClosureHasIntent(
          plan.currentPacketId,
          failureExceptionWake.qitemId,
          failureExceptionWake.nudge,
        );
      }

      return { persistedEvents, createdPackets, failureExceptionWake };
    }).immediate();
  }
}

export type WorkflowCompositionDeps = Omit<WorkflowRuntimeDeps, "rigDirectory" | "buildProjector" | "buildRuntimeCommitter" | "guidanceFiles" | "lifecycleFiles"> & {
  /** The connection the runtime's transaction runs on. */
  db: Database.Database;
  /** EDG P3c: optional shared-connection EdgGraphStore for atomic Txn 2 `daemon_workflow_step` CCS persistence. */
  edgGraphStore?: EdgGraphStore | undefined;
  guidanceFiles?: WorkflowRuntimeDeps["guidanceFiles"];
  lifecycleFiles?: WorkflowRuntimeDeps["lifecycleFiles"];
  buildRuntimeCommitter?: WorkflowRuntimeDeps["buildRuntimeCommitter"];
};

/**
 * workspaces-fs3h: the projector composed over one connection. The projector runs role resolution (`prepare()`) and keepalive arming inside
 * the transaction on db (`SqliteWorkflowProjectionCommitter`), so its session names, watchdog jobs and inventory must read that connection. These
 * are the projector constructor's own checks before workspaces-pocg.9.52, moved here with their texts unchanged; the runtime composition below
 * builds its projector through this function.
 */
export function composeWorkflowProjector(db: Database.Database, ...parts: ConstructorParameters<typeof WorkflowProjector>): WorkflowProjector {
  const [rigDirectory, sessionNames, inventory, eventBus, queueRepo, instanceStore, trailLog, specCache, now, workspaceRepository, watchdogJobsRepo,
    exceptionDial, guidanceLibrary, ambient, guidanceFiles = nodeWorkflowGuidanceFiles,
    projectionCommitter = new SqliteWorkflowProjectionCommitter(db, queueRepo, instanceStore, trailLog, watchdogJobsRepo)] = parts;
  if (!sqliteConnectionOf(sessionNames).sharesConnectionWith(db)) {
    throw new Error("WorkflowProjector: session names must read the same database connection as db");
  }
  if (watchdogJobsRepo && !sqliteConnectionOf(watchdogJobsRepo).sharesConnectionWith(db)) {
    throw new Error("WorkflowProjector: watchdog jobs must use the same database connection as db");
  }
  // Role resolution reads the inventory's assigned work inside this projector's own transaction: an inventory on another connection would choose the next owner from pre-transaction counts.
  if (!sqliteConnectionForSeatInventory(inventory).sharesConnectionWith(db)) {
    throw new Error("WorkflowProjector: inventory must read the same database connection as db (role resolution reads assigned work inside the projector's transaction)");
  }
  // The one construction of the projector in src, with its arguments named: workspace-repository-wiring.test.ts reads the repository here.
  return new WorkflowProjector(rigDirectory, sessionNames, inventory, eventBus, queueRepo, instanceStore, trailLog, specCache, now, workspaceRepository,
    watchdogJobsRepo, exceptionDial, guidanceLibrary, ambient, guidanceFiles, projectionCommitter);
}

export function composeWorkflowRuntime(deps: WorkflowCompositionDeps): WorkflowRuntime {
  const { db, edgGraphStore, ...runtimeDeps } = deps;
  if (!sqliteConnectionOf(deps.sessionNames).sharesConnectionWith(db)) {
    throw new Error("WorkflowRuntime: session names must read the same database connection as db");
  }
  if (!sqliteConnectionOf(deps.queueRepo.itemReads).sharesConnectionWith(db)) {
    throw new Error("WorkflowRuntime: Queue items must share the runtime database connection");
  }
  if (deps.watchdogJobsRepo && !sqliteConnectionOf(deps.watchdogJobsRepo).sharesConnectionWith(db)) {
    throw new Error("WorkflowRuntime: watchdog jobs must use the same database connection as db");
  }
  if (edgGraphStore && !sqliteConnectionOf(edgGraphStore).sharesConnectionWith(db)) {
    throw new Error("WorkflowRuntime: edgGraphStore must use the same database connection as db");
  }
  // The spec store reads workflow_instances (which versions unfinished work pins) beside workflow_specs: it must be this runtime's connection.
  if (!sqliteConnectionOf(deps.workflowSpecs).sharesConnectionWith(db)) {
    throw new Error("WorkflowRuntime: workflowSpecs must read the same database connection as db (the spec cache reads workflow_instances to see which versions unfinished work pins)");
  }
  // The projector and the lifecycle revision run these stores' calls inside the runtime's own transaction on db: a store on another connection would commit outside it.
  if (!sqliteConnectionOf(deps.workflowInstances).sharesConnectionWith(db)) {
    throw new Error("WorkflowRuntime: workflowInstances must be the store of the runtime's own connection (it runs the instance writes inside its transaction on that connection)");
  }
  if (!sqliteConnectionOf(deps.workflowStepTrails).sharesConnectionWith(db)) {
    throw new Error("WorkflowRuntime: workflowStepTrails must be the store of the runtime's own connection (it runs the trail appends inside its transaction on that connection)");
  }
  // Role resolution reads the inventory's assigned work inside the runtime's own transaction (SqliteWorkflowRuntimeCommitter): an inventory on another connection would choose the next owner from pre-transaction counts.
  if (!sqliteConnectionForSeatInventory(deps.inventory).sharesConnectionWith(db)) {
    throw new Error("WorkflowRuntime: inventory must read the same database connection as db (role resolution reads assigned work inside the runtime's transaction)");
  }
  // workspaceRepository is named, not only spread, so the wiring census (workspace-repository-wiring.test.ts) reads the real repository at
  // this one construction, as composeBootstrapOrchestrator does.
  return new WorkflowRuntime({ ...runtimeDeps, guidanceFiles: runtimeDeps.guidanceFiles ?? nodeWorkflowGuidanceFiles, lifecycleFiles: runtimeDeps.lifecycleFiles ?? nodeLifecycleFiles, workspaceRepository: runtimeDeps.workspaceRepository, rigDirectory: new SqliteWorkflowRigDirectory(db),
    buildProjector: (...parts) => {
      const [rigDir, sessNames, inv, evBus, qRepo, instStore, tLog, sCache, nowFn, wsRepo, wdRepo, exDial, gLib, amb, gFiles, pCommitter] = parts;
      const committer = pCommitter ?? new SqliteWorkflowProjectionCommitter(db, qRepo, instStore, tLog, wdRepo, edgGraphStore);
      return composeWorkflowProjector(db, rigDir, sessNames, inv, evBus, qRepo, instStore, tLog, sCache, nowFn, wsRepo, wdRepo, exDial, gLib, amb, gFiles, committer);
    },
    buildRuntimeCommitter: runtimeDeps.buildRuntimeCommitter ?? ((parts) => new SqliteWorkflowRuntimeCommitter(db, parts.queueRepo, parts.instanceStore, parts.trailLog, parts.watchdogJobsRepo)) });
}
