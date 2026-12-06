import { dirname } from "node:path";
import type { DaemonClient } from "../client.js";
import { formatHumanRefusal, isGuidedRedirect, refusalHintLine } from "../daemon-refusal.js";

interface AgentLibraryEntry {
  kind: "agent";
  name: string;
  sourceType: string;
  sourcePath: string;
}

/** Resolve the shipped general-purpose agent already installed with the daemon. */
export async function resolveDefaultAgentRef(client: DaemonClient): Promise<string> {
  const res = await client.get<AgentLibraryEntry[]>("/api/specs/library?kind=agent");
  if (isGuidedRedirect(res)) {
    const hint = refusalHintLine(res.data);
    throw new Error(hint ? `${formatHumanRefusal(res.data, res.status)}\n${hint}` : formatHumanRefusal(res.data, res.status));
  }
  const entry = Array.isArray(res.data) ? res.data.find(
    (candidate) =>
      candidate.kind === "agent"
      && candidate.name === "orchestrator"
      && candidate.sourceType === "builtin",
  ) : undefined;
  if (!entry) {
    throw new Error("The shipped default agent is unavailable. Reinstall OpenRig and retry.");
  }
  return `path:${dirname(entry.sourcePath)}`;
}
