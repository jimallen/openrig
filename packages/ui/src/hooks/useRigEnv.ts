import { useQuery } from "@tanstack/react-query";
import type { UseQueryResult } from "@tanstack/react-query";

export interface RigEnvData {
  ok: boolean;
  hasServices: boolean;
  kind?: "compose";
  composeFile?: string;
  projectName?: string;
  receipt?: {
    kind: "compose";
    composeFile: string;
    projectName: string;
    services: { name: string; status: string; health?: string | null }[];
    waitFor: { target: Record<string, unknown>; status: string; detail?: string | null }[];
    capturedAt: string;
  };
  surfaces?: {
    urls?: { name: string; url: string }[];
    commands?: { name: string; command: string }[];
  };
}

async function fetchRigEnv(rigId: string): Promise<RigEnvData> {
  const res = await fetch(`/api/rigs/${encodeURIComponent(rigId)}/env`);
  if (!res.ok) throw new Error(`HTTP ${String(res.status)}`);
  return (await res.json()) as RigEnvData;
}

export function useRigEnv(rigId: string): UseQueryResult<RigEnvData, Error> {
  return useQuery({
    queryKey: ["rig-env", rigId],
    queryFn: () => fetchRigEnv(rigId),
    refetchInterval: 10_000,
  });
}
