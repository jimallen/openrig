import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { UseMutationResult } from "@tanstack/react-query";

export class ImportError extends Error {
  errors: string[];
  warnings: string[];
  code: string;

  constructor(data: { code?: string; errors?: string[]; warnings?: string[]; message?: string }) {
    const msg = data.errors?.join(", ") ?? data.message ?? "Import failed";
    super(msg);
    this.name = "ImportError";
    this.code = data.code ?? "unknown";
    this.errors = data.errors ?? (data.message ? [data.message] : ["Import failed"]);
    this.warnings = data.warnings ?? [];
  }
}

export class RestoreError extends Error {
  code: string;

  constructor(data: { code?: string; error?: string }, status: number) {
    super(data.error ?? `HTTP ${String(status)}`);
    this.name = "RestoreError";
    this.code = data.code ?? "unknown";
  }
}

export function useCreateSnapshot(rigId: string): UseMutationResult<unknown, Error, void, unknown> {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async () => {
      const res = await fetch(`/api/rigs/${encodeURIComponent(rigId)}/snapshots`, { method: "POST" });
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(data.error ?? `Snapshot failed (HTTP ${String(res.status)})`);
      }
      return (await res.json()) as unknown;
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["rig", rigId, "snapshots"] });
      void queryClient.invalidateQueries({ queryKey: ["rigs", "summary"] });
    },
  });
}

export function useRestoreSnapshot(rigId: string): UseMutationResult<unknown, Error, string, unknown> {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (snapshotId: string) => {
      const res = await fetch(`/api/rigs/${encodeURIComponent(rigId)}/restore/${encodeURIComponent(snapshotId)}`, { method: "POST" });
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { code?: string; error?: string };
        throw new RestoreError(data, res.status);
      }
      return (await res.json()) as unknown;
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["rig", rigId] });
    },
  });
}

/** The daemon's reply to `POST /api/down`; `errors` on a 200 still means the teardown failed. */
export interface TeardownRigResult {
  errors?: string[];
  error?: string;
  sessionsKilled?: number;
}

export function useTeardownRig(rigId: string): UseMutationResult<TeardownRigResult, Error, void, unknown> {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async () => {
      const res = await fetch("/api/down", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ rigId }),
      });
      const data = await res.json().catch(() => ({})) as TeardownRigResult;
      if (!res.ok) {
        throw new Error(data.error ?? `Teardown failed (HTTP ${String(res.status)})`);
      }
      // Body-driven: errors[] on 200 is a failure
      if (Array.isArray(data.errors) && data.errors.length > 0) {
        throw new Error(data.errors.join("; "));
      }
      return data;
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["rigs", "summary"] });
      void queryClient.invalidateQueries({ queryKey: ["ps"] });
    },
  });
}

/** The daemon's reply to a bodyless `POST /api/rigs/:id/up`. */
export interface StartRigResult {
  error?: string;
}

export function useStartRig(rigId: string): UseMutationResult<StartRigResult, Error, void, unknown> {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async () => {
      const res = await fetch(`/api/rigs/${encodeURIComponent(rigId)}/up`, { method: "POST" });
      const data = await res.json().catch(() => ({})) as StartRigResult;
      if (!res.ok) {
        throw new Error(data.error ?? `Start failed (HTTP ${String(res.status)})`);
      }
      return data;
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["rigs", "summary"] });
      void queryClient.invalidateQueries({ queryKey: ["ps"] });
      void queryClient.invalidateQueries({ queryKey: ["rig", rigId] });
    },
  });
}

/**
 * OPR.0.4.3.22 — the policy-carrying launch/restore mutation the launch/recovery
 * modal executes AFTER the operator has seen the read-only plan. POSTs
 * /api/rigs/:id/up with an explicit body carrying `freshLogicalIds` (the per-seat
 * fresh list — the LOCK: fresh is only ever a per-seat list, never a global flip).
 *
 * This is DISTINCT from `useStartRig`, which stays a bodyless default `/up` POST.
 * The modal never routes through `useStartRig`, so the default restore behavior
 * is not silently changed (guard 3).
 */
/** The daemon's reply to `POST /api/rigs/:id/up` with a launch policy body. */
export interface LaunchRigResult {
  error?: string;
  code?: string;
}

export function useLaunchRig(rigId: string): UseMutationResult<LaunchRigResult, Error, string[] | undefined, unknown> {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (freshLogicalIds?: string[]) => {
      const res = await fetch(`/api/rigs/${encodeURIComponent(rigId)}/up`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(freshLogicalIds && freshLogicalIds.length > 0 ? { freshLogicalIds } : {}),
      });
      const data = (await res.json().catch(() => ({}))) as LaunchRigResult;
      if (!res.ok) {
        throw new RestoreError(data, res.status);
      }
      return data;
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["rigs", "summary"] });
      void queryClient.invalidateQueries({ queryKey: ["ps"] });
      void queryClient.invalidateQueries({ queryKey: ["rig", rigId] });
      void queryClient.invalidateQueries({ queryKey: ["kernel", "status"] });
    },
  });
}

/** A rig spec to import, with the root its relative paths resolve against. */
export interface ImportRigRequest {
  yaml: string;
  rigRoot?: string | undefined;
}

export function useImportRig(): UseMutationResult<unknown, Error, ImportRigRequest, unknown> {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async ({ yaml, rigRoot }: ImportRigRequest) => {
      const headers: Record<string, string> = { "Content-Type": "text/yaml" };
      if (rigRoot) headers["X-Rig-Root"] = rigRoot;
      const res = await fetch("/api/rigs/import", {
        method: "POST",
        headers,
        body: yaml,
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({})) as { code?: string; errors?: string[]; warnings?: string[]; message?: string };
        if (data.code === "cycle_error") {
          throw new ImportError({ ...data, errors: data.errors ?? ["Cycle detected in rig topology"] });
        }
        throw new ImportError(data);
      }
      return (await res.json()) as unknown;
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["rigs", "summary"] });
    },
  });
}

export interface ExpandRigResult {
  ok: boolean;
  status?: "ok" | "partial" | "failed";
  podId?: string;
  podNamespace?: string;
  nodes?: { logicalId: string; nodeId: string; status: string; error?: string; sessionName?: string }[];
  warnings?: string[];
  retryTargets?: string[];
  code?: string;
  error?: string;
}

/** A pod to add to a running rig, with the edges that join it to existing pods. */
export interface ExpandRigRequest {
  rigId: string;
  pod: Record<string, unknown>;
  crossPodEdges?: unknown[];
}

export function useExpandRig(): UseMutationResult<ExpandRigResult, Error, ExpandRigRequest, unknown> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ rigId, pod, crossPodEdges }: ExpandRigRequest) => {
      const res = await fetch(`/api/rigs/${encodeURIComponent(rigId)}/expand`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pod, crossPodEdges }),
      });
      const data = await res.json() as ExpandRigResult;
      if (res.status >= 400 || !data.ok) {
        throw new Error(data.error ?? `Expansion failed (HTTP ${String(res.status)})`);
      }
      return data;
    },
    onSuccess: (_data, variables) => {
      void queryClient.invalidateQueries({ queryKey: ["rigs", "summary"] });
      void queryClient.invalidateQueries({ queryKey: ["ps"] });
      void queryClient.invalidateQueries({ queryKey: ["rig", variables.rigId, "nodes"] });
      void queryClient.invalidateQueries({ queryKey: ["rig", variables.rigId, "graph"] });
    },
  });
}

/** The daemon's reply to a spec-library change (remove, rename). */
export interface LibrarySpecChangeResult {
  error?: string;
}

export function useRemoveLibrarySpec(): UseMutationResult<LibrarySpecChangeResult, Error, string, unknown> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (entryId: string) => {
      const res = await fetch(`/api/specs/library/${encodeURIComponent(entryId)}`, { method: "DELETE" });
      const data = await res.json().catch(() => ({})) as LibrarySpecChangeResult;
      if (!res.ok) {
        throw new Error(data.error ?? `Remove failed (HTTP ${String(res.status)})`);
      }
      return data;
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["spec-library"] });
    },
  });
}

/** A new display name for one spec-library entry. */
export interface RenameLibrarySpecRequest {
  entryId: string;
  name: string;
}

export function useRenameLibrarySpec(): UseMutationResult<LibrarySpecChangeResult, Error, RenameLibrarySpecRequest, unknown> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ entryId, name }: RenameLibrarySpecRequest) => {
      const res = await fetch(`/api/specs/library/${encodeURIComponent(entryId)}/rename`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name }),
      });
      const data = await res.json().catch(() => ({})) as LibrarySpecChangeResult;
      if (!res.ok) {
        throw new Error(data.error ?? `Rename failed (HTTP ${String(res.status)})`);
      }
      return data;
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["spec-library"] });
    },
  });
}
