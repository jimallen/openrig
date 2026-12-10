import { parse } from "yaml";
import type { WorkflowGuidanceFiles } from "./workflow-guidance.js";

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Agent planning is current guidance, not a second executable graph or status store. */
export function workflowPlanningContext(
  contextRefs: string[] | undefined,
  instanceId: string,
  files: Pick<WorkflowGuidanceFiles, "readText">,
): string[] {
  const mission = contextRefs?.find(ref => ref.endsWith("/mission.yaml"));
  if (!mission) return [];
  const lines = [
    "Workflow plan: The plan can change. Inspect authored versus running steps with rig workflow revise " + instanceId + "; file edits alone do not adopt a revision.",
    "Workflow plan: Waves guide agent admission/review; only authored executable dependencies schedule steps. Preserve completed judgments and outstanding child custody.",
  ];
  try {
    const document = asRecord(parse(files.readText(mission)));
    const arrangement = asRecord(document?.["arrangement"]);
    const planningPosture = asRecord(arrangement?.["planning_posture"]);
    const source = asRecord(arrangement?.["source"]);
    const integrationExit = asRecord(arrangement?.["integration_exit"]);
    const line = (label: string, value: unknown) => {
      if (typeof value === "string" && value.trim()) lines.push("Workflow plan: " + label + ": " + value.trim().replace(/\s+/g, " "));
    };
    line("Snapshot guidance from (inspect current source before deciding)", mission);
    line("Planning posture", planningPosture?.["rule"]);
    line("Integration ref", source?.["integration_ref"]);
    line("Integration/merge decision", source?.["rule"]);
    for (const rawWave of Array.isArray(arrangement?.["waves"]) ? arrangement["waves"] : []) {
      const wave = asRecord(rawWave);
      const id = typeof wave?.["id"] === "string" ? wave["id"] : "unnamed wave";
      line(id + " admission", wave?.["admission"]);
      line(id + " review", wave?.["review"]);
      line(id + " exit", wave?.["exit"]);
    }
    line("Shared integration exit", integrationExit?.["rule"]);
  } catch (error) {
    lines.push("Workflow plan: Current authored guidance unavailable: " + (error instanceof Error ? error.message : String(error)));
  }
  return lines;
}
