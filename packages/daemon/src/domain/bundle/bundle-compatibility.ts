// The bundle compatibility verdict (workspaces-egy6.10, F012): a bundle that declares a minimum daemon or CLI version is refused when the
// running version is older. Pure: it takes the declared block and the two running versions and decides; it reads nothing and imports no
// I/O. The bootstrap operation calls it on the rig_bundle branch, so every path that applies a bundle (rig up, /api/up, /api/bootstrap/*,
// /bundles/install) is refused alike; a route keeps only the operator override (skipVersionCheck) and the status mapping.
import type { BundleCompatibility } from "./bundle-types.js";

/** One compatibility failure; the 3-part refusal body carries the list. */
export interface CompatibilityFailure {
  reason: "daemon_version_mismatch" | "cli_version_mismatch";
  required: string;
  actual: string;
  description: string;
}

/**
 * Compare two dotted numeric version strings (semver-ish). Returns -1 if a < b, 0 if equal, 1 if a > b. Non-numeric segments coerce to 0;
 * pre-release and build metadata are not interpreted.
 */
export function compareVersions(a: string, b: string): number {
  const partsA = a.split(".").map((p) => parseInt(p, 10) || 0);
  const partsB = b.split(".").map((p) => parseInt(p, 10) || 0);
  const maxLen = Math.max(partsA.length, partsB.length);
  for (let i = 0; i < maxLen; i++) {
    const va = partsA[i] ?? 0;
    const vb = partsB[i] ?? 0;
    if (va !== vb) return va < vb ? -1 : 1;
  }
  return 0;
}

/**
 * The verdict. Returns one failure per kind, or null when every declared minimum is met. A missing block or missing field is no
 * requirement. An undefined `cliVersion` skips the CLI check (a client that does not send its version cannot be judged; honest backward
 * compatibility with CLIs that predate the field).
 */
export function checkBundleCompatibility(
  compat: BundleCompatibility | undefined,
  daemonVersion: string,
  cliVersion: string | undefined,
): CompatibilityFailure[] | null {
  if (!compat) return null;
  const failures: CompatibilityFailure[] = [];
  if (compat.minDaemonVersion && compareVersions(daemonVersion, compat.minDaemonVersion) < 0) {
    failures.push({
      reason: "daemon_version_mismatch",
      required: compat.minDaemonVersion,
      actual: daemonVersion,
      description: `bundle requires daemon >= ${compat.minDaemonVersion}, current daemon is ${daemonVersion}`,
    });
  }
  if (compat.minCliVersion && cliVersion && compareVersions(cliVersion, compat.minCliVersion) < 0) {
    failures.push({
      reason: "cli_version_mismatch",
      required: compat.minCliVersion,
      actual: cliVersion,
      description: `bundle requires CLI >= ${compat.minCliVersion}, current CLI is ${cliVersion}`,
    });
  }
  return failures.length > 0 ? failures : null;
}
