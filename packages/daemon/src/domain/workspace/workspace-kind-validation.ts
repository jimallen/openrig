import { WORKSPACE_KINDS } from "./workspace-spec-types.js";

/** Validate an authored workspace kind and provide the supported values for a refusal. */
export function workspaceKindValidation(value: unknown): { valid: boolean; supportedKinds: string } {
  return { valid: typeof value === "string" && (WORKSPACE_KINDS as readonly string[]).includes(value), supportedKinds: WORKSPACE_KINDS.join(", ") };
}
