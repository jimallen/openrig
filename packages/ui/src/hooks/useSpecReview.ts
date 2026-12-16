import { useQuery } from "@tanstack/react-query";
import type { UseQueryResult } from "@tanstack/react-query";

export interface SpecGraphData {
  nodes: { id: string; label: string; pod?: string; runtime: string; kind: "agent" | "infrastructure" }[];
  edges: { source: string; target: string; kind: string }[];
}

interface PodReview {
  id: string;
  namespace?: string;
  label?: string;
  members: { id: string; agentRef: string; runtime: string; profile?: string }[];
  edges: { from: string; to: string; kind: string }[];
}

interface NodeReview {
  id: string;
  runtime: string;
  role?: string;
  model?: string;
}

export interface RigSpecServicesReview {
  kind: "compose";
  composeFile: string;
  projectName?: string;
  downPolicy?: string;
  waitFor: {
    service?: string;
    url?: string;
    tcp?: string;
    condition?: "healthy";
  }[];
  surfaces?: {
    urls?: { name: string; url: string }[];
    commands?: { name: string; command: string }[];
  };
  composePreview?: {
    services: { name: string; image?: string }[];
  };
}

export interface RigSpecReview {
  sourceState: string;
  kind: "rig";
  name: string;
  version: string;
  summary?: string;
  cultureFile?: string;
  services?: RigSpecServicesReview;
  format: "pod_aware" | "legacy";
  pods?: PodReview[];
  nodes?: NodeReview[];
  edges: { from: string; to: string; kind: string }[];
  graph: SpecGraphData;
  raw: string;
}

export interface AgentSpecReview {
  sourceState: string;
  kind: "agent";
  name: string;
  version: string;
  description?: string;
  profiles: { name: string; description?: string }[];
  resources: {
    skills: string[];
    guidance: string[];
    plugins: string[];
    subagents: string[];
  };
  startup: {
    files: { path: string; required: boolean }[];
    actions: { type: string; value: string }[];
  };
  raw: string;
}

async function fetchRigReview(yaml: string, sourceState = "draft"): Promise<RigSpecReview> {
  const res = await fetch("/api/specs/review/rig", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ yaml, sourceState }),
  });
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { errors?: string[] };
    throw new Error(data.errors?.join("; ") ?? `HTTP ${String(res.status)}`);
  }
  return (await res.json()) as RigSpecReview;
}

async function fetchAgentReview(yaml: string, sourceState = "draft"): Promise<AgentSpecReview> {
  const res = await fetch("/api/specs/review/agent", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ yaml, sourceState }),
  });
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { errors?: string[] };
    throw new Error(data.errors?.join("; ") ?? `HTTP ${String(res.status)}`);
  }
  return (await res.json()) as AgentSpecReview;
}

/** Simple string hash for cache keys — avoids truncation collisions. */
function hashYaml(yaml: string): number {
  let hash = 0;
  for (let i = 0; i < yaml.length; i++) {
    hash = ((hash << 5) - hash + yaml.charCodeAt(i)) | 0;
  }
  return hash;
}

export function useRigSpecReview(yaml: string | null, sourceState = "draft"): UseQueryResult<RigSpecReview, Error> {
  return useQuery({
    queryKey: ["spec-review", "rig", yaml ? hashYaml(yaml) : null, sourceState],
    queryFn: () => {
      if (!yaml) throw new Error("useRigSpecReview requires yaml");
      return fetchRigReview(yaml, sourceState);
    },
    enabled: !!yaml,
  });
}

export function useAgentSpecReview(yaml: string | null, sourceState = "draft"): UseQueryResult<AgentSpecReview, Error> {
  return useQuery({
    queryKey: ["spec-review", "agent", yaml ? hashYaml(yaml) : null, sourceState],
    queryFn: () => {
      if (!yaml) throw new Error("useAgentSpecReview requires yaml");
      return fetchAgentReview(yaml, sourceState);
    },
    enabled: !!yaml,
  });
}
