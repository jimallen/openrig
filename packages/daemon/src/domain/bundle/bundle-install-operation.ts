import type { BootstrapOrchestrator, BootstrapResult } from "../bootstrap-orchestrator.js";
import type { LifecycleHeld } from "../running-name-guard.js";
import type { BundleAuditFsOps, BundleAuditRecord } from "./bundle-audit.js";
import { BundleAuditWriter } from "./bundle-audit.js";
import { normalizeProvenanceBlock } from "./bundle-types.js";
import { routingFailureWarnings } from "./bundle-routing-failures.js";
import type { BundleInstallContext } from "./bundle-install-context.js";
import type { BundleContentRouting } from "./bundle-content-routing.js";

type InstallLifecycle = Pick<BootstrapOrchestrator,
  "bundleConflictPrecheck" | "startRun" | "failRun" | "bootstrap" | "routeBundleContents">;

/** Old and test-created results may omit warnings; the route has always rendered an empty list for them. */
function warningsOf(result: { warnings?: string[] }): string[] {
  return result.warnings ?? [];
}

export interface BundleInstallRequest {
  bundlePath: string;
  plan: boolean;
  autoApprove: boolean;
  nonInterruptive: boolean | undefined;
  targetRoot: string | undefined;
  cwdOverride: string | undefined;
  skipVersionCheck: boolean;
  cliVersion: string | undefined;
  force: boolean;
}

export interface BundleInstallMetadata {
  bundleManifest: Record<string, unknown>;
  rigName: string | undefined;
}

export type BundleInstallOutcome =
  | { kind: "conflict"; conflict: NonNullable<ReturnType<BootstrapOrchestrator["bundleConflictPrecheck"]>> }
  | { kind: "plan"; result: BootstrapResult }
  | { kind: "plan_error"; error: string }
  | { kind: "completed" | "partial"; response: Omit<BootstrapResult, "bundleRouting"> & BundleContentRouting }
  | { kind: "failed"; result: BootstrapResult }
  | { kind: "apply_error"; runId: string; error: string };

/** The /bundles/install entry path owns these policies; local /up never invokes this operation. */
export class BundleInstallOperation {
  private readonly deps: {
    lifecycle: InstallLifecycle;
    factsAvailable: boolean;
    lifecycleHeld: () => LifecycleHeld | undefined;
    auditFsOps: BundleAuditFsOps;
    auditPath: () => string;
    now: () => string;
    daemonVersion: () => string;
  };

  constructor(deps: BundleInstallOperation["deps"]) {
    this.deps = deps;
  }

  async execute(request: BundleInstallRequest, metadata: BundleInstallMetadata): Promise<BundleInstallOutcome> {
    const { lifecycle } = this.deps;
    const offered: BundleInstallContext["offered"] = {
      name: typeof metadata.bundleManifest["name"] === "string" ? metadata.bundleManifest["name"] : (metadata.rigName ?? ""),
      version: typeof metadata.bundleManifest["version"] === "string" ? metadata.bundleManifest["version"] : null,
      source: request.bundlePath,
    };
    const conflict = lifecycle.bundleConflictPrecheck({
      policy: "bundle_install", force: request.force, rigName: metadata.rigName ?? "",
      factsAvailable: this.deps.factsAvailable, offered, lifecycleHeld: this.deps.lifecycleHeld,
    });
    if (conflict !== null) return { kind: "conflict" as const, conflict };

    if (request.plan) {
      try {
        const result = await lifecycle.bootstrap({
          mode: "plan", sourceRef: request.bundlePath, sourceKind: "rig_bundle", bundleInstallPolicy: "bundle_install",
          cwdOverride: request.cwdOverride, skipVersionCheck: request.skipVersionCheck, cliVersion: request.cliVersion,
        });
        return { kind: "plan" as const, result };
      } catch (err) {
        return { kind: "plan_error" as const, error: (err as Error).message };
      }
    }

    // The run starts before bootstrap, then the orchestrator settles it once.
    const run = lifecycle.startRun("rig_bundle", request.bundlePath);
    try {
      const result = await lifecycle.bootstrap({
        mode: "apply", sourceRef: request.bundlePath, sourceKind: "rig_bundle", bundleInstallPolicy: "bundle_install",
        autoApprove: request.autoApprove, nonInterruptive: request.nonInterruptive, targetRoot: request.targetRoot,
        cwdOverride: request.cwdOverride, runId: run.id, skipVersionCheck: request.skipVersionCheck,
        cliVersion: request.cliVersion,
      });
      if (result.status === "completed" || result.status === "partial") {
        // Pod-aware bundles route before launch. A completed legacy bundle needs the existing post-apply fallback.
        const { bundleRouting, ...bootstrapResult } = result;
        const routing = bundleRouting
          ?? (result.status === "completed" ? await lifecycle.routeBundleContents(request.bundlePath) : undefined);
        const resultWarnings = warningsOf(result);
        const warnings = bundleRouting ? resultWarnings : [...resultWarnings, ...routingFailureWarnings(routing)];
        const response = routing ? { ...bootstrapResult, ...routing, warnings } : { ...bootstrapResult, warnings };
        this.writeAudit(request, metadata, result.status === "completed" ? "success" : "partial", result, routing?.routingFailures);
        return { kind: result.status, response };
      }
      this.writeAudit(request, metadata, "failed", result, result.bundleRouting?.routingFailures);
      return { kind: "failed" as const, result };
    } catch (err) {
      const error = (err as Error).message;
      lifecycle.failRun(run, error);
      this.writeAudit(request, metadata, "failed");
      return { kind: "apply_error" as const, runId: run.id, error };
    }
  }

  private writeAudit(
    request: BundleInstallRequest, metadata: BundleInstallMetadata,
    outcome: BundleAuditRecord["outcome"], result?: BootstrapResult,
    routingFailures?: BundleAuditRecord["routingFailures"],
  ): void {
    try {
      const writer = new BundleAuditWriter({
        opts: { auditPath: this.deps.auditPath() }, fsOps: this.deps.auditFsOps,
      });
      const provenance = normalizeProvenanceBlock(metadata.bundleManifest["provenance"]);
      const record: BundleAuditRecord = {
        installedAt: this.deps.now(), bundlePath: request.bundlePath, outcome,
      };
      if (result?.rigId && outcome !== "failed") record.targetRigId = result.rigId;
      if (metadata.rigName) record.targetRigName = metadata.rigName;
      if (request.cliVersion) record.cliVersion = request.cliVersion;
      record.daemonVersion = this.deps.daemonVersion();
      if (provenance?.sourceHost) record.sourceHost = provenance.sourceHost;
      if (routingFailures?.length) record.routingFailures = routingFailures;
      writer.append(record);
    } catch {
      // Audit is a best-effort side channel and cannot change an install outcome.
    }
  }
}
