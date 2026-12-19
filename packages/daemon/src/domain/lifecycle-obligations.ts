import type { IdentityProvenance } from "./identity-provenance.js";
import type {
  LifecycleObligationFacts,
  LifecycleQueueTransitionFact,
  LifecycleStepClosureFact,
  WorkflowInstances,
  WorkflowStepSpec,
} from "./workflow/ports.js";

export interface LifecycleObligation {
  stepId: string;
  required: boolean;
  state: string;
  receiptState: "recorded" | "missing" | "not-required";
  receipt: { evidenceRef: string; actorSession: string; closedAt: string; identityProvenance?: string } | null;
}

export function requiredLifecycleSteps(binding: Record<string, unknown> | null): string[] {
  const graph = binding?.["graphSource"] as { requiredSteps?: unknown } | undefined;
  return Array.isArray(graph?.requiredSteps)
    ? graph.requiredSteps.filter((id): id is string => typeof id === "string") : [];
}

/**
 * workspaces-43k2.81 (U5, F212): Pure workflow closure-reason to queue-transition state
 * correlation rule (moved out of `SqliteWorkflowInstances.readLifecycleObligationFacts`).
 */
export function matchesClosureQueueState(closureReason: string, queueState: string): boolean {
  switch (closureReason) {
    case "handoff":
      return queueState === "handed-off";
    case "done":
      return queueState === "done";
    case "waiting":
      return queueState === "blocked";
    case "failed":
      return queueState === "done" || queueState === "canceled";
    default:
      return false;
  }
}

/**
 * workspaces-43k2.81 (U5, F212) & workspaces-5w6qr (R231): Pure receipt provenance resolution and fallback precedence.
 * Precedence:
 *   1. Direct step-trail `trailIdentityProvenance`:
 *      - `{ kind: "valid", value }` wins directly.
 *      - `{ kind: "invalid" }` (a recorded non-null value that failed validation) yields `null`
 *        and blocks queue-transition fallback (matching SQL `COALESCE(t.identity_provenance, ...)`).
 *   2. Only when `trailIdentityProvenance.kind === "absent"` (SQL NULL or pre-148 schema) and
 *      `priorQitemId` is present, take the single latest matching queue transition (highest
 *      `transitionId` with matching `qitemId`, `actorSession`, and closure-to-state correlation)
 *      and return its `identityProvenance` verbatim (including `null` so a closing transition
 *      without provenance never inherits an earlier transition's provenance).
 */
export function resolveClosureIdentityProvenance(
  closure: Pick<LifecycleStepClosureFact, "closureReason" | "actorSession" | "priorQitemId" | "trailIdentityProvenance">,
  transitions: readonly LifecycleQueueTransitionFact[],
): IdentityProvenance | null {
  switch (closure.trailIdentityProvenance.kind) {
    case "valid":
      return closure.trailIdentityProvenance.value;
    case "invalid":
      return null;
    case "absent":
      break;
  }
  if (closure.priorQitemId === null) {
    return null;
  }
  let latest: LifecycleQueueTransitionFact | null = null;
  for (const qt of transitions) {
    if (qt.qitemId !== closure.priorQitemId) continue;
    if (qt.actorSession !== closure.actorSession) continue;
    if (!matchesClosureQueueState(closure.closureReason, qt.state)) continue;
    if (latest === null || qt.transitionId > latest.transitionId) {
      latest = qt;
    }
  }
  return latest?.identityProvenance ?? null;
}

/** Pure projection from raw obligation facts to lifecycle obligations (zero SQLite). */
export function projectLifecycleObligations(
  facts: LifecycleObligationFacts,
  binding: Record<string, unknown> | null,
  steps: Pick<WorkflowStepSpec, "id">[],
  frontier: string[],
): LifecycleObligation[] {
  const graph = binding?.["graphSource"] as { requiredSteps?: unknown } | undefined;
  if (!Array.isArray(graph?.requiredSteps)) return [];
  const required = requiredLifecycleSteps(binding);
  const { closures: trails, transitions, packets } = facts;
  return [...new Set([...steps.map((step) => step.id), ...required])].map((stepId) => {
    const trail = trails.filter((item) => item.stepId === stepId).at(-1);
    let evidenceRef: unknown;
    try {
      const parsed: unknown = JSON.parse(trail?.closureEvidenceJson ?? "{}");
      if (parsed !== null && typeof parsed === "object" && "evidence_ref" in parsed) {
        evidenceRef = (parsed as { evidence_ref?: unknown }).evidence_ref;
      }
    } catch { /* missing, never accepted */ }
    const closed = trail?.closureReason === "done" || trail?.closureReason === "handoff";
    const resolvedProvenance = trail ? resolveClosureIdentityProvenance(trail, transitions) : null;
    const receipt = closed && typeof evidenceRef === "string" && evidenceRef.trim()
      ? {
          evidenceRef,
          actorSession: trail.actorSession,
          closedAt: trail.closedAt.text,
          ...(resolvedProvenance !== null ? { identityProvenance: resolvedProvenance } : {}),
        }
      : null;
    const packet = packets.find((item) => item.stepId === stepId && frontier.includes(item.packetId));
    const state = !steps.some((step) => step.id === stepId) ? "missing-step"
      : packet ? (packet.queueState === "blocked" ? "waiting" : "active")
      : closed ? "closed" : trail?.closureReason === "failed" ? "failed" : "pending";
    return { stepId, required: required.includes(stepId), state,
      receiptState: receipt ? "recorded" : required.includes(stepId) ? "missing" : "not-required", receipt };
  });
}

/** One projection for workflow show and the execution view. Queue terminal state
 * never stands in for an agent's successful workflow closure and receipt. */
export function lifecycleObligations(
  instances: WorkflowInstances, instanceId: string, binding: Record<string, unknown> | null,
  steps: Pick<WorkflowStepSpec, "id">[], frontier: string[],
): LifecycleObligation[] {
  const graph = binding?.["graphSource"] as { requiredSteps?: unknown } | undefined;
  if (!Array.isArray(graph?.requiredSteps)) return [];
  return projectLifecycleObligations(instances.readLifecycleObligationFacts(instanceId), binding, steps, frontier);
}
