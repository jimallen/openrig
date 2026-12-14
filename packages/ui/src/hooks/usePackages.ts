import { useQuery } from "@tanstack/react-query";
import type { UseQueryResult } from "@tanstack/react-query";

export interface PackageSummary {
  id: string;
  name: string;
  version: string;
  sourceKind: string;
  sourceRef: string;
  manifestHash: string;
  summary: string | null;
  createdAt: string;
  installCount: number;
  latestInstallStatus: string | null;
}

async function fetchPackageSummaries(): Promise<PackageSummary[]> {
  const res = await fetch("/api/packages/summary");
  if (!res.ok) throw new Error(`HTTP ${String(res.status)}`);
  return (await res.json()) as PackageSummary[];
}

export function usePackages(): UseQueryResult<PackageSummary[], Error> {
  return useQuery({
    queryKey: ["packages"],
    queryFn: fetchPackageSummaries,
  });
}
