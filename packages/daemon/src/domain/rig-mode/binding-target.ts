// workspaces-43k2.61 F405: which rig-mode binding a write, a read or a delete addresses, and which of a raw and a canonical
// effective binding wins. These rules were held only by routes/rig-mode.ts; they are the rig-mode context's, so every caller gets
// the same precedence between the literal and the canonical scope.
import { SCOPE_SPECIFICITY, type EffectiveOperatorContextMode, type OperatorContextScope } from "./rig-mode-types.js";

/** The canonical-target port: OperatingPostureService.target, which maps an alias qualifier to the canonical one (or throws). */
export interface CanonicalScopeTarget {
  target(scope: OperatorContextScope, qualifier: string | null): string | null;
}

/** Where a binding operation lands, or why it cannot be placed. */
export type BindingTarget =
  | { ok: true; qualifier: string | null }
  /** A canonical-only write needs the canonical-target service, and it is not wired. */
  | { ok: false; code: "operating_posture_unavailable" }
  /** The canonical target refused the qualifier. */
  | { ok: false; code: "scope_unresolved"; hint: string };

/** The deliberate operating-posture modes: a write of one always binds the canonical target. Every other mode keeps its
 *  ergonomic contract and binds the qualifier as given. */
export function bindsCanonicalTarget(mode: unknown): boolean {
  return mode === "human-led" || mode === "delegated";
}

function canonicalOf(scope: OperatorContextScope, qualifier: string | null, canonical: CanonicalScopeTarget): BindingTarget {
  try { return { ok: true, qualifier: canonical.target(scope, qualifier) }; }
  catch (error) { return { ok: false, code: "scope_unresolved", hint: String(error) }; }
}

/** Where a write of `mode` at (scope, qualifier) binds: the canonical target for a deliberate operating-posture mode, which
 *  requires the canonical-target service; the qualifier as given for every other mode. */
export function bindingWriteTarget(mode: unknown, scope: OperatorContextScope, qualifier: string | null, canonical: CanonicalScopeTarget | undefined): BindingTarget {
  if (!bindsCanonicalTarget(mode)) return { ok: true, qualifier };
  if (!canonical) return { ok: false, code: "operating_posture_unavailable" };
  return canonicalOf(scope, qualifier, canonical);
}

/** Where a read or a delete of (scope, qualifier) lands: the literal binding when one exists; else the canonical target's when the
 *  service is wired; else the literal qualifier (which then finds nothing). */
export function bindingLookupTarget(scope: OperatorContextScope, qualifier: string | null, literalExists: boolean, canonical: CanonicalScopeTarget | undefined): BindingTarget {
  if (literalExists || !canonical) return { ok: true, qualifier };
  return canonicalOf(scope, qualifier, canonical);
}

/** The effective binding of a read context: the raw-name resolution (pre-existing ergonomic bindings stay readable) unless the
 *  canonical resolution is strictly more specific, or the raw one found nothing. */
export function effectiveBinding<T extends Pick<EffectiveOperatorContextMode, "resolvedScope">>(raw: T | null, canonical: T | null): T | null {
  return !raw || (canonical && SCOPE_SPECIFICITY[canonical.resolvedScope] > SCOPE_SPECIFICITY[raw.resolvedScope]) ? canonical : raw;
}
