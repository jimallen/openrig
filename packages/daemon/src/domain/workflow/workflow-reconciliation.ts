import type { Clock } from "../time-values.js";
import { createHash } from "node:crypto";
import { isIdentityProvenance, type IdentityProvenance } from "../identity-provenance.js";
import { compileProjectLifecycle, type LifecycleCompilation, type LifecycleSourceDigest, type ProjectLifecycleFiles } from "./project-lifecycle-compiler.js";
import { WorkflowInstanceStore, WorkflowInstanceError, requireWorkflowInstanceVersion } from "./workflow-instance-store.js";
import type { WorkflowSpecCache } from "./workflow-spec-cache.js";
import type { WorkflowInstances } from "./workflow-instances.js";
import type { WorkflowInstance, WorkflowSpec } from "./workflow-types.js";
import type { EventBus } from "../event-bus.js";
import { shellQuote } from "../shell-quote.js";
import { UnreadableRowError } from "../unreadable-row.js";

export interface WorkflowReconciliationFiles extends ProjectLifecycleFiles {
  statSignature(filePath: string): [string, string, string, string] | null;
}

/** A recorded graph operation (an instantiation or a revision), its receipt and the instance it left. */
export interface GraphOperation { kind: string; receipt: Record<string, unknown>; instance: WorkflowInstance }

/** A graph revision; `replayed` says its operation key had already been applied. */
export interface GraphRevision extends GraphOperation { replayed: boolean }

export interface GraphReconciliation {
  status: "current" | "source-only" | "compatible" | "incompatible" | "unavailable" | "unbound";
  adopted: boolean | null;
  boundDigest: string | null;
  proposedDigest: string | null;
  boundVersion: string;
  proposedVersion: string | null;
  compatible: boolean;
  changes: { kind: string; ref: string; fields?: string[] }[];
  reasons: string[];
  composition: { mode: string; explanation: string; boundSlices: string[]; executableSteps: { id: string; dependsOn: string[] }[] };
  nextAction: string;
  applyCommand?: string;
  operationKey?: string;
  expectedVersion?: number;
}

const canonical = (v: unknown): string => JSON.stringify(v, (_key, value: unknown): unknown =>
  value && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))) : value);
const same = (a: unknown, b: unknown) => canonical(a) === canonical(b);
const omitKeys = (obj: object, keys: readonly string[]): Record<string, unknown> =>
  Object.fromEntries(Object.entries(obj).filter(([k]) => !keys.includes(k)));
const graph = (spec: WorkflowSpec) => ({
  ...omitKeys(spec, ["version"]),
  coordination_terminal_turn_rule: spec.coordination_terminal_turn_rule ?? "hot_potato",
});
const isSourceDigest = (s: unknown): s is LifecycleSourceDigest => {
  if (!s || typeof s !== "object") return false;
  const rec = s as Record<string, unknown>;
  return typeof rec["path"] === "string" && typeof rec["sha256"] === "string" && typeof rec["kind"] === "string" && ["project", "mission", "slice"].includes(rec["kind"]);
};
const sourcesOf = (instance: WorkflowInstance): LifecycleSourceDigest[] => Array.isArray(instance.lifecycleBinding?.["sources"])
  ? instance.lifecycleBinding["sources"].filter(isSourceDigest)
  : [];
// One comparison cache per spec cache: the daemon's runtime, CLI/TUI reads and the execution view share the runtime's spec cache
// (startup.ts), so they share its comparisons. workspaces-pocg.9.52: it was keyed by the connection handle; the domain holds none now.
const caches: WeakMap<WorkflowSpecCache, Map<string, { signature: string; result: ReturnType<typeof compare> }>> = new WeakMap();

/** One derived comparison for CLI/TUI. Unchanged reads stat bound inputs,
 * not recompile every proof/manifest; replacement, deletion and revision invalidate it. */
export function inspectGraph(store: WorkflowInstanceStore, instanceId: string, specCache: WorkflowSpecCache, files: WorkflowReconciliationFiles): GraphReconciliation {
  return proposal(store, specCache, store.getByIdOrThrow(instanceId), files).view;
}

/** Inspect a stored workflow graph without exposing the instance-store implementation to callers. */
// Inspection is read-only: of the store's methods only create, bindFrontierPacket, recordFailureOccurrence and resolveFailureOccurrence read its clock,
// and the inspect path calls none of them. A clock that refuses keeps an accidental write on this path from stamping a time silently (workspaces-43k2.76 C7).
const INSPECTION_READS_NO_CLOCK: Clock = {
  now: () => {
    throw new Error("inspectStoredWorkflowGraph is read-only and reads no clock");
  },
};

export function inspectStoredWorkflowGraph(instances: WorkflowInstances, instanceId: string, specCache: WorkflowSpecCache, files: WorkflowReconciliationFiles): GraphReconciliation {
  return inspectGraph(new WorkflowInstanceStore(instances, INSPECTION_READS_NO_CLOCK), instanceId, specCache, files);
}

function proposal(store: WorkflowInstanceStore, specCache: WorkflowSpecCache, instance: WorkflowInstance, files: WorkflowReconciliationFiles, fresh = false): ReturnType<typeof compare> {
  let cache = caches.get(specCache);
  if (!cache) { cache = new Map(); caches.set(specCache, cache); }
  const old = cache.get(instance.instanceId);
  const signatureFor = (extra: LifecycleSourceDigest[] = []) => canonical([instance.version, instance.status,
    [...new Set([...sourcesOf(instance), ...extra].map(source => source.path))].sort().map(path => {
      const sig = files.statSignature(path);
      return sig ? [path, ...sig] : [path, "unavailable"];
    })]);
  if (!fresh && old?.result.view.status !== "unavailable" && old?.signature === signatureFor(old?.result.compilation?.sources)) return old.result;
  const result = compare(store, specCache, instance, files);
  cache.set(instance.instanceId, { signature: signatureFor(result.compilation?.sources), result });
  return result;
}

function compare(store: WorkflowInstanceStore, specCache: WorkflowSpecCache, instance: WorkflowInstance, files: WorkflowReconciliationFiles): { view: GraphReconciliation; compilation?: LifecycleCompilation } {
  const binding = instance.lifecycleBinding;
  const oldSpec = specCache.getByNameVersion(instance.workflowName, instance.workflowVersion)?.spec;
  const rawMode: unknown = (binding?.["graphSource"] as { mode?: unknown } | undefined)?.mode ?? "unbound";
  const mode = String(rawMode);
  const view: GraphReconciliation = {
    status: "unbound", adopted: null, boundDigest: instance.compiledInputDigest, proposedDigest: null,
    boundVersion: instance.workflowVersion, proposedVersion: null, compatible: false,
    ...(typeof instance.version === "number" ? { expectedVersion: instance.version } : {}), changes: [], reasons: [],
    composition: {
      mode,
      explanation: mode === "legacy-slices"
        ? "Active slice execution contracts are executable steps; execution.depends_on supplies prerequisites. Membership order is advisory."
        : "The project profile and mission extension/override define outer steps. Slice manifests bind sources and proof, not automatic nested children. Waves group agent planning; they do not schedule child work. Current packets and blockers carry actual custody.",
      boundSlices: sourcesOf(instance).filter(s => s.kind === "slice").map(s => s.path),
      executableSteps: oldSpec?.steps.map(s => ({ id: s.id, dependsOn: s.depends_on ?? [] })) ?? [],
    },
    nextAction: "rig workflow trace " + instance.instanceId,
  };
  if (typeof instance.version !== "number") {
    view.status = "unavailable";
    view.reasons.push(`Workflow instance ${instance.instanceId} has an unreadable stored version; repair it before revision.`);
    return { view };
  }
  if (!binding || !instance.lifecycleOperationKey) {
    view.reasons.push("This is not a manifest-bound lifecycle. Inspect its authored spec; lifecycle revision does not migrate arbitrary workflows.");
    return { view };
  }
  if (!Array.isArray(binding["sources"]) || sourcesOf(instance).length !== binding["sources"].length) {
    view.status = "unavailable"; view.reasons.push("Retained source bindings are malformed or incomplete; restore their provenance before revision.");
    return { view };
  }
  const missionPath = sourcesOf(instance).find(s => s.kind === "mission")?.path;
  if (!missionPath || !oldSpec) {
    view.status = "unavailable"; view.reasons.push("Bound mission source or retained running specification is unavailable; restore that evidence before revision.");
    return { view };
  }
  let compilation: LifecycleCompilation;
  try {
    compilation = compileProjectLifecycle({
      missionPath,
      operationKey: instance.lifecycleOperationKey,
      files,
    });
  }
  catch (error) {
    view.status = "unavailable"; view.reasons.push(error instanceof Error ? error.message : String(error));
    view.nextAction = "Repair the named authored input, then rig workflow revise " + instance.instanceId;
    return { view };
  }
  view.proposedDigest = compilation.compiledInputDigest;
  view.proposedVersion = compilation.workflowSpec?.version ?? null;
  for (const source of sourcesOf(instance)) {
    const current = compilation.sources.find(s => s.path === source.path);
    if (!current) view.changes.push({ kind: "source-removed", ref: source.path });
    else if (current.sha256 !== source.sha256) view.changes.push({ kind: "source-changed", ref: source.path });
  }
  for (const source of compilation.sources) if (!sourcesOf(instance).some(s => s.path === source.path))
    view.changes.push({ kind: "source-added", ref: source.path });
  const proposed = compilation.workflowSpec;
  if (!compilation.eligible || !proposed) {
    view.status = "incompatible"; view.reasons.push(...compilation.unknowns);
    return { view, compilation };
  }
  const completed = new Set(store.listCompletedStepIds(instance.instanceId));
  const live = store.listFrontierBindings(instance.instanceId);
  const protectedIds = new Set([...completed, ...live.map(row => row.stepId), ...store.listFailureOccurrences(instance.instanceId).map(row => row.stepId)]);
  if (live.length !== instance.currentFrontier.length) view.reasons.push("Current frontier has missing or ambiguous step bindings; resolve custody before revision.");
  if (!["active", "waiting"].includes(instance.status)) view.reasons.push("Instance is " + instance.status + "; retained terminal or failed history is not revised.");
  if (oldSpec.steps.some(s => s.depends_on === undefined || s.next_hop?.on) || proposed.steps.some(s => s.depends_on === undefined || s.next_hop?.on))
    view.reasons.push("Only explicit dependency graphs without conditional jumps support in-place revision.");
  const oldRouting = oldSpec.exception_routing;
  const newRouting = proposed.exception_routing;
  const oldContract = omitKeys(graph(oldSpec), ["steps", "exception_routing"]);
  const newContract = omitKeys(graph(proposed), ["steps", "exception_routing"]);
  if (!same(oldRouting, newRouting)) view.changes.push({ kind: "exception-routing-changed", ref: "exception_routing", fields: ["future occurrences only; existing obligations keep their owners"] });
  if (!same(oldContract, newContract)) view.reasons.push("Workflow-wide routing, entry, policy or context contract changed; restore those fields and revise future steps separately.");
  const oldRequired = (binding["graphSource"] as { requiredSteps?: string[] } | undefined)?.requiredSteps ?? [];
  for (const id of oldRequired) if (!compilation.graphSource.requiredSteps.includes(id))
    view.reasons.push("Required obligation " + id + " cannot be removed.");
  const ancestors = (spec: WorkflowSpec, id: string, seen = new Set<string>()): Set<string> => {
    for (const parent of spec.steps.find(s => s.id === id)?.depends_on ?? []) {
      if (!seen.has(parent)) { seen.add(parent); ancestors(spec, parent, seen); }
    }
    return seen;
  };
  for (const id of oldRequired) {
    const before = ancestors(oldSpec, id), after = ancestors(proposed, id);
    for (const parent of oldRequired) if (before.has(parent) && !after.has(parent))
      view.reasons.push("Required order " + parent + " before " + id + " cannot be removed.");
  }
  for (const step of proposed.steps) if (step.host && step.host !== "local")
    view.reasons.push("Step " + step.id + " requires unsupported remote execution; keep a local supported target.");
  for (const step of oldSpec.steps) {
    const next = proposed.steps.find(s => s.id === step.id);
    if (!next) {
      view.changes.push({ kind: "step-removed", ref: step.id });
      view.reasons.push("Step " + step.id + " cannot be removed; preserve its obligation and record an attributed disposition.");
    } else if (!same(step, next)) {
      const stepMap: Map<string, unknown> = new Map(Object.entries(step));
      const nextMap: Map<string, unknown> = new Map(Object.entries(next));
      view.changes.push({ kind: "step-changed", ref: step.id, fields: [...new Set([...stepMap.keys(), ...nextMap.keys()])].filter(key => !same(stepMap.get(key), nextMap.get(key))) });
      if (protectedIds.has(step.id)) view.reasons.push("Step " + step.id + " already has completed, live or failed work. Its judgment/custody needs explicit reconsideration; restore this step and revise unstarted successors.");
    }
  }
  for (const step of proposed.steps) if (!oldSpec.steps.some(s => s.id === step.id))
    view.changes.push({ kind: "step-added", ref: step.id });
  // The existing projector creates successors when a prerequisite closes.
  // Refuse a newly eligible root rather than invent a second scheduling path.
  for (const step of proposed.steps) if (!protectedIds.has(step.id) && (step.depends_on ?? []).every(id => completed.has(id)))
    view.reasons.push("Unstarted step " + step.id + " has no unfinished prerequisite to trigger it. Keep it dependent on outstanding work; this revision does not replay completed prerequisites.");
  view.adopted = instance.compiledInputDigest === compilation.compiledInputDigest;
  view.compatible = view.reasons.length === 0;
  view.status = view.adopted ? "current" : !view.compatible ? "incompatible" : same(graph(oldSpec), graph(proposed)) ? "source-only" : "compatible";
  view.nextAction = "rig workflow revise " + instance.instanceId;
  if (!view.adopted && view.compatible) {
    view.operationKey = "revision-" + createHash("sha256").update(canonical([instance.instanceId, instance.version, compilation.compiledInputDigest])).digest("hex").slice(0, 24);
    view.applyCommand = "rig workflow revise " + instance.instanceId + " --apply --expected-version " + String(instance.version) + " --expected-digest " + compilation.compiledInputDigest + " --operation-key " + view.operationKey + " --actor-session <you> --reason <decision>";
  }
  return { view, compilation };
}

/** Native effect readback survives lost responses and later authored changes.
 * Receipts live in the existing instance binding; prior specs/step/queue history remain. */
export function recoverGraphOperation(store: WorkflowInstanceStore, key: string): GraphOperation | null {
  const created = store.getByLifecycleOperationKey(key);
  if (created) return { kind: "instantiate", instance: created, receipt: {
    operationKey: key, instanceId: created.instanceId, entryQitemId: created.lifecycleBinding?.["entryQitemId"],
    compiledInputDigest: created.lifecycleBinding?.["initialInputDigest"] ?? created.compiledInputDigest,
    createdAt: created.createdAt, actorSession: created.createdBySession,
    ...(created.createdByProvenance !== null ? { provenance: created.createdByProvenance } : {}),
  } };
  const match = store.findRevisionReceipt(key);
  if (match) {
    const receipt = JSON.parse(match.receiptJson) as Record<string, unknown>;
    if (
      "provenance" in receipt &&
      receipt["provenance"] !== undefined &&
      receipt["provenance"] !== null &&
      (typeof receipt["provenance"] !== "string" || !isIdentityProvenance(receipt["provenance"]))
    ) {
      throw new UnreadableRowError("workflow_instances", match.instanceId, ["lifecycle_binding_json"]);
    }
    return { kind: "revision", instance: store.getByIdOrThrow(match.instanceId), receipt };
  }
  // OF-168: the scan above reads a damaged lifecycle binding as `{}`, so a revision receipt kept in one reads as "no such operation".
  // This readback is the idempotency guard (reviseGraph and instantiate go on to apply the effect when it finds nothing), so a
  // damaged binding that still carries this operation key (instr: the quoted key as the daemon wrote it, compact JSON, exact, no
  // wildcards, so op-1 never matches op-10) refuses by name instead of letting the operation run a second time on a guess.
  // Residual: a binding overwritten so that the quoted key text is gone cannot be found here (the same residual as OF-143).
  const damaged = store.findDamagedBindingNamingOperation(key);
  if (damaged) throw new UnreadableRowError("workflow_instances", damaged, ["lifecycle_binding_json"]);
  return null;
}

export function reviseGraph(bus: Pick<EventBus, "notifySubscribers">, store: WorkflowInstanceStore, input: {
  instanceId: string; operationKey: string; expectedVersion: number; expectedDigest: string; actorSession: string; reason: string; identityProvenance?: IdentityProvenance | null;
}, specCache: WorkflowSpecCache, files: WorkflowReconciliationFiles, clock: Clock): GraphRevision {
  const fail = (message: string, details?: Record<string, unknown>): never => { throw new WorkflowInstanceError("lifecycle_revision_conflict", message, details); };
  if (typeof input.operationKey !== "string" || !input.operationKey.trim() || typeof input.actorSession !== "string" || !input.actorSession.trim() || typeof input.reason !== "string" || !input.reason.trim() || !Number.isSafeInteger(input.expectedVersion) || typeof input.expectedDigest !== "string" || !input.expectedDigest)
    fail("Revision needs the inspected version/digest, stable operation key, actor and decision. Run rig workflow revise <instance>.");
  const prior = recoverGraphOperation(store, input.operationKey);
  if (prior) {
    if (prior.kind !== "revision" || prior.instance.instanceId !== input.instanceId ||
        prior.receipt["expectedVersion"] !== input.expectedVersion || prior.receipt["compiledInputDigest"] !== input.expectedDigest ||
        prior.receipt["actorSession"] !== input.actorSession || prior.receipt["reason"] !== input.reason)
      fail("This operation key already records a different decision. Inspect rig workflow operation " + shellQuote(input.operationKey));
    return { ...prior, replayed: true };
  }
  const instance = store.getByIdOrThrow(input.instanceId);
  const instanceVersion = requireWorkflowInstanceVersion(instance);
  if (instanceVersion !== input.expectedVersion) fail("The instance progressed since inspection. Inspect again before choosing a revision.", { expectedVersion: input.expectedVersion, actualVersion: instanceVersion });
  const { view, compilation } = proposal(store, specCache, instance, files, true);
  if (view.proposedDigest !== input.expectedDigest) fail("Authored input changed since inspection. Inspect the new proposal before applying it.", { expectedDigest: input.expectedDigest, actualDigest: view.proposedDigest });
  if (!view.compatible || view.adopted || !compilation?.workflowSpec) {
    throw new WorkflowInstanceError("lifecycle_revision_conflict", "Revision refused; existing work is preserved.", { reconciliation: view });
  }
  const workflowSpec = compilation.workflowSpec;
  const binding = instance.lifecycleBinding;
  if (!binding) {
    throw new WorkflowInstanceError("lifecycle_revision_conflict", "Revision refused; existing work is preserved.", { reconciliation: view });
  }
  const receipt: Record<string, unknown> = { operationKey: input.operationKey, instanceId: input.instanceId, expectedVersion: input.expectedVersion,
    previousDigest: instance.compiledInputDigest, previousVersion: instance.workflowVersion,
    previousSources: binding["sources"], previousGraphSource: binding["graphSource"],
    compiledInputDigest: compilation.compiledInputDigest, workflowVersion: workflowSpec.version,
    actorSession: input.actorSession, ...(input.identityProvenance != null ? { provenance: input.identityProvenance } : {}), reason: input.reason, at: clock.now(), sourceOnly: view.status === "source-only",
    preservedFrontier: instance.currentFrontier, changes: view.changes };
  const missionSource = compilation.sources.find(s => s.kind === "mission");
  if (!missionSource) {
    throw new Error(`compiled lifecycle for ${instance.instanceId} is missing mission source`);
  }
  const missionPath = missionSource.path;
  const generatedSpec = specCache.prepareGenerated(workflowSpec, missionPath, compilation.compiledInputDigest);
  const nextBinding: Record<string, unknown> = {
    ...binding, initialInputDigest: binding["initialInputDigest"] ?? instance.compiledInputDigest,
    sources: compilation.sources, dependencies: compilation.dependencies, graphSource: compilation.graphSource,
    revisionHistory: [...(Array.isArray(binding["revisionHistory"]) ? (binding["revisionHistory"] as unknown[]) : []), receipt],
  };
  const committed = store.commitLifecycleRevision({
    instanceId: instance.instanceId,
    operationKey: input.operationKey,
    expectedVersion: instanceVersion,
    workflowVersion: workflowSpec.version,
    compiledInputDigest: compilation.compiledInputDigest,
    binding: nextBinding,
    generatedSpec,
    event: {
      type: "workflow.revised",
      instanceId: instance.instanceId,
      workflowName: instance.workflowName,
      operationKey: input.operationKey,
      compiledInputDigest: compilation.compiledInputDigest,
      revisedBy: input.actorSession,
    },
  });
  bus.notifySubscribers(committed.event);
  return { kind: "revision", receipt, instance: committed.instance, replayed: false };
}
