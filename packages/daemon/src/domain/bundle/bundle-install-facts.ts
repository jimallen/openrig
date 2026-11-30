import type { LifecycleHeld } from "../running-name-guard.js";
import type { BundleInstallContext } from "./bundle-install-context.js";

/** The existing installed teams that bear on installing a named bundle. */
export interface BundleInstallFacts {
  contextOf(rigName: string, offered: BundleInstallContext["offered"], lifecycleHeld?: LifecycleHeld): BundleInstallContext;
}
