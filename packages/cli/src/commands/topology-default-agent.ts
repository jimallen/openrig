import { dirname } from "node:path";
import type { DaemonClient } from "../client.js";
import { formatHumanRefusal, isGuidedRedirect, printJsonRefusal, refusalHintLine } from "../daemon-refusal.js";

interface AgentLibraryEntry {
  kind: "agent";
  name: string;
  sourceType: string;
  sourcePath: string;
}

const DEFAULT_AGENT_UNAVAILABLE = "The shipped default agent is unavailable. Reinstall OpenRig and retry.";

/** A guided daemon refusal returned while resolving the default agent ref. */
export class DefaultAgentRefusal extends Error {
  constructor(message: string, readonly body: unknown, readonly status: number) {
    super(message);
  }
}

/** Report a default-agent lookup failure, preserving the shared JSON refusal document when --json is set. */
export function reportDefaultAgentResolutionError(error: unknown, json: boolean): void {
  if (error instanceof DefaultAgentRefusal && json && printJsonRefusal(error.body)) return;
  console.error(error instanceof Error ? error.message : String(error));
}

/** Resolve the shipped general-purpose agent already installed with the daemon. */
export async function resolveDefaultAgentRef(client: DaemonClient): Promise<string> {
  const res = await client.get<AgentLibraryEntry[]>("/api/specs/library?kind=agent");
  if (isGuidedRedirect(res)) {
    const hint = refusalHintLine(res.data);
    const msg = hint ? `${formatHumanRefusal(res.data, res.status)}\n${hint}` : formatHumanRefusal(res.data, res.status);
    throw new DefaultAgentRefusal(msg, res.data, res.status);
  }
  if (refusalHintLine(res.data) !== null) {
    throw new DefaultAgentRefusal(DEFAULT_AGENT_UNAVAILABLE, res.data, res.status);
  }
  const entry = Array.isArray(res.data) ? res.data.find(
    (candidate) =>
      candidate.kind === "agent"
      && candidate.name === "orchestrator"
      && candidate.sourceType === "builtin",
  ) : undefined;
  if (!entry) {
    throw new Error(DEFAULT_AGENT_UNAVAILABLE);
  }
  return `path:${dirname(entry.sourcePath)}`;
}
