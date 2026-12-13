import { OPERATOR_CONTEXT_SCOPES, type OperatorContextScope } from "./rig-mode-types.js";

export type ScopeQualifierDecision =
  | { ok: true; scope: OperatorContextScope; qualifier: string | null }
  | { ok: false; code: "scope_invalid" | "qualifier_forbidden" }
  | { ok: false; code: "qualifier_required"; scope: OperatorContextScope };

/** A global-host binding has no qualifier; every other scope requires one. */
export function decideScopeQualifier(scopeRaw: string, qualifier: string | undefined): ScopeQualifierDecision {
  const scope = OPERATOR_CONTEXT_SCOPES.find((candidate) => candidate === scopeRaw);
  if (!scope) return { ok: false, code: "scope_invalid" };
  if (scope === "global_host") {
    if (qualifier !== undefined && qualifier.length > 0) return { ok: false, code: "qualifier_forbidden" };
    return { ok: true, scope, qualifier: null };
  }
  if (qualifier === undefined || qualifier.length === 0) return { ok: false, code: "qualifier_required", scope };
  return { ok: true, scope, qualifier };
}
