// PL-005 Phase A: mutation hook for the 7 Mission Control verbs.
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { UseMutationResult } from "@tanstack/react-query";

export const MISSION_CONTROL_VERBS = [
  "approve",
  "deny",
  "route",
  "annotate",
  "hold",
  "drop",
  "handoff",
] as const;

export type MissionControlVerb = (typeof MISSION_CONTROL_VERBS)[number];

export interface MissionControlActionInput {
  verb: MissionControlVerb;
  qitemId: string;
  actorSession: string;
  destinationSession?: string | undefined;
  body?: string;
  annotation?: string | undefined;
  reason?: string | undefined;
  notify?: boolean;
  auditNotes?: Record<string, unknown>;
  /** OPR.0.4.4.15 FR-4 — origin host for remote items: the daemon forwards
   *  the verb server-side to that host's write path (absent/'local' =
   *  today's local path byte-for-byte). */
  hostId?: string;
}

export interface MissionControlActionResult {
  actionId: string;
  verb: MissionControlVerb;
  qitemId: string;
  closedQitem: unknown;
  createdQitemId: string | null;
  notifyAttempted: boolean;
  notifyResult: string | null;
  auditedAt: string;
}

async function postAction(input: MissionControlActionInput): Promise<MissionControlActionResult> {
  const res = await fetch("/api/mission-control/action", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  const body: unknown = await res.json();
  if (!res.ok) {
    const record: Partial<Record<"message" | "error", unknown>> | null = typeof body === "object" && body !== null ? body : null;
    const rawMessage = record && "message" in record ? record.message : undefined;
    const message = typeof rawMessage === "string" || typeof rawMessage === "number" ? String(rawMessage) : `HTTP ${String(res.status)}`;
    const err = new Error(message) as Error & { code?: string; details?: unknown };
    if (record && "error" in record && (typeof record.error === "string" || typeof record.error === "number")) {
      err.code = String(record.error);
    }
    err.details = body;
    throw err;
  }
  return body as MissionControlActionResult;
}

export function useMissionControlAction(): UseMutationResult<MissionControlActionResult, Error, MissionControlActionInput, unknown> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: postAction,
    onSuccess: (result, input) => {
      // Invalidate all Mission Control views so the operator sees the
      // post-action state without a manual refresh.
      void queryClient.invalidateQueries({ queryKey: ["mission-control", "view"] });
      void queryClient.invalidateQueries({ queryKey: ["mission-control", "audit"] });
      void queryClient.invalidateQueries({ queryKey: ["queue", "item", input.qitemId] });
      if (result.createdQitemId) {
        void queryClient.invalidateQueries({ queryKey: ["queue", "item", result.createdQitemId] });
      }
      void queryClient.invalidateQueries({ queryKey: ["slices"] });
    },
  });
}
