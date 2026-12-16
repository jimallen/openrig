// Rig Context / Composable Context Injection v0 (PL-014) — UI hooks
// for the context_packs library + review + send.

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { UseQueryResult } from "@tanstack/react-query";
import type { UseMutationResult } from "@tanstack/react-query";

export interface ContextPackEntryFile {
  path: string;
  role: string;
  summary: string | null;
  absolutePath: string | null;
  bytes: number | null;
  estimatedTokens: number | null;
}

export interface ContextPackEntry {
  id: string;
  kind: "context-pack";
  name: string;
  version: string;
  purpose: string | null;
  sourceType: "builtin" | "user_file" | "workspace";
  sourcePath: string;
  relativePath: string;
  updatedAt: string;
  manifestEstimatedTokens: number | null;
  derivedEstimatedTokens: number;
  files: ContextPackEntryFile[];
}

export interface ContextPackPreview {
  id: string;
  name: string;
  version: string;
  bundleText: string;
  bundleBytes: number;
  estimatedTokens: number;
  files: { path: string; role: string; bytes: number; estimatedTokens: number }[];
  missingFiles: { path: string; role: string }[];
}

async function fetchContextPacks(): Promise<ContextPackEntry[]> {
  const res = await fetch("/api/context-packs/library");
  if (!res.ok) {
    if (res.status === 503) return []; // honest fallback when library not configured
    throw new Error(`HTTP ${String(res.status)}`);
  }
  const body: unknown = await res.json().catch(() => null);
  // Cross-CLI-version drift guard: an older daemon that doesn't ship
  // the route may surface 200 with a non-array placeholder. Fall back
  // to an empty list rather than letting consumers .map() into an
  // exception.
  return Array.isArray(body) ? (body as ContextPackEntry[]) : [];
}

export function useContextPackLibrary(): UseQueryResult<ContextPackEntry[], Error> {
  return useQuery({
    queryKey: ["context-packs", "library"],
    queryFn: fetchContextPacks,
    staleTime: 30_000,
  });
}

// Slice-03 Atom 5: preview addresses by the pack's path-like ref.
async function fetchContextPackPreview(ref: string): Promise<ContextPackPreview> {
  const res = await fetch(`/api/context-packs/library/by-ref/preview?ref=${encodeURIComponent(ref)}`);
  if (!res.ok) throw new Error(`HTTP ${String(res.status)}`);
  return (await res.json()) as ContextPackPreview;
}

export function useContextPackPreview(ref: string | null): UseQueryResult<ContextPackPreview, Error> {
  return useQuery({
    queryKey: ["context-packs", "preview", ref],
    queryFn: () => {
      if (!ref) throw new Error("Missing context pack ref");
      return fetchContextPackPreview(ref);
    },
    enabled: !!ref,
    staleTime: 30_000,
  });
}

/** The context-pack library after a sync. */
export interface ContextPackSyncResult {
  count: number;
  entries: ContextPackEntry[];
}

export function useContextPackSync(): UseMutationResult<ContextPackSyncResult, Error, void, unknown> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async () => {
      const res = await fetch("/api/context-packs/library/sync", { method: "POST" });
      if (!res.ok) throw new Error(`HTTP ${String(res.status)}`);
      return res.json() as Promise<ContextPackSyncResult>;
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["context-packs"] });
    },
  });
}
