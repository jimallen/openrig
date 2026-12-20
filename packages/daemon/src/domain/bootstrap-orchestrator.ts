// TODO: AS-T12 — migrate to pod-aware bundle source resolver
import { type BundleInstallFacts, type PackageInstallService, type FsOps, resolvePackage, type ResolveResult, type LegacyBundleSourceResolver as BundleSourceResolver, type BundleResolvedSource, type PodBundleSourceResolver, type BundleIo, normalizeCompatibilityBlock, parsePodBundleManifest, checkBundleCompatibility, type CompatibilityFailure, routingFailureWarnings, bundleRoutingFailed, type BundleContentRouting, bundleInstallContextLines, isExistingBundleTarget, type BundleInstallContext, type BundleInstallPolicy, type BundleConflict, earlyBundleConflict, legacyBundleInstallContext, needsEarlyBundleConflictCheck, refuseLegacyBundleBeforeInstall, refuseRunningPodBundleBeforeWrite } from "./bundle/ports.js";
import type { RigRepository } from "./rig-repository.js";
import { makeRunningSessionCounter, lifecycleHeldOf, goneGenerationRefusal, setOff, type RunningNameFacts, type LifecycleHeld } from "./running-name-guard.js";
import type { SeatInventory } from "./node-inventory.js";
import { shellWord } from "./active-occupant.js";
import { applyProjectRig, prepareProjectRigWorkspaces, PROJECT_RIG_WORKSPACES, flatSpecProjectRigError, type ProjectRigFiles } from "./project-rig.js";
import { DEFAULT_SETTINGS, type SettingsReader } from "./user-settings/ports.js";
import { nonInterruptiveSummary } from "./non-interruptive.js";
import nodePath from "node:path";
import type { LegacyRigSpec as RigSpec } from "./legacy-rigspec-types.js"; // TODO: AS-T08b — migrate to pod-aware RigSpec
import { LegacyRigSpecCodec as RigSpecCodec } from "./rigspec-codec.js"; // TODO: AS-T08b — migrate to pod-aware RigSpec
import { LegacyRigSpecSchema as RigSpecSchema } from "./rigspec-schema.js"; // TODO: AS-T08b — migrate to pod-aware RigSpec
import { hasDeclaredConfiguration, upApplicability } from "./up-applicability.js";
import type { BootstrapRepository } from "./bootstrap-repository.js";
import type { RuntimeVerifier } from "./runtime-verifier.js";
import type { RequirementsProbeRegistry, RequirementSpec } from "./requirements-probe.js";
import type { ExternalInstallPlanner } from "./external-install-planner.js";
import type { ExternalInstallExecutor, TaggedAction } from "./external-install-executor.js";
import type { RigInstantiator } from "./rigspec-instantiator.js";
import type { BootstrapRun, BootstrapStatus } from "./bootstrap-types.js";
import type { BootstrapRuns } from "./bootstrap-runs.js";
import type { HostEnvironment } from "./host-environment.js";
import { getOpenRigInstallCwdError, resolveLaunchCwd } from "./cwd-resolution.js";
import type { RuntimeProbeExec } from "./runtime-probe-failure.js";
import { confirmStoppedGenerations } from "./running-name-guard.js";
import {
  applyDeclaredConfigurationToYaml,
  authoredMappingFromYaml,
  CONFIGURATIONS_FILE,
  ConfigurationError,
  parseDeclaredConfigurations,
  resolveConfiguration,
  type DeclaredConfigurationChoice,
} from "./declared-configuration.js";

/** Bootstrap mode */
export type BootstrapMode = "plan" | "apply";

/** Bootstrap options */
export interface BootstrapOptions {
  mode: BootstrapMode;
  sourceRef: string;
  sourceKind?: string | undefined;
  cwdOverride?: string | undefined;
  autoApprove?: boolean;
  nonInterruptive?: boolean | undefined;
  approvedActionKeys?: string[] | undefined;
  /** Pre-created run ID (route creates run for real-time started event) */
  runId?: string;
  /** Override install target root (required for bundle install apply) */
  targetRoot?: string | undefined;
  /** A project rig whose project already has a stopped rig: "fresh" archives it and
   *  starts a new one; absent, the launch stops and asks (code project_rig_exists). */
  onExisting?: "fresh" | undefined;
  /** OF-32: the spec as the operator named it, when that differs from `sourceRef` (a spec library link,
   *  which `sourceRef` reaches by its real path). Recorded only when it resolves to the same file. */
  specSourceRef?: string;
  /** The operator's explicit override of the bundle's declared minimum versions (workspaces-egy6.10). Absent, a too-new bundle is refused. */
  skipVersionCheck?: boolean;
  /** The calling CLI's version, when the client sends it; absent, the bundle's minimum CLI version is not judged. */
  cliVersion?: string | undefined;
  /** The entry path determines which bundle checks precede bootstrap. */
  bundleInstallPolicy?: BundleInstallPolicy;
  /** HarnessTax 3B.1 (U7): declared configuration choice (`--preset`/`--seat`/`--runtime`) applied in memory
   *  against `<specDir>/configurations.yaml` so `specDir`, `spec_source_path`, `cwd`, and `project_rig` stay exact. */
  configuration?: DeclaredConfigurationChoice;
}

/** Stage result */
export interface BootstrapStageResult {
  stage: string;
  status: "ok" | "blocked" | "skipped" | "failed";
  detail: unknown;
}

/** Full bootstrap result */
export interface BootstrapResult {
  runId: string;
  status: BootstrapStatus;
  stages: BootstrapStageResult[];
  rigId?: RigId;
  errors: string[];
  warnings: string[];
  /** Plan-mode action keys for reviewed approval */
  actionKeys?: string[];
  /** What a pod-aware bundle's pre-launch routing did, when it ran */
  bundleRouting?: BundleContentRouting;
  bundleInstall?: BundleInstallContext;
  /** Resolved configuration ID and preset name when a declared configuration choice was applied. */
  configurationId?: string;
  preset?: string;
}

import type { PodRigInstantiator } from "./rigspec-instantiator.js";
import { rigAdviceHandle } from "./rig-ref.js";
import type { RigId } from "./rig-id.js";
import type { NativeRuntime } from "./runtime.js";
import type { WorkspaceRepository } from "./workspace-repository.js";
import type { ReadResult } from "./files/ports.js";

/** The rig spec file a direct bootstrap reads: its text, or why there is none, in the domain's words. */
export interface BootstrapSpecFile {
  read(path: string): ReadResult<string>;
}

/** How a resolve_spec failure other than a missing spec file is named, from its message. */
function resolveSpecFailureCode(message: string): "parse_error" | "read_error" {
  return message.includes("YAML") || message.includes("parse") ? "parse_error" : "read_error";
}

interface BootstrapOrchestratorDeps {
  /** The installed teams that bear on a bundle install (a8va): startup.ts hands the SQLite adapter. */
  bundleInstallFacts: BundleInstallFacts;
  /** The seat inventory (U12d-3a): the running-name guard reads which seats are confirmed gone. */
  inventory: SeatInventory;
  runningNameFacts: RunningNameFacts;
  /** The workspace repository the project rig's exclude entry is written through (startup.ts hands the node adapter). */
  workspaceRepository: WorkspaceRepository;
  projectRigFiles?: ProjectRigFiles;
  /** The running daemon's version, which a bundle's min_daemon_version is judged against (the composition root hands the node adapter's reader; a test hands the version it chooses). */
  daemonVersion: () => string;
  /** The host's temp directory, where a bundle is unpacked to read its manifest. */
  host: Pick<HostEnvironment, "tempDir" | "homeDir" | "openrigHome" | "environment">;
  /** Runs the preflight's runtime probes (`<runtime> --version`), paired with the describer of their failures; the node adapter in production. */
  preflightExec: RuntimeProbeExec;
  /** Runs the preflight's Codex profile-LOAD probe; the node adapter in production (workspaces-43k2.87). */
  preflightCodexProfileProbe?: import("./provider/ports.js").CodexProfileProbe | undefined;
  bootstrapRepo: BootstrapRepository;
  /** The run lifecycle (workspaces-43k2.43): every run settles through it, once, with its event. */
  bootstrapRuns: BootstrapRuns;
  runtimeVerifier: RuntimeVerifier;
  probeRegistry: RequirementsProbeRegistry;
  installPlanner: ExternalInstallPlanner;
  installExecutor: ExternalInstallExecutor;
  packageInstallService: PackageInstallService;
  rigInstantiator: RigInstantiator;
  fsOps: FsOps;
  /** The rig spec a direct bootstrap reads, as read or why not (nothing there, or a refusal); the composition root hands the node adapter. */
  specFile: BootstrapSpecFile;
  bundleSourceResolver: BundleSourceResolver | null;
  podInstantiator?: PodRigInstantiator | undefined;
  podBundleSourceResolver?: PodBundleSourceResolver;
  serviceOrchestrator?: import("./service-orchestrator.js").ServiceOrchestrator;
  /** The rig repository (workspaces-yn3o.2): handed in on the same connection, never built from a database handle in the domain. */
  rigRepo: RigRepository;
  /** Routes a bundle's declared contents; startup wires it to rescan the live context-pack library. */
  routeBundleContents?: (bundlePath: string) => Promise<BundleContentRouting>;
  /** The bundle context's file and archive I/O, built by the composition root (workspaces-egy6.1). */
  bundleIo: BundleIo;
  /** The daemon's settings (launch.non_interruptive); DEFAULT_SETTINGS when absent (workspaces-6ul). */
  settings?: SettingsReader;
}

/** Generates a deterministic action key for plan->apply identity */
function actionKey(actionKind: string, subjectType: string | null, subjectName: string): string {
  return `${actionKind}:${subjectType ?? ""}:${subjectName}`;
}

/**
 * Top-level bootstrap workflow. Composes all Phase 5 services into a staged pipeline.
 * Transactional by stage, not globally atomic.
 */
export class BootstrapOrchestrator {
  private deps: BootstrapOrchestratorDeps;
  readonly bundleInstallFacts: BundleInstallFacts;
  readonly bundleIo: BundleIo;
  readonly daemonVersion: () => string;
  private activeLocks: Set<string> = new Set();

  /** Try to acquire the lock for a sourceRef. Returns false if already locked. */
  tryAcquire(sourceRef: string): boolean {
    const key = nodePath.resolve(sourceRef);
    if (this.activeLocks.has(key)) return false;
    this.activeLocks.add(key);
    return true;
  }

  /** Release the lock for a sourceRef. */
  release(sourceRef: string): void {
    this.activeLocks.delete(nodePath.resolve(sourceRef));
  }

  constructor(deps: BootstrapOrchestratorDeps) {
    this.deps = deps;
    this.bundleInstallFacts = deps.bundleInstallFacts;
    this.bundleIo = deps.bundleIo;
    this.daemonVersion = deps.daemonVersion;
  }

  /** Evaluate the named entry path's early running-team check before a run is started. */
  bundleConflictPrecheck(input: {
    policy: BundleInstallPolicy; force: boolean; rigName: string; offered: BundleInstallContext["offered"];
    factsAvailable: boolean; lifecycleHeld: () => LifecycleHeld | undefined;
  }): { error: string; status: "not_attempted"; detail: string; bundleInstall: BundleInstallContext; conflicts: BundleConflict[]; resolutions: string[] } | null {
    if (!needsEarlyBundleConflictCheck(input.policy, input.force, input.factsAvailable)) return null;
    const context = this.bundleInstallFacts.contextOf(input.rigName, input.offered, input.lifecycleHeld());
    const report = earlyBundleConflict(input.rigName, context);
    if (report === null) return null;
    return {
      error: "Bundle install conflict check failed", status: "not_attempted",
      detail: bundleInstallContextLines(context).slice(0, context.existing.length + 1).join("\n"),
      bundleInstall: context, conflicts: report.conflicts, resolutions: context.resolutions,
    };
  }

  /** Route a bundle's declared skills, plugins, workflow specs, context packs and agent images. Never throws. */
  async routeBundleContents(bundlePath: string): Promise<BundleContentRouting> {
    try {
      // Routing needs the files context's file system, which only the composition root holds: an orchestrator built without the
      // routing dependency says so instead of routing through an invented file system.
      if (!this.deps.routeBundleContents) return { routingFailures: [{ kind: "bundle", error: "bundle routing is not wired into this orchestrator" }] };
      return await this.deps.routeBundleContents(bundlePath);
    } catch (err) {
      return bundleRoutingFailed(err);
    }
  }

  /** An apply run the caller holds before the bootstrap starts: recorded as running with its `bootstrap.started` event. */
  startRun(sourceKind: string, sourceRef: string): BootstrapRun {
    return this.deps.bootstrapRuns.start(sourceKind, sourceRef);
  }

  /** Settles a run the caller started as failed, unless it already settled; false when its outcome already stands. */
  failRun(run: BootstrapRun, error: string): boolean {
    return this.deps.bootstrapRuns.fail(run, error);
  }

  /** Runs the bootstrap and settles its run once (workspaces-43k2.43): the run's outcome and its event commit together, a run the
   *  caller started (opts.runId) included. A throw settles the run as failed and is rethrown. */
  async bootstrap(opts: BootstrapOptions): Promise<BootstrapResult> {
    const sourceKind = opts.sourceKind ?? "rig_spec";
    const run = this.runFor(opts, sourceKind);
    let result: BootstrapResult;
    try {
      result = await this.runStages(opts, run);
    } catch (err) {
      this.deps.bootstrapRuns.fail(run, err instanceof Error ? err.message : String(err));
      throw err;
    }
    this.deps.bootstrapRuns.settle(run, result, opts.mode);
    return result;
  }

  private runFor(opts: BootstrapOptions, sourceKind: string): BootstrapRun {
    if (opts.runId) {
      const run = this.deps.bootstrapRepo.getRun(opts.runId);
      if (!run) throw new Error(`bootstrap run ${opts.runId} does not exist`);
      return run;
    }
    return opts.mode === "apply"
      ? this.deps.bootstrapRuns.start(sourceKind, opts.sourceRef)
      : this.deps.bootstrapRuns.open(sourceKind, opts.sourceRef);
  }

  private async runStages(opts: BootstrapOptions, run: BootstrapRun): Promise<BootstrapResult> {
    const { mode, sourceRef } = opts;
    const sourceKind = opts.sourceKind ?? "rig_spec";
    const stages: BootstrapStageResult[] = [];
    const errors: string[] = [];
    const warnings: string[] = [];
    const seqCounter = 1;

    const applicability = upApplicability({ sourceKind, hasConfiguration: hasDeclaredConfiguration(opts.configuration), hasStartupFrom: false, hasHost: false, plan: mode === "plan" });
    if (applicability === "configuration_bundle") {
      const error = "A .rigbundle archive is already built for one configuration; rebuild it with 'rig bundle create --preset/--seat' or pass the source rig spec.";
      stages.push({ stage: "resolve_spec", status: "failed", detail: { code: "configuration_not_applicable", error } });
      return { runId: run.id, status: "failed", stages, errors: [error], warnings };
    }

    // --- Stage 1: RESOLVE_SPEC ---
    let spec: RigSpec;
    let specDir: string;
    let bundleSource: BundleResolvedSource | null = null;
    let bundleTempDir: string | null = null;

    if (sourceKind === "rig_bundle") {
      // Peek at bundle manifest to detect schema version
      let bundleSchemaVersion = 1;
      let versionFailures: CompatibilityFailure[] | null = null;
      const peekDir = this.deps.bundleIo.writer.makeUniqueDirectory(this.deps.host.tempDir(), "bundle-peek-");
      try {
        await this.deps.bundleIo.archive.unpack(sourceRef, peekDir);
        const manifestPath = nodePath.join(peekDir, "bundle.yaml");
        if (this.deps.bundleIo.reader.exists(manifestPath)) {
          const manifestYaml = this.deps.bundleIo.reader.readText(manifestPath);
          const raw: unknown = parsePodBundleManifest(manifestYaml);
          const rawObj = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : null;
          if (rawObj?.["schema_version"] === 2) {
            bundleSchemaVersion = 2;
          }
          // The minimum-version verdict (workspaces-egy6.10): decided here, once, for every path that applies a bundle.
          if (!opts.skipVersionCheck) {
            versionFailures = checkBundleCompatibility(
              normalizeCompatibilityBlock(rawObj ? rawObj["compatibility"] : undefined),
              this.deps.daemonVersion(),
              opts.cliVersion,
            );
          }
        }
      } catch { /* peek failed — fall through to legacy */ }
      finally { try { this.deps.bundleIo.writer.removeTree(peekDir); } catch { /* ignore cleanup failure */ } }

      if (versionFailures) {
        const message = versionFailures.map((f) => f.description).join("; ");
        stages.push({ stage: "resolve_spec", status: "failed", detail: { code: "bundle_version_mismatch", failures: versionFailures, error: message } });
        errors.push(message);
        return { runId: run.id, status: "failed", stages, errors, warnings };
      }

      if (bundleSchemaVersion === 2 && this.deps.podBundleSourceResolver) {
        try {
          const podSource = await this.deps.podBundleSourceResolver.resolve(sourceRef);
          const rawYaml = this.deps.fsOps.readFile(podSource.specPath);
          specDir = nodePath.dirname(podSource.specPath);
          let installRoot: string | undefined;
          const podBundleTempDir = podSource.tempDir;
          stages.push({ stage: "resolve_spec", status: "ok", detail: { specName: podSource.manifest.name, source: "pod_bundle" } });

          try {
            const parsedSpecRaw: unknown = parsePodBundleManifest(rawYaml);
            const parsedSpec = typeof parsedSpecRaw === "object" && parsedSpecRaw !== null ? (parsedSpecRaw as Record<string, unknown>) : null;
            const parsedSpecName = typeof parsedSpec?.["name"] === "string" ? parsedSpec["name"] : "";
            const context = this.bundleInstallFacts.contextOf(parsedSpecName, {
              name: podSource.manifest.name, version: podSource.manifest.version, source: sourceRef,
            }, lifecycleHeldOf(typeof this.deps.podInstantiator?.runtimePorts === "function" ? this.deps.podInstantiator.runtimePorts().tmuxAdapter : undefined));
            // The refusal's own ways forward replace the context's "retry to replace the stopped team" for a crashed team (plan and apply).
            let goneResolutions: string[] | null = null;
            let goneRigIds: ReadonlySet<string> = new Set();
            if (context.existing.length > 0) {
              const lines = bundleInstallContextLines(context);
              if (refuseRunningPodBundleBeforeWrite(opts.bundleInstallPolicy ?? "local_bootstrap", mode, context)) {
                const message = [...lines, "No bundle files were written and no team was created or launched."].join("\n");
                stages.push({ stage: "import_rig", status: "failed", detail: { code: "rig_name_running", message } });
                return { runId: run.id, status: "failed", stages, errors: [message], warnings, bundleInstall: context };
              }
              // OF-287: a crashed team (rows still `running`, every terminal gone) is resumed or archived by the operator, never
              // replaced by a plain import. Apply refuses here, before any install file is touched, with the instantiator's own
              // text and only its own ways forward (the context's "retry to replace the stopped team" would refuse again);
              // plan says the same thing as a warning, so it does not promise a replacement apply will refuse.
              const trimmedTargetRoot = opts.targetRoot?.trim();
              const requestedTargetRoot = trimmedTargetRoot !== undefined && trimmedTargetRoot.length > 0 ? trimmedTargetRoot : undefined;
              if (opts.onExisting !== "fresh") {
                const repo = this.deps.rigRepo;
                const refusal = goneGenerationRefusal(this.deps.runningNameFacts, repo, parsedSpecName,
                  repo.findUnarchivedRigsByName(parsedSpecName).map((rig) => rig.id),
                  { targetRoot: requestedTargetRoot ? nodePath.resolve(requestedTargetRoot) : undefined, canonicalTargetRoot: requestedTargetRoot ? realOfNearestExisting(this.deps.bundleIo.reader, requestedTargetRoot) : undefined,
                    installRootOf: (rigId) => repo.getRigInstallRoot(rigId) });
                if (refusal && mode === "plan") {
                  goneRigIds = new Set([refusal.rigId]);
                  warnings.push(`Apply would refuse this install: ${refusal.message}`);
                  goneResolutions = refusal.resolutions;
                } else if (refusal) {
                  stages.push({ stage: "import_rig", status: "failed", detail: { code: "generation_unconfirmed", message: refusal.message } });
                  return { runId: run.id, status: "failed", stages, errors: [refusal.message], warnings: [...warnings, ...refusal.resolutions], bundleInstall: { ...context, resolutions: refusal.resolutions } };
                }
              }
              warnings.push(...bundleInstallContextLines(context, mode === "plan" && !goneResolutions, goneRigIds));
              if (goneResolutions) warnings.push(...goneResolutions);
            }
            // Reject service-backed bundles — services require a stable source directory
            try {
              const parsed: unknown = parsePodBundleManifest(rawYaml);
              if (typeof parsed === "object" && parsed !== null && "services" in parsed && parsed.services && typeof parsed.services === "object") {
                const msg = "Service-backed rigs cannot be launched from .rigbundle archives. The services block requires a stable source directory. Use the source directory path instead: rig up <path/to/rig.yaml>";
                stages.push({ stage: "resolve_spec", status: "failed", detail: { code: "services_unsupported", error: msg } });
                errors.push(msg);
                return { runId: run.id, status: "failed" as BootstrapStatus, stages, errors, warnings };
              }
            } catch { /* YAML parse failure — let handlePodAwareSpec deal with it */ }

            // Bundle apply requires a persistent target root: launching from the temp
            // extraction removed in the finally below leaves `cwd: "."`, the spec dir,
            // and agent refs pointing at a deleted directory (workspaces-pocg.41 / F604).
            if (opts.mode === "apply") {
              const trimmedTargetRoot = opts.targetRoot?.trim();
              if (!trimmedTargetRoot) {
                const msg = "targetRoot is required for bundle apply mode";
                stages.push({ stage: "resolve_spec", status: "failed", detail: { code: "target_root_required", error: msg } });
                errors.push(msg);
                return { runId: run.id, status: "failed" as BootstrapStatus, stages, errors, warnings };
              }
              const targetRoot = nodePath.resolve(trimmedTargetRoot);
              const replacingOwnTarget = isExistingBundleTarget(this.deps.bundleIo.reader, context, targetRoot, this.deps.rigRepo);
              const tmux = typeof this.deps.podInstantiator?.runtimePorts === "function" ? this.deps.podInstantiator.runtimePorts().tmuxAdapter : undefined;
              if (replacingOwnTarget && tmux?.probeSession) {
                // The instantiator repeats this under its name lock. This early
                // read keeps a known-live or uncertain old session's files intact.
                const stopped = await confirmStoppedGenerations(this.deps.runningNameFacts, this.deps.inventory, context.existing.map(rig => rig.rigId), tmux.probeSession.bind(tmux), lifecycleHeldOf(tmux));
                if (!stopped.ok) {
                  const message = `Could not confirm the existing team is stopped: ${stopped.reason}. No target files were written and no team was created.`;
                  stages.push({ stage: "import_rig", status: "failed", detail: { code: "generation_unconfirmed", message } });
                  return { runId: run.id, status: "failed", stages, errors: [message], warnings: [...warnings, ...context.resolutions], bundleInstall: context };
                }
              }
              const materialized = this.deps.bundleIo.installer.materialize(podSource.tempDir, targetRoot, replacingOwnTarget);
              if (!materialized.ok) {
                const shown = materialized.conflicts.slice(0, 10).join(", ");
                const more = materialized.conflicts.length > 10 ? ` (and ${String(materialized.conflicts.length - 10)} more)` : "";
                const msg = `Install target ${targetRoot} already has different content at bundle path(s): ${shown}${more}. Nothing was written. Choose an empty or dedicated --target directory.`;
                stages.push({ stage: "resolve_spec", status: "failed", detail: { code: "target_conflict", error: msg, conflicts: materialized.conflicts } });
                errors.push(msg);
                return { runId: run.id, status: "failed" as BootstrapStatus, stages, errors, warnings };
              }
              if (materialized.backupPath) warnings.push(`Existing target files were preserved at ${materialized.backupPath} before installing the replacement. Unrelated target files were kept.`);
              installRoot = this.deps.bundleIo.reader.nativeRealPath(targetRoot);
              specDir = nodePath.dirname(nodePath.join(targetRoot, podSource.manifest.rigSpec));
              warnings.push(`Bundle files are installed in ${targetRoot}; a later launch failure does not remove them.`);
            }

            const result = await this.handlePodAwareSpec(opts, run, rawYaml, specDir, stages, errors, warnings, installRoot);
            const resolutions = goneResolutions ?? context.resolutions;
            if (mode === "apply" && result.status === "failed") result.warnings.push(...resolutions);
            return { ...result, bundleInstall: { ...context, resolutions: mode === "apply" && result.status === "completed" ? [] : resolutions } };
          } finally {
            if (podBundleTempDir) this.deps.podBundleSourceResolver.cleanup(podBundleTempDir);
          }
        } catch (err) {
          const msg = (err as Error).message;
          stages.push({ stage: "resolve_spec", status: "failed", detail: { code: "bundle_error", error: msg } });
          errors.push(msg);
          return { runId: run.id, status: "failed", stages, errors, warnings };
        }
      }

      // Legacy v1 bundle path
      if (!this.deps.bundleSourceResolver) {
        throw new Error("BundleSourceResolver required for rig_bundle source kind");
      }
      try {
        bundleSource = await this.deps.bundleSourceResolver.resolve(sourceRef);
        bundleTempDir = bundleSource.tempDir;
        specDir = nodePath.dirname(bundleSource.specPath);
        const rawYaml = this.deps.fsOps.readFile(bundleSource.specPath);
        const raw = RigSpecCodec.parse(rawYaml);
        const validation = RigSpecSchema.validate(raw);
        if (!validation.valid) {
          stages.push({ stage: "resolve_spec", status: "failed", detail: { code: "validation_failed", errors: validation.errors } });
          return { runId: run.id, status: "failed", stages, errors: validation.errors, warnings };
        }
        const flatProjectRig = flatSpecProjectRigError(raw);
        if (flatProjectRig) {
          stages.push({ stage: "resolve_spec", status: "failed", detail: { code: "project_rig", error: flatProjectRig } });
          return { runId: run.id, status: "failed", stages, errors: [flatProjectRig], warnings };
        }
        if (opts.mode === "apply" && !opts.targetRoot?.trim()) {
          if (bundleTempDir) this.deps.bundleSourceResolver.cleanup(bundleTempDir);
          const msg = "targetRoot is required for bundle apply mode";
          stages.push({ stage: "resolve_spec", status: "failed", detail: { code: "target_root_required", error: msg } });
          errors.push(msg);
          return { runId: run.id, status: "failed", stages, errors, warnings };
        }
        spec = this.resolveLegacyNodeCwds(RigSpecSchema.normalize(raw), specDir, opts.cwdOverride);
        stages.push({ stage: "resolve_spec", status: "ok", detail: { specName: spec.name, specVersion: spec.schemaVersion, source: "rig_bundle" } });
      } catch (err) {
        const msg = (err as Error).message;
        stages.push({ stage: "resolve_spec", status: "failed", detail: { code: "bundle_error", error: msg } });
        errors.push(msg);
        return { runId: run.id, status: "failed", stages, errors, warnings };
      }
    } else {
      // Direct rig_spec path — detect format BEFORE legacy validation
      try {
        specDir = nodePath.dirname(nodePath.resolve(sourceRef));
        const read = this.deps.specFile.read(nodePath.resolve(sourceRef));
        if (read.kind === "unreadable") {
          const msg = read.message;
          stages.push({ stage: "resolve_spec", status: "failed", detail: { code: read.absent ? "file_not_found" : resolveSpecFailureCode(msg), error: msg } });
          errors.push(msg);
          return { runId: run.id, status: "failed", stages, errors, warnings };
        }
        const rawYaml = read.value;
        const raw = RigSpecCodec.parse(rawYaml) as Record<string, unknown> | null;

        // Pod-aware format detection: if has pods[], delegate to PodRigInstantiator
        if (raw && Array.isArray(raw["pods"]) && this.deps.podInstantiator) {
          let effectiveYaml = rawYaml;
          let chosenConfig: { configurationId: string; preset?: string } | undefined;
          if (opts.configuration && hasDeclaredConfiguration(opts.configuration)) {
            const configPath = nodePath.join(specDir, CONFIGURATIONS_FILE);
            if (!this.deps.fsOps.exists(configPath)) {
              const msg = `This spec has no ${CONFIGURATIONS_FILE} beside ${nodePath.resolve(sourceRef)}; add ${CONFIGURATIONS_FILE} or launch without --preset/--seat/--runtime.`;
              stages.push({ stage: "resolve_spec", status: "failed", detail: { code: "invalid_configuration", error: msg } });
              errors.push(msg);
              return { runId: run.id, status: "failed", stages, errors, warnings };
            }
            try {
              const declared = parseDeclaredConfigurations(this.deps.fsOps.readFile(configPath), configPath);
              const chosen = resolveConfiguration(declared, authoredMappingFromYaml(rawYaml), opts.configuration);
              effectiveYaml = applyDeclaredConfigurationToYaml(rawYaml, declared, chosen);
              chosenConfig = { configurationId: chosen.configurationId, ...(chosen.preset ? { preset: chosen.preset } : {}) };
            } catch (err) {
              const msg = err instanceof ConfigurationError ? err.message : (err instanceof Error ? err.message : String(err));
              stages.push({ stage: "resolve_spec", status: "failed", detail: { code: "invalid_configuration", error: msg } });
              errors.push(msg);
              return { runId: run.id, status: "failed", stages, errors, warnings };
            }
          }
          const podResult = await this.handlePodAwareSpec(opts, run, effectiveYaml, specDir, stages, errors, warnings, undefined, this.recordedSpecSource(opts));
          return chosenConfig ? { ...podResult, ...chosenConfig } : podResult;
        }

        // Legacy path: validate as flat-node spec
        const validation = RigSpecSchema.validate(raw);
        if (!validation.valid) {
          stages.push({ stage: "resolve_spec", status: "failed", detail: { code: "validation_failed", errors: validation.errors } });
          return { runId: run.id, status: "failed", stages, errors: validation.errors, warnings };
        }
        const flatProjectRig = flatSpecProjectRigError(raw);
        if (flatProjectRig) {
          stages.push({ stage: "resolve_spec", status: "failed", detail: { code: "project_rig", error: flatProjectRig } });
          return { runId: run.id, status: "failed", stages, errors: [flatProjectRig], warnings };
        }
        spec = this.resolveLegacyNodeCwds(RigSpecSchema.normalize(raw), specDir, opts.cwdOverride);
        const cwdError = spec.nodes
          .map((node) => getOpenRigInstallCwdError(node.cwd ?? specDir, opts.cwdOverride))
          .find((error): error is string => Boolean(error));
        if (cwdError) {
          stages.push({ stage: "resolve_spec", status: "failed", detail: { code: "invalid_cwd", error: cwdError } });
          return { runId: run.id, status: "failed", stages, errors: [cwdError], warnings };
        }
        stages.push({ stage: "resolve_spec", status: "ok", detail: { specName: spec.name, specVersion: spec.schemaVersion } });
      } catch (err) {
        const msg = (err as Error).message;
        const code = resolveSpecFailureCode(msg);
        stages.push({ stage: "resolve_spec", status: "failed", detail: { code, error: msg } });
        errors.push(msg);
        return { runId: run.id, status: "failed", stages, errors, warnings };
      }
    }

    // Wrap remaining stages in try/finally for bundle temp cleanup (legacy path)
    try { return await this.executeStages(opts, run, spec, specDir, bundleSource, stages, errors, warnings, seqCounter); }
    finally { if (bundleTempDir && this.deps.bundleSourceResolver) this.deps.bundleSourceResolver.cleanup(bundleTempDir); }
  }

  private async executeStages(
    opts: BootstrapOptions,
    run: { id: string },
    spec: RigSpec,
    specDir: string,
    bundleSource: BundleResolvedSource | null,
    stages: BootstrapStageResult[],
    errors: string[],
    warnings: string[],
    seqCounter: number,
  ): Promise<BootstrapResult> {
    const { mode, autoApprove, approvedActionKeys } = opts;

    // workspaces-jo8mm (Jim ruling 2 of 7): check a legacy (schema 1) bundle's rig name through the shared entry-policy
    // service before any external install or package write runs (inside the caller's try/finally so bundleTempDir is cleaned up).
    if (bundleSource !== null && mode === "apply") {
      const context = this.bundleInstallFacts.contextOf(
        spec.name,
        { name: bundleSource.manifest.name, version: bundleSource.manifest.version, source: opts.sourceRef },
        lifecycleHeldOf(typeof this.deps.podInstantiator?.runtimePorts === "function" ? this.deps.podInstantiator.runtimePorts().tmuxAdapter : undefined),
      );
      const refusal = refuseLegacyBundleBeforeInstall(opts.bundleInstallPolicy ?? "local_bootstrap", mode, context);
      if (refusal === "rig_name_running") {
        const legacyContext = legacyBundleInstallContext(spec.name, context);
        const lines = bundleInstallContextLines(legacyContext);
        const message = [...lines, "No bundle files were written and no team was created or launched."].join("\n");
        stages.push({ stage: "import_rig", status: "failed", detail: { code: "rig_name_running", message } });
        return { runId: run.id, status: "failed", stages, errors: [message], warnings, bundleInstall: legacyContext };
      }
      if (refusal === "rig_name_exists") {
        const legacyContext = legacyBundleInstallContext(spec.name, context);
        const message = `Rig name '${spec.name}' already exists`;
        stages.push({ stage: "import_rig", status: "failed", detail: { ok: false, code: "preflight_failed", errors: [message] } });
        return { runId: run.id, status: "failed", stages, errors: ["Rig import failed: preflight_failed", message], warnings, bundleInstall: legacyContext };
      }
    }

    // --- Stage 2: RESOLVE_PACKAGES ---
    const packageRefs: Set<string> = new Set();
    for (const node of spec.nodes) {
      if (node.packageRefs) {
        for (const ref of node.packageRefs) {
          packageRefs.add(ref);
        }
      }
    }

    const resolvedPackages: Map<string, ResolveResult & { ok: true }> = new Map();
    const unresolvedRefs: string[] = [];

    for (const ref of packageRefs) {
      // Bundle path: lookup in packageRefMap
      if (bundleSource) {
        const bundleResolved = bundleSource.packageRefMap[ref];
        if (bundleResolved) {
          resolvedPackages.set(ref, { ok: true, resolved: bundleResolved });
          continue;
        }
        // Ref not in bundle map — try local resolution as fallback
      }

      // Check for unsupported schemes
      if (ref.includes("github:") || ref.includes("://")) {
        errors.push(`Unsupported package ref scheme: '${ref}'`);
        unresolvedRefs.push(ref);
        continue;
      }

      // Strip local: prefix if present
      const cleanRef = ref.startsWith("local:") ? ref.slice(6) : ref;
      const result = resolvePackage(cleanRef, specDir, this.deps.fsOps);
      if (result.ok) {
        resolvedPackages.set(ref, result);
      } else {
        const errMsg = result.kind === "validation" ? result.errors.join("; ") : result.error;
        errors.push(`Failed to resolve package '${ref}': ${errMsg}`);
        unresolvedRefs.push(ref);
      }
    }

    if (unresolvedRefs.length > 0) {
      stages.push({ stage: "resolve_packages", status: "blocked", detail: { unresolved: unresolvedRefs, errors } });
      return { runId: run.id, status: "failed", stages, errors, warnings };
    }
    stages.push({ stage: "resolve_packages", status: "ok", detail: { resolved: [...resolvedPackages.keys()] } });

    // --- Stage 3: VERIFY_RUNTIMES ---
    const runtimes: Set<string> = new Set(["hc"]);
    for (const node of spec.nodes) {
      if (node.runtime) runtimes.add(node.runtime);
    }

    const verifications = await this.deps.runtimeVerifier.verifyAll([...runtimes]);
    const runtimeBlocked: string[] = [];
    // A runtime that isn't on PATH and one that is but failed its check (for example a probe that didn't answer
    // within its bound) both block, and the summary says which.
    const runtimeNotFound: string[] = [];
    const runtimeFailed: string[] = [];

    for (const v of verifications) {
      if (mode === "apply") {
        this.deps.bootstrapRepo.journalAction(run.id, seqCounter++, "runtime_check", null, v.runtime, v.status === "verified" || v.status === "degraded" ? "completed" : "failed", {
          detailJson: JSON.stringify({ version: v.version, status: v.status, error: v.error }),
        });
      }

      if (v.status === "not_found" || v.status === "error") {
        runtimeBlocked.push(v.runtime);
        if (v.status === "not_found") runtimeNotFound.push(v.runtime);
        else runtimeFailed.push(`Required runtime ${v.runtime} could not be verified: ${v.error ?? "unknown error"}`);
      }
      if (v.status === "degraded") {
        warnings.push(`${v.runtime} is degraded but not blocking`);
      }
      // An accepted hc that is not the tested version verifies with its warning in `error` (RuntimeVerifier.verifyHc).
      if (v.status === "verified" && v.error) {
        warnings.push(v.error);
      }
    }

    if (runtimeBlocked.length > 0 && mode === "apply") {
      stages.push({ stage: "verify_runtimes", status: "blocked", detail: { blocked: runtimeBlocked } });
      if (runtimeNotFound.length > 0) errors.push(`Required runtimes not found: ${runtimeNotFound.join(", ")}`);
      errors.push(...runtimeFailed);
      return { runId: run.id, status: "failed", stages, errors, warnings };
    }
    stages.push({
      stage: "verify_runtimes",
      status: runtimeBlocked.length > 0 ? "blocked" : "ok",
      detail: { verifications: verifications.map((v) => ({ runtime: v.runtime, status: v.status })) },
    });

    // --- Stage 4: PROBE_REQUIREMENTS ---
    const requirementMap: Map<string, RequirementSpec> = new Map();
    for (const [, resolved] of resolvedPackages) {
      const manifest = resolved.resolved.manifest;
      if (manifest.requirements?.cliTools) {
        for (const tool of manifest.requirements.cliTools) {
          const key = `cli_tool:${tool.name}`;
          if (!requirementMap.has(key)) {
            requirementMap.set(key, { name: tool.name, kind: "cli_tool", installHints: tool.installHints });
          }
        }
      }
      if (manifest.requirements?.systemPackages) {
        for (const pkg of manifest.requirements.systemPackages) {
          const key = `system_package:${pkg.name}`;
          if (!requirementMap.has(key)) {
            requirementMap.set(key, { name: pkg.name, kind: "system_package" });
          }
        }
      }
    }

    const uniqueRequirements = [...requirementMap.values()];
    const probeResults = await this.deps.probeRegistry.probeAll(uniqueRequirements);

    for (const probe of probeResults) {
      if (mode === "apply") {
        this.deps.bootstrapRepo.journalAction(run.id, seqCounter++, "requirement_check", probe.kind, probe.name, "completed", {
          detailJson: JSON.stringify({ status: probe.status, detectedPath: probe.detectedPath, version: probe.version }),
        });
      }
    }

    stages.push({
      stage: "probe_requirements",
      status: "ok",
      detail: {
        probed: probeResults.length,
        results: probeResults.map((p) => ({
          name: p.name,
          kind: p.kind,
          status: p.status,
          version: p.version,
          detectedPath: p.detectedPath,
        })),
      },
    });

    // --- Stage 5: BUILD_INSTALL_PLAN ---
    const installPlan = this.deps.installPlanner.planInstalls(probeResults);

    // Check for manual_only blocking
    const hasManualOnly = installPlan.manualOnly.length > 0;

    // Build action keys for plan output
    const allActionKeys: string[] = installPlan.actions.map((a) =>
      actionKey("external_install", a.kind, a.requirementName)
    );

    stages.push({
      stage: "build_install_plan",
      status: hasManualOnly ? "blocked" : "ok",
      detail: {
        autoApprovable: installPlan.autoApprovable.length,
        manualOnly: installPlan.manualOnly.length,
        alreadyInstalled: installPlan.alreadyInstalled.length,
        actions: installPlan.actions.map((a) => ({
          key: actionKey("external_install", a.kind, a.requirementName),
          requirementName: a.requirementName,
          classification: a.classification,
          commandPreview: a.commandPreview,
          provider: a.provider,
        })),
      },
    });

    // *** PLAN MODE STOPS HERE ***
    if (mode === "plan") {
      return { runId: run.id, status: "planned", stages, errors, warnings, actionKeys: allActionKeys };
    }

    // --- APPLY MODE: Check manual_only blocks ---
    if (hasManualOnly) {
      errors.push(`${String(installPlan.manualOnly.length)} manual-only requirements cannot be auto-installed: ${installPlan.manualOnly.map((a) => a.requirementName).join(", ")}`);
      return { runId: run.id, status: "failed", stages, errors, warnings };
    }

    // --- Stage 6: EXECUTE_EXTERNAL_INSTALLS ---
    const taggedActions: TaggedAction[] = installPlan.actions.map((a) => {
      const key = actionKey("external_install", a.kind, a.requirementName);
      let approved = false;
      if (autoApprove && a.classification === "auto_approvable") {
        approved = true;
      } else if (approvedActionKeys?.includes(key)) {
        approved = true;
      }
      return { action: a, approved };
    });

    // Warn for unknown approved keys
    if (approvedActionKeys) {
      const validKeys = new Set(taggedActions.map((t) => actionKey("external_install", t.action.kind, t.action.requirementName)));
      for (const key of approvedActionKeys) {
        if (!validKeys.has(key)) {
          warnings.push(`Unknown approved action key ignored: '${key}'`);
        }
      }
    }

    // Block if external installs exist but none are approved
    const anyApproved = taggedActions.some((t) => t.approved);
    const hasActionableInstalls = taggedActions.some((t) => t.action.classification !== "manual_only" && t.action.commandPreview);
    if (hasActionableInstalls && !anyApproved) {
      errors.push("External installs require approval. Use --yes for auto-approvable actions, or provide approvedActionKeys.");
      stages.push({ stage: "execute_external_installs", status: "blocked", detail: { reason: "no approval provided" } });
      return { runId: run.id, status: "failed", stages, errors, warnings };
    }

    const execSummary = await this.deps.installExecutor.execute(run.id, taggedActions, seqCounter);
    seqCounter += taggedActions.length;

    const hasExecFailures = execSummary.failed.length > 0;
    stages.push({
      stage: "execute_external_installs",
      status: hasExecFailures ? "failed" : "ok",
      detail: { completed: execSummary.completed.length, failed: execSummary.failed.length, skipped: execSummary.skipped.length },
    });

    // --- Stage 7: INSTALL_PACKAGES ---
    let packageInstallFailed = false;
    for (const [ref, resolved] of resolvedPackages) {
      const runtimesForRef: Set<string> = new Set();
      for (const node of spec.nodes) {
        if (node.packageRefs?.includes(ref) && node.runtime) {
          runtimesForRef.add(node.runtime);
        }
      }
      // Install once per runtime that references this package
      const runtimes = runtimesForRef.size > 0 ? [...runtimesForRef] : ["claude-code"];
      for (const rt of runtimes) {
        const runtime = rt as NativeRuntime;
        const outcome = this.deps.packageInstallService.install({
          resolved: resolved.resolved,
          targetRoot: opts.targetRoot ?? specDir,
          runtime,
          allowMerge: true,
          bootstrapId: run.id,
          fsOps: this.deps.fsOps,
        });

        this.deps.bootstrapRepo.journalAction(run.id, seqCounter++, "package_install", runtime, resolved.resolved.manifest.name, outcome.ok ? "completed" : "failed", {
          detailJson: JSON.stringify(outcome),
        });

        if (!outcome.ok) {
          errors.push(`Package install failed for '${ref}' (${runtime}): ${outcome.message}`);
          packageInstallFailed = true;
        }
      }
    }

    stages.push({
      stage: "install_packages",
      status: packageInstallFailed ? "failed" : "ok",
      detail: { installed: resolvedPackages.size },
    });

    // --- Stage 8: IMPORT_RIG ---
    // Skip rig import if package installs failed — a rig without its packages is broken
    if (packageInstallFailed) {
      errors.push("Rig import skipped due to package install failures");
      stages.push({ stage: "import_rig", status: "skipped", detail: { reason: "package install failures" } });
      return { runId: run.id, status: "failed", stages, errors, warnings };
    }

    const nonInterruptive = opts.nonInterruptive ?? ((this.deps.settings ?? DEFAULT_SETTINGS).resolveOne("launch.non_interruptive").value === true);
    const instantiateOutcome = await this.deps.rigInstantiator.instantiate(spec, { nonInterruptive });
    if ((instantiateOutcome.ok || "rigId" in instantiateOutcome) && (nonInterruptive || opts.nonInterruptive === false)) warnings.push(nonInterruptiveSummary(nonInterruptive));

    this.deps.bootstrapRepo.journalAction(run.id, seqCounter, "rig_import", null, spec.name, instantiateOutcome.ok ? "completed" : "failed", {
      detailJson: JSON.stringify(instantiateOutcome),
    });

    if (!instantiateOutcome.ok) {
      errors.push(`Rig import failed: ${instantiateOutcome.code}`);
      stages.push({ stage: "import_rig", status: "failed", detail: instantiateOutcome });
      const finalStatus: BootstrapStatus = hasExecFailures ? "partial" : "failed";
      return { runId: run.id, status: finalStatus, stages, errors, warnings };
    }

    stages.push({ stage: "import_rig", status: "ok", detail: instantiateOutcome.result });
    if (instantiateOutcome.result.warnings?.length) {
      warnings.push(...instantiateOutcome.result.warnings);
    }

    // --- DONE ---
    const finalStatus: BootstrapStatus = hasExecFailures ? "partial" : "completed";

    return {
      runId: run.id,
      status: finalStatus,
      stages,
      rigId: instantiateOutcome.result.rigId,
      errors,
      warnings,
    };
  }

  // -- Pod-aware bootstrap path --

  /** OF-32: the spec source a directly launched rig records: the operator's own spelling (for example a spec
   *  library link) when it resolves to the very file being launched, otherwise the launched path itself. */
  private recordedSpecSource(opts: BootstrapOptions): string {
    const launched = nodePath.resolve(opts.sourceRef);
    const named = opts.specSourceRef ? nodePath.resolve(opts.specSourceRef) : null;
    if (named && named !== launched) {
      try {
        if (this.deps.bundleIo.reader.nativeRealPath(named) === this.deps.bundleIo.reader.nativeRealPath(launched)) return named;
      } catch { /* an unreadable spelling is not recorded */ }
    }
    return launched;
  }

  private async handlePodAwareSpec(
    opts: BootstrapOptions,
    run: { id: string },
    rigSpecYaml: string,
    specDir: string,
    stages: BootstrapStageResult[],
    errors: string[],
    warnings: string[],
    installRoot?: string,
    specSourcePath?: string,
  ): Promise<BootstrapResult> {
    const { mode } = opts;
    const podInstantiator = this.deps.podInstantiator;
    if (!podInstantiator) {
      throw new Error("BootstrapOrchestrator: podInstantiator is required for pod-aware specs");
    }
    const rigRoot = specDir;

    // A project rig runs inside the --cwd project: named after it, one folder per member.
    const projectRig = applyProjectRig(rigSpecYaml, opts.cwdOverride);
    if (projectRig.kind === "error") {
      stages.push({ stage: "resolve_spec", status: "failed", detail: { code: "project_rig", error: projectRig.error } });
      return { runId: run.id, status: "failed", stages, errors: [projectRig.error], warnings };
    }
    if (projectRig.kind === "project_rig") {
      rigSpecYaml = projectRig.rigSpecYaml;
      opts = { ...opts, cwdOverride: undefined };
      // Only stopped rigs: a running one meets the instantiator's running-name refusal.
      const repo = this.deps.rigRepo;
      const countRunning = makeRunningSessionCounter(this.deps.runningNameFacts, this.deps.inventory, lifecycleHeldOf(typeof podInstantiator.runtimePorts === "function" ? podInstantiator.runtimePorts().tmuxAdapter : undefined));
      const existing = repo.findUnarchivedRigsByName(projectRig.rigName);
      if (existing.length > 0 && existing.every((rig) => countRunning(rig.id) === 0)) {
        // A same-named rig whose seats work elsewhere belongs to another project: neither
        // resume nor fresh may touch it from here.
        // Real path of the nearest existing ancestor, so a missing seat folder still compares
        // in the same spelling as its project (macOS /var vs /private/var).
        const real = (p: string) => realOfNearestExisting(this.deps.bundleIo.reader, p);
        const ownRoot = nodePath.join(real(projectRig.projectRoot), PROJECT_RIG_WORKSPACES) + nodePath.sep;
        // A rig counts as this project's only when it has seats and every seat records a
        // folder in this project's .workspaces; no seats, or a seat with no folder, is unknown.
        const foreign = existing.flatMap((rig) => {
          const nodes = repo.getRig(rig.id)?.nodes ?? [];
          if (nodes.length === 0) return [{ rigId: rig.id, cwd: "no seats recorded" }];
          return nodes
            .filter((node) => !node.cwd || !(real(node.cwd) + nodePath.sep).startsWith(ownRoot))
            .map((node) => ({ rigId: rig.id, cwd: node.cwd ?? "no folder recorded" }));
        });
        const [firstForeign] = foreign;
        if (firstForeign) {
          const msg = `A stopped rig named "${projectRig.rigName}" belongs to another folder (${firstForeign.cwd}), not to ${projectRig.projectRoot}; this launch will not resume or replace it. `
            + `Rename this project folder, or archive that rig first with ${setOff(`rig archive ${shellWord(firstForeign.rigId)}`)}.`;
          stages.push({ stage: "resolve_spec", status: "failed", detail: { code: "project_rig_foreign", rigName: projectRig.rigName, rigIds: [...new Set(foreign.map((f) => f.rigId))], error: msg } });
          return { runId: run.id, status: "failed", stages, errors: [msg], warnings };
        }
        if (mode === "plan") {
          warnings.push(`A stopped rig named "${projectRig.rigName}" exists for this project; the launch will ask whether to resume it or start fresh.`);
        } else if (opts.onExisting !== "fresh") {
          const singleExisting = existing.length === 1 ? existing[0] : undefined;
          const msg = `This project already has a stopped rig named "${projectRig.rigName}". `
            + `Resume it with ${setOff(`rig up ${shellWord(singleExisting ? rigAdviceHandle(repo, singleExisting.id, projectRig.rigName) : projectRig.rigName)} --existing`)}. `
            + `Or start fresh (archives it): add ${setOff("--on-existing fresh")}.`;
          stages.push({ stage: "resolve_spec", status: "failed", detail: { code: "project_rig_exists", rigName: projectRig.rigName, rigIds: existing.map((rig) => rig.id), error: msg } });
          return { runId: run.id, status: "failed", stages, errors: [msg], warnings };
        }
      }
      if (mode === "apply") {
        try {
          if (!this.deps.projectRigFiles) throw new Error("BootstrapOrchestrator: projectRigFiles is required for project rigs");
          prepareProjectRigWorkspaces(this.deps.workspaceRepository, projectRig.projectRoot, projectRig.workspaceDirs, this.deps.projectRigFiles);
        } catch (err) {
          const msg = `Could not prepare the project rig's workspace folders in ${projectRig.projectRoot}: ${(err as Error).message}`;
          stages.push({ stage: "resolve_spec", status: "failed", detail: { code: "project_rig", error: msg } });
          return { runId: run.id, status: "failed", stages, errors: [msg], warnings };
        }
      }
    }

    if (mode === "plan") {
      // Plan mode: validate + preflight only
      const { rigPreflight } = await import("./rigspec-preflight.js");
      const { RigSpecCodec: PodCodec } = await import("./rigspec-codec.js");
      const { resolveRigSpecForHost, RigSpecSchema: PodSchema } = await import("./rigspec-schema.js");

      try {
        const raw = PodCodec.parse(rigSpecYaml);
        const validation = PodSchema.validate(raw);
        if (!validation.valid) {
          stages.push({ stage: "resolve_spec", status: "failed", detail: { code: "validation_failed", errors: validation.errors } });
          return { runId: run.id, status: "failed", stages, errors: validation.errors, warnings };
        }
        const hostSelector = typeof podInstantiator.resolveSpecHostSelector === "function" ? podInstantiator.resolveSpecHostSelector() : {};
        const resolved = resolveRigSpecForHost(raw as Record<string, unknown>, hostSelector);
        if (!resolved.ok) {
          stages.push({ stage: "resolve_spec", status: "failed", detail: { code: resolved.error, errors: [resolved.message] } });
          return { runId: run.id, status: "failed", stages, errors: [resolved.message], warnings };
        }
        const spec = resolved.spec;
        stages.push({
          stage: "resolve_spec",
          status: "ok",
          detail: {
            specName: spec.name,
            specVersion: spec.version,
            ...(resolved.matchedHost !== null ? { hostOverlay: resolved.matchedHost } : {}),
            members: spec.pods.flatMap((p) => p.members.map((m) => ({ logicalId: `${p.id}.${m.id}`, runtime: m.runtime }))),
          },
        });

        const preflight = await rigPreflight({
          host: this.deps.host,
          rigSpecYaml,
          rigRoot,
          cwdOverride: opts.cwdOverride,
          // The apply path creates a project rig's workspace folders before its own preflight; a plan has not.
          ...(projectRig.kind === "project_rig" ? { cwdsCreatedByLaunch: projectRig.workspaceDirs } : {}),
          fsOps: podInstantiator.runtimePorts().fsOps,
          skillsRoot: typeof podInstantiator.resolveSkillsRoot === "function" ? podInstantiator.resolveSkillsRoot() : undefined,
          ...podInstantiator.catalogJudge(),
          hostSelector,
          probeExec: this.deps.preflightExec,
          probeCodexProfile: this.deps.preflightCodexProfileProbe,
          probeSeatRuntime: typeof podInstantiator.runtimePorts === "function" ? podInstantiator.runtimePorts().probeSeatRuntime : undefined,
        });

        stages.push({
          stage: "preflight",
          status: preflight.ready ? "ok" : "blocked",
          detail: { errors: preflight.errors, warnings: preflight.warnings },
        });

        return {
          runId: run.id,
          status: preflight.ready ? "planned" : "failed",
          stages,
          errors: preflight.errors,
          warnings: [...warnings, ...preflight.warnings],
        };
      } catch (err) {
        stages.push({ stage: "resolve_spec", status: "failed", detail: { error: (err as Error).message } });
        return { runId: run.id, status: "failed", stages, errors: [(err as Error).message], warnings };
      }
    }

    // Apply mode: full instantiation via PodRigInstantiator
    // If services exist, the prelaunch hook boots them between topology creation and node launch.
    // A bundle's declared contents are routed in the same hook, so every seat's first turn can see them.
    const serviceHook = await this.buildServicePrelaunchHook(rigSpecYaml, rigRoot, stages, errors);
    let bundleRouting: BundleContentRouting | undefined;
    const bundleHook = opts.sourceKind === "rig_bundle"
      ? async (): Promise<{ ok: true }> => {
          // Routing never blocks the launch: a failed hook, or a throw, would roll the rig back.
          try {
            bundleRouting = await this.routeBundleContents(opts.sourceRef);
          } catch (err) {
            bundleRouting = bundleRoutingFailed(err);
          }
          const failureWarnings = routingFailureWarnings(bundleRouting);
          stages.push({ stage: "route_bundle_contents", status: failureWarnings.length > 0 ? "failed" : "ok", detail: bundleRouting });
          warnings.push(...failureWarnings);
          return { ok: true };
        }
      : undefined;
    const prelaunchHook = serviceHook && bundleHook
      ? async (rigId: RigId) => {
          const serviceResult = await serviceHook(rigId);
          return serviceResult.ok ? bundleHook() : serviceResult;
        }
      : serviceHook ?? bundleHook;
    let declaredNonInterruptive: boolean | undefined;
    try {
      const raw = RigSpecCodec.parse(rigSpecYaml) as Record<string, unknown> | null;
      if (typeof raw?.["non_interruptive"] === "boolean") declaredNonInterruptive = raw["non_interruptive"];
    } catch { /* The instantiator returns the existing structured validation failure. */ }
    const nonInterruptive = opts.nonInterruptive ?? declaredNonInterruptive ?? ((this.deps.settings ?? DEFAULT_SETTINGS).resolveOne("launch.non_interruptive").value === true);
    // `--on-existing fresh` is the operator's explicit choice to replace a rig whose seats are all gone.
    const outcome = await podInstantiator.instantiate(rigSpecYaml, rigRoot, { nonInterruptive, cwdOverride: opts.cwdOverride, prelaunchHook, installRoot, specSourcePath, ...(opts.onExisting === "fresh" ? { replaceGoneGeneration: true } : {}) });
    if ((outcome.ok || "rigId" in outcome) && (nonInterruptive || opts.nonInterruptive === false)) warnings.push(nonInterruptiveSummary(nonInterruptive));
    const withRouting = (r: BootstrapResult): BootstrapResult => (bundleRouting ? { ...r, bundleRouting } : r);

    if (!outcome.ok) {
      // OPR.0.3.2.CT — attention_required is a recoverable outcome
      // (rig + sessions preserved). Surface it distinctly from terminal
      // failure so the route can return a 3-part error pointing the
      // operator at the approve→resume path. The bootstrap run status
      // is `partial` (not `failed`) because the rig exists and is
      // operator-actionable.
      if (outcome.code === "attention_required") {
        const attentionMsg = (outcome as { message: string }).message;
        const attentionNodes = (outcome as { attentionNodes: import("./attention-node.js").AttentionNode[] }).attentionNodes;
        // workspaces-o9o.89: the seats' pane tails reach the caller in the stage detail (a response, never stored), as o9o.3's do.
        const attentionPaneTails = (outcome as { paneTails?: { logicalId: string; paneTail: string }[] }).paneTails;
        stages.push({
          stage: "import_rig",
          status: "blocked",
          detail: {
            code: "attention_required",
            message: attentionMsg,
            attentionNodes,
            ...(attentionPaneTails?.length ? { paneTails: attentionPaneTails } : {}),
          },
        });
        return withRouting({
          runId: run.id,
          status: "partial",
          stages,
          rigId: (outcome as { rigId: RigId }).rigId,
          errors: [attentionMsg],
          warnings: [...warnings, ...((outcome as { warnings?: string[] }).warnings ?? [])],
        });
      }
      const outErrors = outcome.code === "validation_failed" || outcome.code === "preflight_failed"
        ? (outcome as { errors: string[] }).errors
        : [(outcome as { message: string }).message];
      const outWarnings = (outcome as { warnings?: string[] }).warnings ?? [];
      // workspaces-o9o.3: the failed seats' pane tails reach the caller in the stage detail (a response, never stored);
      // `errors` stays tail-free because the routes persist errors[0] as bootstrap.failed.
      const paneTails = outcome.code === "instantiate_error" ? outcome.paneTails : undefined;
      stages.push({ stage: "import_rig", status: "failed", detail: { code: outcome.code, ...(paneTails?.length ? { paneTails } : {}) } });
      return withRouting({ runId: run.id, status: "failed", stages, errors: outErrors, warnings: [...warnings, ...outWarnings] });
    }

    const result = outcome.result;
    const anyFailed = result.nodes.some((n) => n.status === "failed");
    const anyAttention = result.nodes.some((n) => n.status === "attention_required");

    // OPR.0.3.2.CT (guard verdict qitem-20260518082933 BLOCKER 1):
    // attention_required nodes are recoverable but NOT done — the
    // launch is partial and the operator needs the same inspection
    // surface the all-attention path already gets. Treating mixed
    // launched+attention as "completed" would hide the parked seat
    // behind a 201 success response. finalStatus is partial whenever
    // any node is failed OR attention_required; the import_rig stage
    // is "blocked" (not "ok") with attentionNodes detail so the route
    // can build the 3-part error from the same path the all-attention
    // case uses.
    const finalStatus: BootstrapStatus = anyFailed || anyAttention ? "partial" : "completed";

    if (anyAttention) {
      const attentionNodes: import("./attention-node.js").AttentionNode[] = result.nodes
        .filter((n) => n.status === "attention_required")
        .map((n) => ({
          logicalId: n.logicalId,
          sessionName: n.sessionName ?? "",
          evidence: n.evidence,
          reason: n.error ?? "node awaiting attention",
        }));
      const message = `${String(attentionNodes.length)} node${attentionNodes.length === 1 ? " requires" : "s require"} attention before becoming interactive. Inspect the affected sessions and reasons before choosing recovery.`;
      stages.push({
        stage: "import_rig",
        status: "blocked",
        detail: {
          code: "attention_required",
          message,
          rigId: result.rigId,
          specName: result.specName,
          nodes: result.nodes,
          attentionNodes,
        },
      });
    } else {
      stages.push({
        stage: "import_rig",
        status: anyFailed ? "failed" : "ok",
        detail: { rigId: result.rigId, specName: result.specName, nodes: result.nodes },
      });
    }
    if (result.warnings?.length) {
      warnings.push(...result.warnings);
    }

    return withRouting({
      runId: run.id,
      status: finalStatus,
      stages,
      rigId: result.rigId,
      errors: result.nodes.flatMap((n) => (n.error ? [n.error] : [])),
      warnings,
    });
  }

  /**
   * Build a prelaunch hook for the service gate. Returns undefined if no services
   * are configured or no ServiceOrchestrator is available.
   */
  private async buildServicePrelaunchHook(
    rigSpecYaml: string,
    rigRoot: string,
    stages: BootstrapStageResult[],
    errors: string[],
  ): Promise<((rigId: RigId, replacedRigIds?: readonly RigId[]) => Promise<{ ok: true; rollback?: (() => Promise<void>) | undefined } | { ok: false; code: string; message: string; retainRig?: boolean }>) | undefined> {
    if (!this.deps.serviceOrchestrator) return undefined;

    // Parse and normalize via the canonical pod-aware codec/schema path
    let normalizedSpec: import("./rigspec-types.js").RigSpec;
    let configuredProjectName: string | undefined;
    try {
      const { RigSpecCodec: PodCodec } = await import("./rigspec-codec.js");
      const { resolveRigSpecForHost, RigSpecSchema: PodSchema } = await import("./rigspec-schema.js");
      const raw = PodCodec.parse(rigSpecYaml);
      const validation = PodSchema.validate(raw);
      if (!validation.valid) return undefined;
      const rawServices = (raw as Record<string, unknown>)["services"];
      if (rawServices && typeof rawServices === "object") {
        const rawProjectName = (rawServices as Record<string, unknown>)["project_name"];
        if (typeof rawProjectName === "string") configuredProjectName = rawProjectName;
      }
      const hostSelector = typeof this.deps.podInstantiator?.resolveSpecHostSelector === "function" ? this.deps.podInstantiator.resolveSpecHostSelector() : {};
      const resolved = resolveRigSpecForHost(raw as Record<string, unknown>, hostSelector);
      if (!resolved.ok) return undefined;
      normalizedSpec = resolved.spec;
    } catch {
      return undefined;
    }

    if (!normalizedSpec.services) return undefined;

    const serviceOrch = this.deps.serviceOrchestrator;
    const rigRepo = this.deps.rigRepo;
    const services = normalizedSpec.services;

    return async (rigId: RigId, replacedRigIds: readonly RigId[] = []) => {
      // Persist services record for the now-created rig
      const { deriveComposeProjectName } = await import("./compose-project-name.js");
      const composeFile = nodePath.resolve(rigRoot, services.composeFile);
      // Rig IDs are stable and unique; sanitizing rig names can collapse distinct names.
      // Only these generations were archived by this instantiation transaction.
      const predecessors = replacedRigIds.flatMap(id => {
        const record = rigRepo.getServicesRecord(id);
        return record ? [{ id, projectName: record.projectName }] : [];
      });
      const predecessorProjects = new Set(predecessors.map(record => record.projectName));
      if (!configuredProjectName && predecessorProjects.size > 1) {
        const conflicts = predecessors.map(record => `${record.id}: ${record.projectName}`).join("; ");
        return { ok: false, code: "compose_project_conflict", message: `Replacement has multiple predecessor Compose projects (${conflicts}). Set services.project_name in the rig spec YAML to the project you intend to use, then re-run the same command. No services were started.` };
      }
      const inheritedProject = predecessorProjects.values().next().value;
      const projectName = configuredProjectName ?? inheritedProject ?? deriveComposeProjectName(rigId);
      const preservesPredecessor = predecessorProjects.has(projectName);
      const rollback = preservesPredecessor ? undefined : async () => {
        // A failed launch is rolled back regardless of the normal shutdown policy.
        // Never delete volumes or tear down an inherited predecessor project.
        const result = await serviceOrch.teardown(rigId, { policyOverride: "down" });
        if (!result.ok) throw new Error(result.error);
      };
      const persistedServices = { ...services, projectName };

      rigRepo.setServicesRecord(rigId, {
        kind: "compose",
        specJson: JSON.stringify(persistedServices),
        rigRoot,
        composeFile,
        projectName,
      });

      // Boot services — strict health gate before any agent launch
      const bootResult = await serviceOrch.boot(rigId);

      if (!bootResult.ok) {
        errors.push(`Service boot failed: ${bootResult.error}`);
        stages.push({
          stage: "service_boot",
          status: "failed",
          detail: { code: bootResult.code, error: bootResult.error, receipt: bootResult.receipt },
        });
        // Keep the cleanup handle until new-project rollback has succeeded.
        try {
          await rollback?.();
        } catch (error) {
          return { ok: false, code: "service_boot_failed", retainRig: true, message: `Service boot failed: ${bootResult.error}; service cleanup failed; rig ${rigId} retained for recovery: ${String(error)}` };
        }
        return { ok: false, code: "service_boot_failed", message: `Service boot failed: ${bootResult.error}${preservesPredecessor ? `; inherited Compose project ${projectName} retained. Compose up may have changed its runtime; inspect the project before retrying.` : ""}` };
      }

      stages.push({
        stage: "service_boot",
        status: "ok",
        detail: { receipt: bootResult.receipt, health: bootResult.health },
      });
      return { ok: true, rollback };
    };
  }

  private resolveLegacyNodeCwds(spec: RigSpec, specRoot: string, cwdOverride?: string): RigSpec {
    return {
      ...spec,
      nodes: spec.nodes.map((node) => ({
        ...node,
        cwd: resolveLaunchCwd(node.cwd, specRoot, this.deps.host, cwdOverride, (p) => this.deps.fsOps.exists(p)),
      })),
    };
  }
}

/** The real path of `p`, or of its nearest existing ancestor with the missing tail re-attached, so a folder that does not exist
 *  (yet, or any more) is spelled the way the filesystem spells it (macOS /var vs /private/var, a symlinked parent). */
function realOfNearestExisting(reader: Pick<BundleIo["reader"], "nativeRealPath">, p: string): string {
  const abs = nodePath.resolve(p);
  try { return reader.nativeRealPath(abs); } catch {
    const parent = nodePath.dirname(abs);
    return parent === abs ? abs : nodePath.join(realOfNearestExisting(reader, parent), nodePath.basename(abs));
  }
}
