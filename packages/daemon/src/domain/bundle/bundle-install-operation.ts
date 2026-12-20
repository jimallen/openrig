import nodePath from "node:path";
import type { BootstrapOrchestrator, BootstrapResult } from "../bootstrap-orchestrator.js";
import type { LifecycleHeld } from "../running-name-guard.js";
import type { Clock } from "../time-values.js";
import type { BundleAuditRecord } from "./bundle-audit.js";
import { validateBundleManifestBySchema } from "./bundle-create-decision.js";
import type { BundleInstallPolicy } from "./bundle-install-policy.js";
import type { BundleIo } from "./bundle-io.js";
import { normalizeProvenanceBlock, parsePodBundleManifest } from "./bundle-types.js";
import { routingFailureWarnings } from "./bundle-routing-failures.js";
import type { BundleInstallContext } from "./bundle-install-context.js";
import type { BundleContentRouting } from "./bundle-content-routing.js";

type InstallLifecycle = Pick<BootstrapOrchestrator,
  "bundleConflictPrecheck" | "startRun" | "failRun" | "bootstrap" | "routeBundleContents">;

/** Old and test-created results may omit warnings; the route has always rendered an empty list for them. */
function warningsOf(result: { warnings?: string[] }): string[] {
  return result.warnings ?? [];
}

function errorMessageOf(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "object" && err !== null && "message" in err && typeof err.message === "string") {
    return err.message;
  }
  return "bootstrap failed";
}

export interface BundleInstallRequest {
  policy: BundleInstallPolicy;
  bundlePath: string;
  plan: boolean;
  autoApprove: boolean;
  nonInterruptive: boolean | undefined;
  targetRoot: string | undefined;
  cwdOverride: string | undefined;
  onExisting?: "fresh" | undefined;
  approvedActionKeys?: string[] | undefined;
  specSourceRef?: string | undefined;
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

/**
 * Extract both the bundle.yaml manifest AND the rig name from the bundle's
 * rig.yaml in one safe pass through the BundleIo unpack trust boundary.
 * Validates the manifest by schema before trusting rig_spec and confines
 * rig_spec inside the temporary unpack directory.
 */
export async function extractBundleInstallMetadata(
  bundleIo: Pick<BundleIo, "archive" | "reader" | "writer" | "tempDir">,
  bundlePath: string,
): Promise<BundleInstallMetadata> {
  const tmpDir = bundleIo.writer.makeUniqueDirectory(bundleIo.tempDir(), "bundle-meta-");
  try {
    await bundleIo.archive.unpack(bundlePath, tmpDir);
    const manifestPath = nodePath.join(tmpDir, "bundle.yaml");
    if (!bundleIo.reader.exists(manifestPath)) throw new Error("Bundle missing bundle.yaml");
    const manifestYaml = bundleIo.reader.readText(manifestPath);
    const parsedManifest: unknown = parsePodBundleManifest(manifestYaml);
    if (!parsedManifest || typeof parsedManifest !== "object" || Array.isArray(parsedManifest)) {
      throw new Error("Bundle manifest is not a YAML mapping");
    }
    const bundleManifest = parsedManifest as Record<string, unknown>;

    const manifestValidation = validateBundleManifestBySchema(bundleManifest);
    if (!manifestValidation.valid) {
      throw new Error(`Invalid ${manifestValidation.schema === "pod-aware" ? "v2" : "v1"} bundle manifest: ${manifestValidation.errors.join("; ")}`);
    }

    let rigName: string | undefined;
    const rigSpecRel = typeof bundleManifest["rig_spec"] === "string" ? bundleManifest["rig_spec"] : "rig.yaml";
    const rigSpecPath = nodePath.resolve(tmpDir, rigSpecRel);
    const tmpDirResolved = nodePath.resolve(tmpDir);
    if (rigSpecPath !== tmpDirResolved && !rigSpecPath.startsWith(tmpDirResolved + nodePath.sep)) {
      throw new Error(`Rig spec path '${rigSpecRel}' escapes bundle workspace`);
    }
    if (bundleIo.reader.exists(rigSpecPath)) {
      try {
        const rigYaml = bundleIo.reader.readText(rigSpecPath);
        const rigParsed: unknown = parsePodBundleManifest(rigYaml);
        if (rigParsed && typeof rigParsed === "object" && !Array.isArray(rigParsed)) {
          const name = (rigParsed as Record<string, unknown>)["name"];
          if (typeof name === "string" && name.length > 0) rigName = name;
        }
      } catch {
        // rig.yaml malformed — leave rigName undefined; conflict check and audit omit it
      }
    }
    return { bundleManifest, rigName };
  } finally {
    bundleIo.writer.removeTree(tmpDir);
  }
}

/**
 * Best-effort metadata read for local_bootstrap entry paths (/api/up, /api/bootstrap):
 * a corrupt or unreadable archive still proceeds to BootstrapOrchestrator so it returns
 * its structured bundle_error stage failure and records the failed audit row.
 */
export async function readBundleInstallMetadataBestEffort(
  bundleIo: Pick<BundleIo, "archive" | "reader" | "writer" | "tempDir">,
  bundlePath: string,
): Promise<BundleInstallMetadata> {
  try {
    return await extractBundleInstallMetadata(bundleIo, bundlePath);
  } catch {
    return { bundleManifest: {}, rigName: undefined };
  }
}

/** Every bundle install entry path (/bundles/install, /up, /bootstrap) runs through this operation.
 *  request.policy selects the precheck rule in domain/bundle/bundle-install-policy.ts; legacy v1
 *  post-apply content routing and install auditing apply uniformly across every entry path. */
export class BundleInstallOperation {
  private readonly deps: {
    lifecycle: InstallLifecycle;
    factsAvailable: boolean;
    lifecycleHeld: () => LifecycleHeld | undefined;
    audit: { append(record: BundleAuditRecord): void };
    clock: Clock;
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
      policy: request.policy, force: request.force, rigName: metadata.rigName ?? "",
      factsAvailable: this.deps.factsAvailable, offered, lifecycleHeld: this.deps.lifecycleHeld,
    });
    if (conflict !== null) return { kind: "conflict" as const, conflict };

    if (request.plan) {
      try {
        const result = await lifecycle.bootstrap({
          mode: "plan", sourceRef: request.bundlePath, sourceKind: "rig_bundle", bundleInstallPolicy: request.policy,
          cwdOverride: request.cwdOverride,
          // local_bootstrap plans carry targetRoot for crashed-team advice; bundle_install plans omit targetRoot.
          ...(request.policy === "local_bootstrap" && request.targetRoot !== undefined ? { targetRoot: request.targetRoot } : {}),
          ...(request.specSourceRef ? { specSourceRef: request.specSourceRef } : {}),
          skipVersionCheck: request.skipVersionCheck, cliVersion: request.cliVersion,
        });
        return { kind: "plan" as const, result };
      } catch (err) {
        return { kind: "plan_error" as const, error: errorMessageOf(err) };
      }
    }

    // The run starts before bootstrap, then the orchestrator settles it once.
    const run = lifecycle.startRun("rig_bundle", request.bundlePath);
    try {
      const result = await lifecycle.bootstrap({
        mode: "apply", sourceRef: request.bundlePath, sourceKind: "rig_bundle", bundleInstallPolicy: request.policy,
        autoApprove: request.autoApprove, nonInterruptive: request.nonInterruptive, targetRoot: request.targetRoot,
        cwdOverride: request.cwdOverride,
        ...(request.onExisting !== undefined ? { onExisting: request.onExisting } : {}),
        ...(request.approvedActionKeys !== undefined ? { approvedActionKeys: request.approvedActionKeys } : {}),
        ...(request.specSourceRef ? { specSourceRef: request.specSourceRef } : {}),
        runId: run.id, skipVersionCheck: request.skipVersionCheck,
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
      const error = errorMessageOf(err);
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
      const provenance = normalizeProvenanceBlock(metadata.bundleManifest["provenance"]);
      const record: BundleAuditRecord = {
        installedAt: this.deps.clock.now(), bundlePath: request.bundlePath, outcome,
      };
      if (result?.rigId && outcome !== "failed") record.targetRigId = result.rigId;
      if (metadata.rigName) record.targetRigName = metadata.rigName;
      if (request.cliVersion) record.cliVersion = request.cliVersion;
      record.daemonVersion = this.deps.daemonVersion();
      if (provenance?.sourceHost) record.sourceHost = provenance.sourceHost;
      if (routingFailures?.length) record.routingFailures = routingFailures;
      this.deps.audit.append(record);
    } catch {
      // Audit is a best-effort side channel and cannot change an install outcome.
    }
  }
}
