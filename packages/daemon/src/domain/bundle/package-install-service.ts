import type { PackageRepository } from "./package-repository.js";
import type { InstallRepository } from "../install-repository.js";
import type { InstallEngine, InstallResult } from "../install-engine.js";
import type { InstallVerifier, VerificationResult } from "../install-verifier.js";
import type { ResolvedPackage, FsOps } from "./package-resolver.js";
import { InstallPlanner, type ConflictInfo } from "../install-planner.js";
import { detectConflicts } from "../conflict-detector.js";
import { applyPolicy, type PolicyRejection } from "../install-policy.js";
import type { NativeRuntime } from "../runtime.js";

/** The install outcome callers journal: counts and a message per failure. */
export type PackageInstallOutcome =
  | { ok: true; installId: string; packageId: string; applied: number; deferred: number }
  | { ok: false; code: "plan_error"; message: string }
  | { ok: false; code: "conflict_blocked"; message: string }
  | { ok: false; code: "policy_rejected"; message: string }
  | { ok: false; code: "manifest_hash_mismatch"; message: string }
  | { ok: false; code: "apply_error"; message: string }
  | { ok: false; code: "verification_failed"; message: string };

/**
 * The full install report: the same pipeline and failure codes as {@link PackageInstallOutcome}, with the
 * detail each failure and the success carry (the conflicts, the policy rejections, both manifest hashes,
 * the verification, the install result). An HTTP caller renders its response from this.
 */
export type PackageInstallReport =
  | { ok: true; installId: string; packageId: string; result: InstallResult; verification: VerificationResult; policyRejected: PolicyRejection[] }
  | { ok: false; code: "plan_error"; message: string }
  | { ok: false; code: "conflict_blocked"; message: string; conflicts: ConflictInfo[] }
  | { ok: false; code: "policy_rejected"; message: string; rejected: PolicyRejection[] }
  | { ok: false; code: "manifest_hash_mismatch"; message: string; existingHash: string; currentHash: string }
  | { ok: false; code: "apply_error"; message: string }
  | { ok: false; code: "verification_failed"; message: string; installId: string; verification: VerificationResult };

interface PackageInstallOpts {
  resolved: ResolvedPackage;
  targetRoot: string;
  runtime: NativeRuntime;
  roleName?: string;
  allowMerge?: boolean;
  bootstrapId?: string;
  fsOps: FsOps;
}

export interface PackageInstallServiceDeps {
  packageRepo: PackageRepository;
  installRepo: InstallRepository;
  installEngine: InstallEngine;
  installVerifier: InstallVerifier;
}

/**
 * Reusable package install pipeline. Composes resolve -> plan -> detect -> policy -> dedup -> apply -> verify.
 * Used by both the packages route and the bootstrap orchestrator.
 */
export class PackageInstallService {
  private packageRepo: PackageRepository;
  private installEngine: InstallEngine;
  private installVerifier: InstallVerifier;

  constructor(deps: PackageInstallServiceDeps) {
    this.packageRepo = deps.packageRepo;
    this.installEngine = deps.installEngine;
    this.installVerifier = deps.installVerifier;
  }

  /**
   * Run the full install pipeline for a single resolved package.
   */
  install(opts: PackageInstallOpts): PackageInstallOutcome {
    const report = this.installReport(opts);
    if (report.ok) {
      return { ok: true, installId: report.installId, packageId: report.packageId, applied: report.result.applied.length, deferred: report.result.deferred.length };
    }
    return { ok: false, code: report.code, message: report.message };
  }

  /**
   * The same pipeline as {@link install}, returning the full report. A planning failure (the planner or the
   * conflict detector throwing, e.g. an unknown role) is `plan_error`; `apply_error` is the install engine's.
   */
  installReport(opts: PackageInstallOpts): PackageInstallReport {
    const { resolved, targetRoot, runtime, roleName, allowMerge, bootstrapId, fsOps } = opts;

    // Plan + detect conflicts
    let plan, refined;
    try {
      const planner = new InstallPlanner(fsOps);
      plan = planner.plan(resolved, targetRoot, runtime, { roleName });
      refined = detectConflicts(plan, fsOps);
    } catch (err) {
      return { ok: false, code: "plan_error", message: (err as Error).message };
    }

    // Check for content-level conflicts
    if (refined.conflicts.length > 0) {
      const conflicts: ConflictInfo[] = refined.conflicts.map((e) => {
        if (!e.conflict) throw new Error("PackageInstallService: conflict entry is missing conflict info");
        return e.conflict;
      });
      return { ok: false, code: "conflict_blocked", message: `${String(refined.conflicts.length)} unresolved conflicts`, conflicts };
    }

    // Apply policy
    const policyResult = applyPolicy(refined, { allowMerge: allowMerge ?? false });

    if (policyResult.approved.length === 0) {
      return { ok: false, code: "policy_rejected", message: "No entries approved by policy", rejected: policyResult.rejected };
    }

    // Dedup package record
    const existing = this.packageRepo.findByNameVersion(resolved.manifest.name, resolved.manifest.version);
    if (existing && existing.manifestHash !== resolved.manifestHash) {
      return { ok: false, code: "manifest_hash_mismatch", message: `Package already registered with different content`, existingHash: existing.manifestHash, currentHash: resolved.manifestHash };
    }
    const pkg = existing ?? this.packageRepo.createPackage({
      name: resolved.manifest.name,
      version: resolved.manifest.version,
      sourceKind: resolved.sourceKind,
      sourceRef: resolved.sourceRef,
      manifestHash: resolved.manifestHash,
      summary: resolved.manifest.summary,
    });

    // Apply
    let result: InstallResult;
    try {
      result = this.installEngine.apply(policyResult, refined, pkg.id, targetRoot, bootstrapId);
    } catch (err) {
      return { ok: false, code: "apply_error", message: (err as Error).message };
    }

    // Verify
    const verification = this.installVerifier.verify(result.installId);
    if (!verification.passed) {
      return { ok: false, code: "verification_failed", message: "Post-apply verification failed", installId: result.installId, verification };
    }

    return { ok: true, installId: result.installId, packageId: pkg.id, result, verification, policyRejected: policyResult.rejected };
  }
}
