import { useQuery } from "@tanstack/react-query";
import type { UseQueryResult } from "@tanstack/react-query";

export interface Snapshot {
  id: string;
  kind: string;
  status: string;
  createdAt: string;
  /** OF-117: set (with the reason) when the saved snapshot's data is damaged; it is listed but cannot be restored. */
  unreadable?: string;
}

async function fetchSnapshots(rigId: string): Promise<Snapshot[]> {
  const res = await fetch(`/api/rigs/${encodeURIComponent(rigId)}/snapshots`);
  if (!res.ok) throw new Error(`HTTP ${String(res.status)}`);
  return (await res.json()) as Snapshot[];
}

export function useSnapshots(rigId: string): UseQueryResult<Snapshot[], Error> {
  return useQuery({
    queryKey: ["rig", rigId, "snapshots"],
    queryFn: () => fetchSnapshots(rigId),
    enabled: !!rigId,
  });
}
