import type { DeclaredConfigurationChoice } from "./declared-configuration.js";

/** An empty choice carries no override, regardless of the entry point. */
export function hasDeclaredConfiguration(choice: DeclaredConfigurationChoice | undefined): boolean {
  return choice !== undefined && (choice.preset !== undefined || choice.runtime !== undefined || (choice.seats?.length ?? 0) > 0);
}

/** Applicability of launch options to the selected source. Order preserves the public refusal precedence. */
export type UpApplicabilityRefusal =
  | "configuration_existing"
  | "startup_from_new"
  | "host_topology"
  | "plan_topology"
  | "configuration_bundle";

export function upApplicability(input: {
  sourceKind: string;
  hasConfiguration: boolean;
  hasStartupFrom: boolean;
  hasHost: boolean;
  plan: boolean;
}): UpApplicabilityRefusal | null {
  if (input.sourceKind === "rig_name" && input.hasConfiguration) return "configuration_existing";
  if (input.sourceKind !== "rig_name" && input.hasStartupFrom) return "startup_from_new";
  if (input.sourceKind === "topology" && input.hasHost) return "host_topology";
  if (input.sourceKind === "topology" && input.plan) return "plan_topology";
  if (input.sourceKind === "rig_bundle" && input.hasConfiguration) return "configuration_bundle";
  return null;
}
