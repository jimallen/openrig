import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { UseMutationResult } from "@tanstack/react-query";

export interface BootstrapPlanResult {
  runId: string;
  status: string;
  stages: Array<{ stage: string; status: string; detail: unknown }>;
  actionKeys?: string[];
  errors: string[];
  warnings: string[];
}

export interface BootstrapApplyResult extends BootstrapPlanResult {
  rigId?: string;
}

type BootstrapErrorPayload = {
  error?: string;
  errors?: string[];
  stages?: Array<{
    detail?: {
      error?: string;
      errors?: string[];
    };
  }>;
};

function getBootstrapErrorMessage(data: BootstrapErrorPayload, status: number): string {
  const stageDetailErrors = data.stages?.flatMap((stage) => {
    const detail = stage.detail;
    if (!detail) return [];
    const errors: string[] = [];
    if (Array.isArray(detail.errors)) errors.push(...detail.errors.filter((value): value is string => typeof value === "string"));
    if (typeof detail.error === "string") errors.push(detail.error);
    return errors;
  }) ?? [];

  return (
    data.errors?.find((value): value is string => typeof value === "string") ??
    stageDetailErrors[0] ??
    data.error ??
    `HTTP ${status}`
  );
}

class BootstrapHttpError extends Error {
  readonly data: unknown;
  constructor(message: string, data: unknown) {
    super(message);
    this.data = data;
  }
}

/** The source a bootstrap plans or applies from. */
export interface BootstrapPlanRequest {
  sourceRef: string;
}

/** Apply a bootstrap plan, approving all of it or the listed action keys. */
export interface BootstrapApplyRequest {
  sourceRef: string;
  autoApprove?: boolean;
  approvedActionKeys?: string[] | undefined;
}

export function useBootstrapPlan(): UseMutationResult<BootstrapPlanResult, Error, BootstrapPlanRequest, unknown> {
  return useMutation<BootstrapPlanResult, Error, BootstrapPlanRequest>({
    mutationFn: async ({ sourceRef }) => {
      const res = await fetch("/api/bootstrap/plan", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sourceRef }),
      });
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as BootstrapErrorPayload;
        throw new BootstrapHttpError(getBootstrapErrorMessage(data, res.status), data);
      }
      return (await res.json()) as BootstrapPlanResult;
    },
  });
}

export function useBootstrapApply(): UseMutationResult<BootstrapApplyResult, Error, BootstrapApplyRequest, unknown> {
  const queryClient = useQueryClient();
  return useMutation<BootstrapApplyResult, Error, BootstrapApplyRequest>({
    mutationFn: async ({ sourceRef, autoApprove, approvedActionKeys }) => {
      const res = await fetch("/api/bootstrap/apply", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sourceRef, autoApprove, approvedActionKeys }),
      });
      const data = (await res.json()) as BootstrapApplyResult & BootstrapErrorPayload;
      if (!res.ok) {
        throw new BootstrapHttpError(getBootstrapErrorMessage(data, res.status), data);
      }
      return data;
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["rigs", "summary"] });
    },
  });
}
