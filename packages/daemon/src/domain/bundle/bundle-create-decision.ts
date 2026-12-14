// workspaces-43k2.50.9 (F320, the 43k2 close-out audit at 8653088d8; exec-cos DDD-002 ruling): the rules of bundle creation lived in
// routes/bundles.ts: which request may become a bundle, which spec format it is built as (a forked schema branch), whether its
// topology may be exported, what a legacy spec may carry, whether a requested configuration is the packaged one, and which manifest
// schema validates an archive. They live here now, as typed decisions. The words an operator reads and the HTTP status each refusal
// maps to stay the route's.
//
// Precedence is part of the contract, so each operation is one step of it and the route calls them in this order:
//   1. decideBundleCreateRequest  — a supplied source identity must be well formed, then every required field present;
//   2. decideBundleCreateSpec     — the spec validates for its format BEFORE drift is assessed (a broken file has no topology to
//                                   compare), then drift refuses unless the operator allowed it;
//   3. decideLegacyBundleContents — legacy only: --context-pack, then --project-dir, then uncovered package_refs;
//   4. decidePodBundleConfiguration — pod-aware only, after assembly (the route keeps its place inside the staging cleanup).
// Effects (reading the spec, the live topology read, staging, assembly, packing) stay behind their existing ports.
//
// Domain core: no I/O, no framework, no persistence import.
import { qualifyLogicalId } from "../logical-id.js";
import type { LegacyRigSpec } from "../legacy-rigspec-types.js";
import { LegacyRigSpecSchema, RigSpecSchema } from "../rigspec-schema.js";
import type { ConformanceResult } from "../spec-live-conformance.js";
import { assessSpecLiveDrift, decideBundleExport, type BundleExportDecision, type LiveRigTopology } from "./bundle-export-conformance.js";
import { configurationId } from "./bundle-identity.js";
import { normalizeBundleSource, validateLegacyBundleManifest, validatePodBundleManifest } from "./bundle-types.js";

/** The two rig spec formats a bundle can be built from. */
export type RigSpecFormat = "pod-aware" | "legacy";

/** Every reason bundle creation refuses, as data. */
export type BundleCreateRefusal =
  | { readonly kind: "source-identity-invalid" }
  | { readonly kind: "required-fields-missing" }
  | { readonly kind: "spec-invalid"; readonly format: RigSpecFormat; readonly errors: readonly string[] }
  | { readonly kind: "spec-drifts-from-live"; readonly drift: Extract<ConformanceResult, { conforms: false }> }
  | { readonly kind: "legacy-cannot-carry-context-pack" }
  | { readonly kind: "legacy-cannot-carry-project" }
  | { readonly kind: "packages-uncovered"; readonly missing: readonly string[] }
  | { readonly kind: "configuration-mismatch" };

interface Refused<R extends BundleCreateRefusal["kind"]> { readonly kind: "refuse"; readonly refusal: Extract<BundleCreateRefusal, { kind: R }> }

/** The request as the route read it from the wire: strings already coerced, the source identity still raw. */
export interface BundleCreateRequestFacts {
  readonly specPath: string;
  readonly bundleName: string;
  readonly bundleVersion: string;
  readonly outputPath: string;
  /** provenance.source exactly as sent; undefined means not sent. */
  readonly rawSource: unknown;
}

export type BundleCreateRequestDecision = { readonly kind: "admit" } | Refused<"source-identity-invalid" | "required-fields-missing">;

export function decideBundleCreateRequest(facts: BundleCreateRequestFacts): BundleCreateRequestDecision {
  if (facts.rawSource !== undefined && !normalizeBundleSource(facts.rawSource)) return { kind: "refuse", refusal: { kind: "source-identity-invalid" } };
  if (!facts.specPath || !facts.bundleName || !facts.bundleVersion || !facts.outputPath) {
    return { kind: "refuse", refusal: { kind: "required-fields-missing" } };
  }
  return { kind: "admit" };
}

export type BundleCreateSpecDecision =
  | { readonly kind: "pod-aware"; readonly export: BundleExportDecision; readonly drift: ConformanceResult | null }
  | { readonly kind: "legacy"; readonly spec: LegacyRigSpec; readonly export: BundleExportDecision; readonly drift: ConformanceResult | null }
  | Refused<"spec-invalid" | "spec-drifts-from-live">;

/** A spec with a `pods` array is pod-aware; anything else is read as legacy. */
export function rigSpecFormatOf(rawParsed: unknown): RigSpecFormat {
  return isRecord(rawParsed) && Array.isArray(rawParsed["pods"]) ? "pod-aware" : "legacy";
}

/**
 * Validate the parsed spec for its format, then compare it to the rig of the same name on record and decide the export.
 * The live topology is read only for a valid spec. A failed read propagates: the caller fails closed.
 */
export function decideBundleCreateSpec(rawParsed: unknown, live: LiveRigTopology | undefined, allowDrift: boolean): BundleCreateSpecDecision {
  const format = rigSpecFormatOf(rawParsed);
  const validation = format === "pod-aware" ? RigSpecSchema.validate(rawParsed) : LegacyRigSpecSchema.validate(rawParsed);
  if (!validation.valid) return { kind: "refuse", refusal: { kind: "spec-invalid", format, errors: validation.errors } };
  const drift = assessSpecLiveDrift(rawParsed, live);
  const exportDecision = decideBundleExport(drift, allowDrift);
  if (exportDecision.kind === "refuse") return { kind: "refuse", refusal: { kind: "spec-drifts-from-live", drift: exportDecision.drift } };
  if (format === "pod-aware") return { kind: "pod-aware", export: exportDecision, drift };
  return { kind: "legacy", spec: LegacyRigSpecSchema.normalize(rawParsed), export: exportDecision, drift };
}

/** What a legacy create asked to carry. */
export interface LegacyBundleContentsRequest {
  readonly contextPackCount: number;
  readonly projectDir: string | undefined;
  readonly includePackages: readonly string[] | undefined;
}

export type LegacyBundleContentsDecision =
  | { readonly kind: "proceed"; readonly refsToBundle: readonly string[] }
  | Refused<"legacy-cannot-carry-context-pack" | "legacy-cannot-carry-project" | "packages-uncovered">;

/** A legacy spec carries packages only; an explicit package list must cover every ref the spec names. */
export function decideLegacyBundleContents(spec: LegacyRigSpec, request: LegacyBundleContentsRequest): LegacyBundleContentsDecision {
  if (request.contextPackCount > 0) return { kind: "refuse", refusal: { kind: "legacy-cannot-carry-context-pack" } };
  if (request.projectDir) return { kind: "refuse", refusal: { kind: "legacy-cannot-carry-project" } };
  const allRefs: Set<string> = new Set();
  for (const node of spec.nodes) {
    if (node.packageRefs) for (const ref of node.packageRefs) allRefs.add(ref);
  }
  if (request.includePackages) {
    const included = new Set(request.includePackages);
    const missing = [...allRefs].filter((ref) => !included.has(ref));
    if (missing.length > 0) return { kind: "refuse", refusal: { kind: "packages-uncovered", missing } };
    return { kind: "proceed", refsToBundle: request.includePackages };
  }
  return { kind: "proceed", refsToBundle: [...allRefs] };
}

/** The configuration a create asked to record: the id the CLI staged, and its preset if any. */
export interface RequestedBundleConfiguration {
  readonly id: string;
  readonly preset?: string | undefined;
}

export type PodBundleConfigurationDecision =
  | { readonly kind: "record"; readonly configuration: { id: string; preset?: string } }
  | Refused<"configuration-mismatch">;

/** The configuration id is the packaged spec's own (seat to runtime); a requested id must be that one. */
export function decidePodBundleConfiguration(rawParsed: unknown, requested: RequestedBundleConfiguration | undefined): PodBundleConfigurationDecision {
  const mapping: Record<string, string> = {};
  for (const pod of RigSpecSchema.normalize(isRecord(rawParsed) ? rawParsed : {}).pods) {
    for (const member of pod.members) mapping[qualifyLogicalId(pod.id, member.id)] = member.runtime;
  }
  const id = configurationId(mapping);
  if (requested && requested.id !== id) return { kind: "refuse", refusal: { kind: "configuration-mismatch" } };
  return { kind: "record", configuration: { id, ...(requested?.preset ? { preset: requested.preset } : {}) } };
}

export type BundleManifestValidation =
  | { readonly valid: true; readonly schema: RigSpecFormat }
  | { readonly valid: false; readonly schema: RigSpecFormat; readonly errors: readonly string[] };

/**
 * Validate an archive's manifest by its declared schema: schema_version 2 is a pod bundle manifest; every other value falls back to
 * the legacy validator, integrity not required (install-time metadata is read before integrity is verified).
 */
export function validateBundleManifestBySchema(manifest: Record<string, unknown>): BundleManifestValidation {
  const schema: RigSpecFormat = manifest["schema_version"] === 2 ? "pod-aware" : "legacy";
  const result = schema === "pod-aware" ? validatePodBundleManifest(manifest) : validateLegacyBundleManifest(manifest, { requireIntegrity: false });
  return result.valid ? { valid: true, schema } : { valid: false, schema, errors: result.errors };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
