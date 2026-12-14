// The bundle context's published offering to the other domain contexts: every name another domain folder imports from
// it (workspaces-43k2.18, under Jim's Q001 rule that ports.ts is a context's contract). Re-exports only; the code lives where it
// did. A new cross-context import of bundle goes through this file.
export { projectManifestId } from "./bundle-carried-project.js";

// The domain root's (core's) imports of bundle come through here too (workspaces-43k2.38; the kernel-core-boundary census enforces it):
// the install path (bootstrap-orchestrator.ts and its planners) and pod bundle assembly. A type is here when it is in the signature of a
// name published here. A runtime name is re-exported only from a module that does not reach this file at runtime, so publishing opens no
// load cycle; bundle-routing-failures.ts exists for that (bundle-content-routing.ts loads workspace's ports, which load these).
export { checkBundleCompatibility } from "./bundle-compatibility.js";
export type { CompatibilityFailure } from "./bundle-compatibility.js";
export type { BundleContentRouting } from "./bundle-content-routing.js";
// 43k2.50.9: the create decision's vocabulary. Types only: bundle-create-decision.ts reaches this file at runtime (through
// rigspec-schema, workspace/ports and project-registration), so its runtime names are imported from it directly, like decideBundleExport.
export type {
  BundleCreateRefusal, BundleCreateRequestDecision, BundleCreateRequestFacts, BundleCreateSpecDecision, BundleManifestValidation,
  LegacyBundleContentsDecision, LegacyBundleContentsRequest, PodBundleConfigurationDecision, RequestedBundleConfiguration, RigSpecFormat,
} from "./bundle-create-decision.js";
export { configurationId } from "./bundle-identity.js";
export { bundleInstallContextLines, isExistingBundleTarget } from "./bundle-install-context.js";
export type { BundleInstallContext } from "./bundle-install-context.js";
export type { BundleInstallFacts } from "./bundle-install-facts.js";
export type { BundleIo } from "./bundle-io.js";
export { bundleRoutingFailed, routingFailureWarnings } from "./bundle-routing-failures.js";
export type { BundleResolvedSource, LegacyBundleSourceResolver, PodBundleSourceResolver } from "./bundle-source-resolver.js";
export { normalizeCompatibilityBlock, parsePodBundleManifest, serializePodBundleManifest } from "./bundle-types.js";
export type { BundleCompatibility, BundleProvenance, PodBundleAgentEntry, PodBundleAgentImportEntry, PodBundleManifest } from "./bundle-types.js";
export type { PackageInstallService } from "./package-install-service.js";
export type { AgentExport, GuidanceExport, PackageManifest, SkillExport } from "./package-manifest.js";
export type { PackageRepository } from "./package-repository.js";
export { resolvePackage } from "./package-resolve-helper.js";
export type { ResolveResult } from "./package-resolve-helper.js";
export type { FsOps, ResolvedPackage } from "./package-resolver.js";

export { earlyBundleConflict, legacyBundleInstallContext, needsEarlyBundleConflictCheck, refuseLegacyBundleBeforeInstall, refuseRunningPodBundleBeforeWrite } from "./bundle-install-policy.js";
export type { BundleInstallPolicy, LegacyBundleNameRefusal } from "./bundle-install-policy.js";
export type { BundleConflict } from "./bundle-conflict-detector.js";
