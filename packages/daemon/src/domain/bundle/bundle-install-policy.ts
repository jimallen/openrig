import { setOff } from "../running-name-guard.js";
import { shellWord } from "../active-occupant.js";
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

/** Truthful resolutions for a legacy (schema 1) bundle refusal: legacy bundles cannot replace a stopped team,
 *  so stopping and retrying still fails preflight until the existing team is archived (or a pod-aware bundle is used). */
export function legacyBundleInstallContext(rigName: string, context: BundleInstallContext): BundleInstallContext {
  if (context.existing.length === 0) return context;
  const psName = shellWord(rigName);
  const sole = context.existing.length === 1 ? context.existing[0] : undefined;
  const handle = shellWord(sole ? sole.rigId : rigName);
  const anyRunning = context.existing.some(rig => rig.state === "running");
  return {
    ...context,
    resolutions: [
      `Use the existing team: look at it with ${setOff(`rig ps --rig ${psName} --nodes`)}, then ${anyRunning ? "send work to its existing seats" : `resume it with ${setOff(`rig up --existing ${handle}`)}`}.`,
      anyRunning
        ? `A legacy (schema 1) bundle cannot replace a stopped team: stop it with ${setOff(`rig down ${handle}`)}, then archive it with ${setOff(`rig archive ${handle}`)}, and retry; or install a pod-aware (schema 2) bundle instead.`
        : `A legacy (schema 1) bundle cannot replace a stopped team: archive the stopped team with ${setOff(`rig archive ${handle}`)}, then retry; or install a pod-aware (schema 2) bundle instead.`,
      "Cancel this install and keep the existing team. --target selects a directory; it does not rename a team.",
    ],
  };
}
