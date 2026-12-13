import type { InstallPlanEntry } from "./install-planner.js";
import type { RefinedInstallPlan } from "./conflict-detector.js";

export interface PolicyRejection {
  entry: InstallPlanEntry;
  reason: string;
}

export interface PolicyResult {
  approved: InstallPlanEntry[];
  rejected: PolicyRejection[];
}

/**
 * Thin policy gate for install plan entries.
 * Processes plan.actionable for classification-based approval,
 * and plan.conflicts as always-rejected. Does not double-process
 * entries that appear in both arrays.
 */
export function applyPolicy(
  plan: RefinedInstallPlan,
  options: { allowMerge?: boolean } = {},
): PolicyResult {
  const approved: InstallPlanEntry[] = [];
  const rejected: PolicyRejection[] = [];

  // Track processed entry identities to prevent double-rejection
  const processed: Set<string> = new Set();

  // Conflicts are always rejected first
  for (const entry of plan.conflicts) {
    const key = `${entry.exportType}:${entry.exportName}`;
    if (!processed.has(key)) {
      processed.add(key);
      rejected.push({
        entry,
        reason: "Conflicts must be resolved before install",
      });
    }
  }

  // Actionable entries — classify
  for (const entry of plan.actionable) {
    const key = `${entry.exportType}:${entry.exportName}`;
    if (processed.has(key)) continue; // Already handled as conflict

    switch (entry.classification) {
      case "safe_projection":
        approved.push(entry);
        break;

      case "managed_merge":
        if (options.allowMerge) {
          approved.push(entry);
        } else {
          rejected.push({
            entry,
            reason: "managed_merge requires allowMerge flag",
          });
        }
        break;

      case "config_mutation":
        rejected.push({ entry, reason: "Deferred to Phase 5" });
        break;

      case "external_install":
        rejected.push({ entry, reason: "Deferred to Phase 5" });
        break;

      case "manual_only":
        rejected.push({ entry, reason: "Manual merge not supported in Phase 4" });
        break;
    }
  }

  return { approved, rejected };
}

export type PlanEntryPolicyStatus = "noop" | "conflict" | "deferred" | "approved" | "rejected" | "unknown";

/** Annotate entries using the plan's established identity and precedence without changing the plan. */
export function annotatePackagePlan(plan: RefinedInstallPlan, policy: PolicyResult): (InstallPlanEntry & { policyStatus: PlanEntryPolicyStatus })[] {
  const keyOf = (entry: InstallPlanEntry): string => `${entry.exportType}:${entry.exportName}`;
  const approvedKeys = new Set(policy.approved.map(keyOf));
  const rejectedKeys = new Set(policy.rejected.map(({ entry }) => keyOf(entry)));
  const noOpKeys = new Set(plan.noOps.map(keyOf));
  const conflictKeys = new Set(plan.conflicts.map(keyOf));
  return plan.entries.map((entry) => {
    const key = keyOf(entry);
    let policyStatus: PlanEntryPolicyStatus;
    if (noOpKeys.has(key)) policyStatus = "noop";
    else if (conflictKeys.has(key)) policyStatus = "conflict";
    else if (entry.deferred) policyStatus = "deferred";
    else if (approvedKeys.has(key)) policyStatus = "approved";
    else if (rejectedKeys.has(key)) policyStatus = "rejected";
    else policyStatus = "unknown";
    return { ...entry, policyStatus };
  });
}
