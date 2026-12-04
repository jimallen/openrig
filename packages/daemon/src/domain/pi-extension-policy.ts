// Pure domain policy for resolving managed Pi extensions independently.
// Security guards (required: true) fail closed: if any required extension is
// absent, Pi must not start. Convenience extensions (required: false) resolve
// independently: a missing optional extension produces a warning and is omitted
// without ever dropping a required security guard.
//
// Domain core: pure functions + node:path only, no filesystem/adapter imports.
import path from "node:path";

export interface PiExtensionSpec {
  readonly id: string;
  readonly path: string;
  readonly required: boolean;
  readonly missingReason: string;
}

export type PiExtensionResolution =
  | { readonly ok: true; readonly paths: readonly string[]; readonly warnings: readonly string[] }
  | { readonly ok: false; readonly missingId: string; readonly error: string };

/**
 * Evaluate each managed Pi extension spec independently.
 * Every required extension must exist; optional extensions degrade with a warning
 * and never suppress or drop required security extensions.
 */
export function resolvePiExtensions(
  specs: readonly PiExtensionSpec[],
  exists: (file: string) => boolean,
): PiExtensionResolution {
  const paths: string[] = [];
  const warnings: string[] = [];

  for (const spec of specs) {
    if (exists(spec.path)) {
      paths.push(spec.path);
      continue;
    }
    if (spec.required) {
      return {
        ok: false,
        missingId: spec.id,
        error: `${spec.missingReason} (${spec.path}); not starting Pi without it`,
      };
    }
    warnings.push(`${spec.missingReason} (${spec.path}); skipping optional extension ${spec.id}`);
  }

  return { ok: true, paths, warnings };
}

/** Policy file written by the runner inside the seat's isolated PI_CODING_AGENT_DIR so
 *  managed Pi extensions read seat policy without widening buildPiChildEnv(). */
export const PI_HARNESS_GUARD_POLICY_FILENAME = "openrig-harness-guard.json";

export function piHarnessGuardPolicyPath(agentDir: string): string {
  return path.join(agentDir, PI_HARNESS_GUARD_POLICY_FILENAME);
}
