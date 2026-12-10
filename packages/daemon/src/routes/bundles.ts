import nodePath from "node:path";
import { createRouteApp } from "../middleware/json-body-error.js";
import { bootstrapFailureResponse } from "./bootstrap-failure-response.js";
import type { EventBus } from "../domain/event-bus.js";
import type { BootstrapOrchestrator } from "../domain/bootstrap-orchestrator.js";
import type { BootstrapRepository } from "../domain/bootstrap-repository.js";
import { LegacyBundleAssembler as BundleAssembler } from "../domain/bundle/bundle-assembler.js";
import { PodBundleAssembler, CultureFileRefused } from "../domain/pod-bundle-assembler.js";
import { computeIntegrity, writeIntegrity, verifyIntegrity } from "../domain/bundle/bundle-integrity.js";
import type { BundleIo } from "../domain/bundle/bundle-io.js";
import { resolvePackage } from "../domain/bundle/package-resolve-helper.js";
import { bundleExportWarning, type ConformanceResult } from "../domain/spec-live-conformance.js";
import { assessSpecLiveDrift, decideBundleExport, type LiveRigTopology } from "../domain/bundle/bundle-export-conformance.js";
import { LegacyRigSpecSchema } from "../domain/rigspec-schema.js";
import { RigSpecCodec } from "../domain/rigspec-codec.js";
import { RigSpecSchema } from "../domain/rigspec-schema.js";
import { parseLegacyBundleManifest as parseBundleManifest, normalizeLegacyBundleManifest as normalizeBundleManifest, serializePodBundleManifest, parsePodBundleManifest, validatePodBundleManifest, validateLegacyBundleManifest, normalizeProvenanceBlock, normalizeBundleSource, normalizeCompatibilityBlock, normalizePreconditionsBlock } from "../domain/bundle/bundle-types.js";
import type { BundleProvenance, BundleCompatibility } from "../domain/bundle/bundle-types.js";
import { detectBundleConflicts } from "../domain/bundle/bundle-conflict-detector.js";
import { bundleInstallContextLines } from "../domain/bundle/bundle-install-context.js";
import { lifecycleHeldOf } from "../domain/running-name-guard.js";
import type { RigRepository } from "../domain/rig-repository.js";
import { BundleAuditReader, BundleAuditWriter, type BundleAuditRecord } from "../domain/bundle/bundle-audit.js";
import { getDefaultOpenRigPath } from "../openrig-compat.js";
import { routingFailureWarnings, type BundleContentRouting } from "../domain/bundle/bundle-content-routing.js";
import { configurationId, packageDigest } from "../domain/bundle/bundle-identity.js";
import { vendorContextPackDir } from "../domain/bundle/bundle-carried-context-pack.js";
import { vendorProjectDir } from "../domain/bundle/bundle-carried-project.js";
import { assertShippableStagingTree, consumeAuthorBundleYaml } from "../domain/bundle/author-bundle-vendoring.js";
import { getDaemonVersion } from "../adapters/node-daemon-version.js";
import { inspectBundleBehaviour } from "../domain/bundle/bundle-behaviour-inspect.js";
import type { BundleBehaviour } from "../domain/bundle/bundle-behaviour.js";
import { checkBundleCompatibility } from "../domain/bundle/bundle-compatibility.js";
import { VendoredFileRefused } from "../domain/vendored-file-guard.js";
import "./path-judge-context.js";

// These wire and manifest names are fixed; the values still need validation.
type BundleProvenanceInput = Record<string, unknown> & Partial<Record<"source", unknown>>;
type BundleManifestInput = Record<string, unknown> & Partial<Record<"name" | "version", unknown>>;

/**
 * Extract both the bundle.yaml manifest AND the rig name from the bundle's
 * rig.yaml in one safe pass (Item 3 / slice-05 Checkpoint 4.2). The /install
 * handler uses bundleManifest for the compat check (Item 2) and rigName for
 * the conflict check (Item 3). Reuses unpack — single trust boundary.
 */
async function extractInstallTimeMetadata(
  bundleIo: Pick<BundleIo, "archive" | "reader" | "writer" | "tempDir">,
  bundlePath: string,
): Promise<{
  bundleManifest: Record<string, unknown>;
  rigName: string | undefined;
}> {
  const tmpDir = bundleIo.writer.makeUniqueDirectory(bundleIo.tempDir(), "bundle-meta-");
  try {
    await bundleIo.archive.unpack(bundlePath, tmpDir);
    const manifestPath = nodePath.join(tmpDir, "bundle.yaml");
    if (!bundleIo.reader.exists(manifestPath)) throw new Error("Bundle missing bundle.yaml");
    const manifestYaml = bundleIo.reader.readText(manifestPath);
    const bundleManifest = parsePodBundleManifest(manifestYaml) as Record<string, unknown>;

    // B1 safety repair (slice-05 Checkpoint 4.2 / qitem-20260518204906): validate
    // the parsed manifest BEFORE trusting any of its fields. The validators
    // reject unsafe rig_spec values (isRelativeSafePath: no absolute, no ../,
    // no backslash, no empty segments). Schema-version-aware: v2 uses pod-aware
    // validator; everything else falls back to the v1 legacy validator. This is
    // the same trust-boundary reuse as the unpack/B1 fix in Item 2.
    const schemaVersion = bundleManifest["schema_version"];
    if (schemaVersion === 2) {
      const v2Validation = validatePodBundleManifest(bundleManifest);
      if (!v2Validation.valid) {
        throw new Error(`Invalid v2 bundle manifest: ${v2Validation.errors.join("; ")}`);
      }
    } else {
      const v1Validation = validateLegacyBundleManifest(bundleManifest, { requireIntegrity: false });
      if (!v1Validation.valid) {
        throw new Error(`Invalid v1 bundle manifest: ${v1Validation.errors.join("; ")}`);
      }
    }

    // Rig name lives in the bundle's rig.yaml (path referenced by bundle.yaml's
    // rig_spec field; defaults to rig.yaml for legacy bundles). Read + parse;
    // missing-or-malformed rig name leaves rigName undefined which the detector
    // fail-opens on (no rig name to compare).
    //
    // B1 safety repair (defense-in-depth alongside the validator above): resolve
    // rig_spec inside tmpDir and require the result to stay inside tmpDir
    // before reading, mirroring bundle-source-resolver.ts:60-63. The validator
    // should have already rejected unsafe rig_spec; this is the second line.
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
        const rigParsed = parsePodBundleManifest(rigYaml) as Record<string, unknown>;
        if (typeof rigParsed["name"] === "string" && rigParsed["name"].length > 0) {
          rigName = rigParsed["name"];
        }
      } catch {
        // rig.yaml malformed — leave rigName undefined; conflict check skips
      }
    }
    return { bundleManifest, rigName };
  } finally {
    bundleIo.writer.removeTree(tmpDir);
  }
}

/**
 * Sanitize raw compatibility from request body into a BundleCompatibility
 * object. Only known typed fields accepted; unknown fields dropped silently.
 * Returns undefined if input is missing or has no usable fields.
 */
function compatibilityFromRequestBody(raw: unknown): BundleCompatibility | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const c = raw as Record<string, unknown>;
  const result: BundleCompatibility = {};
  if (typeof c["minDaemonVersion"] === "string") result.minDaemonVersion = c["minDaemonVersion"];
  if (typeof c["minCliVersion"] === "string") result.minCliVersion = c["minCliVersion"];
  if (typeof c["schemaVersion"] === "number") result.schemaVersion = c["schemaVersion"];
  return Object.keys(result).length > 0 ? result : undefined;
}

/**
 * Normalize raw provenance from request body into a BundleProvenance object.
 * Only string fields are accepted; unknown/non-string fields are dropped
 * silently. Returns undefined if the input is missing or has no usable
 * fields. Daemon-side daemonVersion injection is the caller's responsibility.
 */
function provenanceFromRequestBody(raw: unknown): BundleProvenance | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const p = raw as Record<string, unknown>;
  const result: BundleProvenance = {};
  const source = normalizeBundleSource(p["source"]);
  if (source) result.source = source;
  if (typeof p["sourceHost"] === "string") result.sourceHost = p["sourceHost"];
  if (typeof p["authorSession"] === "string") result.authorSession = p["authorSession"];
  if (typeof p["sourceRigId"] === "string") result.sourceRigId = mintRigId(p["sourceRigId"]);
  if (typeof p["sourceRigName"] === "string") result.sourceRigName = p["sourceRigName"];
  if (typeof p["cliVersion"] === "string") result.cliVersion = p["cliVersion"];
  if (typeof p["notes"] === "string") result.notes = p["notes"];
  return Object.keys(result).length > 0 ? result : undefined;
}
import { type RigId, rigId as mintRigId } from "../domain/rig-id.js";
import { qualifyLogicalId } from "../domain/logical-id.js";
import type { NodeId } from "../domain/node-id.js";
import type { Hono } from "hono";

export const bundleRoutes: Hono = createRouteApp();

function getDeps(c: { get: (key: string) => unknown }) {
  return {
    eventBus: c.get("eventBus") as EventBus,
    bootstrapOrchestrator: c.get("bootstrapOrchestrator") as BootstrapOrchestrator,
    bootstrapRepo: c.get("bootstrapRepo") as BootstrapRepository,
    rigRepo: c.get("rigRepo") as RigRepository | undefined,
    liveRigTopology: c.get("liveRigTopology") as LiveRigTopology | undefined,
    tmuxAdapter: c.get("tmuxAdapter") as { deliveryGuard?: { lifecycleHeld(nodeId: NodeId): boolean } } | undefined,
    bundleIo: c.get("bundleIo") as BundleIo,
  };
}

/** The refusal an operator can act on: what disagrees, and the way through. */
function bundleExportRefusal(result: ConformanceResult): string {
  return [
    `Refusing to bundle: this spec does not describe the rig it names — ${result.message}.`,
    `The bundle would instantiate ${result.spec.pods} pods/${result.spec.seats} seats, which is not`,
    `the topology on record for this rig.`,
    `Update the spec to match, or pass --allow-drift to bundle it as-is (the divergence is then`,
    `stamped into the bundle's provenance so the artifact carries its own caveat).`,
  ].join(" ");
}

/**
 * Audit file path resolved at call time via getDefaultOpenRigPath
 * ("bundle-audit.jsonl"). Function-level read (no module-level constant)
 * so OPENRIG_HOME env changes between requests / tests are honored.
 */
function bundleAuditPath(): string {
  return getDefaultOpenRigPath("bundle-audit.jsonl");
}

/**
 * Item 4 / slice-05 Checkpoint 5.3: append a bundle install audit record.
 * Best-effort — audit failures are logged via the eventBus shape but never
 * fail the install response (the install already happened or failed; the
 * audit is a side-channel record). bundleManifest is optional; when present,
 * provenance.source_host is mirrored into the record.
 */
function writeInstallAudit(opts: {
  auditFsOps: BundleIo["fsOps"]["audit"];
  bundlePath: string;
  outcome: "success" | "failed" | "partial";
  targetRigId?: RigId | undefined;
  targetRigName?: string | undefined;
  cliVersion?: string | undefined;
  bundleManifest?: Record<string, unknown>;
  routingFailures?: Array<{ kind: string; error: string }> | undefined;
}): void {
  try {
    const writer = new BundleAuditWriter({
      opts: { auditPath: bundleAuditPath() },
      fsOps: opts.auditFsOps,
    });
    const provenance = normalizeProvenanceBlock(opts.bundleManifest?.["provenance"]);
    const record: BundleAuditRecord = {
      installedAt: new Date().toISOString(),
      bundlePath: opts.bundlePath,
      outcome: opts.outcome,
    };
    if (opts.targetRigId) record.targetRigId = opts.targetRigId;
    if (opts.targetRigName) record.targetRigName = opts.targetRigName;
    if (opts.cliVersion) record.cliVersion = opts.cliVersion;
    record.daemonVersion = getDaemonVersion();
    if (provenance?.sourceHost) record.sourceHost = provenance.sourceHost;
    if (opts.routingFailures?.length) record.routingFailures = opts.routingFailures;
    writer.append(record);
  } catch {
    // Audit-write failure is side-channel; never fail the install response.
    // Future enhancement: surface via eventBus (out of scope this commit).
  }
}

/** Describe this artifact; inspecting an older archive never substitutes the current daemon's version. */
function bundleBuildIdentity(manifest: { provenance?: BundleProvenance | undefined; configuration?: { id: string } | undefined; integrity?: { files: Record<string, string> } | undefined; assembler?: { openrigVersion: string; commit?: string } | undefined }, archiveHash: string | null) {
  return {
    source: manifest.provenance?.source ?? null,
    configurationId: manifest.configuration?.id ?? null,
    packageDigest: manifest.integrity ? packageDigest(manifest.integrity.files) : null,
    archiveHash,
    assembler: manifest.assembler ?? null,
  };
}

// POST /api/bundles/create
bundleRoutes.post("/create", async (c) => {
  const { eventBus, bundleIo } = getDeps(c);
  const body: Record<string, unknown> = await c.req.json<Record<string, unknown>>().catch(() => ({}));
  const specPath = typeof body["specPath"] === "string" ? body["specPath"] : "";
  const bundleName = typeof body["bundleName"] === "string" ? body["bundleName"] : "";
  const bundleVersion = typeof body["bundleVersion"] === "string" ? body["bundleVersion"] : "";
  const outputPath = typeof body["outputPath"] === "string" ? body["outputPath"] : "";
  const rigRoot = typeof body["rigRoot"] === "string" ? body["rigRoot"] : undefined;
  const includePackages = Array.isArray(body["includePackages"]) ? body["includePackages"] as string[] : undefined;
  // `rig bundle create --context-pack <dir>`: packs to carry from anywhere the author names, by manifest name
  const contextPackDirs = Array.isArray(body["contextPackDirs"])
    ? (body["contextPackDirs"] as unknown[]).filter((d): d is string => typeof d === "string" && d.length > 0)
    : [];
  // `rig bundle create --project-dir <dir>`: the project this rig works in (project.yaml and its files)
  const projectDir = typeof body["projectDir"] === "string" && body["projectDir"] ? body["projectDir"] : undefined;
  // `rig bundle create --preset/--seat`: the configuration the CLI staged, recorded in the manifest (outside the package digest)
  const rawConfiguration = body["configuration"] as { id?: unknown; preset?: unknown } | undefined;
  const configuration = rawConfiguration && typeof rawConfiguration.id === "string"
    ? { id: rawConfiguration.id, ...(typeof rawConfiguration.preset === "string" ? { preset: rawConfiguration.preset } : {}) }
    : undefined;

  const allowDrift = body["allowDrift"] === true;

  // Item 1 / slice-05: build provenance from request body + inject daemonVersion server-side
  const rawProvenance: BundleProvenanceInput | undefined = body["provenance"] as Record<string, unknown> | undefined;
  if (rawProvenance?.source !== undefined && !normalizeBundleSource(rawProvenance.source)) return c.json({ error: "Invalid GitHub bundle source identity" }, 400);
  const clientProvenance = provenanceFromRequestBody(rawProvenance);
  let provenance: BundleProvenance | undefined = clientProvenance
    ? { ...clientProvenance, daemonVersion: getDaemonVersion() }
    : undefined;

  // Item 2 / slice-05: build compatibility from request body (no server-side fields)
  const compatibility = compatibilityFromRequestBody(body["compatibility"]);

  if (!specPath || !bundleName || !bundleVersion || !outputPath) {
    return c.json({ error: "specPath, bundleName, bundleVersion, and outputPath are required" }, 400);
  }

  try {
    // Read spec and detect format
    const specYaml = bundleIo.reader.readText(nodePath.resolve(specPath));
    const rawParsed = RigSpecCodec.parse(specYaml);
    const isPodAware = rawParsed && typeof rawParsed === "object" && Array.isArray((rawParsed as Record<string, unknown>)["pods"]);

    // VALIDATE BEFORE ASSESSING. A malformed spec has no trustworthy topology to compare, and a
    // drift 409 raised on one would blame the rig for what is actually a broken file — sending the
    // operator to reconcile a topology when the real answer is "this spec does not parse". Schema
    // errors keep their existing 400 and return before the guard ever runs.
    if (isPodAware) {
      const podValidation = RigSpecSchema.validate(rawParsed);
      if (!podValidation.valid) return c.json({ error: "Invalid pod-aware rig spec", errors: podValidation.errors }, 400);
    } else {
      const legacyValidation = LegacyRigSpecSchema.validate(rawParsed);
      if (!legacyValidation.valid) return c.json({ error: "Invalid rig spec", errors: legacyValidation.errors }, 400);
    }

    // The bundle carries the SPEC verbatim and never consults the live DB, so when a rig's persisted
    // topology has moved (no code path writes the spec back) an export ships a DIFFERENT rig than the
    // one on record. Build B made that delta sayable; saying it on a 201 was not enough. A .rigbundle
    // is a recovery artifact, and a warning stapled to a success is read at the one moment it is
    // least affordable — so any non-conforming topology refuses here.
    //
    // This throws rather than returning null when the repository read itself fails, and that is the
    // point: an enforcement path that swallows a DB error would report "no drift" and export, which
    // is the fail-OPEN this guard exists to remove. It fails closed through the 500 below.
    const drift = assessSpecLiveDrift(rawParsed, getDeps(c).liveRigTopology);
    const driftWarning = drift ? bundleExportWarning(drift) : null;
    if (driftWarning) console.warn(`[bundle-create] ${driftWarning}`);

    // The domain decides, as data (domain/bundle/bundle-export-conformance.ts); the words an operator reads are said here.
    const exportDecision = decideBundleExport(drift, allowDrift);
    if (exportDecision.kind === "refuse") {
      return c.json({ error: bundleExportRefusal(exportDecision.drift) }, 409);
    }

    // Overridden: the operator says they mean it, so the divergence rides INTO the artifact. An HTTP
    // warning dies with the terminal that printed it; whoever restores this bundle months from now
    // reads the manifest, and it must not present as a faithful snapshot of the rig.
    if (exportDecision.kind === "proceed-stamped" && driftWarning) {
      const stamp = `EXPORTED WITH --allow-drift: ${driftWarning}`;
      provenance = {
        ...(provenance ?? { daemonVersion: getDaemonVersion() }),
        notes: provenance?.notes ? `${provenance.notes} | ${stamp}` : stamp,
      };
    }

    if (isPodAware) {
      // Pod-aware bundle creation
      // Validated above, before the drift guard ran.
      const effectiveRigRoot = rigRoot ? nodePath.resolve(rigRoot) : nodePath.dirname(nodePath.resolve(specPath));
      const tmpStaging = bundleIo.writer.makeUniqueDirectory(bundleIo.tempDir(), "pod-bundle-create-");
      try {
        const assembler = new PodBundleAssembler({ fsOps: bundleIo.fsOps.podAssembler(c.get("pathJudgeIo")) });
        const result = assembler.assemble({ rigRoot: effectiveRigRoot, rigSpecPath: nodePath.resolve(specPath), outputDir: tmpStaging, bundleName, bundleVersion, provenance, compatibility });

        // Item 6 / Checkpoint 7.5 (QA-20260601 A2 repair): auto-detect
        // author bundle.yaml at the rig source root; vendor declared
        // cross-primitive content into staging + carry the fields onto
        // the manifest. computeIntegrity below covers the vendored content.
        const authorPrimitives = consumeAuthorBundleYaml(effectiveRigRoot, tmpStaging, bundleIo.fsOps.vendoredReadDeps, bundleIo);
        if (authorPrimitives.preconditions) result.manifest.preconditions = authorPrimitives.preconditions;
        if (authorPrimitives.skills) result.manifest.skills = authorPrimitives.skills;
        if (authorPrimitives.plugins) result.manifest.plugins = authorPrimitives.plugins;
        if (authorPrimitives.workflowSpecs) result.manifest.workflowSpecs = authorPrimitives.workflowSpecs;
        if (authorPrimitives.contextPacks) result.manifest.contextPacks = authorPrimitives.contextPacks;
        if (authorPrimitives.agentImages) result.manifest.agentImages = authorPrimitives.agentImages;
        const actualMapping: Record<string, string> = {};
        for (const pod of RigSpecSchema.normalize(rawParsed as Record<string, unknown>).pods) {
          for (const member of pod.members) actualMapping[qualifyLogicalId(pod.id, member.id)] = member.runtime;
        }
        const actualConfigurationId = configurationId(actualMapping);
        if (configuration && configuration.id !== actualConfigurationId) return c.json({ error: "Configuration ID does not match the packaged rig spec" }, 400);
        result.manifest.configuration = { id: actualConfigurationId, ...(configuration?.preset ? { preset: configuration.preset } : {}) };
        result.manifest.assembler = { openrigVersion: getDaemonVersion() };
        const carriedPacks = contextPackDirs.map((dir) => vendorContextPackDir(nodePath.resolve(dir), tmpStaging, bundleIo.fsOps.vendoredReadDeps, bundleIo));
        if (carriedPacks.length > 0) result.manifest.contextPacks = [...(result.manifest.contextPacks ?? []), ...carriedPacks];
        if (projectDir) result.manifest.project = vendorProjectDir(nodePath.resolve(projectDir), tmpStaging, bundleIo.fsOps.vendoredReadDeps, bundleIo);

        const integrity = computeIntegrity(tmpStaging, bundleIo.fsOps.integrity);
        result.manifest.integrity = integrity;
        bundleIo.writer.writeFile(nodePath.join(tmpStaging, "bundle.yaml"), serializePodBundleManifest(result.manifest));

        assertShippableStagingTree(tmpStaging, bundleIo.reader);
        const archiveHash = await bundleIo.archive.pack(tmpStaging, nodePath.resolve(outputPath));
        eventBus.emit({ type: "bundle.created", bundleName, bundleVersion, archiveHash });
        const warning = [driftWarning, ...(result.warnings ?? []), ...(authorPrimitives.warnings ?? [])].filter(Boolean).join("; ");
        return c.json({ ...bundleBuildIdentity(result.manifest, archiveHash), bundleName, bundleVersion, archiveHash, schemaVersion: 2, agents: result.manifest.agents.length, ...(warning ? { warning } : {}) }, 201);
      } finally {
        bundleIo.writer.removeTree(tmpStaging);
      }
    }

    // Legacy bundle creation
    // Validated above, before the drift guard ran.
    if (contextPackDirs.length > 0) {
      return c.json({ error: "--context-pack needs a pod-aware rig spec (one with pods:)" }, 400);
    }
    if (projectDir) {
      return c.json({ error: "--project-dir needs a pod-aware rig spec (one with pods:)" }, 400);
    }
    const spec = LegacyRigSpecSchema.normalize(rawParsed);

    const specDir = nodePath.dirname(nodePath.resolve(specPath));
    const allRefs = new Set<string>();
    for (const node of spec.nodes) {
      if (node.packageRefs) for (const ref of node.packageRefs) allRefs.add(ref);
    }

    const refsToBundle = includePackages ?? [...allRefs];

    if (includePackages) {
      const includedSet = new Set(includePackages);
      const missing = [...allRefs].filter((r) => !includedSet.has(r));
      if (missing.length > 0) {
        return c.json({ error: "Provided packages do not cover all rig spec package_refs", missing }, 400);
      }
    }

    const fsOps = bundleIo.fsOps.packageResolver;
    const packages = [];
    for (const ref of refsToBundle) {
      const cleanRef = ref.startsWith("local:") ? ref.slice(6) : ref;
      const result = resolvePackage(cleanRef, specDir, fsOps);
      if (!result.ok) {
        const errMsg = result.kind === "validation" ? result.errors.join("; ") : result.error;
        return c.json({ error: `Failed to resolve package '${ref}': ${errMsg}` }, 400);
      }
      packages.push({
        name: result.resolved.manifest.name,
        version: result.resolved.manifest.version,
        sourcePath: result.resolved.sourceRef,
        originalSource: ref,
        manifestHash: result.resolved.manifestHash,
      });
    }

    const tmpStaging = bundleIo.writer.makeUniqueDirectory(bundleIo.tempDir(), "bundle-create-");
    try {
      const assembler = new BundleAssembler({ fsOps: bundleIo.fsOps.assembler });
      const manifest = assembler.assemble({
        specPath: nodePath.resolve(specPath), packages, outputDir: tmpStaging, bundleName, bundleVersion, provenance, compatibility,
      });

      manifest.assembler = { openrigVersion: getDaemonVersion() };
      // Item 6 / Checkpoint 7.5 (QA-20260601 A2 repair, legacy path mirror):
      // auto-detect author bundle.yaml in source dir; vendor + carry
      // cross-primitive fields before integrity. Re-serialize bundle.yaml
      // since the assembler already wrote one without these fields.
      const legacyAuthorPrimitives = consumeAuthorBundleYaml(specDir, tmpStaging, bundleIo.fsOps.vendoredReadDeps, bundleIo);
      const hasLegacyPrimitives = legacyAuthorPrimitives.skills || legacyAuthorPrimitives.plugins ||
        legacyAuthorPrimitives.workflowSpecs || legacyAuthorPrimitives.contextPacks || legacyAuthorPrimitives.agentImages || legacyAuthorPrimitives.preconditions;
      if (hasLegacyPrimitives || manifest.assembler) {
        if (legacyAuthorPrimitives.preconditions) manifest.preconditions = legacyAuthorPrimitives.preconditions;
        if (legacyAuthorPrimitives.skills) manifest.skills = legacyAuthorPrimitives.skills;
        if (legacyAuthorPrimitives.plugins) manifest.plugins = legacyAuthorPrimitives.plugins;
        if (legacyAuthorPrimitives.workflowSpecs) manifest.workflowSpecs = legacyAuthorPrimitives.workflowSpecs;
        if (legacyAuthorPrimitives.contextPacks) manifest.contextPacks = legacyAuthorPrimitives.contextPacks;
        if (legacyAuthorPrimitives.agentImages) manifest.agentImages = legacyAuthorPrimitives.agentImages;
        const { serializeLegacyBundleManifest } = await import("../domain/bundle/bundle-types.js");
        bundleIo.writer.writeFile(nodePath.join(tmpStaging, "bundle.yaml"), serializeLegacyBundleManifest(manifest));
      }

      const integrity = computeIntegrity(tmpStaging, bundleIo.fsOps.integrity);
      writeIntegrity(tmpStaging, integrity, bundleIo.fsOps.integrity);
      manifest.integrity = integrity;

      assertShippableStagingTree(tmpStaging, bundleIo.reader);
      const archiveHash = await bundleIo.archive.pack(tmpStaging, nodePath.resolve(outputPath));
      eventBus.emit({ type: "bundle.created", bundleName, bundleVersion, archiveHash });
      const warning = [driftWarning, ...(legacyAuthorPrimitives.warnings ?? [])].filter(Boolean).join("; ");
      return c.json({ ...bundleBuildIdentity(manifest, archiveHash), bundleName, bundleVersion, archiveHash, packages: manifest.packages.length, ...(warning ? { warning } : {}) }, 201);
    } finally {
      bundleIo.writer.removeTree(tmpStaging);
    }
  } catch (err) {
    // A culture file the guard refuses (FIFO, oversize, hard-linked) is a caller-correctable input, like the
    // route's other validation failures, not a daemon fault.
    if (err instanceof CultureFileRefused || err instanceof VendoredFileRefused) return c.json({ error: err.message }, 400);
    return c.json({ error: (err as Error).message }, 500);
  }
});

// POST /api/bundles/inspect
bundleRoutes.post("/inspect", async (c) => {
  const { bundleIo } = getDeps(c);
  const body: Record<string, unknown> = await c.req.json<Record<string, unknown>>().catch(() => ({}));
  const bundlePath = typeof body["bundlePath"] === "string" ? body["bundlePath"] : "";

  if (!bundlePath) return c.json({ error: "bundlePath is required" }, 400);

  let digestValid = false;
  let archiveHash: string | null = null;
  try {
    const dr = bundleIo.archive.verifyDigest(bundlePath);
    digestValid = dr.valid;
    archiveHash = dr.actual;
  } catch { /* missing digest = invalid */ }

  const tmpDir = bundleIo.writer.makeUniqueDirectory(bundleIo.tempDir(), "bundle-inspect-");
  try {
    // Extract with the SAME shared safety pre-scan that unpack() uses, but without
    // content integrity verification (inspect must be able to REPORT a broken
    // bundle rather than refuse it). One source of truth: collectUnsafeArchiveEntries
    // rejects symlinks/hardlinks, POSIX-absolute and Windows drive-absolute paths,
    // and dot-dot traversal (POSIX or backslash). Previously this route hand-rolled a
    // weaker scan that missed drive-letter and backslash-traversal entries, so an
    // archive unpack() refuses could be reported safe by inspect.
    const unsafeEntries = await bundleIo.archive.collectUnsafeEntries(bundlePath);
    if (unsafeEntries.length > 0) {
      return c.json({ error: `Unsafe archive entries: ${unsafeEntries.join("; ")}`, digestValid }, 200);
    }
    // Extract through the same unsafe-entry rule as unpack(): even if the pre-scan above were bypassed, no unsafe entry is written.
    await bundleIo.archive.extractSafely(bundlePath, tmpDir);

    const manifestPath = nodePath.join(tmpDir, "bundle.yaml");
    if (!bundleIo.reader.exists(manifestPath)) {
      return c.json({ error: "Bundle missing bundle.yaml", digestValid }, 200);
    }
    const manifestYaml = bundleIo.reader.readText(manifestPath);
    const rawParsed = parsePodBundleManifest(manifestYaml) as Record<string, unknown>;
    const describeBehaviour = (identity: ReturnType<typeof bundleBuildIdentity>, filesVerified: boolean): BundleBehaviour => {
      const generator = { openrigVersion: getDaemonVersion() };
      const source = identity.source ? { ...identity.source } : null;
      try {
        return inspectBundleBehaviour(bundleIo.reader, tmpDir, { manifest: rawParsed, ...identity, source, generator, digestValid, filesVerified });
      } catch {
        return {
          schema: "openrig.bundle-behaviour/v1", state: "not_generated",
          identity: { source, configurationId: identity.configurationId, packageDigest: identity.packageDigest, assembler: identity.assembler, generator, integrity: { digestValid, filesVerified } },
          reason: "The archive's behaviour could not be described.", localInspectCommand: "rig bundle inspect <archive> --json",
        };
      }
    };

    // Detect v2 (pod-aware) vs v1 (legacy)
    if (rawParsed && rawParsed["schema_version"] === 2) {
      const validation = validatePodBundleManifest(rawParsed);
      if (!validation.valid) {
        return c.json({ error: `Invalid v2 manifest: ${validation.errors.join("; ")}`, digestValid }, 200);
      }
      const agents = (rawParsed["agents"] as Array<Record<string, unknown>>).map((a) => ({
        name: a["name"] as string,
        version: (a["version"] as string) ?? "",
        path: a["path"] as string,
      }));
      // Extract integrity from raw manifest
      const integritySection = rawParsed["integrity"] as { algorithm?: string; files?: Record<string, string> } | undefined;
      const podManifest = {
        schemaVersion: 2 as const,
        name: rawParsed["name"] as string,
        version: rawParsed["version"] as string,
        createdAt: rawParsed["created_at"] as string,
        rigSpec: rawParsed["rig_spec"] as string,
        agents,
        integrity: integritySection ? {
          algorithm: integritySection.algorithm ?? "sha256",
          files: integritySection.files ?? {},
        } : undefined,
        // Item 1 / slice-05: surface provenance in normalized camelCase so the
        // /api/bundles/inspect contract is one shape regardless of v1 vs v2
        // (v1 path normalizes through normalizeLegacyBundleManifest below).
        // Field is optional; undefined when bundle has no provenance.
        provenance: normalizeProvenanceBlock(rawParsed["provenance"]),
        configuration: typeof (rawParsed["configuration"] as { id?: unknown } | undefined)?.id === "string"
          ? rawParsed["configuration"] as { id: string; preset?: string } : undefined,
        assembler: typeof (rawParsed["assembler"] as { openrigVersion?: unknown } | undefined)?.openrigVersion === "string"
          ? rawParsed["assembler"] as { openrigVersion: string; commit?: string } : undefined,
        // Item 2 / slice-05: surface compatibility normalized to camelCase
        // (same single-contract reason as provenance above). v1 already
        // surfaces via the normalizer at the end of this handler.
        compatibility: normalizeCompatibilityBlock(rawParsed["compatibility"]),
        preconditions: normalizePreconditionsBlock(rawParsed["preconditions"]),
        // Item 6 / Checkpoint 7.5 / QA-20260601 C1 repair: surface the 5
        // cross-primitive blocks normalized to camelCase so /inspect's
        // contract carries the same shape v1's normalizer already
        // surfaces. Raw YAML keys are snake_case; expose camelCase to
        // match the rest of the v2 inspect contract.
        skills: Array.isArray(rawParsed["skills"])
          ? (rawParsed["skills"] as unknown[]).filter((s): s is string => typeof s === "string")
          : undefined,
        plugins: Array.isArray(rawParsed["plugins"])
          ? (rawParsed["plugins"] as Array<Record<string, unknown>>).filter((p) => p && typeof p === "object")
          : undefined,
        workflowSpecs: Array.isArray(rawParsed["workflow_specs"])
          ? (rawParsed["workflow_specs"] as unknown[]).filter((s): s is string => typeof s === "string")
          : undefined,
        contextPacks: Array.isArray(rawParsed["context_packs"])
          ? (rawParsed["context_packs"] as unknown[]).filter((s): s is string => typeof s === "string")
          : undefined,
        agentImages: Array.isArray(rawParsed["agent_images"])
          ? (rawParsed["agent_images"] as unknown[]).filter((s): s is string => typeof s === "string")
          : undefined,
        project: rawParsed["project"] && typeof rawParsed["project"] === "object" && !Array.isArray(rawParsed["project"])
          ? rawParsed["project"] as { id: string; path: string }
          : undefined,
      };
      const integrityCompat = integritySection ? {
        schemaVersion: 2,
        name: podManifest.name,
        version: podManifest.version,
        createdAt: podManifest.createdAt,
        rigSpec: podManifest.rigSpec,
        packages: [],
        integrity: { algorithm: "sha256" as const, files: integritySection.files ?? {} },
      } : undefined;
      const integrityResult = integrityCompat
        ? verifyIntegrity(tmpDir, integrityCompat, bundleIo.fsOps.integrity)
        : { passed: false, mismatches: [], missing: [], extra: [], errors: ["no integrity section"] };
      const identity = bundleBuildIdentity(podManifest, archiveHash);
      const behaviour = describeBehaviour(identity, integrityResult.passed);
      return c.json({ ...identity, manifest: podManifest, digestValid, integrityResult, behaviour }, 200);
    }

    const manifest = normalizeBundleManifest(parseBundleManifest(manifestYaml));
    const integrityResult = manifest.integrity
      ? verifyIntegrity(tmpDir, manifest, bundleIo.fsOps.integrity)
      : { passed: false, mismatches: [], missing: [], extra: [], errors: ["no integrity section"] };
    const identity = bundleBuildIdentity(manifest, archiveHash);
    const behaviour = describeBehaviour(identity, integrityResult.passed);
    return c.json({ ...identity, manifest, digestValid, integrityResult, behaviour }, 200);
  } catch (err) {
    return c.json({ error: (err as Error).message }, 500);
  } finally {
    bundleIo.writer.removeTree(tmpDir);
  }
});

// GET /api/bundles/history — Item 4 / slice-05 Checkpoint 5.2
// Returns the install audit JSONL records (optionally filtered by rig name
// and / or since timestamp). Read-only — no audit-write side effects.
// Empty audit file returns []. Reader fails-open on malformed JSONL lines
// (forward-compat with future record-shape evolutions).
bundleRoutes.get("/history", (c) => {
  const { bundleIo } = getDeps(c);
  const rig = c.req.query("rig");
  const since = c.req.query("since");
  const reader = new BundleAuditReader({
    opts: { auditPath: bundleAuditPath() },
    fsOps: bundleIo.fsOps.audit,
  });
  const records = reader.list({
    rig: typeof rig === "string" && rig.length > 0 ? rig : undefined,
    since: typeof since === "string" && since.length > 0 ? since : undefined,
  });
  return c.json({ records, total: records.length }, 200);
});

// POST /api/bundles/install — reuses full bootstrap lifecycle
bundleRoutes.post("/install", async (c) => {
  const { bootstrapOrchestrator, bootstrapRepo, eventBus, rigRepo, tmuxAdapter, bundleIo } = getDeps(c);
  const body: Record<string, unknown> = await c.req.json<Record<string, unknown>>().catch(() => ({}));
  const bundlePath = typeof body["bundlePath"] === "string" ? body["bundlePath"] : "";
  const plan = body["plan"] === true;
  const autoApprove = body["autoApprove"] === true;
  const nonInterruptive = typeof body["nonInterruptive"] === "boolean" ? body["nonInterruptive"] : undefined;
  const targetRoot = typeof body["targetRoot"] === "string" ? body["targetRoot"] : undefined;
  const cwdOverride = typeof body["cwdOverride"] === "string" ? body["cwdOverride"] : undefined;
  // Item 2 / slice-05 Checkpoint 3.3: install-time compatibility check inputs
  const skipVersionCheck = body["skipVersionCheck"] === true;
  const clientCliVersion = typeof body["cliVersion"] === "string" ? body["cliVersion"] : undefined;
  // Item 3 / slice-05 Checkpoint 4.2: install-time conflict check inputs
  const force = body["force"] === true;

  if (!bundlePath) return c.json({ error: "bundlePath is required" }, 400);
  if (!plan && !targetRoot) return c.json({ error: "targetRoot is required for apply mode" }, 400);

  // Concurrency lock — runs BEFORE compat check so the existing 409
  // semantic (concurrent install detection) is preserved verbatim.
  if (!bootstrapOrchestrator.tryAcquire(bundlePath)) {
    return c.json({ error: "Bundle install already in progress", code: "conflict" }, 409);
  }

  try {
  // Item 2 + Item 3 / slice-05: single safe extract pass yields both the
  // bundle manifest (for compat check) and the rig name (for conflict check).
  // This pass also runs the manifest SAFETY validation — the first place
  // rig_spec/project fields are validated on the install path; the bundle
  // source resolver validates them again later — so it runs unconditionally:
  // --skip-version-check and --force override the Item-2 compat check and
  // the Item-3 conflict check, not the safety validation.
  let installMeta: { bundleManifest: BundleManifestInput; rigName: string | undefined };
  try {
    installMeta = await extractInstallTimeMetadata(bundleIo, bundlePath);
  } catch (err) {
    return c.json({
      error: "Bundle install pre-check could not run (extraction failed)",
      detail: (err as Error).message,
      resolutions: [
        "confirm the bundle path is correct and the archive is readable",
        "--skip-version-check and --force skip the compatibility and conflict checks; the manifest safety check always runs",
      ],
    }, 400);
  }

  if (!skipVersionCheck && installMeta) {
    const compatibility = normalizeCompatibilityBlock(installMeta.bundleManifest["compatibility"]);
    const failures = checkBundleCompatibility(compatibility, getDaemonVersion(), clientCliVersion);
    if (failures) {
      return c.json({
        error: "Bundle compatibility check failed",
        failures,
        resolutions: [
          "upgrade the affected runtime to the required version (recommended)",
          "use a bundle with relaxed minimum requirements",
          "pass --skip-version-check to bypass for an operator-explicit override (NOT recommended for routine use)",
        ],
      }, 400);
    }
  }

  // Item 3 / slice-05 Checkpoint 4.2: install-time conflict check
  // Runs AFTER the compat check + BEFORE bootstrap delegation. Mismatch
  // returns a 400 with the 3-part error shape (error + conflicts[] +
  // resolutions[]). Operator override via --force (request body force=true).
  // The check fails CLOSED on extraction failure (handled above) and
  // fail-OPEN on missing rig name in the bundle (no rig name to compare).
  if (!force && installMeta && rigRepo) {
    const context = bootstrapOrchestrator.bundleInstallFacts.contextOf(installMeta.rigName ?? "", {
      name: typeof installMeta.bundleManifest.name === "string" ? installMeta.bundleManifest.name : (installMeta.rigName ?? ""),
      version: typeof installMeta.bundleManifest.version === "string" ? installMeta.bundleManifest.version : null,
      source: bundlePath,
    }, lifecycleHeldOf(tmuxAdapter));
    const runningRigs = context.existing.filter(rig => rig.state === "running");
    const report = detectBundleConflicts({
      bundleRigName: installMeta.rigName ?? "",
      runningRigs,
    });
    if (report.hasConflicts) {
      return c.json({
        error: "Bundle install conflict check failed",
        status: "not_attempted",
        detail: bundleInstallContextLines(context).slice(0, context.existing.length + 1).join("\n"),
        bundleInstall: context,
        conflicts: report.conflicts,
        resolutions: context.resolutions,
      }, 400);
    }
  }

  if (plan) {
    // Plan mode: no run lifecycle
    try {
      const result = await bootstrapOrchestrator.bootstrap({
        mode: "plan", sourceRef: bundlePath, sourceKind: "rig_bundle", cwdOverride, skipVersionCheck, cliVersion: clientCliVersion,
      });
      if (result.status === "planned") {
        eventBus.emit({ type: "bootstrap.planned", runId: result.runId, sourceRef: bundlePath, stages: result.stages.length });
        return c.json(result, 200);
      }
      // Plan failed — structured mapping (same as bootstrap plan route)
      eventBus.emit({ type: "bootstrap.failed", runId: result.runId, sourceRef: bundlePath, error: result.errors[0] ?? "plan failed" });
      const failure = bootstrapFailureResponse(result, "plan");
      return c.json(failure.body, failure.status);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 500);
    }
  }

  // Apply mode: full run lifecycle with bootstrap.started
  const run = bootstrapRepo.createRun("rig_bundle", bundlePath);
  bootstrapRepo.updateRunStatus(run.id, "running");
  eventBus.emit({ type: "bootstrap.started", runId: run.id, sourceRef: bundlePath });

  try {
    const result = await bootstrapOrchestrator.bootstrap({
      mode: "apply", sourceRef: bundlePath, sourceKind: "rig_bundle",
      autoApprove, nonInterruptive, targetRoot, cwdOverride, runId: run.id, skipVersionCheck, cliVersion: clientCliVersion,
    });

    if (result.status === "completed" || result.status === "partial") {
      // A pod-aware (v2) bundle routes its declared skills, plugins, workflow
      // specs, context packs and agent images in bootstrap's pre-launch hook,
      // before any seat launches, and reports the outcome on the result. A
      // legacy v1 bundle has no hook, so it keeps routing after a completed
      // install. Routing never fails the install; failures are reported in
      // routingFailures and the audit.
      const { bundleRouting, ...bootstrapResult } = result;
      const routing: BundleContentRouting | undefined = bundleRouting
        ?? (result.status === "completed" ? await bootstrapOrchestrator.routeBundleContents(bundlePath) : undefined);
      // The hook already put its failures in warnings; the legacy fallback adds its own here.
      const warnings = bundleRouting ? (result.warnings ?? []) : [...(result.warnings ?? []), ...routingFailureWarnings(routing)];
      const responseBody = routing ? { ...bootstrapResult, ...routing, warnings } : { ...bootstrapResult, warnings };
      if (result.status === "completed") {
        eventBus.emit({ type: "bootstrap.completed", runId: result.runId, rigId: result.rigId!, sourceRef: bundlePath });
      } else {
        const ok = result.stages.filter((s: { status: string }) => s.status === "ok").length;
        const fail = result.stages.filter((s: { status: string }) => s.status === "failed" || s.status === "blocked").length;
        eventBus.emit({ type: "bootstrap.partial", runId: result.runId, sourceRef: bundlePath, rigId: result.rigId, completed: ok, failed: fail });
      }
      writeInstallAudit({
        auditFsOps: bundleIo.fsOps.audit,
        bundlePath, outcome: result.status === "completed" ? "success" : "partial", targetRigId: result.rigId,
        targetRigName: installMeta?.rigName, cliVersion: clientCliVersion,
        bundleManifest: installMeta?.bundleManifest,
        routingFailures: routing?.routingFailures,
      });
      return c.json(responseBody, result.status === "completed" ? 201 : 200);
    }
    eventBus.emit({ type: "bootstrap.failed", runId: result.runId, sourceRef: bundlePath, error: result.errors[0] ?? "failed" });
    // The pre-launch hook may have routed contents before a later failure; the result carries what it did.
    writeInstallAudit({
      auditFsOps: bundleIo.fsOps.audit,
      bundlePath, outcome: "failed",
      targetRigName: installMeta?.rigName, cliVersion: clientCliVersion,
      bundleManifest: installMeta?.bundleManifest,
      routingFailures: result.bundleRouting?.routingFailures,
    });
    const failure = bootstrapFailureResponse(result, "apply");
    return c.json(failure.body, failure.status);
  } catch (err) {
    bootstrapRepo.updateRunStatus(run.id, "failed");
    eventBus.emit({ type: "bootstrap.failed", runId: run.id, sourceRef: bundlePath, error: (err as Error).message });
    writeInstallAudit({
      auditFsOps: bundleIo.fsOps.audit,
      bundlePath, outcome: "failed",
      targetRigName: installMeta?.rigName, cliVersion: clientCliVersion,
      bundleManifest: installMeta?.bundleManifest,
    });
    return c.json({ runId: run.id, status: "failed", error: (err as Error).message }, 500);
  }
  } finally { bootstrapOrchestrator.release(bundlePath); }
});
