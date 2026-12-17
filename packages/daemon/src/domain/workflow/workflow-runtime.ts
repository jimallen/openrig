import { setOff } from "../active-occupant.js";
import type { IdentityProvenance } from "../identity-provenance.js";
import type { SeatInventory } from "../node-inventory.js";
import { readWorkflowGuidance, type GuidanceInput, type WorkflowGuidance, type WorkflowGuidanceFiles } from "./workflow-guidance.js";
import type { SessionNameLookup } from "../session-name-lookup.js";
import { exceptionConfigurationSource, inspectExceptionReadiness, type ExceptionReadiness } from "./workflow-exception-readiness.js";
import { inspectGraph, recoverGraphOperation, reviseGraph, type WorkflowReconciliationFiles } from "./workflow-reconciliation.js";
import { lifecycleObligations, requiredLifecycleSteps, type LifecycleObligation } from "../lifecycle-obligations.js";
// PL-004 Phase D: workflow runtime facade.
//
// Coordinates spec cache + validator + instance store + projector +
// trail log into the four high-level operations:
//   - validate(specPath)
//   - instantiate(specPath, rootObjective, createdBySession)
//   - project(...)  (delegates to projector)
//   - continue(instanceId)  (idempotent advance; v1 = read-only inspector)
//
// Pattern mirrors Phase B's ProjectClassifier facade shape.

import { ulid } from "ulid";
import type { WorkflowRigDirectory } from "./workflow-rig-directory.js";
import type { WorkflowSpec } from "./workflow-types.js";
import type { WorkflowInstances } from "./workflow-instances.js";
import type { WorkflowStepTrails } from "./workflow-step-trails.js";
import type { EventBus } from "../event-bus.js";
import type { ClosureReason } from "../hot-potato-enforcer.js";
import type { QueueItem, QueueRepository, QueueState } from "../queue-repository.js";
import type { WorkflowRuntimeCommitter } from "./workflow-runtime-committer.js";
import {
  WorkflowInstanceStore,
  WorkflowInstanceError,
  requireWorkflowInstanceVersion,
} from "./workflow-instance-store.js";
import { resolveExceptionRoute, type ExceptionRoute } from "./workflow-exception-router.js";
import type { WorkflowHumanDestination } from "./workflow-human-destination.js";
import { classifyGateTrip, workflowExceptionTags } from "./workflow-exception.js";
import { newQitemId } from "../queue-repository.js";
import type { WorkflowExceptionClass } from "./workflow-exception.js";
import {
  type WorkflowProjector,
  WorkflowProjectorError,
  refuseHumanStepOwner,
  humanParkFields,
  type WorkflowProjectorBuilder,
  compileGate,
  nodeRuntimeOf,
  reconcileExplicitOwnerHarness,
  resolveDefaultOwner,
  withWorkflowContinuation,
  workflowWaitWakeMessage,
  type GateCompileResult,
  type ProjectStepInput,
  type ProjectStepResult,
  type WorkflowAmbient,
} from "./workflow-projector.js";
import { loadHostRegistry } from "../hosts/ports.js";
import type { HostRegistryLookupFn } from "./workflow-validator.js";
import type { CredentialFileReader } from "../credential-file.js";
import { WorkflowSpecCache, WorkflowSpecError } from "./workflow-spec-cache.js";
import type { WorkflowSpecs } from "./workflow-specs.js";
import { WorkflowStepTrailLog } from "./workflow-step-trail-log.js";
import {
  type GuardedExecValidationContext,
  type SeatLivenessCheckFn,
  type ValidationResult,
  WorkflowValidator,
} from "./workflow-validator.js";
import {
  DAEMON_EDG_ACTOR,
  FAIL_CLOSED_EXECUTABLE_RESOLVER,
  FAIL_CLOSED_GUARDED_EXEC_POLICY,
  type GuardedExecPolicyReader,
  type GuardedExecutableResolver,
  type WorkflowSpecProvenanceReader,
} from "./workflow-guarded-exec-policy.js";
import type { EdgWorkflowExecutor, GuardedExecStepCompletion } from "./edg-workflow-executor.js";
import type { WatchdogJobsRepository } from "../watchdog-jobs-repository.js";
import { evaluateStepDeadline, type WorkflowDeadlineVerdict } from "./workflow-deadline.js";
import { isUnreadableRowError, UnreadableRowError } from "../unreadable-row.js";
import {
  rigDeclaresRole,
  rigMemberExists,
  roleResolutionContext,
  tryResolveRoleByCapability,
} from "./workflow-role-context.js";
import { isHumanSeatSession } from "../human-route-enforcer.js";
import { isHumanSeatSessionRef, parseSessionName } from "../session-name.js";
import type {
  WorkflowFailureOccurrence,
  WorkflowInstance,
  WorkflowSpecRow,
  WorkflowStepSpec,
  WorkflowStepTrailEntry,
} from "./workflow-types.js";
import { compileProjectLifecycle, type LifecycleCompilation } from "./project-lifecycle-compiler.js";
import { qitemId as mintQitemId, type QitemId } from "../qitem-id.js";
import { UNAVAILABLE_WORKSPACE_REPOSITORY, type WorkspaceRepository } from "../workspace-repository.js";
import { compareStoredInstants, storedInstantMs, type Clock } from "../time-values.js";
import type { GraphOperation, GraphReconciliation, GraphRevision } from "./workflow-reconciliation.js";

const OPEN_QUEUE_STATES = ["pending", "in-progress", "blocked"] as const;

export interface WorkflowRuntimeDeps {
  /** Session name answers share this runtime's transaction. */
  sessionNames: SessionNameLookup;
  guidanceLibrary?: GuidanceInput["library"];
  /** Environment values read once at the composition root (workspaces-egy6.13). */
  ambient?: WorkflowAmbient;
  /** The workspace repository the workflow guidance locates a catalog's work tree through (startup.ts hands the node adapter); none handed: unavailable. */
  workspaceRepository?: WorkspaceRepository | undefined;
  /** Filesystem port for workflow guidance and planning context readers (wired by composeWorkflowRuntime). */
  guidanceFiles: WorkflowGuidanceFiles;
  /** Filesystem port for project lifecycle manifest compilation (wired by composeWorkflowRuntime). */
  lifecycleFiles: WorkflowReconciliationFiles;
  /** workspaces-o9o.151: reads hosts.yaml under the credential rule (bearer files too, before workspaces-06u5) (required: wired in startup.ts). */
  credentialFiles: CredentialFileReader;
  /** Where hosts.yaml is: the host's answer, named by the composition root (hostRegistryPath). */
  hostRegistryPath: () => string;
  /** workspaces-pocg.9 U9a: the stores of the instance and of its step trail (required: wired in startup.ts). Each must be the store of the runtime's
   *  connection, checked where the runtime is composed (adapters/sqlite-workflow-composition.ts). */
  workflowInstances: WorkflowInstances;
  workflowStepTrails: WorkflowStepTrails;
  /** workspaces-pocg.9.52: the rigs, roles, node runtimes and session statuses owner resolution reads (built over the runtime's connection where it is composed). */
  rigDirectory: WorkflowRigDirectory;
  /** workspaces-fs3h: how the runtime builds its projector. composeWorkflowRuntime passes composeWorkflowProjector, which checks the
   *  projector's collaborators against the runtime's connection; it is the one construction of the projector in src. */
  buildProjector: WorkflowProjectorBuilder;
  /** workspaces-pocg.9.66 (S20 / U9 Slice 3): builds the atomic persistence committer over the runtime's stores. */
  buildRuntimeCommitter?: (parts: {
    queueRepo: QueueRepository;
    instanceStore: WorkflowInstanceStore;
    trailLog: WorkflowStepTrailLog;
    watchdogJobsRepo?: WatchdogJobsRepository | undefined;
  }) => WorkflowRuntimeCommitter;
  /** The stored workflow specs the spec cache reads and writes (wired over the runtime's connection where it is composed). */
  workflowSpecs: WorkflowSpecs;
  /** The seat inventory (U12d-3a): role resolution reads the seats of the bound rig. */
  inventory: SeatInventory;
  eventBus: EventBus;
  queueRepo: QueueRepository;
  clock: Clock;
  /**
   * OPR.0.4.6.WF1 FR-3: when supplied, instantiate + handoff
   * projections auto-arm the per-instance workflow-keepalive watchdog
   * job INSIDE the scribe transaction, and terminal exits disarm it.
   * Optional so tests / embedders without the watchdog subsystem keep
   * working; startup wires the real repository.
   */
  watchdogJobsRepo?: WatchdogJobsRepository;
  /**
   * OPR.0.4.6.WF5 FR-2: the maturity-dial inputs (injected at startup —
   * the projector never reads config itself). hostDefault is read LIVE
   * per exception; absent = the orchestrator-first engine default with
   * registered-human selection when no agent route resolves.
   */
  exceptionDial?: {
    hostDefault: () => "orchestrator" | "human_only" | null;
    humanFallbackSeat: WorkflowHumanDestination;
  };
  /** workspaces-q0ygw.3.2 (EDG P3b): spec provenance reader for guarded_exec validation (fails closed when omitted). */
  guardedExecProvenance?: WorkflowSpecProvenanceReader;
  /** workspaces-q0ygw.3.2 (EDG P3b): operator-owned guarded_exec policy reader (fails closed when omitted). */
  guardedExecPolicy?: GuardedExecPolicyReader;
  /** workspaces-q0ygw.3.2 (EDG P3b, verify-sec F2): OS-truth argv[0] realpath resolver (fails closed when omitted). */
  guardedExecResolver?: GuardedExecutableResolver;
  /** workspaces-q0ygw.3.5 (EDG P3c): post-commit bounded async executor for `guarded_exec` workflow steps (omission keeps instantiate fail-closed). */
  guardedExecExecutor?: EdgWorkflowExecutor | undefined;
}

export interface InstantiateInput {
  specPath: string;
  rootObjective: string;
  createdBySession: string;
  /** workspaces-81xl: typed provenance stamp for createdBySession (null = unstamped/daemon-initiated). */
  identityProvenance?: IdentityProvenance | null;
  /**
   * Override default entry-step owner. v1 falls back to spec
   * preferred_targets[0] for the entry step's role.
   */
  entryOwnerSession?: string | undefined;
  /**
   * OPR.0.4.6.FAC1 (AC-1): the rig this instance binds to. Overrides
   * the spec's `target.rig` DEFAULT; the effective binding
   * (`targetRig ?? spec.target.rig ?? null`) persists as
   * `WorkflowInstance.boundRig` and scopes role-capability resolution.
   * Absent AND no spec default = unbound (today's behavior).
   */
  targetRig?: string | undefined;
  lifecycle?: {
    operationKey: string;
    compiledInputDigest: string;
    binding: Record<string, unknown>;
  };
  /** Internal generated input from compileLifecycle; never accepted from a client. */
  compiledLifecycle?: LifecycleCompilation;
}

export interface InstantiateResult {
  instance: WorkflowInstance;
  spec: WorkflowSpecRow;
  entryQitemId: QitemId;
  entryOwnerSession: string;
  /**
   * OPR.0.4.6.FAC1 (arch ruling 2026-07-07, target-rig zero-regression):
   * loud instantiate-time advisories. Non-fatal notices the operator MUST
   * see. TWO producers into this one list: (1) the spec-default degrade —
   * when a spec's `target.rig` DEFAULT (provenance = spec author's hint,
   * not an operator `--rig` demand) names an unregistered rig, the
   * instance degrades to UNBOUND (routes via preferred_targets,
   * byte-identical pre-FAC-1) with an advisory here rather than a
   * hard-fail; (2) the OPR.0.4.6.FAC3 member-exists probe — a declared
   * preferred_target naming a registered rig but a nonexistent member.
   * Always present (empty when nothing to say); route + CLI surface it
   * loudly.
   */
  advisories: string[];
  replayed?: boolean;
}

/** U9c-1 (verify-screen O1): a writer of the frontier must not overwrite one the read layer marked damaged. The read serves it as [] with the mark; writing from that would silently replace the evidence. Base threw before writing here. */
function refuseDamagedFrontier(instance: { instanceId: string; unreadable?: readonly string[] }): void {
  if (instance.unreadable?.includes("current_frontier_json")) throw new UnreadableRowError("workflow_instances", instance.instanceId, ["current_frontier_json"]);
}

export class WorkflowRuntime {
  readonly specCache: WorkflowSpecCache;
  readonly instanceStore: WorkflowInstanceStore;
  private readonly workflowInstances: WorkflowInstances;
  readonly trailLog: WorkflowStepTrailLog;
  readonly validator: WorkflowValidator;
  readonly projector: WorkflowProjector;

  private readonly guidanceLibrary?: GuidanceInput["library"];
  private readonly guidanceFiles: WorkflowGuidanceFiles;
  private readonly lifecycleFiles: WorkflowReconciliationFiles;
  private readonly ambient: WorkflowAmbient;
  private readonly workspaceRepository: WorkspaceRepository;
  private readonly rigDirectory: WorkflowRigDirectory;
  private readonly sessionNames: SessionNameLookup;
  private readonly inventory: SeatInventory;
  private readonly eventBus: EventBus;
  private readonly queueRepo: QueueRepository;
  private readonly clock: Clock;
  private readonly watchdogJobsRepo: WatchdogJobsRepository | undefined;
  private readonly exceptionDial?: WorkflowRuntimeDeps["exceptionDial"];
  private readonly credentialFiles: CredentialFileReader;
  private readonly hostRegistryPath: () => string;
  private readonly runtimeCommitter: WorkflowRuntimeCommitter;
  private readonly guardedExecProvenance: WorkflowSpecProvenanceReader;
  private readonly guardedExecPolicy: GuardedExecPolicyReader;
  private readonly guardedExecResolver: GuardedExecutableResolver;
  private guardedExecExecutor: EdgWorkflowExecutor | undefined;

  constructor(deps: WorkflowRuntimeDeps) {
    this.guidanceLibrary = deps.guidanceLibrary;
    this.guidanceFiles = deps.guidanceFiles;
    this.lifecycleFiles = deps.lifecycleFiles;
    this.ambient = deps.ambient ?? {};
    this.workspaceRepository = deps.workspaceRepository ?? UNAVAILABLE_WORKSPACE_REPOSITORY;
    this.rigDirectory = deps.rigDirectory;
    // workspaces-pocg.9.52 / pocg.9.66: the runtime holds no connection and opens no EventBus envelope.
    // composeWorkflowRuntime (adapters/sqlite-workflow-composition.ts) checks connection identity and wires SqliteWorkflowRuntimeCommitter.
    this.sessionNames = deps.sessionNames;
    this.inventory = deps.inventory;
    this.eventBus = deps.eventBus;
    this.queueRepo = deps.queueRepo;
    this.clock = deps.clock;
    this.watchdogJobsRepo = deps.watchdogJobsRepo;
    this.exceptionDial = deps.exceptionDial;
    this.credentialFiles = deps.credentialFiles;
    this.hostRegistryPath = deps.hostRegistryPath;
    this.guardedExecProvenance = deps.guardedExecProvenance ?? {
      inspect: () => ({ kind: "untrusted", reason: "missing_provenance" }),
    };
    this.guardedExecPolicy = deps.guardedExecPolicy ?? {
      readForRig: () => FAIL_CLOSED_GUARDED_EXEC_POLICY,
    };
    this.guardedExecResolver = deps.guardedExecResolver ?? FAIL_CLOSED_EXECUTABLE_RESOLVER;
    this.guardedExecExecutor = deps.guardedExecExecutor;
    this.specCache = new WorkflowSpecCache(deps.workflowSpecs, this.lifecycleFiles, this.clock);
    this.workflowInstances = deps.workflowInstances;
    this.instanceStore = new WorkflowInstanceStore(deps.workflowInstances, this.clock);
    this.trailLog = new WorkflowStepTrailLog(deps.workflowStepTrails);
    this.validator = new WorkflowValidator();
    this.runtimeCommitter = deps.buildRuntimeCommitter
      ? deps.buildRuntimeCommitter({
          queueRepo: this.queueRepo,
          instanceStore: this.instanceStore,
          trailLog: this.trailLog,
          watchdogJobsRepo: this.watchdogJobsRepo,
        })
      : {
          commitInstantiation: () => { throw new Error("WorkflowRuntime: runtimeCommitter port not wired"); },
          commitStuckExceptionClosures: () => { throw new Error("WorkflowRuntime: runtimeCommitter port not wired"); },
          commitAbort: () => { throw new Error("WorkflowRuntime: runtimeCommitter port not wired"); },
          commitResume: () => { throw new Error("WorkflowRuntime: runtimeCommitter port not wired"); },
          commitRoute: () => { throw new Error("WorkflowRuntime: runtimeCommitter port not wired"); },
        };
    this.projector = deps.buildProjector(
      this.rigDirectory,
      this.sessionNames,
      this.inventory,
      this.eventBus,
      this.queueRepo,
      this.instanceStore,
      this.trailLog,
      this.specCache,
      this.clock,
      this.workspaceRepository,
      this.watchdogJobsRepo,
      deps.exceptionDial,
      deps.guidanceLibrary,
      deps.ambient,
      this.guidanceFiles,
    );
    this.queueRepo.attachWorkflowGuidance(packetId => {
      const packet = this.queueRepo.getById(packetId);
      const instanceId = packet?.tags?.find(tag => tag.startsWith("instance:"))?.slice(9);
      if (!instanceId) return [];
      const guidance = this.guidance(instanceId, {packetId});
      return guidance.state === "unselected" ? [] : guidance.lines;
    });
  }

  inspectGraph(instanceId: string): GraphReconciliation { return inspectGraph(this.instanceStore, instanceId, this.specCache, this.lifecycleFiles); }
  recoverOperation(key: string): GraphOperation | null { return recoverGraphOperation(this.instanceStore, key); }
  reviseGraph(input: Parameters<typeof reviseGraph>[2]): GraphRevision { return reviseGraph(this.eventBus, this.instanceStore, input, this.specCache, this.lifecycleFiles, this.clock); }

  compileLifecycle(missionPath: string, operationKey?: string): LifecycleCompilation & { exceptionReadiness?: ExceptionReadiness } {
    const compiled = compileProjectLifecycle({ missionPath, operationKey, files: this.lifecycleFiles });
    const missionSourcePath = compiled.sources.find(s => s.kind === "mission")?.path ?? missionPath;
    return { ...compiled, ...(compiled.workflowSpec ? { exceptionReadiness: this.readExceptionReadiness(compiled.workflowSpec,
      exceptionConfigurationSource(missionSourcePath, compiled.graphSource)) } : {}) };
  }

  private readExceptionReadiness(spec: WorkflowSpec, source: string | null, boundRig?: string | null, instanceId?: string) {
    return inspectExceptionReadiness({ rigDirectory: this.rigDirectory, inventory: this.inventory, spec, source, boundRig, instanceId,
      hostDefault: () => this.exceptionDial?.hostDefault() ?? null, humanFallbackSeat: this.exceptionDial?.humanFallbackSeat });
  }

  guidance(instanceId: string, options: Pick<GuidanceInput, "packetId" | "component" | "full"> = {}): WorkflowGuidance {
    const instance = this.instanceStore.getByIdOrThrow(instanceId);
    const spec = this.specCache.getByNameVersion(instance.workflowName, instance.workflowVersion)?.spec;
    const packetId = options.packetId ?? (instance.currentFrontier.length === 1 ? instance.currentFrontier[0] : undefined);
    if (packetId && !instance.currentFrontier.includes(packetId)) throw new WorkflowProjectorError("packet_not_on_frontier", "Guidance needs a current frontier packet; inspect workflow show first.");
    const packet = packetId ? this.queueRepo.getById(packetId) : null;
    const stepId = packetId ? this.instanceStore.getFrontierBinding(instanceId, packetId)?.stepId ?? (instance.currentFrontier.length === 1 ? instance.currentStepId : null) : null;
    return readWorkflowGuidance({instanceId, contextRefs: spec?.context_refs, binding: instance.lifecycleBinding,
      stepId: stepId ?? undefined, ownerSession: packet?.destinationSession, library: this.guidanceLibrary, repository: this.workspaceRepository, files: this.guidanceFiles, openrigHome: this.ambient.openrigHome, ...options, packetId});
  }

  exceptionReadiness(instanceId: string): ExceptionReadiness | null {
    const instance = this.instanceStore.getByIdOrThrow(instanceId);
    const row = this.specCache.getByNameVersion(instance.workflowName, instance.workflowVersion);
    if (!row) return null;
    return this.readExceptionReadiness(row.spec, exceptionConfigurationSource(row.sourcePath,
      instance.lifecycleBinding?.["graphSource"] as LifecycleCompilation["graphSource"] | undefined), instance.boundRig, instanceId);
  }

  /** The instance's exception items. A damaged item is MARKED (`unreadable: [columns]`, nothing else read from it), never left
   * out: a listing that drops it reads as "no such obligation" (OF-159). */
  exceptionObligations(instanceId: string): ExceptionObligation[] {
    const instanceTag = `instance:${instanceId}`;
    const inspectCommand = (qitemId: QitemId) => "rig queue show " + qitemId + " --full --json";
    const entries: { tsCreated: string | null; qitemId: QitemId; entry: ExceptionObligation }[] = [];
    const readable = this.queueRepo.itemReads.workflowExceptionObligationCandidates(instanceId);
    for (const row of readable) {
      try {
        const q = this.queueRepo.getById(row.qitemId);
        if (!q) continue;
        entries.push({ tsCreated: row.createdAt?.text ?? null, qitemId: row.qitemId, entry: { qitemId: q.qitemId, ownerSession: q.destinationSession, state: q.state,
          evidenceRef: q.evidenceRef, tags: q.tags, handedOffFrom: q.handedOffFrom, inspectCommand: inspectCommand(q.qitemId) } });
      } catch (err) {
        if (!isUnreadableRowError(err)) throw err;
        entries.push({ tsCreated: row.createdAt?.text ?? null, qitemId: row.qitemId, entry: { qitemId: row.qitemId, unreadable: [...err.columns], inspectCommand: inspectCommand(row.qitemId) } });
      }
    }
    for (const damaged of this.queueRepo.itemReads.damagedTaggedItems({ tags: ["workflow-exception", instanceTag] })) {
      entries.push({ tsCreated: damaged.tsCreated.text, qitemId: damaged.qitemId, entry: { qitemId: damaged.qitemId, unreadable: ["tags"], inspectCommand: inspectCommand(damaged.qitemId) } });
    }
    return entries
      .sort((a, b) => (compareStoredInstants(a.tsCreated, b.tsCreated, "asc") || a.qitemId.localeCompare(b.qitemId)))
      .map(({ entry }) => entry);
  }

  async instantiateLifecycle(input: {
    missionPath: string;
    operationKey: string;
    rootObjective: string;
    createdBySession: string;
    identityProvenance?: IdentityProvenance | null;
    entryOwnerSession?: string | undefined;
    targetRig?: string | undefined;
  }): Promise<InstantiateResult & { compilation: LifecycleCompilation }> {
    if (this.recoverOperation(input.operationKey)?.kind === "revision") {
      throw new WorkflowProjectorError("lifecycle_operation_conflict", "This key already records a graph revision; inspect workflow operation before choosing a new creation key.");
    }
    const compilation = this.compileLifecycle(input.missionPath, input.operationKey);
    if (!compilation.eligible || !compilation.workflowSpec) {
      throw new WorkflowProjectorError(
        "lifecycle_not_eligible",
        "compiled lifecycle is inspectable but not eligible for instantiation",
        { missionPath: input.missionPath, unknowns: compilation.unknowns },
      );
    }
    const result = await this.instantiate({
      specPath: input.missionPath,
      rootObjective: input.rootObjective,
      createdBySession: input.createdBySession,
      identityProvenance: input.identityProvenance ?? null,
      entryOwnerSession: input.entryOwnerSession,
      targetRig: input.targetRig,
      compiledLifecycle: compilation,
      lifecycle: {
        operationKey: input.operationKey,
        compiledInputDigest: compilation.compiledInputDigest,
        binding: {
          identity: compilation.identity,
          sources: compilation.sources,
          dependencies: compilation.dependencies,
          graphSource: compilation.graphSource,
          initialInputDigest: compilation.compiledInputDigest,
        },
      },
    });
    return { ...result, compilation };
  }

  /**
   * OPR.0.4.6.WF5 FR-2: resolve the maturity dial for a CACHED spec —
   * the class-(b) detection paths (sweep/keepalive) call this through
   * the startup-injected closure. null = spec not cached (the caller's
   * registered-human selection applies). Uses the SAME preferred_targets[0]
   * string-pick as step-owner resolution (arch Seam-A uniformity).
   */
  resolveExceptionRouteFor(
    workflowName: string,
    workflowVersion: string,
    exceptionClass: WorkflowExceptionClass,
    /** OPR.0.4.6.FAC1 (arch Q3): the instance's bound rig — dial
     *  position 3 (orchestrator-role) then resolves capability-aware
     *  on that rig when the role declares no preferred_targets.
     *  Absent/null = the shipped fleet-blind string-pick only. */
    boundRig?: string | null,
  ): ExceptionRoute | null {
    const specRow = this.specCache.getByNameVersion(workflowName, workflowVersion);
    if (!specRow) return null;
    const spec = specRow.spec;
    const roleCtx = roleResolutionContext(this.rigDirectory, this.inventory, boundRig ?? null);
    return resolveExceptionRoute({
      exceptionClass,
      spec,
      hostDialDefault: this.exceptionDial?.hostDefault() ?? null,
      resolveRoleTarget: (role) =>
        spec.roles[role]?.preferred_targets?.[0] ??
        tryResolveRoleByCapability(roleCtx, role),
      humanFallbackSeat: this.exceptionDial?.humanFallbackSeat,
    });
  }

  /**
   * OPR.0.4.6.WF2 FR-3: the production host-registry probe for the
   * validator — built on the daemon hosts-registry reader (read-only
   * twin of the CLI registry). An unreadable/missing registry reports
   * every id as unregistered with an empty id list (fail-loud at the
   * validator's host_not_registered issue, never a silent pass).
   */
  private hostRegistryLookup: HostRegistryLookupFn = (hostId: string) => {
    const loaded = loadHostRegistry(this.credentialFiles, this.hostRegistryPath());
    if (!loaded.ok) return { registered: false, registeredIds: [] };
    const ids = loaded.registry.hosts.map((h) => h.id);
    return { registered: ids.includes(hostId), registeredIds: ids };
  };

  /** P19 A4 (finding graduated): the runtime OWNS the default liveness probe —
   *  the hostRegistryLookup sibling precedent. A preferred target is live iff a
   *  session with that exact name is currently `running` in this daemon's DB.
   *  Callers may still inject a custom check (tests, remote-aware futures). */
  private seatLivenessCheck: SeatLivenessCheckFn = (sessionRef: string) => {
    // ADVISORY-NEVER-THROW (the member-advisory precedent): a partial-schema DB
    // (bare fixtures without the sessions table) means the probe cannot vouch
    // EITHER way — report alive so no warning fires, and never let an advisory
    // path fail validate/instantiate.
    try {
      const latest = this.sessionNames.latest(sessionRef);
      const status = latest ? this.rigDirectory.sessionStatus(latest.id) : undefined;
      if (status === undefined) return { alive: false, reason: "no_session_with_this_name" };
      return status === "running" ? { alive: true } : { alive: false, reason: `session_status_${status}` };
    } catch {
      return { alive: true };
    }
  };

  private guardedExecContextFor(
    spec: WorkflowSpec,
    sourcePath: string,
    targetRig?: string | null,
    parsedContent?: string | Uint8Array,
  ): GuardedExecValidationContext | undefined {
    if (!spec.steps.some((step) => step.executor === "guarded_exec")) return undefined;
    const effectiveRig = targetRig ?? spec.target?.rig ?? null;
    return {
      policy: this.guardedExecPolicy.readForRig(effectiveRig),
      provenance: this.guardedExecProvenance.inspect(sourcePath, parsedContent),
      executableResolver: this.guardedExecResolver,
    };
  }

  validate(specPath: string, seatLivenessCheck?: SeatLivenessCheckFn): ValidationResult & { exceptionReadiness: ExceptionReadiness } {
    const specRow = this.specCache.readThrough(specPath);
    // Inspect the caller-requested specPath AND the exact parsed bytes, never specRow.sourcePath:
    // a content-hash cache hit must not inherit a cached file's provenance, and disk edits after parse must fail closed.
    const guardedExecContext = this.guardedExecContextFor(specRow.spec, specPath, undefined, specRow.parsedContent);
    return { ...this.validator.validate(specRow.spec, seatLivenessCheck ?? this.seatLivenessCheck, this.hostRegistryLookup, guardedExecContext),
      exceptionReadiness: this.readExceptionReadiness(specRow.spec, exceptionConfigurationSource(specRow.sourcePath)) };
  }

  /**
   * Create a workflow instance + first-step qitem. The entry qitem is
   * created in the same transaction as the instance row; subscribers
   * see the workflow.instantiated + queue.created events together.
   */
  async instantiate(input: InstantiateInput): Promise<InstantiateResult> {
    // Replay/conflict classification must precede every cache or queue write.
    // The operation key is the durable outer identity; an exact replay reads
    // the already-cached spec and entry row, while changed bytes refuse with
    // zero mutation.
    if (input.lifecycle) {
      if (!input.lifecycle.operationKey || !input.lifecycle.compiledInputDigest) {
        throw new WorkflowProjectorError(
          "lifecycle_identity_invalid",
          "lifecycle instantiation requires non-empty operationKey and compiledInputDigest",
        );
      }
      const existing = this.instanceStore.getByLifecycleOperationKey(input.lifecycle.operationKey);
      if (existing) {
        if ((existing.lifecycleBinding?.["initialInputDigest"] ?? existing.compiledInputDigest) !== input.lifecycle.compiledInputDigest) {
          throw new WorkflowProjectorError(
            "lifecycle_operation_conflict",
            `lifecycle operation key ${input.lifecycle.operationKey} already binds different compiled input bytes`,
            {
              operationKey: input.lifecycle.operationKey,
              expectedDigest: existing.lifecycleBinding?.["initialInputDigest"] ?? existing.compiledInputDigest,
              attemptedDigest: input.lifecycle.compiledInputDigest,
              instanceId: existing.instanceId,
            },
          );
        }
        const spec = this.specCache.getByNameVersion(existing.workflowName, existing.workflowVersion);
        const entryQitemId = typeof existing.lifecycleBinding?.["entryQitemId"] === "string"
          ? mintQitemId(existing.lifecycleBinding["entryQitemId"])
          : null;
        const entryPacket = entryQitemId ? this.queueRepo.getById(entryQitemId) : null;
        if (!spec || !entryQitemId || !entryPacket) {
          throw new WorkflowProjectorError(
            "lifecycle_replay_indeterminate",
            `lifecycle operation ${input.lifecycle.operationKey} exists but its cached spec or entry packet cannot be resolved`,
            { operationKey: input.lifecycle.operationKey, instanceId: existing.instanceId, entryQitemId },
          );
        }
        return {
          instance: existing,
          spec,
          entryQitemId,
          entryOwnerSession: entryPacket.destinationSession,
          advisories: [],
          replayed: true,
        };
      }
    }
    // OPR.0.3.3.04.1 (AC-3 reachability): a fresh operator runs
    // `workflow instantiate <discovered-name>` (e.g. `conveyor`), not a hidden
    // file path. Resolve the identifier against the seeded spec cache BY NAME
    // first (using the cache's already-resolved stored sourcePath), falling back
    // to treating it as a literal sourcePath only when no named spec matches (an
    // operator-authored spec at an explicit path). Before this, instantiate fed
    // the bare name straight to readThrough -> spec_file_missing.
    const resolvedSpecPath = this.specCache.resolveSourcePathByName(input.specPath) ?? input.specPath;
    const compiledLifecycle = input.compiledLifecycle;
    const generatedSpec = compiledLifecycle?.workflowSpec;
    const specRow = compiledLifecycle && generatedSpec
      ? this.specCache.putGenerated(
          generatedSpec,
          compiledLifecycle.sources.find((source) => source.kind === "mission")?.path ?? resolvedSpecPath,
          compiledLifecycle.compiledInputDigest,
        )
      : this.specCache.readThrough(resolvedSpecPath);
    const provenancePath = generatedSpec ? specRow.sourcePath : resolvedSpecPath;
    const guardedExecContext = this.guardedExecContextFor(
      specRow.spec,
      provenancePath,
      input.targetRig,
      generatedSpec ? undefined : specRow.parsedContent,
    );
    const validation = this.validator.validate(specRow.spec, this.seatLivenessCheck, this.hostRegistryLookup, guardedExecContext);
    if (!validation.ok) {
      throw new WorkflowProjectorError(
        "spec_invalid",
        `cannot instantiate: spec ${specRow.name}@${specRow.version} has ${String(validation.issues.filter((i) => i.severity === "error").length)} validation error(s); run validate to inspect`,
        { specPath: input.specPath, issues: validation.issues },
      );
    }
    const entryStep = specRow.spec.steps[0];
    if (!entryStep) {
      throw new WorkflowProjectorError(
        "spec_no_steps",
        `cannot instantiate: spec ${specRow.name}@${specRow.version} has no steps[]`,
        { specPath: input.specPath },
      );
    }


    // OPR.0.4.6.WF2 FR-3: THE v1 execution boundary (the slice-11
    // pattern). A REMOTE host pin is legal LANGUAGE (it validated
    // above) but fails loud HERE — the queue is local-only until MH-3
    // (cross-host queue routing); minting a qitem into a queue that
    // cannot route it, or silently running the step locally, are both
    // forbidden. Checked for EVERY step at instantiate (the earliest
    // knowable moment — a mid-run surprise would strand the instance).
    for (const step of specRow.spec.steps) {
      if (step.host && step.host !== "local") {
        throw new WorkflowProjectorError(
          "host_pin_remote_unsupported",
          `cannot instantiate: step "${step.id}" pins host "${step.host}". Remote-step execution requires MH-3 (cross-host queue routing), which has not shipped — the queue is local-only today. Workaround: run that step's seat on this host (host: local, or drop the pin), or wait for MH-3.`,
          { specPath: input.specPath, stepId: step.id, host: step.host, boundary: "MH-3" },
        );
      }
      if (step.executor === "guarded_exec" && !this.guardedExecExecutor) {
        throw new WorkflowProjectorError(
          "guarded_exec_execution_unsupported",
          `cannot instantiate: step "${step.id}" uses executor "guarded_exec", which requires a wired EdgWorkflowExecutor runtime.`,
          { specPath: input.specPath, stepId: step.id, boundary: "EDG-P3c" },
        );
      }
    }

    // OPR.0.4.6.FAC1 (AC-1) + arch ruling 2026-07-07 (target-rig
    // zero-regression, "Option A refined by PROVENANCE"): resolve the
    // instance's rig binding by SPLITTING on the provenance of the rig
    // name, because the two sources carry different intent:
    //
    //   - Operator `input.targetRig` (explicit `--rig X`) is AUTHORITATIVE:
    //     an explicit instantiation demand. Unknown X → `bound_rig_unknown`
    //     HARD-FAIL, loud, before any mutation (unchanged built behavior).
    //   - Spec-default `spec.target.rig` is ADVISORY: the spec author's
    //     default HINT, authored under the pre-FAC-1 regime where the field
    //     was IGNORED at runtime (display-only). Unknown → DEGRADE to
    //     UNBOUND + a LOUD advisory (not silent, not a hard-fail). This
    //     preserves AC-1 zero-regression for shipped/example specs (e.g.
    //     `conveyor` declares `target.rig: conveyor` AND routes every step
    //     via preferred_targets — degrading to unbound routes exactly as
    //     pre-FAC-1). A spec that genuinely needs a bound rig still fails
    //     loudly, per-step, at the right granularity (entry →
    //     `entry_owner_unresolved` at instantiate; later role-only step →
    //     `next_owner_unresolved` at projection). Nothing degrades to
    //     silence — it degrades to per-step honest failure with a heads-up.
    //   - Neither set → unbound (byte-identical today's behavior).
    //
    // name→id re-resolves fresh at each later resolution site, so a rig
    // vanishing mid-run fails loud there (WF-5 catches it).
    const registeredRigNames = (): string[] => this.rigDirectory.registeredRigNames();
    const rigIsRegistered = (name: string): boolean => this.rigDirectory.isRigRegistered(name);

    const advisories: string[] = [];
    let boundRig: string | null;
    if (input.targetRig != null) {
      // AUTHORITATIVE path: resolve through canonical resolveRigReference (exact id first, archived refused, ambiguity refused).
      const resolved = this.rigDirectory.resolveRig(input.targetRig);
      if (resolved.kind === "ambiguous") {
        const matchingIds = resolved.rigs.map((r) => r.id);
        throw new WorkflowProjectorError(
          "bound_rig_unknown",
          `cannot instantiate: target rig "${input.targetRig}" is ambiguous (${String(matchingIds.length)} live rigs share that name: ${matchingIds.join(", ")}). Pass an explicit rig id via --rig <rigId>.`,
          { specPath: input.specPath, targetRig: input.targetRig, matchingRigIds: matchingIds },
        );
      }
      if (resolved.kind === "not_found") {
        const registered = registeredRigNames();
        throw new WorkflowProjectorError(
          "bound_rig_unknown",
          `cannot instantiate: target rig "${input.targetRig}" is not a registered rig on this daemon. Registered rigs: ${
            registered.length > 0 ? registered.join(", ") : "(none)"
          }. Check \`rig ps\`, create/import the rig first, or instantiate with a different --rig.`,
          { specPath: input.specPath, targetRig: input.targetRig, registeredRigs: registered },
        );
      }
      boundRig = input.targetRig;
    } else if (specRow.spec.target?.rig != null) {
      // ADVISORY path: the spec author's DEFAULT hint. Unknown or ambiguous → degrade
      // to unbound with a loud advisory (never a hard-fail on a default).
      const specDefaultRig = specRow.spec.target.rig;
      const resolved = this.rigDirectory.resolveRig(specDefaultRig);
      if (resolved.kind !== "found") {
        const registered = registeredRigNames();
        boundRig = null;
        const reason = resolved.kind === "ambiguous"
          ? `is ambiguous (${String(resolved.rigs.length)} live rigs share that name: ${resolved.rigs.map((r) => r.id).join(", ")})`
          : "is not a registered rig on this daemon";
        advisories.push(
          `workflow spec default target.rig "${specDefaultRig}" ${reason} — instantiating UNBOUND. ` +
            `Steps route via their declared preferred_targets; any role-only step (no preferred_targets) will fail per-role at the right time ` +
            `(entry at instantiate, later steps at projection). Pass --rig <name|rigId> to bind explicitly. ` +
            `Registered rigs: ${registered.length > 0 ? registered.join(", ") : "(none)"}.`,
        );
      } else {
        boundRig = specDefaultRig;
      }
    } else {
      boundRig = null;
    }

    // OPR.0.4.6.WF2 FR-2: static harness-pin reconciliation for EVERY
    // pinned step at instantiate (the earliest knowable moment against
    // current inventory); projection re-checks at each route (runtimes
    // can change mid-flight).
    //
    // OPR.0.4.6.FAC1 (ARCH Q2 = GUARD B1, binding): this eager loop
    // does NO live role resolution and RECORDS NOTHING. It keeps the
    // shipped harness/preferred-target reconciliation for steps whose
    // role DECLARES targets (spec-only facts — sound to check now); a
    // BOUND instance's role-only step (zero declared targets) is
    // deliberately SKIPPED here — a factory rig warms up, and that
    // step's liveness is its own projection-time concern where
    // loud-with-candidates + WF-5 own the failure. The structural
    // zero-role-coverage check below is the only instantiate-time
    // hard-fail for role-only steps. Unbound specs keep today's
    // behavior byte-identically (a pinned no-target step still fails
    // "(none declared)" at instantiate — nothing could ever resolve it).
    const runtimeOf = (session: string) => nodeRuntimeOf(this.rigDirectory, session, this.sessionNames);
    const declaredTargetsOf = (roleName: string): number =>
      (specRow.spec.roles[roleName]?.preferred_targets ?? []).length;
    for (const step of specRow.spec.steps) {
      if (step.harness) {
        // rev1-r2 blocker fix: gated steps are NOT excluded — a pinned
        // gated step reconciles through its gate compile (human gates
        // resolve the step owner pin-aware; handler gates match the pin
        // against the handler role's targets). Both throw
        // harness_pin_unsatisfied when no candidate matches.
        if (step.gate) {
          const gateIsHuman = isHumanSeatSession(step.gate.target);
          const gateRoleTargets = gateIsHuman
            ? (step.actor_role ? declaredTargetsOf(step.actor_role) : 0)
            : declaredTargetsOf(step.gate.target);
          if (boundRig !== null && gateRoleTargets === 0) continue; // role-only on a bound rig: projection resolves
          compileGate(specRow.spec, step, runtimeOf);
        } else if (!(step === entryStep && input.entryOwnerSession)) {
          if (!step.actor_role) continue;
          if (boundRig !== null && declaredTargetsOf(step.actor_role) === 0) continue;
          resolveDefaultOwner(specRow.spec, step, runtimeOf);
        }
      }
    }

    // OPR.0.4.6.FAC1 (ARCH Q2): the STRUCTURAL role-coverage check for
    // a BOUND instance — hard-fail ONLY when a step's role (or a
    // handler-gate's target role) with zero declared preferred_targets
    // is declared by ZERO seats on the bound rig, at ANY lifecycle
    // state. Existence, not liveness: catches typos and missing role
    // attributes at instantiate WITHOUT eager live resolution. The
    // entry step is included — it resolves live below anyway, but a
    // structural miss reads better as this named error.
    if (boundRig !== null) {
      for (const step of specRow.spec.steps) {
        const rolesToCover: string[] = [];
        if (step.actor_role && declaredTargetsOf(step.actor_role) === 0) rolesToCover.push(step.actor_role);
        if (step.gate && !isHumanSeatSession(step.gate.target) && declaredTargetsOf(step.gate.target) === 0) {
          rolesToCover.push(step.gate.target);
        }
        for (const roleName of rolesToCover) {
          if (!rigDeclaresRole(this.rigDirectory, boundRig, roleName)) {
            throw new WorkflowProjectorError(
              "bound_rig_role_uncovered",
              `cannot instantiate: step "${step.id}" needs role "${roleName}" but NO seat on rig "${boundRig}" declares that role (at any lifecycle state). Add a member with role ${roleName} to rig ${boundRig} (${setOff("rig add")}), declare role: ${roleName} on an existing member, or add preferred_targets to the role in the spec. (A declared-but-not-yet-running seat is fine — liveness is checked when the step projects.)`,
              { specPath: input.specPath, stepId: step.id, role: roleName, boundRig },
            );
          }
        }
      }
    }

    // OPR.0.4.6.FAC3 (FR-5): the member-exists instantiate ADVISORY —
    // catch a mis-routed destination (a typo'd/stale member on a rig
    // this daemon DOES know) loudly at the earliest knowable moment,
    // never silently orphaned. ADVISORY-NEVER-DENY: instantiate always
    // proceeds, and the queue transport gate stays rig-exists-only —
    // hardening it to member-exists would gate EVERY queue write and
    // break legitimate non-managed destinations (adopted seats, human
    // seats, MH-3-forwarded items). A read-only pre-txn pass over
    // spec-declared targets; sync SQL only.
    //
    // Scope = roles REFERENCED BY STEPS (actor_role + a handler gate's
    // target role — the same reference set the structural coverage
    // check above walks): the advisory must name a declaring step, and
    // an unreferenced role's targets never route. Skip order per the
    // queue-gate archetype: human-seat classifier BEFORE parse (the
    // identical predicate the transport uses) → non-canonical
    // (raw/adopted destinations are legitimate; the inventory cannot
    // vouch for them) → unregistered rig (the transport already rejects
    // those loudly at queue-write — no double advisory) → member probe
    // (existence at ANY lifecycle state/kind; liveness is projection's
    // business). ONE aggregated advisory per unique unknown target,
    // naming every declaring step/role pair.
    {
      const unknownTargets: Map<
        string,
        { rig: string; declaredBy: { stepId: string; role: string }[] }
      > = new Map();
      const seenPairs: Set<string> = new Set();
      const probeRoleTargets = (roleName: string, stepId: string): void => {
        for (const target of specRow.spec.roles[roleName]?.preferred_targets ?? []) {
          if (isHumanSeatSession(target)) continue;
          const parsed = parseSessionName(target);
          if (parsed.kind !== "canonical") continue;
          if (!rigIsRegistered(parsed.rig)) continue;
          let memberExists: boolean;
          try {
            memberExists = rigMemberExists(this.rigDirectory, this.inventory, parsed.rig, target);
          } catch {
            // ADVISORY-NEVER-THROW (VM-caught, run-1): the probe rides the
            // full inventory projection, which can error on a
            // partial-schema DB (e.g. a test fixture without the snapshots
            // table). A probe error means the inventory cannot vouch
            // EITHER way — skip silently; an advisory path must never be
            // able to fail the instantiate.
            continue;
          }
          if (memberExists) continue;
          const pairKey = JSON.stringify([target, stepId, roleName]);
          if (seenPairs.has(pairKey)) continue;
          seenPairs.add(pairKey);
          const entry = unknownTargets.get(target) ?? { rig: parsed.rig, declaredBy: [] };
          entry.declaredBy.push({ stepId, role: roleName });
          unknownTargets.set(target, entry);
        }
      };
      for (const step of specRow.spec.steps) {
        if (step.actor_role) probeRoleTargets(step.actor_role, step.id);
        if (step.gate && !isHumanSeatSession(step.gate.target)) {
          probeRoleTargets(step.gate.target, step.id);
        }
      }
      for (const [target, { rig, declaredBy }] of unknownTargets) {
        const declares = declaredBy
          .map((d) => `step "${d.stepId}" (role "${d.role}")`)
          .join(", ");
        advisories.push(
          `preferred target "${target}" names rig "${rig}" (registered) but NO member of that rig has this coordinate — declared by ${declares}. ` +
            `Work routed there will not be claimed; it will surface as a stuck exception. ` +
            `Check the member name against \`rig ps\`, or add the member to rig "${rig}".`,
        );
      }
    }

    // OPR.0.4.6.WF2 FR-5: a gated ENTRY step compiles to the gate item
    // (human-routed or handler-routed) and the instance parks waiting
    // from birth — same socket as a mid-flow gate.
    // OPR.0.4.6.FAC1 (ARCH Q2/call-site row 3): the ENTRY step gets
    // FULL live resolution at instantiate and is RECORDED — the entry
    // packet is actually created now (the first routing decision), so
    // this is resolve-once, not eager pre-resolution. A tier-3 failure
    // here re-throws under the entry error code, candidates preserved.
    const entryRoleCtx = roleResolutionContext(this.rigDirectory, this.inventory, boundRig);
    let entryGate: GateCompileResult | null;
    let entryOwner: string | null;
    try {
      entryGate = entryStep.gate
        ? compileGate(specRow.spec, entryStep, runtimeOf, entryRoleCtx)
        : null;
      if (entryGate) {
        entryOwner = entryGate.destinationSession;
      } else if (input.entryOwnerSession) {
        reconcileExplicitOwnerHarness(entryStep, input.entryOwnerSession, runtimeOf);
        entryOwner = input.entryOwnerSession;
      } else {
        entryOwner = resolveDefaultOwner(specRow.spec, entryStep, runtimeOf, entryRoleCtx);
      }
    } catch (err) {
      if (err instanceof WorkflowProjectorError && err.code === "next_owner_unresolved") {
        // entry_owner_unresolved SPEAKS CANDIDATES: same structured
        // details, the entry site's error-code contract preserved.
        throw new WorkflowProjectorError(
          "entry_owner_unresolved",
          `cannot instantiate: ${err.message}`,
          { specPath: input.specPath, entryStepId: entryStep.id, entryRole: entryStep.actor_role, ...(err.details ?? {}) },
        );
      }
      throw err;
    }
    if (!entryOwner) {
      throw new WorkflowProjectorError(
        "entry_owner_unresolved",
        `cannot instantiate: entry step "${entryStep.id}" (role "${String(entryStep.actor_role)}") has no preferred_targets and no entryOwnerSession was supplied`,
        { specPath: input.specPath, entryStepId: entryStep.id, entryRole: entryStep.actor_role },
      );
    }
    // Every gate kind compiles to the packet's OWNER (a human gate: the role owner, parked on the human; a handler-role gate: the
    // handler seat), so the owner is refused like any other (R1 F1: a handler role resolving to a human).
    refuseHumanStepOwner(entryOwner, { specPath: input.specPath, stepId: entryStep.id });

    const preallocatedEntryQitemId = newQitemId(this.clock.now());
    const preallocatedInstanceId = ulid();
    const lifecycleBinding = input.lifecycle
      ? { ...input.lifecycle.binding, entryQitemId: preallocatedEntryQitemId }
      : null;
    const entryGateException =
      entryGate
        ? classifyGateTrip({
            workflowName: specRow.name,
            instanceId: preallocatedInstanceId,
            gatedStepId: entryStep.id,
            gateKind: entryGate.kind,
            gatePacketId: preallocatedEntryQitemId,
            parkOn: entryGate.parkOn,
          })
        : null;
    const packetAddressed = specRow.spec.steps.some((step) => step.depends_on !== undefined);
    const committed = this.runtimeCommitter.commitInstantiation({
      createInstance: {
        instanceId: preallocatedInstanceId,
        workflowName: specRow.name,
        workflowVersion: specRow.version,
        createdBySession: input.createdBySession,
        createdByProvenance: input.identityProvenance ?? null,
        initialFrontier: [],
        currentStepId: entryStep.id,
        boundRig,
        lifecycle: input.lifecycle && lifecycleBinding
          ? {
              ...input.lifecycle,
              binding: lifecycleBinding,
            }
          : undefined,
      },
      entryPacket: {
        qitemId: preallocatedEntryQitemId,
        sourceSession: input.createdBySession,
        destinationSession: entryOwner,
        body: workflowInstantiateBody({
          binding: lifecycleBinding,
          library: this.guidanceLibrary, repository: this.workspaceRepository, files: this.guidanceFiles, openrigHome: this.ambient.openrigHome,
          spec: specRow.spec,
          instanceId: preallocatedInstanceId,
          entryStep,
          rootObjective: input.rootObjective,
          gate: entryGate,
          packetId: preallocatedEntryQitemId,
          ownerSession: entryOwner,
        }),
        priority: "routine",
        tier: entryGate?.tier ?? "mode2",
        tags: [
          "workflow",
          entryGate ? "gate" : "entry",
          `workflow:${specRow.name}`,
          `instance:${preallocatedInstanceId}`,
          ...(entryGateException ? workflowExceptionTags(entryGateException.identity).filter((t) => !t.startsWith("workflow:") && !t.startsWith("instance:")) : []),
        ],
        summary: entryGate?.summary ?? undefined,
        evidenceRef: entryGate?.evidenceRef ?? undefined,
        identityProvenance: input.identityProvenance ?? null,
      },
      bindFrontierStepId: packetAddressed ? entryStep.id : undefined,
      gatePark: entryGate?.parkOn
        ? {
            actorSession: input.createdBySession,
            identityProvenance: input.identityProvenance ?? null,
            packetState: "blocked",
            closureReason: "blocked_on",
            blockedOn: entryGate.parkOn,
            transitionNote: `workflow gate: parked on ${entryGate.parkOn} pending sign-off`,
          }
        : undefined,
      initialStatus: entryGate ? "waiting" : "active",
      keepalive: {
        targetSession: entryOwner,
        registeredBySession: input.createdBySession,
        packetId: packetAddressed ? preallocatedEntryQitemId : undefined,
      },
      event: {
        type: "workflow.instantiated",
        instanceId: preallocatedInstanceId,
        workflowName: specRow.name,
        workflowVersion: specRow.version,
        createdBy: input.createdBySession,
      },
    });
    const lastEvent = committed.persistedEvents[committed.persistedEvents.length - 1];
    if (lastEvent) {
      this.eventBus.notifySubscribers(lastEvent);
    }
    await this.queueRepo.maybeNudge(
      committed.entryPacket.qitemId,
      committed.entryPacket.destinationSession,
      committed.entryPacket.nudge,
    );

    const finalInstance = this.instanceStore.getByIdOrThrow(committed.instanceId);
    return {
      instance: finalInstance,
      spec: specRow,
      entryQitemId: committed.entryPacket.qitemId,
      entryOwnerSession: entryOwner,
      advisories,
      replayed: false,
    };
  }

  /** Attach (or replace) the post-commit async EdgWorkflowExecutor for `guarded_exec` workflow steps (EDG P3c). */
  attachGuardedExecExecutor(executor: EdgWorkflowExecutor | undefined): void {
    this.guardedExecExecutor = executor;
  }

  async project(input: ProjectStepInput): Promise<ProjectStepResult> {
    const result = await this.projector.project(input);
    this.reconcileStuckExceptions(input.instanceId);
    if (this.guardedExecExecutor && result.guardedExecDispatches && result.guardedExecDispatches.length > 0) {
      for (const req of result.guardedExecDispatches) {
        this.guardedExecExecutor.enqueue(req);
      }
    }
    return result;
  }

  /** Txn 2 handback from EdgWorkflowExecutor: closes the `daemon:edg` packet + persists `daemon_workflow_step` CCS exclusively through `project()`. */
  async completeGuardedExecStep(completion: GuardedExecStepCompletion): Promise<ProjectStepResult> {
    return this.project({
      instanceId: completion.instanceId,
      currentPacketId: completion.packetId,
      exit: completion.exit,
      resultNote: completion.resultNote,
      evidenceRef: completion.evidenceRef,
      closureEvidence: completion.closureEvidence,
      edgSnapshot: completion.edgSnapshot,
      actorSession: DAEMON_EDG_ACTOR,
      identityProvenance: null,
    });
  }

  /** Recheck each recorded overdue packet, never a sibling's verdict. The
   * decision and closure commit atomically through WorkflowRuntimeCommitter; boot repairs a crash after project. */
  reconcileStuckExceptions(instanceId?: string): number {
    let closedCount = 0;
    const persisted = this.runtimeCommitter.commitStuckExceptionClosures(() => {
      const closures: {
        qitemId: QitemId;
        actorSession: string;
        packetState: QueueState;
        closureReason: ClosureReason;
        transitionNote: string;
      }[] = [];
      const rows = this.queueRepo.itemReads.workflowStuckExceptionCandidates(instanceId);
      // OF-159: a stuck-exception item whose saved tags are damaged cannot be rechecked (its instance and packet live there). It is
      // named every pass and left open, never skipped as if it were not an item.
      for (const damaged of this.queueRepo.itemReads.damagedTaggedItems({ tags: ["workflow-exception", "exception:stuck_overdue", ...(instanceId ? [`instance:${instanceId}`] : [])], states: OPEN_QUEUE_STATES })) {
        console.error(`[workflow-runtime] stuck exception ${damaged.qitemId} left open: its saved tags are not readable JSON (repair or remove the row)`);
      }
      for (const row of rows) {
        const tags: unknown = JSON.parse(row.tags);
        if (!Array.isArray(tags)) {
          console.error(`[workflow-runtime] stuck exception ${row.qitemId} left open: its saved tags are not a list of tags (repair or remove the row)`);
          continue;
        }
        const one = (prefix: string): string | undefined => {
          const values = tags.filter((tag): tag is string => typeof tag === "string" && tag.startsWith(prefix));
          const [only] = values;
          return values.length === 1 && only !== undefined ? only.slice(prefix.length) : undefined;
        };
        const id = one("instance:");
        const occurrence = one("occurrence:");
        if (!id || !occurrence) continue;
        const packetId = mintQitemId(occurrence);
        // OF-136: an instance or packet whose saved columns are damaged cannot certify recovery either. It is named and left
        // for the next pass; one damaged row neither ends the pass for the exceptions beside it nor (this runs inside
        // project()) turns a projection that already succeeded into a failure.
        let instance: WorkflowInstance | null;
        let packet: QueueItem | null;
        try {
          instance = this.instanceStore.getById(id);
          packet = this.queueRepo.getById(packetId);
        } catch (err) {
          if (!isUnreadableRowError(err)) throw err;
          console.error(`[workflow-runtime] stuck exception ${row.qitemId} left open: ${err.table} row ${err.rowId} has a saved ${err.columns.join(", ")} that is not readable JSON (repair or remove the row)`);
          continue;
        }
        // Unknown or conflicting provenance cannot certify recovery.
        if (!instance || !packet || one("workflow:") !== instance.workflowName
          || !packet.tags?.includes(`instance:${id}`)
          || !packet.tags.includes(`workflow:${instance.workflowName}`)) continue;
        if (!["active", "waiting", "completed", "failed", "aborted"].includes(instance.status)) continue;
        const live = instance.currentFrontier.includes(packetId)
          && (instance.status === "active" || instance.status === "waiting");
        if (live) {
          const anchor = packet.state === "in-progress"
            ? packet.closureRequiredAt ?? packet.claimedAt ?? packet.tsCreated : packet.tsCreated;
          // workspaces-8vpk S15: the deadline reads the anchor through the mint, so an anchor it cannot read cannot certify recovery.
          if (storedInstantMs(anchor) === null) continue;
          const binding = this.instanceStore.getFrontierBinding(id, packetId);
          const verdict = evaluateStepDeadline({ ...instance, currentFrontier: [packetId],
            currentStepId: binding?.stepId ?? instance.currentStepId }, [packet], new Date(this.clock.now()));
          if (verdict.state !== "healthy") continue;
        }
        closures.push({
          qitemId: row.qitemId,
          actorSession: instance.createdBySession,
          packetState: "done",
          closureReason: "no-follow-on",
          transitionNote: `workflow overdue occurrence resolved: instance ${id}, packet ${packetId}; ${live ? `packet is ${packet.state} and no longer overdue` : "packet is no longer an active frontier obligation"}`,
        });
      }
      closedCount = closures.length;
      return { closures };
    });
    const lastEvent = persisted[persisted.length - 1];
    if (lastEvent) {
      this.eventBus.notifySubscribers(lastEvent);
    }
    return closedCount;
  }

  inspect(instanceId: string): {
    instance: WorkflowInstance;
    frontier: {
      packetId: QitemId;
      stepId: string | null;
      ownerSession: string | null;
      queueState: string | null;
      blockedOn: string | null;
      targetedAction: "project" | "route" | "indeterminate";
      dependsOn: string[];
      gate: WorkflowStepSpec["gate"] | null;
      acceptance: WorkflowStepSpec["acceptance"] | null;
      receiptRequired: boolean;
      deadline: WorkflowDeadlineVerdict;
      waiting: import("../queue/ports.js").WaitingView | null;
    }[];
    failures: (WorkflowFailureOccurrence & { targetedAction: "resume" | "none" })[];
    unknowns: string[];
    boundaryObligations: LifecycleObligation[];
  } {
    const instance = this.instanceStore.getByIdOrThrow(instanceId);
    const unknowns: string[] = [];
    const spec = this.specCache.getByNameVersion(instance.workflowName, instance.workflowVersion)?.spec;
    const frontier = instance.currentFrontier.map((packetId) => {
      const binding = this.instanceStore.getFrontierBinding(instanceId, packetId);
      const packet = this.queueRepo.getById(packetId);
      const stepId = binding?.stepId ?? (instance.currentFrontier.length === 1 ? instance.currentStepId : null);
      const step = stepId ? spec?.steps.find((candidate) => candidate.id === stepId) : undefined;
      if (!binding && instance.currentFrontier.length > 1) unknowns.push(`frontier packet ${packetId} has no unique step binding`);
      if (!packet) unknowns.push(`frontier packet ${packetId} has no queue row`);
      return {
        packetId,
        stepId,
        ownerSession: packet?.destinationSession ?? null,
        queueState: packet?.state ?? null,
        blockedOn: packet?.blockedOn ?? null,
        waiting: packet?.waiting ?? null,
        targetedAction: stepId && packet ? "project" as const : "indeterminate" as const,
        dependsOn: step?.depends_on ?? [],
        gate: step?.gate ?? null,
        acceptance: step?.acceptance ?? null,
        receiptRequired: stepId !== null && requiredLifecycleSteps(instance.lifecycleBinding).includes(stepId),
        deadline: evaluateStepDeadline(
          { ...instance, currentFrontier: [packetId], currentStepId: stepId },
          packet ? [packet] : [],
          new Date(this.clock.now()),
        ),
      };
    });
    const failureResumeAvailable = instance.status !== "completed" && instance.status !== "aborted";
    const failures = this.instanceStore.listFailureOccurrences(instanceId).map((failure) => ({
      ...failure,
      targetedAction: failure.status === "unresolved" && failureResumeAvailable
        ? "resume" as const
        : "none" as const,
    }));
    return { instance, frontier, failures, unknowns, boundaryObligations: lifecycleObligations(this.workflowInstances, instanceId, instance.lifecycleBinding, spec?.steps ?? [], instance.currentFrontier) };
  }

  abort(input: { instanceId: string; reason: string; actorSession: string; identityProvenance?: IdentityProvenance | null }): Promise<{
    instanceId: string;
    closedPacketIds: string[];
    status: "aborted";
  }> {
    try {
      if (!input.reason.trim()) {
        throw new WorkflowProjectorError("abort_reason_required", "workflow abort requires a non-empty reason");
      }
      const closedPacketIds: string[] = [];
      const persisted = this.runtimeCommitter.commitAbort(() => {
        const instance = this.instanceStore.getByIdOrThrow(input.instanceId);
        refuseDamagedFrontier(instance);
        if (instance.status === "completed" || instance.status === "aborted") {
          throw new WorkflowProjectorError("instance_not_abortable", `instance ${instance.instanceId} is ${instance.status}`, { instanceId: instance.instanceId, status: instance.status });
        }
        const spec = this.specCache.getByNameVersion(instance.workflowName, instance.workflowVersion)?.spec;
        const bindingByPacket = new Map(this.instanceStore.listFrontierBindings(instance.instanceId).map((binding) => [binding.packetId, binding]));
        const closedAt = this.clock.now();
        const packets: { packetId: QitemId; stepId: string; stepRole: string }[] = [];
        for (const packetId of instance.currentFrontier) {
          const packet = this.queueRepo.getById(packetId);
          if (!packet) throw new WorkflowProjectorError("packet_not_found", `frontier packet ${packetId} not found`, { instanceId: instance.instanceId, packetId });
          const binding = bindingByPacket.get(packetId);
          const stepId = binding?.stepId ?? (instance.currentFrontier.length === 1 ? instance.currentStepId : null);
          if (!stepId) throw new WorkflowProjectorError("frontier_binding_indeterminate", `cannot abort: packet ${packetId} has no step binding`, { instanceId: instance.instanceId, packetId });
          const step = spec?.steps.find((candidate) => candidate.id === stepId);
          packets.push({ packetId, stepId, stepRole: step?.actor_role ?? "unknown" });
          closedPacketIds.push(packetId);
        }
        return {
          instanceId: instance.instanceId,
          actorSession: input.actorSession,
          identityProvenance: input.identityProvenance ?? null,
          reason: input.reason,
          closedAt,
          expectedVersion: requireWorkflowInstanceVersion(instance),
          packetState: "canceled",
          closureReason: "failed",
          instanceStatus: "aborted",
          currentStepId: "clear",
          transitionNote: `workflow abort by ${input.actorSession}: ${input.reason}`,
          packets,
          event: {
            type: "workflow.failed",
            instanceId: instance.instanceId,
            workflowName: instance.workflowName,
            reason: `aborted: ${input.reason}`,
          },
        };
      });
      const lastEvent = persisted[persisted.length - 1];
      if (lastEvent) {
        this.eventBus.notifySubscribers(lastEvent);
      }
      return Promise.resolve({
        instanceId: input.instanceId,
        closedPacketIds,
        status: "aborted",
      });
    } catch (err) {
      return Promise.reject(err instanceof Error ? err : new Error(String(err)));
    }
  }

  /**
   * OPR.0.4.6.WF3 FR-4 — `route`: re-target the CURRENT FRONTIER step
   * of a live instance to a new owner. THE ADJUDICATED MECHANISM
   * (arch, formal, on the advance-authority ground): CLOSE + RECREATE
   * + FRONTIER REBIND in ONE scribe transaction. Revocation is
   * STRUCTURAL: the old packet leaves the frontier inside this txn, so
   * a zombie old owner's stale `project` hits the shipped
   * `packet_not_on_frontier` 409 — zero new validation machinery on
   * the hot advance path (the weighed-and-rejected alternative).
   *
   * The observable contract (PRD FR-4 (1)-(8)):
   *   (1) owner = target after route      (5) frontier non-dangling
   *   (2) current_step_id UNCHANGED       (6) additive event detail
   *   (3) actor+reason+old→new durable    (7) pin + version guard held
   *   (4) NO forged completion closure    (8) zombie structurally 409'd
   * Route is NOT an advance: hop_count does not bump (max_hops counts
   * steps, not re-targets); BR-3 — `project` stays the sole advance.
   */
  /**
   * OPR.0.4.6.WF5 FR-4 — RESUME from where it stopped (redrive
   * semantics, the one engine extension). One scribe transaction:
   * failed → active REBOUND to the failed step, a FRESH frontier packet
   * to the step's RE-RESOLVED owner, the trail preserved and extended
   * (completed steps never re-run), the livelock rail re-baselined
   * (hops-since-resume — exactly one more bounded window), the redrive
   * count recorded, open exception items for THIS occurrence closed
   * (resolve+resume closes the occurrence; a later re-failure is a NEW
   * occurrence), keepalive re-armed, additive workflow.resumed event.
   *
   * THE ARCH PIN (plan Rev-2, binding): the owner is RE-RESOLVED
   * through the SAME resolution path projection uses
   * (resolveDefaultOwner — preferred_targets + harness reconciliation),
   * NEVER copied from the closed packet's recorded destination: a dead
   * seat is a common CAUSE of the exception, and resume is the one
   * sanctioned re-resolution point (FAC-1 R1) the binding layer later
   * upgrades uniformly.
   */
  async resume(input: {
    instanceId: string;
    occurrenceId?: string | undefined;
    decision?: string | undefined;
    actorSession: string;
    identityProvenance?: IdentityProvenance | null;
  }): Promise<{
    instanceId: string;
    stepId: string;
    newPacketId: QitemId;
    ownerSession: string;
    resumeCount: number;
    exceptionItemsClosed: number;
    absorbedReplay?: boolean;
  }> {
    const occurrences = this.instanceStore.listFailureOccurrences(input.instanceId);
    if (input.occurrenceId || occurrences.length > 0) {
      return this.resumeFailureOccurrence(input);
    }
    let resolvedInstanceId = input.instanceId;
    let resolvedStepId = "";
    let resolvedOwner = "";
    let resolvedResumeCount = 0;

    const committed = this.runtimeCommitter.commitResume(() => {
      const instance = this.instanceStore.getByIdOrThrow(input.instanceId);
      refuseDamagedFrontier(instance);
      if (instance.status !== "failed") {
        throw new WorkflowProjectorError(
          "instance_not_failed",
          `instance ${instance.instanceId} is ${instance.status}; resume re-drives FAILED instances only (a waiting instance resumes via the shipped project path; an active instance needs no resume)`,
          { instanceId: instance.instanceId, status: instance.status, expectedStatus: "failed" },
        );
      }
      const specRow = this.specCache.getByNameVersion(instance.workflowName, instance.workflowVersion);
      if (!specRow) {
        throw new WorkflowProjectorError(
          "spec_not_cached",
          `workflow spec ${instance.workflowName}@${instance.workflowVersion} is not in the spec cache; re-run validate to refresh it before resuming`,
          { workflowName: instance.workflowName, workflowVersion: instance.workflowVersion },
        );
      }
      const spec = specRow.spec;
      const decision = (instance.lastContinuationDecision ?? {}) as {
        currentStep?: string;
        closedPacket?: QitemId;
      };
      const failedStepId = decision.currentStep;
      const failedPacketId = decision.closedPacket;
      if (!failedStepId) {
        throw new WorkflowProjectorError(
          "resume_step_unrecoverable",
          `instance ${instance.instanceId} carries no recorded failed step (pre-R2 row without lastContinuationDecision.currentStep); cannot rebind — instantiate a fresh run`,
          { instanceId: instance.instanceId },
        );
      }
      const step = spec.steps.find((st) => st.id === failedStepId);
      if (!step) {
        throw new WorkflowProjectorError(
          "resume_step_missing_from_spec",
          `failed step "${failedStepId}" no longer exists in ${instance.workflowName}@${instance.workflowVersion}; fix the spec (the cached version is authoritative for in-flight instances) or instantiate a fresh run`,
          { instanceId: instance.instanceId, stepId: failedStepId },
        );
      }

      if (step.executor === "guarded_exec") {
        throw new WorkflowProjectorError(
          "guarded_exec_resume_unsupported",
          `failed step "${step.id}" is a daemon guarded_exec step and cannot be re-driven as an agent seat step; instantiate a fresh run or route via an agent step`,
          { instanceId: instance.instanceId, stepId: step.id },
        );
      }

      const owner = resolveDefaultOwner(
        spec,
        step,
        (session) => nodeRuntimeOf(this.rigDirectory, session, this.sessionNames),
        roleResolutionContext(this.rigDirectory, this.inventory, instance.boundRig),
      );
      if (!owner) {
        throw new WorkflowProjectorError(
          "next_owner_unresolved",
          `cannot resolve an owner for failed step "${step.id}" (role "${String(step.actor_role)}"); add preferred_targets to the role before resuming`,
          { instanceId: instance.instanceId, stepId: step.id, role: step.actor_role },
        );
      }
      refuseHumanStepOwner(owner, { instanceId: instance.instanceId, stepId: step.id });

      const redrivePacketId = newQitemId(this.clock.now());
      const nextResumeCount = instance.resumeCount + 1;
      const closeExceptionPackets = failedPacketId
        ? this.planFailureExceptionClosures(instance.instanceId, failedPacketId, step.id, input)
        : [];
      resolvedInstanceId = instance.instanceId;
      resolvedStepId = step.id;
      resolvedOwner = owner;
      resolvedResumeCount = nextResumeCount;
      return {
        instanceId: instance.instanceId,
        actorSession: input.actorSession,
        identityProvenance: input.identityProvenance ?? null,
        expectedVersion: requireWorkflowInstanceVersion(instance),
        instanceStatus: "active",
        redrivePacket: {
          qitemId: redrivePacketId,
          sourceSession: input.actorSession,
          destinationSession: owner,
          body: withWorkflowContinuation({
            binding: instance.lifecycleBinding,
            library: this.guidanceLibrary, repository: this.workspaceRepository, files: this.guidanceFiles, openrigHome: this.ambient.openrigHome,
            body:
              `WORKFLOW RESUME (redrive)\n` +
              `workflow: ${instance.workflowName} v${instance.workflowVersion}\n` +
              `instance: ${instance.instanceId}\n` +
              `step: ${step.id} (role ${String(step.actor_role)}) — re-driven from the recorded failure; completed steps are NOT re-run\n` +
              `resumed by: ${input.actorSession} (redrive #${String(nextResumeCount)})\n` +
              (input.decision ? `decision: ${input.decision}\n` : "") +
              `history: rig workflow trace ${instance.instanceId}`,
            instanceId: instance.instanceId,
            packetId: redrivePacketId,
            ownerSession: owner,
            step,
            contextRefs: specRow.spec.context_refs,
          }),
          priority: "routine",
          tier: "mode2",
          tags: [
            "workflow",
            "resume",
            `workflow:${instance.workflowName}`,
            `instance:${instance.instanceId}`,
          ],
          chainOfRecord: failedPacketId ? [failedPacketId] : undefined,
        },
        closeExceptionPackets,
        frontierUpdate: {
          nextFrontier: [redrivePacketId],
          decideCurrentStepId: () => step.id,
          resumeCount: nextResumeCount,
          hopsBaseline: instance.hopCount,
        },
        keepalive: { targetSession: owner },
        event: {
          type: "workflow.resumed",
          instanceId: instance.instanceId,
          workflowName: instance.workflowName,
          stepId: step.id,
          resumedBy: input.actorSession,
          decision: input.decision ?? null,
          resumeCount: nextResumeCount,
        },
      };
    });
    const lastEvent = committed.persistedEvents[committed.persistedEvents.length - 1];
    if (lastEvent) {
      this.eventBus.notifySubscribers(lastEvent);
    }
    await this.queueRepo.deliverWakeForSuccessor(
      committed.createdPacket.qitemId,
      committed.createdPacket.destinationSession,
      committed.createdPacket.nudge,
      input.actorSession,
    );
    return {
      instanceId: resolvedInstanceId,
      stepId: resolvedStepId,
      newPacketId: committed.createdPacket.qitemId,
      ownerSession: resolvedOwner,
      resumeCount: resolvedResumeCount,
      exceptionItemsClosed: committed.exceptionItemsClosed,
    };
  }

  /** Pure planner for closing open failure exception items belonging to this failed occurrence. */
  private planFailureExceptionClosures(
    instanceId: string,
    failedPacketId: QitemId,
    stepId: string,
    input: { actorSession: string; decision?: string | undefined },
  ): { qitemId: QitemId; packetState: QueueState; closureReason: ClosureReason; transitionNote: string }[] {
    const openItems = this.queueRepo.itemReads.workflowFailureExceptionIds(instanceId, failedPacketId);
    // OF-159: an exception item for this occurrence whose saved tags are damaged cannot be closed here (nor read to prove it is this
    // occurrence's); it is named and left open, so the redrive does not report the occurrence cleared while it hides.
    for (const damaged of this.queueRepo.itemReads.damagedTaggedItems({ tags: ["workflow-exception", `instance:${instanceId}`, `occurrence:${failedPacketId}`], states: OPEN_QUEUE_STATES })) {
      console.error(`[workflow-runtime] exception item ${damaged.qitemId} for occurrence ${failedPacketId} left open: its saved tags are not readable JSON (repair or remove the row)`);
    }
    const transitionNote = `workflow resume: occurrence resolved by ${input.actorSession} redriving step ${stepId}${input.decision ? ` — ${input.decision}` : ""}`;
    return openItems.map((qitemId) => ({
      qitemId,
      packetState: "done",
      closureReason: "no-follow-on",
      transitionNote,
    }));
  }

  private async resumeFailureOccurrence(input: {
    instanceId: string;
    occurrenceId?: string | undefined;
    decision?: string | undefined;
    actorSession: string;
    identityProvenance?: IdentityProvenance | null;
  }): Promise<{
    instanceId: string;
    stepId: string;
    newPacketId: QitemId;
    ownerSession: string;
    resumeCount: number;
    exceptionItemsClosed: number;
    absorbedReplay?: boolean;
  }> {
    const all = this.instanceStore.listFailureOccurrences(input.instanceId);
    const selected = input.occurrenceId
      ? all.find((occurrence) => occurrence.occurrenceId === input.occurrenceId)
      : undefined;
    if (selected?.status === "resolved" && selected.redrivePacketId) {
      if (selected.resumeDecision !== (input.decision ?? null)) {
        throw new WorkflowProjectorError(
          "failure_occurrence_replay_conflict",
          `failure occurrence ${selected.occurrenceId} was already resumed with different decision bytes`,
          {
            instanceId: input.instanceId,
            occurrenceId: selected.occurrenceId,
            expectedDecision: selected.resumeDecision,
            attemptedDecision: input.decision ?? null,
          },
        );
      }
      const packet = this.queueRepo.getById(selected.redrivePacketId);
      if (!packet) {
        throw new WorkflowProjectorError("failure_occurrence_replay_indeterminate", `resolved occurrence ${selected.occurrenceId} points to missing redrive packet ${selected.redrivePacketId}`, { instanceId: input.instanceId, occurrenceId: selected.occurrenceId });
      }
      const instance = this.instanceStore.getByIdOrThrow(input.instanceId);
      return { instanceId: input.instanceId, stepId: selected.stepId, newPacketId: selected.redrivePacketId, ownerSession: packet.destinationSession, resumeCount: instance.resumeCount, exceptionItemsClosed: 0, absorbedReplay: true };
    }
    const unresolved = all.filter((occurrence) => occurrence.status === "unresolved");
    if (!input.occurrenceId && unresolved.length !== 1) {
      throw new WorkflowProjectorError("failure_occurrence_required", `instance ${input.instanceId} has ${String(unresolved.length)} unresolved failure occurrences; --occurrence is required`, { instanceId: input.instanceId, candidates: unresolved });
    }
    const occurrence = input.occurrenceId ? selected : unresolved[0];
    if (occurrence?.status !== "unresolved") {
      throw new WorkflowProjectorError("failure_occurrence_not_unresolved", `failure occurrence ${input.occurrenceId ?? "(unspecified)"} is not unresolved`, { instanceId: input.instanceId, occurrenceId: input.occurrenceId ?? null });
    }

    let resolvedInstanceId = input.instanceId;
    let resolvedStepId = occurrence.stepId;
    let resolvedOwner = "";
    let resolvedResumeCount = 0;

    const committed = this.runtimeCommitter.commitResume(() => {
      const instance = this.instanceStore.getByIdOrThrow(input.instanceId);
      refuseDamagedFrontier(instance);
      if (instance.status === "completed" || instance.status === "aborted") {
        throw new WorkflowProjectorError("instance_not_resumable", `instance ${instance.instanceId} is ${instance.status}`, { instanceId: instance.instanceId, status: instance.status });
      }
      const specRow = this.specCache.getByNameVersion(instance.workflowName, instance.workflowVersion);
      if (!specRow) throw new WorkflowProjectorError("spec_not_cached", `workflow spec ${instance.workflowName}@${instance.workflowVersion} is not cached`);
      const step = specRow.spec.steps.find((candidate) => candidate.id === occurrence.stepId);
      if (!step) throw new WorkflowProjectorError("resume_step_missing_from_spec", `failed step "${occurrence.stepId}" no longer exists`, { instanceId: instance.instanceId, stepId: occurrence.stepId });
      if (step.executor === "guarded_exec") {
        throw new WorkflowProjectorError(
          "guarded_exec_resume_unsupported",
          `failed step "${step.id}" is a daemon guarded_exec step and cannot be re-driven as an agent seat step; instantiate a fresh run or route via an agent step`,
          { instanceId: instance.instanceId, stepId: step.id },
        );
      }

      const owner = resolveDefaultOwner(specRow.spec, step, (session) => nodeRuntimeOf(this.rigDirectory, session, this.sessionNames), roleResolutionContext(this.rigDirectory, this.inventory, instance.boundRig));
      if (!owner) throw new WorkflowProjectorError("next_owner_unresolved", `cannot resolve owner for failed step "${step.id}"`);
      refuseHumanStepOwner(owner, { instanceId: instance.instanceId, stepId: step.id });
      const redrivePacketId = newQitemId(this.clock.now());
      const closeExceptionPackets = this.planFailureExceptionClosures(instance.instanceId, occurrence.failedPacketId, step.id, input);
      const nextFrontier = [...instance.currentFrontier, redrivePacketId];
      const nextResumeCount = instance.resumeCount + 1;
      resolvedInstanceId = instance.instanceId;
      resolvedStepId = step.id;
      resolvedOwner = owner;
      resolvedResumeCount = nextResumeCount;
      return {
        instanceId: instance.instanceId,
        actorSession: input.actorSession,
        identityProvenance: input.identityProvenance ?? null,
        expectedVersion: requireWorkflowInstanceVersion(instance),
        instanceStatus: "active",
        redrivePacket: {
          qitemId: redrivePacketId,
          sourceSession: input.actorSession,
          destinationSession: owner,
          body: withWorkflowContinuation({
            binding: instance.lifecycleBinding,
            library: this.guidanceLibrary, repository: this.workspaceRepository, files: this.guidanceFiles, openrigHome: this.ambient.openrigHome,
            body: `WORKFLOW RESUME (packet redrive)\nworkflow: ${instance.workflowName} v${instance.workflowVersion}\ninstance: ${instance.instanceId}\noccurrence: ${occurrence.occurrenceId}\nstep: ${step.id}\n${input.decision ? `decision: ${input.decision}\n` : ""}`,
            instanceId: instance.instanceId,
            packetId: redrivePacketId,
            ownerSession: owner,
            step,
            contextRefs: specRow.spec.context_refs,
          }),
          priority: "routine",
          tier: "mode2",
          tags: ["workflow", "resume", `workflow:${instance.workflowName}`, `instance:${instance.instanceId}`, `occurrence:${occurrence.occurrenceId}`],
          chainOfRecord: [occurrence.failedPacketId],
        },
        frontierBinding: {
          stepId: occurrence.stepId,
          branchDrive: occurrence.branchDrive + 1,
          hopCount: occurrence.hopCount,
          hopsBaseline: occurrence.hopCount,
        },
        resolveOccurrence: {
          occurrenceId: occurrence.occurrenceId,
          decision: input.decision,
        },
        closeExceptionPackets,
        frontierUpdate: {
          nextFrontier,
          decideCurrentStepId: (bindings) => {
            const [only] = bindings;
            return bindings.length === 1 && only ? only.stepId : "clear";
          },
          resumeCount: nextResumeCount,
          hopsBaseline: instance.hopCount,
          lastContinuationDecision: { action: "resume_occurrence", occurrenceId: occurrence.occurrenceId, redrivePacketId, actorSession: input.actorSession, decision: input.decision ?? null },
        },
        keepalive: {
          targetSession: owner,
          packetId: redrivePacketId,
        },
        event: {
          type: "workflow.resumed",
          instanceId: instance.instanceId,
          workflowName: instance.workflowName,
          stepId: step.id,
          occurrenceId: occurrence.occurrenceId,
          resumedBy: input.actorSession,
          decision: input.decision ?? null,
          resumeCount: nextResumeCount,
        },
      };
    });
    const lastEvent = committed.persistedEvents[committed.persistedEvents.length - 1];
    if (lastEvent) {
      this.eventBus.notifySubscribers(lastEvent);
    }
    await this.queueRepo.deliverWakeForSuccessor(
      committed.createdPacket.qitemId,
      committed.createdPacket.destinationSession,
      committed.createdPacket.nudge,
      input.actorSession,
    );
    return {
      instanceId: resolvedInstanceId,
      stepId: resolvedStepId,
      newPacketId: committed.createdPacket.qitemId,
      ownerSession: resolvedOwner,
      resumeCount: resolvedResumeCount,
      exceptionItemsClosed: committed.exceptionItemsClosed,
    };
  }

  async route(input: {
    instanceId: string;
    packetId?: QitemId | undefined;
    toSession: string;
    actorSession: string;
    identityProvenance?: IdentityProvenance | null;
    reason?: string | undefined;
  }): Promise<{
    instanceId: string;
    stepId: string | null;
    closedPacketId: QitemId;
    newPacketId: QitemId;
    fromSession: string;
    toSession: string;
    instanceStatus: WorkflowInstance["status"];
  }> {
    const routeState: {
      instanceId: string;
      stepId: string | null;
      oldPacketId: QitemId | null;
      fromSession: string;
      instanceStatus: WorkflowInstance["status"];
    } = {
      instanceId: input.instanceId,
      stepId: null,
      oldPacketId: null,
      fromSession: "",
      instanceStatus: "active",
    };

    const committed = this.runtimeCommitter.commitRoute(() => {
      const instance = this.instanceStore.getByIdOrThrow(input.instanceId);
      refuseDamagedFrontier(instance);
      if (instance.status !== "active" && instance.status !== "waiting") {
        throw new WorkflowProjectorError(
          "instance_not_active",
          `instance ${instance.instanceId} is ${instance.status}; only a live (active|waiting) instance can be re-routed`,
          { instanceId: instance.instanceId, status: instance.status },
        );
      }
      let oldPacketId = input.packetId;
      if (!oldPacketId) {
        if (instance.currentFrontier.length !== 1) {
          if (instance.currentFrontier.length === 0) {
            throw new WorkflowProjectorError(
              "packet_not_found",
              `instance ${instance.instanceId} has an empty frontier; nothing to re-route`,
              { instanceId: instance.instanceId },
            );
          }
          const candidates = instance.currentFrontier.map((packetId) => {
            const binding = this.instanceStore.getFrontierBinding(instance.instanceId, packetId);
            const packet = this.queueRepo.getById(packetId);
            return { packetId, stepId: binding?.stepId ?? null, ownerSession: packet?.destinationSession ?? null };
          });
          throw new WorkflowProjectorError(
            "frontier_packet_required",
            `instance ${instance.instanceId} has ${String(instance.currentFrontier.length)} live packets; --packet is required`,
            { instanceId: instance.instanceId, candidates },
          );
        }
        [oldPacketId] = instance.currentFrontier;
      }
      if (!oldPacketId) {
        throw new WorkflowProjectorError(
          "packet_not_found",
          `instance ${instance.instanceId} has no selectable frontier packet`,
          { instanceId: instance.instanceId },
        );
      }
      if (!instance.currentFrontier.includes(oldPacketId)) {
        throw new WorkflowProjectorError(
          "packet_not_on_frontier",
          `qitem ${oldPacketId} is not in workflow instance ${instance.instanceId} frontier`,
          { instanceId: instance.instanceId, packetId: oldPacketId, frontier: instance.currentFrontier },
        );
      }
      const oldPacket = this.queueRepo.getById(oldPacketId);
      if (!oldPacket) {
        throw new WorkflowProjectorError(
          "packet_not_found",
          `frontier packet ${oldPacketId} not found`,
          { instanceId: instance.instanceId, packetId: oldPacketId },
        );
      }
      const fromSession = oldPacket.destinationSession;

      const specRow = this.specCache.getByNameVersion(instance.workflowName, instance.workflowVersion);
      const oldBinding = this.instanceStore.getFrontierBinding(instance.instanceId, oldPacketId);
      const selectedStepId = oldBinding?.stepId ?? (instance.currentFrontier.length === 1 ? instance.currentStepId : null);
      const step =
        selectedStepId && specRow
          ? specRow.spec.steps.find((s) => s.id === selectedStepId) ?? null
          : null;
      if (fromSession === DAEMON_EDG_ACTOR || step?.executor === "guarded_exec" || input.toSession === DAEMON_EDG_ACTOR) {
        throw new WorkflowProjectorError(
          "guarded_exec_route_unsupported",
          `frontier packet ${oldPacketId} cannot be re-routed from or to daemon guarded_exec actor (${DAEMON_EDG_ACTOR})`,
          { instanceId: instance.instanceId, packetId: oldPacketId, stepId: selectedStepId, toSession: input.toSession },
        );
      }
      if (step) {
        reconcileExplicitOwnerHarness(step, input.toSession, (session) =>
          nodeRuntimeOf(this.rigDirectory, session, this.sessionNames),
        );
      }
      refuseHumanStepOwner(input.toSession, { instanceId: instance.instanceId, stepId: selectedStepId, packetId: oldPacketId });

      // workspaces-h5yos.5: a packet parked on a human-class session re-parks on the same human, so the successor carries what
      // the human needs (the h5yos.3 rule). A packet parked before h5yos.3 may carry neither; its own summary wins, else the
      // actor's reason names what is asked; with neither the re-route refuses here, before any write.
      const humanBlocker = oldPacket.state === "blocked" && typeof oldPacket.blockedOn === "string" && isHumanSeatSessionRef(oldPacket.blockedOn)
        ? oldPacket.blockedOn : null;
      const humanPark = humanBlocker !== null
        ? humanParkFields([oldPacket.summary, input.reason], oldPacket.evidenceRef, instance.instanceId)
        : null;
      if (humanBlocker !== null && !humanPark) {
        throw new WorkflowProjectorError(
          "reroute_park_summary_required",
          `packet ${oldPacketId} is parked on ${humanBlocker}, a human, and has no summary of what is asked of them: pass --reason naming it`,
          { instanceId: instance.instanceId, packetId: oldPacketId, blockedOn: oldPacket.blockedOn, missingFields: ["summary"] },
        );
      }

      const routedPacketId = newQitemId(this.clock.now());
      const nextFrontier = instance.currentFrontier.map((packetId) => packetId === oldPacketId ? routedPacketId : packetId);
      routeState.instanceId = instance.instanceId;
      routeState.stepId = selectedStepId;
      routeState.oldPacketId = oldPacketId;
      routeState.fromSession = fromSession;
      routeState.instanceStatus = instance.status;
      return {
        instanceId: instance.instanceId,
        oldPacketId,
        actorSession: input.actorSession,
        identityProvenance: input.identityProvenance ?? null,
        toSession: input.toSession,
        expectedVersion: requireWorkflowInstanceVersion(instance),
        instanceStatus: instance.status,
        closeOldPacket: {
          packetState: "handed-off",
          closureReason: "handed_off_to",
          transitionNote: `workflow route: ${input.actorSession} re-routed step ${selectedStepId ?? "?"} from ${fromSession} to ${input.toSession}${input.reason ? ` — ${input.reason}` : ""}`,
        },
        newPacket: {
          qitemId: routedPacketId,
          sourceSession: input.actorSession,
          destinationSession: input.toSession,
          body: withWorkflowContinuation({
            binding: instance.lifecycleBinding,
            library: this.guidanceLibrary, repository: this.workspaceRepository, files: this.guidanceFiles, openrigHome: this.ambient.openrigHome,
            body: oldPacket.body,
            instanceId: instance.instanceId,
            packetId: routedPacketId,
            ownerSession: input.toSession,
            step: step ?? undefined,
            contextRefs: specRow?.spec.context_refs,
          }),
          priority: oldPacket.priority,
          tier: oldPacket.tier ?? "mode2",
          tags: Array.from(
            new Set([
              ...(oldPacket.tags ?? []),
              "workflow",
              "re-route",
              `workflow:${instance.workflowName}`,
              `instance:${instance.instanceId}`,
            ]),
          ),
          chainOfRecord: [oldPacketId],
          summary: humanPark?.summary ?? oldPacket.summary ?? undefined,
          evidenceRef: humanPark?.evidenceRef ?? oldPacket.evidenceRef ?? undefined,
          targetRepo: oldPacket.targetRepo ?? undefined,
        },
        repark: oldPacket.state === "blocked" && oldPacket.blockedOn
          ? {
              packetState: "blocked",
              closureReason: "blocked_on",
              blockedOn: oldPacket.blockedOn,
              transitionNote: `workflow route: park preserved (${oldPacket.blockedOn})`,
              wakeAfterSeconds: step?.re_present_after_seconds,
              wakeMaxSeconds: step?.re_present_max_seconds,
              wakeMessage:
                step?.re_present_after_seconds !== undefined && specRow
                  ? workflowWaitWakeMessage({
                      spec: specRow.spec,
                      instance,
                      step,
                      packetId: routedPacketId,
                      ownerSession: input.toSession,
                      files: this.guidanceFiles,
                    })
                  : undefined,
            }
          : undefined,
        rebindFrontier: oldBinding
          ? {
              stepId: oldBinding.stepId,
              branchDrive: oldBinding.branchDrive,
              hopCount: oldBinding.hopCount,
              hopsBaseline: oldBinding.hopsBaseline,
            }
          : undefined,
        nextFrontier,
        decideCurrentStepId: (rebound) => {
          const [only] = rebound;
          return rebound.length === 1 && only ? only.stepId : rebound.length > 1 ? "clear" : "preserve";
        },
        keepalivePacketScoped: Boolean(oldBinding),
        event: {
          type: "workflow.routing_table_changed",
          rigName: instance.boundRig ?? specRow?.targetRig ?? "",
          cause: "workflow_route",
          instanceId: instance.instanceId,
          stepId: selectedStepId,
          from: fromSession,
          to: input.toSession,
        },
      };
    });
    const lastEvent = committed.persistedEvents[committed.persistedEvents.length - 1];
    if (lastEvent) {
      this.eventBus.notifySubscribers(lastEvent);
    }
    await this.queueRepo.deliverWakeForSuccessor(
      committed.createdPacket.qitemId,
      committed.createdPacket.destinationSession,
      committed.createdPacket.nudge,
      input.actorSession,
    );
    if (!routeState.oldPacketId) {
      throw new Error(`workflow route for ${routeState.instanceId} committed without recording closedPacketId`);
    }
    return {
      instanceId: routeState.instanceId,
      stepId: routeState.stepId,
      closedPacketId: routeState.oldPacketId,
      newPacketId: committed.createdPacket.qitemId,
      fromSession: routeState.fromSession,
      toSession: input.toSession,
      instanceStatus: routeState.instanceStatus,
    };
  }

  /**
   * Continue: idempotent inspector for the current frontier of an
   * instance. v1 is read-only — returns the current state. POC's
   * mechanical advance is folded into project() for v1; continue() is
   * the audit/inspect entrypoint.
   */
  continue(instanceId: string): {
    instance: WorkflowInstanceWithDeadline;
    trail: WorkflowStepTrailEntry[];
    guidance: ReturnType<WorkflowRuntime["guidance"]>;
    reconciliation: ReturnType<typeof inspectGraph>;
    frontier: ReturnType<WorkflowRuntime["inspect"]>["frontier"];
    failures: ReturnType<WorkflowRuntime["inspect"]>["failures"];
    unknowns: string[];
    boundaryObligations: LifecycleObligation[];
  } {
    const instance = this.instanceStore.getByIdOrThrow(instanceId);
    const trail = this.trailLog.listForInstance(instanceId);
    const inspected = this.inspect(instanceId);
    return {
      instance: this.withDeadline(instance),
      trail,
      guidance: this.guidance(instanceId),
      reconciliation: this.inspectGraph(instanceId),
      frontier: inspected.frontier,
      failures: inspected.failures,
      unknowns: inspected.unknowns,
      boundaryObligations: inspected.boundaryObligations,
    };
  }

  /**
   * OPR.0.4.6.WF1 FR-2 COMPLETION FIXBACK (build-vs-ratified-AC debt,
   * qitem-20260706211220-279039f5): the ratified FR-2 AC requires the
   * stuck classification to be "queryable via list/show/trace … with
   * the evidence (step, owner, deadline, age)". The merged WF-1 build
   * surfaced it only through the boot sweep + keepalive nudges; this
   * closes the queryability clause by deriving the SAME evaluator
   * verdict (one threshold home — workflow-deadline.ts) at read time.
   *
   * DERIVED, NEVER STORED: recomputed per read from (instance,
   * frontier packets, now) — a normal re-projection self-clears it,
   * exactly like every other evaluator consumer. Exposes the FULL
   * classification tuple (state + evidence{step, owner, anchor,
   * anchorAt, overdueBySeconds, ageSeconds}) so BOTH consumers (WF-3's
   * status rollup and WF-5's FR-3 ▲ source) read one shape — no
   * boolean flattening, no second path.
   */
  deadlineFor(instance: WorkflowInstance): WorkflowDeadlineVerdict {
    const packets = instance.currentFrontier
      .map((id) => this.queueRepo.getById(id))
      .filter((p): p is NonNullable<typeof p> => p != null);
    return evaluateStepDeadline(instance, packets, new Date(this.clock.now()));
  }

  /** The additive read enrichment consumed by list/show/trace routes. */
  withDeadline(instance: WorkflowInstance): WorkflowInstanceWithDeadline {
    return { ...instance, deadline: this.deadlineFor(instance) };
  }

  /** List instances (optionally filtered) with the deadline verdict attached. */
  listInstancesWithDeadline(
    status?: "active" | "waiting" | "completed" | "failed" | "aborted",
  ): WorkflowInstanceWithInspection[] {
    // OF-117: one instance with a damaged saved column is served flagged (`unreadable`), not an HTTP 500 for every instance.
    const rows = status ? this.instanceStore.listByStatus(status, "mark") : this.instanceStore.listAll("mark");
    return rows.map((row) => {
      if (row.unreadable) {
        return {
          ...row,
          // No verdict can be made without the frontier. The shape stays a verdict because the UI dereferences it, and its
          // state is "unknown", never "healthy" (OF-136): a damaged instance must not read as fine.
          deadline: { state: "unknown" as const, evidence: null },
          frontierPackets: [],
          failureOccurrences: [],
          unknowns: [`Saved ${row.unreadable.join(", ")} of instance ${row.instanceId} is not readable JSON, so its frontier, packets and deadline are unknown (not empty). Repair or remove the row.`],
          boundaryObligations: [],
        };
      }
      const inspected = this.inspect(row.instanceId);
      return {
        ...this.withDeadline(row),
        frontierPackets: inspected.frontier,
        failureOccurrences: inspected.failures,
        unknowns: inspected.unknowns,
        boundaryObligations: inspected.boundaryObligations,
      };
    });
  }
}

/** One exception item in `workflow show`; a damaged one carries only its id, the damaged columns and the inspect command. */
export type ExceptionObligation =
  | { qitemId: QitemId; ownerSession: string; state: string; evidenceRef: string | null; tags: string[] | null; handedOffFrom: string | null; inspectCommand: string; unreadable?: undefined }
  | { qitemId: QitemId; unreadable: string[]; inspectCommand: string };

/** WorkflowInstance + the derived FR-2 deadline verdict (additive read shape). */
export type WorkflowInstanceWithDeadline = WorkflowInstance & {
  deadline: WorkflowDeadlineVerdict;
};

export type WorkflowInstanceWithInspection = WorkflowInstanceWithDeadline & {
  frontierPackets: ReturnType<WorkflowRuntime["inspect"]>["frontier"];
  failureOccurrences: ReturnType<WorkflowRuntime["inspect"]>["failures"];
  boundaryObligations: LifecycleObligation[];
  unknowns: string[];
};

function workflowInstantiateBody(input: {
  binding?: GuidanceInput["binding"];
  library?: GuidanceInput["library"];
  openrigHome?: string | undefined;
  repository: WorkspaceRepository;
  files: WorkflowGuidanceFiles;
  spec: Pick<WorkflowSpec, "id" | "version" | "context_refs">;
  instanceId: string;
  entryStep: WorkflowStepSpec;
  rootObjective: string;
  gate?: GateCompileResult | null;
  packetId: QitemId;
  ownerSession: string;
}): string {
  const lines = [
    `### Workflow entry: ${input.spec.id}@${input.spec.version} step ${input.entryStep.id}`,
    "",
    `Workflow instance: ${input.instanceId}`,
    `Entry step: ${input.entryStep.id} (${String(input.entryStep.actor_role)})`,
    "",
    `Root objective: ${input.rootObjective}`,
  ];
  if (input.gate) {
    lines.push(
      "",
      `Gate: ${input.gate.kind === "human" ? "human sign-off" : "handler-role check"} — the workflow is PARKED (waiting) until this item is resolved/closed; the flow then continues from this step.`,
    );
    if (input.gate.summary) lines.push(`Ask: ${input.gate.summary}`);
    if (input.gate.evidenceRef) lines.push(`Evidence: ${input.gate.evidenceRef}`);
  }
  if (input.entryStep.objective) {
    lines.push("", `Step objective: ${input.entryStep.objective}`);
  }
  return withWorkflowContinuation({
    body: lines.join("\n"),
    contextRefs: input.spec.context_refs,
    binding: input.binding,
    repository: input.repository,
    files: input.files,
    library: input.library,
    openrigHome: input.openrigHome,
    instanceId: input.instanceId,
    packetId: input.packetId,
    ownerSession: input.ownerSession,
    step: input.entryStep,
  });
}

export {
  WorkflowInstanceError,
  WorkflowProjectorError,
  WorkflowSpecError,
};
