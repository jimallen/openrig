import type { WorkflowInstances } from "./workflow/workflow-instances.js";
import type { WorkflowStepSpec } from "./workflow/workflow-types.js";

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

/** One projection for workflow show and the execution view. Queue terminal state
 * never stands in for an agent's successful workflow closure and receipt. */
export function lifecycleObligations(
  instances: WorkflowInstances, instanceId: string, binding: Record<string, unknown> | null,
  steps: Pick<WorkflowStepSpec, "id">[], frontier: string[],
): LifecycleObligation[] {
  const graph = binding?.["graphSource"] as { requiredSteps?: unknown } | undefined;
  if (!Array.isArray(graph?.requiredSteps)) return [];
  const required = requiredLifecycleSteps(binding);
  const { closures: trails, packets } = instances.readLifecycleObligationFacts(instanceId);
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
    const receipt = closed && typeof evidenceRef === "string" && evidenceRef.trim()
      ? {
          evidenceRef,
          actorSession: trail.actorSession,
          closedAt: trail.closedAt.text,
          ...(typeof trail.identityProvenance === "string" && trail.identityProvenance.length > 0
            ? { identityProvenance: trail.identityProvenance }
            : {}),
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
