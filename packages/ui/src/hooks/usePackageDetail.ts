import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import type { UseMutationResult, UseQueryResult } from "@tanstack/react-query";

export interface PackageInfo {
  id: string;
  name: string;
  version: string;
  sourceKind: string;
  sourceRef: string;
  manifestHash: string;
  summary: string | null;
  createdAt: string;
}

export interface InstallSummary {
  id: string;
  packageId: string;
  targetRoot: string;
  scope: string;
  status: string;
  riskTier: string | null;
  createdAt: string;
  appliedAt: string | null;
  rolledBackAt: string | null;
  appliedCount: number;
  deferredCount: null;
}

export interface JournalEntry {
  id: string;
  installId: string;
  seq: number;
  action: string;
  exportType: string;
  classification: string;
  targetPath: string;
  status: string;
  createdAt: string;
}

export function usePackageInfo(packageId: string): UseQueryResult<PackageInfo, Error> {
  return useQuery<PackageInfo>({
    queryKey: ["packages", packageId],
    queryFn: async () => {
      const res = await fetch(`/api/packages/${packageId}`);
      if (!res.ok) throw new Error(`HTTP ${String(res.status)}`);
      return (await res.json()) as PackageInfo;
    },
    enabled: !!packageId,
  });
}

export function useInstallHistory(packageId: string): UseQueryResult<InstallSummary[], Error> {
  return useQuery<InstallSummary[]>({
    queryKey: ["packages", packageId, "installs"],
    queryFn: async () => {
      const res = await fetch(`/api/packages/${packageId}/installs`);
      if (!res.ok) throw new Error(`HTTP ${String(res.status)}`);
      return (await res.json()) as InstallSummary[];
    },
    enabled: !!packageId,
  });
}

export function useJournalEntries(installId: string | null): UseQueryResult<JournalEntry[], Error> {
  return useQuery<JournalEntry[]>({
    queryKey: ["installs", installId, "journal"],
    queryFn: async () => {
      if (installId === null) throw new Error("no install to read a journal for");
      const res = await fetch(`/api/packages/installs/${installId}/journal`);
      if (!res.ok) throw new Error(`HTTP ${String(res.status)}`);
      return (await res.json()) as JournalEntry[];
    },
    enabled: !!installId,
  });
}

export function useRollbackInstall(packageId: string): UseMutationResult<unknown, Error, string, unknown> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (installId: string) => {
      const res = await fetch(`/api/packages/${installId}/rollback`, {
        method: "POST",
      });
      if (!res.ok) throw new Error(`HTTP ${String(res.status)}`);
      return (await res.json()) as unknown;
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["packages", packageId, "installs"] });
      void queryClient.invalidateQueries({ queryKey: ["installs"] });
    },
  });
}
