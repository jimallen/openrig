// OPR.0.4.3.22 — fetch the READ-ONLY per-seat launch plan
// (POST /api/rigs/:id/launch-plan). The launch/recovery modal fetches this
// BEFORE any mutation (plan-before-action, AC-3). The endpoint is read-only by
// construction (mutated:false) — it never restores or fresh-primes. Passing
// freshLogicalIds forecasts the fresh-primed plan for an explicit fresh choice.

import { useMutation } from "@tanstack/react-query";
import type { SeatTokenState, SeatIntendedAction } from "./useRigStatus.js";
import type { UseMutationResult } from "@tanstack/react-query";

export interface LaunchPlanNode {
  logicalId: string;
  intendedAction: SeatIntendedAction;
  reason?: string;
  tokenState: SeatTokenState;
  provenance?: string | null;
  lastVerified?: string | null;
  freshRequired: boolean;
  runtimePrompt?: string;
  /** Set when apply would STOP this seat before launching it: the status restore reports. `failed` means nothing is
   *  left to decide (the seat was removed, or its occupant cannot be told): restore-original goes on without it and
   *  reports it failed, so it must not block the other seats. Absent on older daemons. */
  restoreStatus?: "failed" | "awaiting-decision";
  /** Restore would reattach this seat's adopted session, which rig down left running: nothing is started for it
   *  (intendedAction stays resume-original). Absent on older daemons. */
  reattach?: { sessionId: string; sessionName: string };
  /** A warning apply would report for this seat while still starting it, in restore's own words (today: its leases could
   *  not be read, so they were not judged; workspaces-o9o.111). Absent: none, or an older daemon. */
  warning?: string;
}

export interface LaunchPlan {
  status: "plan";
  mode: "restore";
  rigId: string;
  rigName: string;
  snapshot: { id: string; kind: string; createdAt: string } | null;
  wouldCaptureCurrentState: boolean;
  nodes: LaunchPlanNode[];
  mutated: false;
  /** Apply would refuse the WHOLE rig (a seat's saved row is damaged): nothing can be executed, whatever each seat's own
   *  status says. Absent on older daemons or when not refused. */
  restoreRefusal?: { reason: string; seats: string[] };
}

async function fetchLaunchPlan(rigId: string, freshLogicalIds?: string[]): Promise<LaunchPlan> {
  const res = await fetch(`/api/rigs/${encodeURIComponent(rigId)}/launch-plan`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(freshLogicalIds ? { freshLogicalIds } : {}),
  });
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(data.error ?? `Launch plan failed (HTTP ${String(res.status)})`);
  }
  return (await res.json()) as LaunchPlan;
}

/** Fetch the read-only launch plan on demand (e.g. when the modal opens or the
 *  operator toggles the policy). Mutation shape so it's imperative, not a
 *  background poll — but it NEVER mutates the rig (the daemon route is read-only). */
export function useLaunchPlan(rigId: string): UseMutationResult<LaunchPlan, Error, string[] | undefined, unknown> {
  return useMutation({
    mutationFn: (freshLogicalIds?: string[]) => fetchLaunchPlan(rigId, freshLogicalIds),
  });
}
