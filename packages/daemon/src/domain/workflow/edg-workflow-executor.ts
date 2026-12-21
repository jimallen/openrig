// workspaces-q0ygw.3.5 (EDG P3c, lane irreversible): pure domain orchestrator for daemon-executed
// `guarded_exec` workflow steps. Runs strictly OUTSIDE any SQLite transaction between Txn 1 (in-progress
// `daemon:edg` packet entry) and Txn 2 (WorkflowRuntime.completeGuardedExecStep -> WorkflowProjector.project).
//
// Security & Reliability Invariants:
//   - Zero fs/child_process/process.env/SQLite imports (pure domain over outbound ports).
//   - Re-reads spec bytes + re-verifies provenance + re-reads live policy + re-resolves argv[0] +
//     re-evaluates evaluateGuardedExecPolicy immediately before exec (TOCTOU defense).
//   - Executes ONLY the OS-truth resolved realpath of argv[0] inside an osRealPath-confined rig workspace root.
//   - Never inherits daemon process.env: always passes explicit `{ kind: "allowlist", names: policy.allowedEnvKeys }`.
//   - Enforces per-rig concurrency cap (`Math.min(policy.maxConcurrency, GUARDED_EXEC_LIMITS.maxConcurrency)`)
//     and single in-flight dedup per packetId.
//   - Evaluates outcomes deterministically in authored order via `evaluateGuard` and mints a
//     `daemon_workflow_step` CCS certificate via `certificateFor` (`selector_kind: "deterministic"`, `selector_tokens: 0`).
import { createHash } from "node:crypto";
import {
  EDG_LIMITS,
  SELF_STEP_ID,
  STEP_ID_PATTERN,
  canonicalHash,
  certificateFor,
  evaluateGuard,
  lastBytes,
  storedEdgCertificateOf,
  validateGraph,
  type EdgGraphSnapshot,
  type GuardView,
  type SpillTarget,
  type StepExecutor,
  type StepOutcome,
  type StepReceipt,
  type SeatGuard,
  type StoredEdgExecution,
  type WorkingDirectory,
} from "../edg/ports.js";
import type { QitemId } from "../qitem-id.js";
import { timeTextOf, type Instant, type Clock } from "../time-values.js";
import {
  DAEMON_EDG_ACTOR,
  GUARDED_EXEC_LIMITS,
  evaluateGuardedExecPolicy,
  type GuardedExecPolicy,
  type GuardedExecPolicyReader,
  type GuardedExecutableResolver,
  type WorkflowSpecProvenanceReader,
} from "./workflow-guarded-exec-policy.js";
import type { RigReferenceResolution } from "../rig-ref.js";
import type { WorkflowRigDirectory } from "./workflow-rig-directory.js";
import type { WorkflowSpecCache, WorkflowSpecFiles } from "./workflow-spec-cache.js";
import type { WorkflowExitKind, WorkflowGuardedExecSpec } from "./workflow-types.js";

/** workspaces-pnwex: the name of the rig a reference resolved to, or null when it did not resolve to exactly one live rig. */
function rigNameOf(resolution: RigReferenceResolution): string | null {
  return resolution.kind === "found" ? resolution.rig.name : null;
}

/** Post-commit dispatch descriptor emitted by WorkflowProjector Txn 1 when entering a `guarded_exec` step. */
export interface GuardedExecDispatchRequest {
  readonly instanceId: string;
  readonly packetId: QitemId;
  readonly stepId: string;
  readonly workflowName: string;
  readonly workflowVersion: string;
  readonly rigName: string | null;
}

/** Txn 2 handback payload passed into WorkflowRuntime.completeGuardedExecStep -> WorkflowProjector.project. */
export interface GuardedExecStepCompletion {
  readonly instanceId: string;
  readonly packetId: QitemId;
  readonly exit: WorkflowExitKind;
  readonly resultNote: string;
  readonly evidenceRef?: string | undefined;
  readonly closureEvidence: Record<string, unknown>;
  readonly edgSnapshot?: EdgGraphSnapshot | undefined;
}

/** Outbound port preparing confined 0o700 spill directories and 0o600 spill paths under OPENRIG_HOME. */
export interface GuardedExecSpillPathsPort {
  prepare(graphId: string, stepId: string): SpillTarget;
}

/** Outbound port extending EDG StepExecutor with graceful shutdown draining/killing active process groups. */
export interface GuardedExecProcessExecutor extends StepExecutor {
  shutdown(graceMs?: number): Promise<void>;
}

export type GuardedExecWorkingDirectoryFactory = (workspaceRoot: string) => WorkingDirectory;

export interface EdgWorkflowExecutorOpts {
  readonly specCache: WorkflowSpecCache;
  readonly specFiles: WorkflowSpecFiles;
  readonly provenanceReader: WorkflowSpecProvenanceReader;
  readonly policyReader: GuardedExecPolicyReader;
  readonly executableResolver: GuardedExecutableResolver;
  readonly rigDirectory: WorkflowRigDirectory;
  readonly workingDirectoryFactory: GuardedExecWorkingDirectoryFactory;
  readonly processExecutor: GuardedExecProcessExecutor;
  readonly spillPaths: GuardedExecSpillPathsPort;
  /** The seat guard (workspaces-q0ygw.7): a step's resolved argv must also pass it, not only the operator's allowed_commands. */
  readonly seatGuard: SeatGuard;
  readonly completeStep: (completion: GuardedExecStepCompletion) => Promise<void>;
  readonly clock: Clock;
  readonly onError?: (err: unknown, req: GuardedExecDispatchRequest) => void;
}

/** Deterministic, GRAPH_ID_PATTERN-safe EDG graph ID for one workflow guarded_exec packet execution. */
export function buildGuardedExecGraphId(instanceId: string, packetId: QitemId): string {
  const digest = createHash("sha256").update(`${instanceId}:${packetId}`).digest("hex").slice(0, 24);
  return `wf-${digest}`;
}

export interface SelectedGuardedExecOutcome {
  readonly exit: WorkflowExitKind;
  readonly summary: string;
  readonly matchedOutcomeIndex: number | null;
}

/** Pure deterministic outcome selection: evaluates authored `outcomes` in order against `self`, falling back to `default_exit`. */
export function selectGuardedExecOutcome(
  ge: WorkflowGuardedExecSpec,
  receipt: StepReceipt,
): SelectedGuardedExecOutcome {
  const view: GuardView = {
    receiptOf: (id) => (id === SELF_STEP_ID ? receipt : undefined),
    dependencies: [],
  };
  for (let i = 0; i < ge.outcomes.length; i += 1) {
    const candidate = ge.outcomes[i];
    if (candidate === undefined) {
      throw new Error(`Missing guarded_exec outcome at index ${String(i)}`);
    }
    if (evaluateGuard(candidate.guard, view)) {
      return {
        exit: candidate.exit,
        summary: candidate.summary,
        matchedOutcomeIndex: i,
      };
    }
  }
  return {
    exit: ge.default_exit,
    summary: `no guarded_exec outcome matched; using default_exit "${ge.default_exit}"`,
    matchedOutcomeIndex: null,
  };
}

function outcomeToExecutionStatus(outcome: StepOutcome): StoredEdgExecution["status"] {
  switch (outcome.kind) {
    case "exited":
      return outcome.code === 0 ? { kind: "ok" } : { kind: "failed" };
    case "timed_out":
      return { kind: "timeout" };
    case "action_completed":
      return { kind: "ok" };
    case "signaled":
    case "spawn_failed":
    case "action_failed":
      return { kind: "failed" };
  }
}

function outcomeExitCode(outcome: StepOutcome): number | null {
  return outcome.kind === "exited" ? outcome.code : null;
}

/** Build a failed/aborted EDG snapshot (0 certificates) when pre-exec policy, provenance, relink, or cwd check denies execution. */
export function buildDeniedGuardedExecSnapshot(input: {
  readonly graphId: string;
  readonly instanceId: string;
  readonly packetId: QitemId;
  readonly stepId: string;
  /** The rig's name (workspaces-pnwex), as every EDG graph carries it; null when the step is not bound to a rig. */
  readonly rigId: string | null;
  readonly argv: readonly string[];
  readonly denialCode: string;
  readonly denialReason: string;
  readonly at: Instant;
}): EdgGraphSnapshot {
  const atText = timeTextOf(input.at);
  const nodeId = STEP_ID_PATTERN.test(input.stepId) ? input.stepId : SELF_STEP_ID;
  const candidateArgv = input.argv.length > 0 && input.argv.every((a) => typeof a === "string" && a.length > 0)
    ? [...input.argv]
    : ["denied"];
  const candidateSpec = {
    version: 1,
    graph_id: input.graphId,
    nodes: [{ id: nodeId, kind: "exec", argv: candidateArgv }],
  };
  const fallbackSpec = {
    version: 1,
    graph_id: input.graphId,
    nodes: [{ id: nodeId, kind: "exec", argv: ["denied"] }],
  };
  const firstCheck = validateGraph(candidateSpec);
  const checked = firstCheck.ok ? firstCheck : validateGraph(fallbackSpec);
  const specObj = firstCheck.ok ? candidateSpec : fallbackSpec;
  const specJson = JSON.stringify(specObj);
  const graphHash = checked.ok ? checked.spec.graphHash : canonicalHash(specObj);
  const maxOutputBytes = checked.ok ? checked.spec.limits.maxOutputBytes : EDG_LIMITS.maxOutputBytes.default;
  const execution: StoredEdgExecution = {
    executionId: `${input.graphId}:${input.stepId}:1`,
    graphId: input.graphId,
    nodeId,
    attempt: 1,
    status: { kind: "failed" },
    exitCode: null,
    stdoutTail: null,
    stderrTail: lastBytes(`${input.denialCode}: ${input.denialReason}`, maxOutputBytes),
    spillPath: null,
    receiptHash: canonicalHash({ stepId: input.stepId, denied: input.denialCode, reason: input.denialReason }),
    startedAt: atText,
    finishedAt: atText,
  };
  return {
    graph: {
      graphId: input.graphId,
      graphHash,
      scope: { kind: "workflow" },
      rigId: input.rigId,
      ownerSession: DAEMON_EDG_ACTOR,
      workflowInstanceId: input.instanceId,
      rootQitemId: input.packetId,
      specJson,
      // workspaces-q082e: the daemon refused to run the step (policy, provenance, relink or cwd check): a refusal, not a guard miss.
      status: { kind: "aborted_fallback", cause: "exec_refused" },
      codeMode: null,
      createdAt: atText,
      updatedAt: atText,
    },
    executions: [execution],
    certificates: [],
  };
}

/** Build the durable EDG graph + execution + `daemon_workflow_step` CCS snapshot for a completed guarded_exec run. */
export function buildGuardedExecSnapshot(input: {
  readonly graphId: string;
  readonly instanceId: string;
  readonly packetId: QitemId;
  readonly stepId: string;
  /** The rig's name (workspaces-pnwex), as every EDG graph carries it; null when the step is not bound to a rig. */
  readonly rigId: string | null;
  readonly resolvedArgv: readonly string[];
  readonly allowedEnvKeys: readonly string[];
  readonly timeoutMs: number;
  readonly receipt: StepReceipt;
  readonly spillPath: string;
  readonly startedAt: Instant;
  readonly finishedAt: Instant;
}): { readonly snapshot: EdgGraphSnapshot; readonly certId: string | null } {
  const nodeId = STEP_ID_PATTERN.test(input.stepId) ? input.stepId : SELF_STEP_ID;
  const rawGraph = {
    version: 1,
    graph_id: input.graphId,
    nodes: [
      {
        id: nodeId,
        kind: "exec",
        argv: [...input.resolvedArgv],
        ...(input.allowedEnvKeys.length > 0 ? { env_allowlist: [...input.allowedEnvKeys] } : {}),
        timeout_ms: input.timeoutMs,
        guard: { op: "always" },
      },
    ],
  };
  const checked = validateGraph(rawGraph);
  const startedText = timeTextOf(input.startedAt);
  const finishedText = timeTextOf(input.finishedAt);
  if (!checked.ok) {
    // Fallback defensively if graph validation ever fails (e.g. non-standard env key); still persist honest validated execution with 0 certs.
    const candidateArgv = input.resolvedArgv.length > 0 && input.resolvedArgv.every((a) => typeof a === "string" && a.length > 0)
      ? [...input.resolvedArgv]
      : ["exec"];
    const fallbackSpec = {
      version: 1,
      graph_id: input.graphId,
      nodes: [{ id: nodeId, kind: "exec", argv: candidateArgv }],
    };
    const minimalSpec = {
      version: 1,
      graph_id: input.graphId,
      nodes: [{ id: nodeId, kind: "exec", argv: ["exec"] }],
    };
    const fbCheck = validateGraph(fallbackSpec);
    const validFallback = fbCheck.ok ? fbCheck : validateGraph(minimalSpec);
    const chosenSpec = fbCheck.ok ? fallbackSpec : minimalSpec;
    const specJson = JSON.stringify(chosenSpec);
    const graphHash = validFallback.ok ? validFallback.spec.graphHash : canonicalHash(chosenSpec);
    const maxOutputBytes = validFallback.ok ? validFallback.spec.limits.maxOutputBytes : EDG_LIMITS.maxOutputBytes.default;
    const execution: StoredEdgExecution = {
      executionId: `${input.graphId}:${input.stepId}:1`,
      graphId: input.graphId,
      nodeId,
      attempt: 1,
      status: outcomeToExecutionStatus(input.receipt.outcome),
      exitCode: outcomeExitCode(input.receipt.outcome),
      stdoutTail: lastBytes(input.receipt.stdoutTail, maxOutputBytes),
      stderrTail: lastBytes(input.receipt.stderrTail, maxOutputBytes),
      spillPath: input.spillPath,
      receiptHash: canonicalHash(input.receipt),
      startedAt: startedText,
      finishedAt: finishedText,
    };
    return {
      snapshot: {
        graph: {
          graphId: input.graphId,
          graphHash,
          scope: { kind: "workflow" },
          rigId: input.rigId,
          ownerSession: DAEMON_EDG_ACTOR,
          workflowInstanceId: input.instanceId,
          rootQitemId: input.packetId,
          specJson,
          status: { kind: "completed" },
          codeMode: null,
          createdAt: startedText,
          updatedAt: finishedText,
        },
        executions: [execution],
        certificates: [],
      },
      certId: null,
    };
  }

  const execStep = checked.spec.steps[0];
  if (execStep === undefined) {
    throw new Error(`Validated EDG graph "${input.graphId}" has no exec step`);
  }
  const validatedGraphId = checked.spec.graphId;
  if (validatedGraphId === undefined) {
    throw new Error(`Validated EDG graph "${input.graphId}" is missing graphId`);
  }
  const maxOutputBytes = checked.spec.limits.maxOutputBytes;
  const cert = certificateFor({
    graphId: validatedGraphId,
    graphHash: checked.spec.graphHash,
    step: execStep,
    attempt: 1,
    receipt: input.receipt,
    predecessorReceipts: [],
    bypassedBoundary: "daemon_workflow_step",
    selectorKind: "deterministic",
    createdAt: input.finishedAt,
  });
  const storedCert = storedEdgCertificateOf(cert);
  const execution: StoredEdgExecution = {
    executionId: `${input.graphId}:${input.stepId}:1`,
    graphId: input.graphId,
    nodeId,
    attempt: 1,
    status: outcomeToExecutionStatus(input.receipt.outcome),
    exitCode: outcomeExitCode(input.receipt.outcome),
    stdoutTail: lastBytes(input.receipt.stdoutTail, maxOutputBytes),
    stderrTail: lastBytes(input.receipt.stderrTail, maxOutputBytes),
    spillPath: input.spillPath,
    receiptHash: canonicalHash(input.receipt),
    startedAt: startedText,
    finishedAt: finishedText,
  };

  return {
    snapshot: {
      graph: {
        graphId: input.graphId,
        graphHash: checked.spec.graphHash,
        scope: { kind: "workflow" },
        rigId: input.rigId,
        ownerSession: DAEMON_EDG_ACTOR,
        workflowInstanceId: input.instanceId,
        rootQitemId: input.packetId,
        specJson: JSON.stringify(rawGraph),
        status: { kind: "completed" },
        codeMode: null,
        createdAt: startedText,
        updatedAt: finishedText,
      },
      executions: [execution],
      certificates: [storedCert],
    },
    certId: storedCert.certId,
  };
}

interface QueuedDispatch {
  readonly req: GuardedExecDispatchRequest;
  readonly rigKey: string;
}

/**
 * Pure domain bounded-concurrency executor for workflow `guarded_exec` steps.
 * Enforces per-rig concurrency ceilings (`policy.maxConcurrency <= 4`), packet-level single-flight dedup,
 * exec-time TOCTOU re-verification of spec bytes + provenance + policy + resolved argv[0], and Txn 2 handback.
 */
export class EdgWorkflowExecutor {
  private readonly opts: EdgWorkflowExecutorOpts;
  private readonly clock: Clock;
  private readonly inFlightPackets: Set<string> = new Set();
  private readonly activeByRig: Map<string, number> = new Map();
  private readonly pendingByRig: Map<string, QueuedDispatch[]> = new Map();
  private readonly activePromises: Set<Promise<void>> = new Set();
  private stopped = false;

  constructor(opts: EdgWorkflowExecutorOpts) {
    this.opts = opts;
    this.clock = opts.clock;
  }

  /** Enqueue one post-commit `guarded_exec` packet for bounded async execution (idempotent per packetId). */
  enqueue(req: GuardedExecDispatchRequest): void {
    if (this.stopped) return;
    if (this.inFlightPackets.has(req.packetId)) return;
    this.inFlightPackets.add(req.packetId);
    const rigKey = req.rigName ?? "__unbound__";
    const queue = this.pendingByRig.get(rigKey) ?? [];
    queue.push({ req, rigKey });
    this.pendingByRig.set(rigKey, queue);
    this.pumpRig(rigKey);
  }

  /** Wait until all currently queued and in-flight guarded_exec tasks have settled (useful in tests & drain). */
  async waitForIdle(): Promise<void> {
    while (this.activePromises.size > 0 || this.hasQueuedWork()) {
      const batch = [...this.activePromises];
      if (batch.length === 0) break;
      await Promise.allSettled(batch);
    }
  }

  /** Stop accepting new dispatches and terminate/drain any live child process groups within `graceMs`. */
  async stop(graceMs = 3_000): Promise<void> {
    this.stopped = true;
    for (const [rigKey, items] of this.pendingByRig) {
      for (const item of items) {
        this.inFlightPackets.delete(item.req.packetId);
      }
      this.pendingByRig.delete(rigKey);
    }
    await this.opts.processExecutor.shutdown(graceMs);
    await this.waitForIdle();
  }

  private hasQueuedWork(): boolean {
    for (const q of this.pendingByRig.values()) {
      if (q.length > 0) return true;
    }
    return false;
  }

  private maxConcurrencyForRig(rigName: string | null): number {
    try {
      const policy = this.opts.policyReader.readForRig(rigName);
      const raw = policy.maxConcurrency;
      if (Number.isInteger(raw) && raw >= 1) {
        return Math.min(raw, GUARDED_EXEC_LIMITS.maxConcurrency);
      }
    } catch {
      // Fall through to safe default ceiling
    }
    return GUARDED_EXEC_LIMITS.defaultConcurrency;
  }

  private pumpRig(rigKey: string): void {
    if (this.stopped) return;
    const queue = this.pendingByRig.get(rigKey);
    if (!queue || queue.length === 0) return;
    const head = queue[0];
    if (head === undefined) {
      throw new Error(`Pending queue for rig "${rigKey}" unexpectedly empty at head`);
    }
    const active = this.activeByRig.get(rigKey) ?? 0;
    const cap = this.maxConcurrencyForRig(head.req.rigName);
    if (active >= cap) return;

    const next = queue.shift();
    if (next === undefined) {
      throw new Error(`Pending queue for rig "${rigKey}" unexpectedly empty on shift`);
    }
    if (queue.length === 0) this.pendingByRig.delete(rigKey);
    this.activeByRig.set(rigKey, active + 1);

    const task = this.executeOne(next.req)
      .catch((err: unknown) => {
        this.opts.onError?.(err, next.req);
      })
      .finally(() => {
        this.activePromises.delete(task);
        this.inFlightPackets.delete(next.req.packetId);
        const cur = (this.activeByRig.get(rigKey) ?? 1) - 1;
        if (cur <= 0) this.activeByRig.delete(rigKey);
        else this.activeByRig.set(rigKey, cur);
        this.pumpRig(rigKey);
      });
    this.activePromises.add(task);
    // Continue filling up to concurrency cap if more items are queued for this rig.
    if (active + 1 < cap && (this.pendingByRig.get(rigKey)?.length ?? 0) > 0) {
      this.pumpRig(rigKey);
    }
  }

  private isStopped(): boolean {
    return this.stopped;
  }

  private async executeOne(req: GuardedExecDispatchRequest): Promise<void> {
    if (this.isStopped()) return;
    const graphId = buildGuardedExecGraphId(req.instanceId, req.packetId);

    let specRow: ReturnType<WorkflowSpecCache["getByNameVersion"]>;
    let step: NonNullable<ReturnType<WorkflowSpecCache["getByNameVersion"]>>["spec"]["steps"][number] | undefined;
    let ge: WorkflowGuardedExecSpec | undefined;
    let graphRig: string | null = null;
    try {
      specRow = this.opts.specCache.getByNameVersion(req.workflowName, req.workflowVersion);
      step = specRow?.spec.steps.find((s) => s.id === req.stepId);
      ge = step?.executor === "guarded_exec" ? step.guarded_exec : undefined;
      // workspaces-pnwex: a workflow graph carries its rig's NAME, the identity every seat graph and Code Mode record carries (the
      // rig of member@rig). boundRigId stays the binding check; the bound id is resolved to that rig's name.
      const boundRig = req.rigName ? this.opts.rigDirectory.boundRigId(req.rigName) : null;
      graphRig = boundRig === null ? null : rigNameOf(this.opts.rigDirectory.resolveRig(boundRig));
    } catch (err) {
      if (this.isStopped()) return;
      this.opts.onError?.(err, req);
      const detail = err instanceof Error ? err.message : String(err);
      const at = this.clock.now();
      await this.opts.completeStep({
        instanceId: req.instanceId,
        packetId: req.packetId,
        exit: ge?.default_exit ?? "failed",
        resultNote: `guarded_exec_denied (guarded_exec_runtime_error): ${detail}`,
        closureEvidence: {
          guarded_exec_denied: {
            code: "guarded_exec_runtime_error",
            reason: detail,
            step_id: req.stepId,
            edg_graph_id: graphId,
          },
        },
        edgSnapshot: buildDeniedGuardedExecSnapshot({
          graphId,
          instanceId: req.instanceId,
          packetId: req.packetId,
          stepId: req.stepId,
          rigId: graphRig,
          argv: ge?.argv ?? [],
          denialCode: "guarded_exec_runtime_error",
          denialReason: detail,
          at,
        }),
      });
      return;
    }

    if (!specRow || !step || !ge) {
      const at = this.clock.now();
      const denialReason = `workflow spec ${req.workflowName}@${req.workflowVersion} step "${req.stepId}" is missing or not guarded_exec`;
      await this.opts.completeStep({
        instanceId: req.instanceId,
        packetId: req.packetId,
        exit: "failed",
        resultNote: `guarded_exec_denied: ${denialReason}`,
        closureEvidence: { guarded_exec_denied: { code: "spec_missing", reason: denialReason } },
        edgSnapshot: buildDeniedGuardedExecSnapshot({
          graphId,
          instanceId: req.instanceId,
          packetId: req.packetId,
          stepId: req.stepId,
          rigId: graphRig,
          argv: [],
          denialCode: "spec_missing",
          denialReason,
          at,
        }),
      });
      return;
    }

    const denyAndProject = async (code: string, reason: string): Promise<void> => {
      const at = this.clock.now();
      await this.opts.completeStep({
        instanceId: req.instanceId,
        packetId: req.packetId,
        exit: ge.default_exit,
        resultNote: `guarded_exec_denied (${code}): ${reason}`,
        closureEvidence: {
          guarded_exec_denied: { code, reason, step_id: step.id, edg_graph_id: graphId },
        },
        edgSnapshot: buildDeniedGuardedExecSnapshot({
          graphId,
          instanceId: req.instanceId,
          packetId: req.packetId,
          stepId: step.id,
          rigId: graphRig,
          argv: ge.argv,
          denialCode: code,
          denialReason: reason,
          at,
        }),
      });
    };

    // Q001 (workspaces-q0ygw.3.7): isolate ALL pre-Txn-2 execution work inside `prepareOutcome` so
    // any unexpected adapter/runtime throw (provenance, resolver, cwd confinement, spill prepare,
    // openSync/execute) fails closed via `ge.default_exit` instead of stranding `daemon:edg`
    // in-progress until reboot. Txn 2 `completeStep` / `denyAndProject` stays strictly outside this
    // catch to preserve rollback atomicity and avoid double-projection.
    type PreparedOutcome =
      | { readonly kind: "stopped" }
      | { readonly kind: "deny"; readonly code: string; readonly reason: string }
      | { readonly kind: "complete"; readonly completion: GuardedExecStepCompletion };

    const prepareOutcome = async (): Promise<PreparedOutcome> => {
      // 1. Exec-time TOCTOU re-read of spec bytes + content-hash pin + provenance re-verification.
      let freshRaw: string;
      try {
        if (!this.opts.specFiles.exists(specRow.sourcePath)) {
          return {
            kind: "deny",
            code: "untrusted_spec_provenance",
            reason: `workflow spec file missing at exec time: ${specRow.sourcePath}`,
          };
        }
        freshRaw = this.opts.specFiles.readText(specRow.sourcePath);
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        return {
          kind: "deny",
          code: "untrusted_spec_provenance",
          reason: `failed reading workflow spec at exec time: ${detail}`,
        };
      }
      const freshHash = createHash("sha256").update(freshRaw).digest("hex");
      if (freshHash !== specRow.sourceHash) {
        return {
          kind: "deny",
          code: "untrusted_spec_provenance",
          reason: `workflow spec bytes changed between instantiate and exec (${specRow.sourcePath})`,
        };
      }
      const provenance = this.opts.provenanceReader.inspect(specRow.sourcePath, freshRaw);

      // 2. Exec-time live operator policy read.
      let policy: GuardedExecPolicy;
      try {
        policy = this.opts.policyReader.readForRig(req.rigName);
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        return {
          kind: "deny",
          code: "guarded_exec_disabled",
          reason: `failed reading operator policy at exec time: ${detail}`,
        };
      }

      // 3. Exec-time OS-truth argv[0] re-resolution (defeats symlink relinking between validation and exec).
      const resolvedExe = this.opts.executableResolver.resolve(ge.argv[0] ?? "");
      const resolvedExecutablePath = resolvedExe.ok ? resolvedExe.resolvedPath : undefined;

      // 4. Authoritative zero-trust policy re-evaluation immediately before spawn.
      const verdict = evaluateGuardedExecPolicy({
        policy,
        provenance,
        argv: ge.argv,
        resolvedExecutablePath,
      });
      if (!verdict.allowed || !resolvedExe.ok) {
        const code = !verdict.allowed ? verdict.code : "unresolved_executable";
        const reason = !verdict.allowed ? verdict.reason : !resolvedExe.ok ? resolvedExe.reason : "unresolved executable";
        return { kind: "deny", code, reason };
      }

      // 5. Confine working directory to the rig's registered workspace root via osRealPath adapter.
      const workspaceRoot = req.rigName ? (this.opts.rigDirectory.rigWorkspaceRoot?.(req.rigName) ?? null) : null;
      if (!workspaceRoot) {
        return {
          kind: "deny",
          code: "missing_workspace_root",
          reason: `rig "${req.rigName ?? "<unbound>"}" has no registered workspace root; refusing to run guarded_exec`,
        };
      }
      const confined = this.opts.workingDirectoryFactory(workspaceRoot).confine(undefined);
      if (!confined.ok) {
        return { kind: "deny", code: "cwd_confinement_failed", reason: confined.reason };
      }

      // 5b. workspaces-q0ygw.7: the seat guard, on the argv that will actually run (the resolved realpath, then the authored args).
      // The operator allowlist can admit a prefix (argv_prefix + allow_extra_args) whose extra args form a command the seat guard
      // refuses as a direct command; both must allow the step. The adapter refuses when its guard cannot be loaded.
      // workspaces-vqugr: asked after the cwd is confined, so a guard that reads `cwd` (bash-guard's rm-shared) judges the step
      // where it will run.
      const guardVerdict = await this.opts.seatGuard.verdictOn([resolvedExe.resolvedPath, ...ge.argv.slice(1)], { cwd: confined.cwd });
      if (guardVerdict.kind === "refused") {
        return { kind: "deny", code: "seat_guard_refused", reason: guardVerdict.reason };
      }

      // 6. Execute resolved realpath ONLY (never raw authored argv[0]) with stripped env + bounded timeout + 0o600 spill files.
      const timeoutMs = ge.timeout_ms ?? policy.defaultTimeoutMs;
      const tailBytes = Math.min(policy.maxOutputBytes, GUARDED_EXEC_LIMITS.maxOutputBytes);
      const resolvedArgv: readonly string[] = [resolvedExe.resolvedPath, ...ge.argv.slice(1)];
      const spill = this.opts.spillPaths.prepare(graphId, step.id);

      const observation = await this.opts.processExecutor.execute(
        {
          argv: resolvedArgv,
          cwd: confined.cwd,
          env: { kind: "allowlist", names: [...policy.allowedEnvKeys] },
          timeoutMs,
          tailBytes,
        },
        spill,
      );

      // 7. If daemon is shutting down, do not project a spurious shutdown failure; BR-2 boot sweep recovers cleanly.
      if (this.stopped) return { kind: "stopped" };

      // 8. Build StepReceipt, select outcome deterministically, mint daemon_workflow_step CCS, hand back to Txn 2.
      const receipt: StepReceipt = {
        stepId: SELF_STEP_ID,
        attempt: 1,
        outcome: observation.outcome,
        stdoutTail: observation.stdoutTail,
        stderrTail: observation.stderrTail,
        stdoutComplete: observation.stdoutComplete,
        stderrComplete: observation.stderrComplete,
      };
      const selected = selectGuardedExecOutcome(ge, receipt);
      const { snapshot, certId } = buildGuardedExecSnapshot({
        graphId,
        instanceId: req.instanceId,
        packetId: req.packetId,
        stepId: step.id,
        rigId: graphRig,
        resolvedArgv,
        allowedEnvKeys: policy.allowedEnvKeys,
        timeoutMs,
        receipt,
        spillPath: spill.stdoutPath,
        startedAt: observation.startedAt,
        finishedAt: observation.finishedAt,
      });

      return {
        kind: "complete",
        completion: {
          instanceId: req.instanceId,
          packetId: req.packetId,
          exit: selected.exit,
          resultNote: selected.summary,
          evidenceRef: spill.stdoutPath,
          closureEvidence: {
            guarded_exec: {
              step_id: step.id,
              edg_graph_id: graphId,
              cert_id: certId,
              outcome: observation.outcome,
              matched_outcome_index: selected.matchedOutcomeIndex,
              stdout_tail: observation.stdoutTail,
              stderr_tail: observation.stderrTail,
              stdout_complete: observation.stdoutComplete,
              stderr_complete: observation.stderrComplete,
              stdout_spill_path: spill.stdoutPath,
              stderr_spill_path: spill.stderrPath,
            },
          },
          edgSnapshot: snapshot,
        },
      };
    };

    let outcome: PreparedOutcome;
    try {
      outcome = await prepareOutcome();
    } catch (err) {
      if (this.isStopped()) return;
      this.opts.onError?.(err, req);
      const detail = err instanceof Error ? err.message : String(err);
      outcome = { kind: "deny", code: "guarded_exec_runtime_error", reason: detail };
    }

    if (outcome.kind === "stopped") return;
    if (outcome.kind === "deny") {
      await denyAndProject(outcome.code, outcome.reason);
      return;
    }
    await this.opts.completeStep(outcome.completion);
  }
}
