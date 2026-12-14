import { detectBundleConflicts, type ConflictReport } from "./bundle-conflict-detector.js";
import type { BundleInstallContext } from "./bundle-install-context.js";

/** The install entry path selects which precheck it promises before bootstrap. */
export type BundleInstallPolicy = "bundle_install" | "local_bootstrap";

/** Bundle install checks both plan and apply early; the local bootstrap path keeps its later guard. */
export function needsEarlyBundleConflictCheck(policy: BundleInstallPolicy, force: boolean, factsAvailable: boolean): boolean {
  return policy === "bundle_install" && !force && factsAvailable;
}

export function earlyBundleConflict(rigName: string, context: BundleInstallContext): ConflictReport | null {
  const report = detectBundleConflicts({ bundleRigName: rigName, runningRigs: context.existing.filter(rig => rig.state === "running") });
  return report.hasConflicts ? report : null;
}

/** Both paths protect a pod-aware bundle's target from a running namesake before writing. */
export function refuseRunningPodBundleBeforeWrite(
  policy: BundleInstallPolicy, mode: "plan" | "apply", context: BundleInstallContext,
): boolean {
  switch (policy) {
    case "bundle_install":
    case "local_bootstrap":
      return mode === "apply" && context.existing.some(rig => rig.state === "running");
  }
}

export type LegacyBundleNameRefusal = "rig_name_running" | "rig_name_exists";

/** Both entry paths check a legacy (schema 1) bundle's rig name before any install step runs (workspaces-jo8mm).
 *  Unlike pod-aware (schema 2) bundles, a legacy bundle cannot replace a stopped team, so any running or unarchived
 *  namesake refuses apply before external installs or package writes occur. */
export function refuseLegacyBundleBeforeInstall(
  policy: BundleInstallPolicy, mode: "plan" | "apply", context: BundleInstallContext,
): LegacyBundleNameRefusal | null {
  switch (policy) {
    case "bundle_install":
    case "local_bootstrap":
      if (mode !== "apply" || context.existing.length === 0) return null;
      return context.existing.some(rig => rig.state === "running") ? "rig_name_running" : "rig_name_exists";
  }
}
