import type { RigRepository } from "./rig-repository.js";
import type { CwdFs } from "./cwd-resolution.js";
import type { SessionLifecycle } from "./seat-terminal.js";
import type { HostEnvironment } from "./host-environment.js";
import type { ShellExec } from "./shell-exec.js";
import type { ProbeFailureDescriber, RuntimeProbeExec } from "./runtime-probe-failure.js";
import { piVersionNotice, type CodexProfileProbe } from "./provider/ports.js";
import type { LegacyRigSpec as RigSpec } from "./legacy-rigspec-types.js";
import type { PreflightResult, RigSpec as PodRigSpec, RigSpecPod, RigSpecPodMember } from "./rigspec-types.js"; // TODO: AS-T08b — migrate to pod-aware RigSpec
import { deriveSessionName, validateSessionName, validateSessionComponents, VIRTUAL_DOMAIN_TOKENS } from "./session-name.js";
import { probePresence, type SessionPresence } from "./session-liveness.js";
import { RUNTIME_BINARIES } from "./host-readiness.js";
import { isRetiredRuntime } from "./runtime.js";

const RUNTIME_COMMANDS: Record<string, string> = Object.fromEntries(
  Object.entries(RUNTIME_BINARIES).map(([runtime, binary]) => [runtime, `${binary} --version`]),
);

/** workspaces-o9o.65: the executable a seat would launch for a runtime name (its real path) and its --version output, found on
 *  the PATH of the seat's own terminal (adapters/seat-runtime-probe.ts). It rejects as the probe exec does: the describer paired with
 *  that exec (RuntimeProbeExec.describeFailure, or the describer passed beside it) says whether the program was missing. */
export type SeatRuntimeProbe = (name: string) => Promise<{ path: string; output: string }>;

interface RigSpecPreflightDeps {
  /** The host, for the home an authored `~` cwd means. */
  host: Pick<HostEnvironment, "hostKind" | "homeDir" | "environment">;
  rigRepo: RigRepository;
  tmuxAdapter: SessionLifecycle;
  /** The runtime --version runs, with the describer of their failures (and of probeSeatRuntime's). */
  probeExec: RuntimeProbeExec;
  /** When given, the Pi version is the one a seat would run; without it, the daemon's own `pi --version` (and the notice says so). */
  probeSeatRuntime?: SeatRuntimeProbe | undefined;
  cwdFs?: CwdFs;
}

// TODO: AS-T12 — rename to LegacyRigSpecPreflight when routes are migrated
export class RigSpecPreflight {
  private rigRepo: RigRepository;
  private tmuxAdapter: SessionLifecycle;
  private probeExec: RuntimeProbeExec;
  private probeSeatRuntime: SeatRuntimeProbe | undefined;
  private readonly cwdFs: CwdFs | undefined;
  private readonly host: Pick<HostEnvironment, "hostKind" | "homeDir" | "environment">;

  constructor(deps: RigSpecPreflightDeps) {
    this.host = deps.host;
    this.rigRepo = deps.rigRepo;
    this.tmuxAdapter = deps.tmuxAdapter;
    this.probeExec = deps.probeExec;
    this.probeSeatRuntime = deps.probeSeatRuntime;
    this.cwdFs = deps.cwdFs;
  }

  async check(spec: RigSpec): Promise<PreflightResult> {
    const errors: string[] = [];
    const warnings: string[] = [];

    // Derived session-name validity
    for (const node of spec.nodes) {
      const sessionName = deriveSessionName(spec.name, mintLogicalId(node.id));
      if (!validateSessionName(sessionName)) {
        errors.push(`Derived session name '${sessionName}' is invalid for node '${node.id}'`);
      }
    }

    // M1 A1 — reserved rig names (the RIG-slot half of the reserved-token rail; the
    // host-slot half is RESERVED_HOST_IDS). Source = the A2 virtual-domain closed set
    // (VIRTUAL_DOMAIN_TOKENS, ONE source of truth): a rig named `external` would make
    // `<local>@external` ambiguous with the virtual-domain classifier (member=<local>
    // rig=external vs a virtual-domain ref). Refused at the daemon mint gate.
    if ((VIRTUAL_DOMAIN_TOKENS as readonly string[]).includes(spec.name)) {
      errors.push(`Rig name '${spec.name}' is reserved (virtual-domain token): it would collide with the '<local>@${spec.name}' classifier — pick a different name`);
    }

    // Rig name collision
    const existingRigs = this.rigRepo.listRigs();
    if (existingRigs.some((r) => r.name === spec.name)) {
      errors.push(`Rig name '${spec.name}' already exists`);
    }

    // tmux session name collision
    for (const node of spec.nodes) {
      const sessionName = deriveSessionName(spec.name, mintLogicalId(node.id));
      if (validateSessionName(sessionName)) {
        // An answer is needed here: "no such session" lets the launch go ahead. A host that does not answer (OF-177) is not that.
        let presence: SessionPresence;
        try { presence = await probePresence(this.tmuxAdapter, this.host, sessionName); } catch { presence = "unknown"; }
        if (presence === "present") {
          errors.push(`tmux session '${sessionName}' already exists for node '${node.id}'`);
        } else if (presence === "unknown") {
          errors.push(`could not check whether session '${sessionName}' already exists for node '${node.id}': the seat host did not answer`);
        }
      }
    }

    // cwd existence
    for (const node of spec.nodes) {
      if (node.cwd) {
        if (!this.cwdFs) {
          throw new Error("RigSpecPreflight: cwdFs is required to verify seat cwd");
        }
        const cwd = resolveAuthoredCwd(node.cwd, null, this.cwdFs.exists, this.host.environment(), this.host.homeDir());
        if (!this.cwdFs.exists(cwd)) {
          errors.push(`cwd '${cwd}' does not exist for node '${node.id}'`);
        } else {
          const found = this.cwdFs.kindFollowingLinks(cwd).kind;
          if (found === "other" || found === "link") {
            errors.push(`cwd '${cwd}' is not a directory for node '${node.id}'`);
          } else if (found !== "directory") {
            errors.push(`cwd '${cwd}' is not accessible for node '${node.id}'`);
          }
        }
      }
    }

    // Runtime availability
    const checkedRuntimes: Set<string> = new Set();
    for (const node of spec.nodes) {
      if (checkedRuntimes.has(node.runtime)) continue;
      checkedRuntimes.add(node.runtime);

      if (isRetiredRuntime(node.runtime)) {
        errors.push(`Runtime '${node.runtime}' is no longer supported; use 'pi', 'claude-code', or 'codex'`);
        continue;
      }

      const cmd = RUNTIME_COMMANDS[node.runtime];
      if (cmd) {
        try {
          if (node.runtime === "pi") warnings.push(await piVersionWarning(this.probeExec.run, this.probeSeatRuntime));
          else await this.probeExec.run(cmd);
        } catch (err) {
          if (node.runtime === "pi") errors.push(...piAvailabilityFailure(err, this.probeExec.describeFailure, warnings, !!this.probeSeatRuntime));
          else errors.push(`Runtime '${node.runtime}' not available (${cmd} failed: ${this.probeExec.describeFailure(err).detail})`);
        }
      }
    }

    return {
      ready: errors.length === 0,
      warnings,
      errors,
    };
  }
}

// -- Rebooted rig preflight (AgentSpec reboot) --

import { RigSpecCodec } from "./rigspec-codec.js";
import { resolveRigSpecForHost, RigSpecSchema } from "./rigspec-schema.js";
import type { SpecHostSelector } from "./rigspec-host-overlay.js";
import { resolveAgentRef, type GuardedRigSpecFsOps } from "./agent-resolver.js";
import { resolveNodeConfig } from "./profile-resolver.js";
import { getOpenRigInstallCwdError, getSeatCwdPresenceError, resolveAuthoredCwd, resolveLaunchCwd } from "./cwd-resolution.js";
import nodePath from "node:path";
import { checkCultureFileWith, checkGuardedFileWith, resolveCultureFileWith, SPEC_FILE_KIND } from "./culture-file-guard.js";
import { mcpServerPlacementProblem, type PathJudgeIo } from "./provider/ports.js";
import type { CatalogRepositoryReads, CatalogTreeReads } from "./skill/ports.js";
import { validateClaudeActivityHookDelivery, isClaudeActivityHooksResource } from "./provider/ports.js";
import { resolvePermissionPolicyAttachment, resolvePermissionPolicyRefValue, type ResolvedPolicyAttachment } from "./permission-policy/ports.js";
import { logicalId as mintLogicalId, qualifyLogicalId } from "./logical-id.js";
import { estimateSeatPrefixFootprint, extractSkillFrontmatterBytes, type SeatPrefixFootprint } from "./seat-prefix-footprint.js";

// Slice 51-01 (OPR.0.5.1.1): `stub` is a first-class runtime (the deterministic node-script fake harness
// through the real orchestrator) — admitted at the modern-pod preflight gate alongside the real runtimes.
const SUPPORTED_RUNTIMES = new Set(["claude-code", "codex", "pi", "agy", "terminal", "stub"]);

// Default daemon-shipped asset paths for the managed Claude activity hooks — the SAME files the
// ClaudeCodeAdapter is wired with in startup.ts (validation is the shared module either way).
// Overridable via PreflightSpecContext.claudeActivityAssets for fixture-injecting tests.
const DEFAULT_ACTIVITY_RELAY_PATH = nodePath.resolve(import.meta.dirname, "../../assets/plugins/openrig-core/hooks/scripts/activity-relay.cjs");
const DEFAULT_CLAUDE_HOOKS_MANIFEST_PATH = nodePath.resolve(import.meta.dirname, "../../assets/plugins/openrig-core/hooks/claude.json");

export interface RigPreflightInput {
  /** The host, for the home an authored `~` cwd means. */
  host: Pick<HostEnvironment, "homeDir" | "openrigHome" | "environment">;
  rigSpecYaml: string;
  rigRoot: string;
  cwdOverride?: string | undefined;
  /** See PreflightSpecContext.cwdsCreatedByLaunch. */
  cwdsCreatedByLaunch?: readonly string[];
  fsOps: GuardedRigSpecFsOps;
  /** Config-resolved managed skill catalog root. Must match runtime resolution. */
  skillsRoot?: string | undefined;
  /** The path judge for the managed skill catalog root (workspaces-n31). */
  catalogPathJudgeIo: PathJudgeIo;
  /** Required outbound port for the catalog git judgement. */
  catalogGitReads: CatalogRepositoryReads;
  catalogTreeReads: CatalogTreeReads;
  /** The OpenRig home (workspaces-n31): a catalog root that resolves inside it is not judged. Absent, every root is judged. */
  openrigHome?: string;
  systemSkills?: string[];
  systemWorldError?: string;
  rigNameOverride?: string | undefined;
  externalQualifiedIds?: Iterable<string> | undefined;
  claudeActivityAssets?: { relayPath?: string; manifestPath?: string } | undefined;
  inheritedPermissionPolicy?: PreflightSpecContext["inheritedPermissionPolicy"];
  /** The Codex MCP trust rule's file-system reads. */
  mcpTrustIo?: PreflightSpecContext["mcpTrustIo"];
  /** When true, attach per-seat estimated boot/prefix token footprints to PreflightResult. */
  includeFootprints?: boolean;
  /** workspaces-j6qm: this host's overlay selector (`host.name` + `self_host_identity`). */
  hostSelector?: SpecHostSelector;
}

/**
 * OPR.0.3.3.24: the non-YAML context the preflight CORE needs alongside an
 * already-parsed+validated spec. (YAML is only the input adapter at the front.)
 */
export interface PreflightSpecContext {
  /** The host, for the home a seat's authored `~` cwd means. */
  host: Pick<HostEnvironment, "homeDir" | "openrigHome" | "environment">;
  /** Seat directories the launch itself creates before any seat starts (a project rig's workspace folders). A plan
   *  runs before that step, so these alone may be missing at preflight time. */
  cwdsCreatedByLaunch?: readonly string[] | undefined;
  /** False when the seat's folder is its recorded one (a fresh re-read), not the spec's: the refusal then does not
   *  offer changing the spec's cwd. Absent = first launch, where the spec decides. */
  specDecidesSeatCwd?: boolean;
  /** The Codex MCP trust rule's file-system reads. */
  mcpTrustIo?: import("./provider/ports.js").PathJudgeIo;
  rigRoot: string;
  cwdOverride?: string | undefined;
  fsOps: GuardedRigSpecFsOps;
  /** Config-resolved managed skill catalog root. Must match runtime resolution. */
  skillsRoot?: string | undefined;
  /** The path judge for the managed skill catalog root (workspaces-n31). */
  catalogPathJudgeIo: PathJudgeIo;
  /** Required outbound port for the catalog git judgement. */
  catalogGitReads: CatalogRepositoryReads;
  catalogTreeReads: CatalogTreeReads;
  /** The OpenRig home (workspaces-n31): a catalog root that resolves inside it is not judged. Absent, every root is judged. */
  openrigHome?: string;
  systemSkills?: string[];
  systemWorldError?: string;
  rigNameOverride?: string | undefined;
  /** Effective persisted target-rig attachment for structured expansion.
   * Explicit member/fragment refs still win; this is the inherited fallback. */
  inheritedPermissionPolicy?: Pick<
    ResolvedPolicyAttachment,
    "ref" | "origin" | "resolvedTarget" | "declaringDir" | "launchPosture"
  > | undefined;
  /** OPR.0.3.4.7 — exec for async probes (Pi version), paired with the describer of their failures
   *  (workspaces-ca02.8: present or absent together). When omitted, those probes are skipped (backwards-compatible for
   *  callers that cannot provide exec, e.g. legacy sync-only test paths). */
  probeExec?: RuntimeProbeExec | undefined;
  /** OPR.0.3.4.7 / workspaces-43k2.87 — typed Codex profile-LOAD probe port. When omitted, Codex profile probing is skipped. */
  probeCodexProfile?: CodexProfileProbe | undefined;
  /** workspaces-o9o.65: the Pi a seat would launch, probed on the seat's PATH (see RigSpecPreflightDeps.probeSeatRuntime). */
  probeSeatRuntime?: SeatRuntimeProbe | undefined;
  /** Managed Claude activity-hook delivery asset paths (relay + canonical manifest). Defaults to
   *  the daemon-shipped assets (same as the ClaudeCodeAdapter); tests inject fixtures. Validated
   *  via the SHARED delivery check so preflight + adapter cannot drift. */
  claudeActivityAssets?: { relayPath?: string; manifestPath?: string } | undefined;
  /** When true, attach per-seat estimated boot/prefix token footprints to PreflightResult. */
  includeFootprints?: boolean;
  /** workspaces-j6qm: this host's overlay selector (`host.name` + `self_host_identity`). */
  hostSelector?: SpecHostSelector;
}

/**
 * Seam C: describe each seat's effective permission-policy attachment without
 * changing readiness or state. The existing Seam-B resolver remains the one
 * source of truth for member-over-rig precedence, origin, and launch posture.
 */
export function permissionPolicyDiscoveryWarnings(
  rigSpec: PodRigSpec,
  preflightCtx: Pick<PreflightSpecContext, "rigRoot" | "fsOps" | "inheritedPermissionPolicy">,
): string[] {
  const warnings: string[] = [];
  for (const pod of rigSpec.pods) {
    for (const member of pod.members) {
      const logicalId = qualifyLogicalId(pod.id, member.id);
      const ref = resolvePermissionPolicyRefValue(member.permissionPolicy, rigSpec.permissionPolicy);
      const attachment = ref
        ? resolvePermissionPolicyAttachment(ref, preflightCtx.rigRoot, {
          readFile: (path) => preflightCtx.fsOps.readFile(path),
        })
        : preflightCtx.inheritedPermissionPolicy;
      if (!attachment) {
        warnings.push(`${logicalId}: permission_policy absent; launch_posture=floor`);
        continue;
      }
      if (attachment.origin === "deliberate_none") {
        // RULED amendment (5f37e40f): the three-way distinction renders — a
        // RECORDED choice is not absence; the posture claim stays byte-equal
        // to the absent floor (P2), only the record wording differs.
        warnings.push(`${logicalId}: permission_policy: none (deliberate choice — recorded); launch_posture=floor`);
        continue;
      }
      warnings.push(`${logicalId}: permission_policy ref="${attachment.ref}" origin=${attachment.origin} launch_posture=${attachment.launchPosture}`);
    }
  }
  return warnings;
}

/**
 * OF-270: say what a Pi seat's `model_overrides` will do, so a reader of `rig spec preflight` or the `rig up --plan`
 * preflight stage sees it before launch. Informational only (readiness and state unchanged): the runner writes these
 * values into the seat's own models.json at every launch, and refuses the launch if that file is a symlink.
 */
export function modelOverrideDiscoveryWarnings(rigSpec: PodRigSpec): string[] {
  const warnings: string[] = [];
  for (const pod of rigSpec.pods) {
    for (const member of pod.members) {
      if (!member.modelOverrides) continue;
      const entries = Object.entries(member.modelOverrides).flatMap(([provider, models]) =>
        Object.entries(models).map(([model, o]) => `${provider}/${model} contextWindow=${String(o.contextWindow)}`));
      warnings.push(`${pod.id}.${member.id}: model_overrides ${entries.join(", ")}; the runner writes these into the seat's models.json at every launch and refuses the launch if that file is a symlink`);
    }
  }
  return warnings;
}

/**
 * OF-279: say what a Pi seat's `pi.link_operator_models` will do, so a reader of `rig spec preflight` or the `rig up --plan`
 * preflight sees it before launch. Informational only (readiness and state unchanged): the runner links the seat's models.json
 * to the operator's at every launch, and refuses the launch if the host setting pi.operator_login_dir is unset or the
 * operator's models.json is missing.
 */
export function operatorModelsLinkDiscoveryWarnings(rigSpec: PodRigSpec): string[] {
  const warnings: string[] = [];
  for (const pod of rigSpec.pods) {
    for (const member of pod.members) {
      if (!member.piLinkOperatorModels) continue;
      warnings.push(`${pod.id}.${member.id}: pi.link_operator_models; the runner links the seat's models.json to the operator's (under pi.operator_login_dir) at every launch and refuses the launch if that setting is unset or the operator's models.json is missing`);
    }
  }
  return warnings;
}

/** A seat's cwd must be an existing directory, except one the launch is about to create (see cwdsCreatedByLaunch). */
function seatCwdPresenceError(resolvedCwd: string, ctx: PreflightSpecContext): string | null {
  const willBeCreated = (ctx.cwdsCreatedByLaunch ?? []).some((dir) => nodePath.resolve(dir) === nodePath.resolve(resolvedCwd));
  if (willBeCreated) return null;
  // The catalog's tree reads take the seat-folder rule's two looks in its own words (workspaces-ca02.1).
  return getSeatCwdPresenceError(resolvedCwd, ctx.catalogTreeReads, ctx.specDecidesSeatCwd !== false);
}

/**
 * Rebooted rig preflight: validates rig spec, resolves all agent refs + profiles,
 * checks runtimes and cwd. Pure domain, no side effects beyond filesystem reads.
 * Returns the existing PreflightResult shape (ready + warnings[] + errors[]).
 * @param input - rig spec YAML, rig root, and filesystem ops
 * @returns PreflightResult
 */
export async function rigPreflight(input: RigPreflightInput & { probeExec?: RuntimeProbeExec | undefined; probeCodexProfile?: CodexProfileProbe | undefined; probeSeatRuntime?: SeatRuntimeProbe | undefined }): Promise<PreflightResult> {
  // FRONT-END (OPR.0.3.3.24): YAML is only the input adapter. Parse + validate +
  // normalize, then delegate every actual check to the structured core so
  // callers holding an already-parsed+validated spec (expand / add_member)
  // preflight it WITHOUT a YAML round-trip. Mirrors the materialize-core split.
  let rigSpec: PodRigSpec;
  try {
    const raw = RigSpecCodec.parse(input.rigSpecYaml);
    const validation = RigSpecSchema.validate(raw, { externalQualifiedIds: input.externalQualifiedIds });
    if (!validation.valid) {
      return { ready: false, errors: validation.errors, warnings: [] };
    }
    const resolved = resolveRigSpecForHost(raw as Record<string, unknown>, input.hostSelector ?? {});
    if (!resolved.ok) {
      return { ready: false, errors: [resolved.message], warnings: [] };
    }
    rigSpec = resolved.spec;
  } catch (err) {
    return { ready: false, errors: [`Parse error: ${(err as Error).message}`], warnings: [] };
  }

  return preflightValidatedSpec(rigSpec, {
    host: input.host,
    rigRoot: input.rigRoot,
    cwdOverride: input.cwdOverride,
    cwdsCreatedByLaunch: input.cwdsCreatedByLaunch,
    fsOps: input.fsOps,
    ...(input.mcpTrustIo ? { mcpTrustIo: input.mcpTrustIo } : {}),
    skillsRoot: input.skillsRoot,
    catalogPathJudgeIo: input.catalogPathJudgeIo,
    catalogGitReads: input.catalogGitReads,
    catalogTreeReads: input.catalogTreeReads,
    ...(input.openrigHome !== undefined ? { openrigHome: input.openrigHome } : {}),
    rigNameOverride: input.rigNameOverride,
    inheritedPermissionPolicy: input.inheritedPermissionPolicy,
    probeExec: input.probeExec,
    probeCodexProfile: input.probeCodexProfile,
    probeSeatRuntime: input.probeSeatRuntime,
    claudeActivityAssets: input.claudeActivityAssets,
    ...(input.includeFootprints ? { includeFootprints: true } : {}),
  });
}

/**
 * preflight CORE (OPR.0.3.3.24): every preflight check operates on the
 * normalized spec + non-YAML context (session-name components, agent_ref/profile
 * resolution, runtime, cwd). Extracted from rigPreflight with byte-identical
 * checks/order/error-strings so expand/add_member preflight a structured spec
 * with no YAML round-trip; rigPreflight(yaml) is the parse/normalize front over it.
 */
export async function preflightValidatedSpec(rigSpec: PodRigSpec, preflightCtx: PreflightSpecContext): Promise<PreflightResult> {
  const errors: string[] = [];
  // §6 reconciliation (PM ruling 2026-08-05): seed EMPTY so main's already-folded activity-hook /
  // collision warnings (pushed below during the checks) come FIRST; the incoming permission-policy
  // discovery warnings are APPENDED at the return. Rationale + semantic fence at the return site.
  const warnings: string[] = [];
  const seatFootprints: SeatPrefixFootprint[] = [];
  let cultureBytes = 0;

  // 2. Validate session name components for all pod members
  const effectiveRigName = preflightCtx.rigNameOverride ?? rigSpec.name;
  for (const pod of rigSpec.pods) {
    for (const member of pod.members) {
      const nameErrors = validateSessionComponents(pod.id, member.id, effectiveRigName);
      for (const err of nameErrors) {
        errors.push(`${pod.id}.${member.id}: ${err}`);
      }
    }
  }

  // 2b. The spec's culture file is injected into every seat's startup context. Judge the file it resolves to
  // (regular, single link, bounded, opened once), as `rig add --culture` does. TRUST BOUNDARY: the caller is
  // trusted, there is no folder allowlist (culture_file may legitimately resolve through symlinks into the
  // installed package, e.g. the kernel overlay). A file that does not exist is left to the existing
  // required-startup-file failure (unchanged behaviour); only an existing file is judged.
  if (rigSpec.cultureFile) {
    // workspaces-o9o.52: a shipped: culture_file resolves in the running install's specs folder and must stay inside it.
    const target = resolveCultureFileWith(preflightCtx.fsOps.guardedRead, rigSpec.cultureFile, preflightCtx.rigRoot);
    if (!target.ok) errors.push(target.message);
    else {
      const checked = checkCultureFileWith(preflightCtx.fsOps.guardedRead, rigSpec.cultureFile, target.absolutePath);
      if (!checked.ok && checked.reason !== "not_found") errors.push(checked.message);
      else if (checked.ok && preflightCtx.includeFootprints) {
        cultureBytes = checked.bytes;
      }
    }
  }

  // 3. For each pod member: resolve agent_ref + profile, check runtime, check cwd
  for (const pod of rigSpec.pods) {
    for (const member of pod.members) {
      // Terminal members: skip agent resolution and profile resolution
      if (member.agentRef === "builtin:terminal") {
        // Only validate runtime and cwd for terminal members
        if (!SUPPORTED_RUNTIMES.has(member.runtime)) {
          errors.push(`${pod.id}.${member.id}: unsupported runtime "${member.runtime}"`);
        }
        if (!member.cwd) {
          errors.push(`${pod.id}.${member.id}: cwd is required`);
        }
        const terminalCwd = resolveLaunchCwd(member.cwd, preflightCtx.rigRoot, preflightCtx.host, preflightCtx.cwdOverride, (p) => preflightCtx.catalogTreeReads.pathExists(p));
        const terminalCwdError = getOpenRigInstallCwdError(terminalCwd, preflightCtx.cwdOverride);
        if (terminalCwdError) {
          errors.push(`${pod.id}.${member.id}: ${terminalCwdError}`);
        } else {
          const presence = seatCwdPresenceError(terminalCwd, preflightCtx);
          if (presence) errors.push(`${pod.id}.${member.id}: ${presence}`);
        }
        continue;
      }

      // Resolve agent_ref
      const resolveResult = resolveAgentRef(member.agentRef, preflightCtx.rigRoot, preflightCtx.fsOps);
      if (!resolveResult.ok) {
        const msg = resolveResult.code === "validation_failed"
          ? (resolveResult as { errors: string[] }).errors.join("; ")
          : (resolveResult as { error: string }).error;
        errors.push(`${pod.id}.${member.id}: agent_ref resolution failed: ${msg}`);
        continue;
      }

      // Import collisions as warnings (non-fatal)
      for (const col of resolveResult.collisions) {
        if (col.sources.length >= 2) {
          const hasBase = col.sources.some((s) => s.qualifiedId === col.resourceId);
          if (hasBase) {
            warnings.push(`${pod.id}.${member.id}: base/import collision in ${col.category} on "${col.resourceId}"`);
          }
          // import/import collisions will be caught by profile resolver below
        }
      }

      // Resolve profile via resolveNodeConfig. The context is written inline (workspaces-7c2): the port census reads the port
      // where the call is, never through a variable.
      const configResult = resolveNodeConfig({
        homedir: preflightCtx.host.homeDir(),
        env: preflightCtx.host.environment(),
        pluginHome: preflightCtx.host.openrigHome(),
        baseSpec: resolveResult.resolved,
        importedSpecs: resolveResult.imports,
        collisions: resolveResult.collisions,
        profileName: member.profile,
        specRoot: preflightCtx.rigRoot,
        cwdOverride: preflightCtx.cwdOverride,
        skillsRoot: preflightCtx.skillsRoot,
        catalogPathJudgeIo: preflightCtx.catalogPathJudgeIo,
        catalogGitReads: preflightCtx.catalogGitReads,
        catalogTreeReads: preflightCtx.catalogTreeReads,
        ...(preflightCtx.openrigHome !== undefined ? { openrigHome: preflightCtx.openrigHome } : {}),
        systemSkills: preflightCtx.systemSkills,
        systemWorldError: preflightCtx.systemWorldError,
        member,
        pod,
        rig: rigSpec,
      });
      if (!configResult.ok) {
        for (const err of configResult.errors) {
          errors.push(`${pod.id}.${member.id}: ${err}`);
        }
        continue;
      }

      // Managed Claude activity-hook delivery preflight (NONFATAL): when a claude-code member
      // selects the claude_activity_hooks resource, verify the daemon can actually deliver
      // (relay asset present + canonical manifest yields >= 1 relay event) using the SHARED
      // validation the adapter uses. A delivery gap is a warning, never a gate — rig up
      // proceeds without activity tracking for that seat rather than failing.
      if (member.runtime === "claude-code") {
        const selectsActivityHooks = configResult.config.selectedResources.runtimeResources.some(
          (qr) => isClaudeActivityHooksResource((qr.resource as { type?: string }).type),
        );
        if (selectsActivityHooks) {
          const relayPath = preflightCtx.claudeActivityAssets?.relayPath ?? DEFAULT_ACTIVITY_RELAY_PATH;
          const manifestPath = preflightCtx.claudeActivityAssets?.manifestPath ?? DEFAULT_CLAUDE_HOOKS_MANIFEST_PATH;
          const delivery = validateClaudeActivityHookDelivery(preflightCtx.fsOps, relayPath, manifestPath);
          if (!delivery.deliverable) {
            const reason = !delivery.relaySourceOk
              ? "activity-relay asset missing"
              : "canonical claude.json hook manifest missing, unreadable, or has no relay events";
            warnings.push(`${pod.id}.${member.id}: managed Claude activity hooks cannot be delivered (${reason}); rig up continues without activity tracking for this seat`);
          }
        }
      }

      // Check runtime
      if (!SUPPORTED_RUNTIMES.has(member.runtime)) {
        errors.push(`${pod.id}.${member.id}: unsupported runtime "${member.runtime}"`);
      }

      // Check cwd (required, already validated by RigSpec schema, but double-check)
      if (!member.cwd) {
        errors.push(`${pod.id}.${member.id}: cwd is required`);
      }
      const cwdError = getOpenRigInstallCwdError(configResult.config.cwd, preflightCtx.cwdOverride);
      if (cwdError) {
        errors.push(`${pod.id}.${member.id}: ${cwdError}`);
      } else {
        const presence = seatCwdPresenceError(configResult.config.cwd, preflightCtx);
        if (presence) errors.push(`${pod.id}.${member.id}: ${presence}`);
      }

      // Declared Codex MCP servers (off until one seat instance is switched on). The schema already
      // refused a malformed block; here the executable's PLACE is judged: one inside the seat's
      // directory or the spec's own directory is refused. A missing binary is only a warning, because
      // nothing runs it until `rig seat set-mcp`, which (like every launch) requires it to exist.
      for (const [name, server] of Object.entries(member.mcpServers ?? {})) {
        const trustIo = preflightCtx.mcpTrustIo;
        if (!trustIo) { errors.push(`${pod.id}.${member.id}: mcp_servers.${name}: this daemon has no path trust configured, so its command cannot be judged`); continue; }
        const placement = mcpServerPlacementProblem(server, { seatCwd: configResult.config.cwd, specDir: preflightCtx.rigRoot }, { requireExecutable: false }, trustIo);
        if (placement) {
          errors.push(`${pod.id}.${member.id}: mcp_servers.${name}: ${placement}`);
          continue;
        }
        const missing = mcpServerPlacementProblem(server, {}, { requireExecutable: true }, trustIo);
        if (missing) warnings.push(`${pod.id}.${member.id}: mcp_servers.${name}: ${missing}; it is declared but no seat can switch it on until it exists`);
      }

      if (preflightCtx.includeFootprints) {
        const allowedRoots = [
          preflightCtx.rigRoot,
          resolveResult.resolved.sourcePath,
          ...resolveResult.imports.map((imp) => imp.sourcePath),
          ...configResult.config.selectedResources.guidance.map((g) => g.sourcePath),
          ...configResult.config.selectedResources.skills.map((s) => s.sourcePath),
        ];
        seatFootprints.push(measureSeatFootprint({
          logicalId: `${pod.id}.${member.id}`,
          runtime: member.runtime,
          cultureBytes,
          config: configResult.config,
          resolvedAgentSourcePath: resolveResult.resolved.sourcePath,
          rigRoot: preflightCtx.rigRoot,
          allowedRoots,
          member,
          fsOps: preflightCtx.fsOps,
        }));
      }
    }
  }

  // OPR.0.3.4.7 — Codex profile-LOAD and Pi availability probes, integrated into preflight.
  // Run only when their respective ports are provided and the sync checks passed.
  if (errors.length === 0) {
    if (preflightCtx.probeCodexProfile) {
      const profileErrors = await verifyCodexProfiles(rigSpec, preflightCtx.probeCodexProfile, () => {
        const codexHome = preflightCtx.host.environment()["CODEX_HOME"];
        return codexHome !== undefined && codexHome.length > 0 ? codexHome : "~/.codex";
      });
      errors.push(...profileErrors);
    }
    if (preflightCtx.probeExec) {
      // The daemon's PATH may differ from the pane's login-shell PATH.
      const piErrors = await verifyPiRuntimeAvailable(rigSpec, preflightCtx.probeExec, warnings, preflightCtx.probeSeatRuntime);
      errors.push(...piErrors);
    }
  }

  // §6 RECONCILIATION — WARNING EMISSION ORDER (PM ruling 2026-08-05): ACTIVITY-HOOK-FIRST,
  // POLICY-APPENDED. Fold-order = emission-order — main is the restack's fixed base and its
  // already-folded managed-activity-hook warnings are the floor (emitted above during the checks);
  // the incoming restacked permission-policy discovery warnings APPEND after here, matching the
  // mechanical grain of the rebase + the gates-first discipline, and keeping the 0.5.0 train's
  // existing warning content byte-stable under the restack (the actual stability invariant — npm
  // compatibility is NOT implicated either way: what is live on npm is the POLICY chain cut from
  // 0.4.7, the activity-hook content is unshipped local 0.5.0 work, so neither ordering existed
  // anywhere before this merge; this pin freezes the merged order).
  // SEMANTIC FENCE: this order is PRESENTATION ONLY. Any consumer that treats the first warning as
  // higher-priority is a FINDING, not an ordering input — the pin freezes presentation, never semantics.
  warnings.push(...permissionPolicyDiscoveryWarnings(rigSpec, preflightCtx));
  warnings.push(...modelOverrideDiscoveryWarnings(rigSpec));
  warnings.push(...operatorModelsLinkDiscoveryWarnings(rigSpec));
  return {
    ready: errors.length === 0,
    errors,
    warnings,
    ...(preflightCtx.includeFootprints ? { seatFootprints } : {}),
  };
}

/**
 * OPR.0.4.6.PI1 FR-1 — async post-preflight probe: when the spec declares any
 * `runtime: "pi"` member, verify the `pi` binary answers `pi --version`.
 * A daemon-side not-found is advisory: the pane may resolve Pi on its own PATH.
 * Version and probe failures are advisory, with bounded diagnostics.
 */
export async function verifyPiRuntimeAvailable(
  rigSpec: PodRigSpec,
  probeExec: RuntimeProbeExec,
  warnings: string[] = [],
  probeSeatRuntime?: SeatRuntimeProbe,
): Promise<string[]> {
  const hasPiMember = rigSpec.pods.some((pod: RigSpecPod) =>
    pod.members.some((member: RigSpecPodMember) => member.runtime === "pi"),
  );
  if (!hasPiMember) return [];
  try {
    warnings.push(await piVersionWarning(probeExec.run, probeSeatRuntime));
    return [];
  } catch (err) {
    return piAvailabilityFailure(err, probeExec.describeFailure, warnings, !!probeSeatRuntime);
  }
}

/** The Pi version notice: from the Pi a seat would launch when a probe is given (naming its path), else from the daemon's PATH. */
async function piVersionWarning(exec: ShellExec, probeSeatRuntime?: SeatRuntimeProbe): Promise<string> {
  if (!probeSeatRuntime) {
    const command = RUNTIME_COMMANDS["pi"];
    if (!command) throw new Error("pi runtime command is not configured");
    return piVersionNotice(await exec(command));
  }
  const { path, output } = await probeSeatRuntime("pi");
  return piVersionNotice(output, { seatExecutable: path });
}

function piAvailabilityFailure(err: unknown, describe: ProbeFailureDescriber, warnings: string[], onSeatPath = false): string[] {
  const { detail, executableMissing } = describe(err);
  if (executableMissing) {
    warnings.push(onSeatPath
      ? `Pi was not found on the PATH of a login shell started the way a seat's is (${detail}); launch checks Pi again in the pane. Install @earendil-works/pi-coding-agent and check 'command -v pi' in a new login shell, or run 'rig doctor'.`
      : `Pi was not found on the daemon's PATH ('pi --version': ${detail}). The pane's shell may have a different PATH; launch will check Pi there. If it also cannot find Pi, install @earendil-works/pi-coding-agent and check 'command -v pi' in that shell.`);
    return [];
  }
  warnings.push(`Pi version unknown ('pi --version' failed: ${detail}); launch continues. Check 'pi --version' in the pane's shell. If Pi is not installed, install @earendil-works/pi-coding-agent and ensure 'pi' is on PATH.`);
  return [];
}

/**
 * OPR.0.3.4.7 — async post-preflight probe: verify Codex profile-v2 LOADS
 * for all Codex nodes with a non-empty codex_config_profile. Called AFTER
 * the synchronous preflight passes (codex --version already verified).
 * Returns errors to append to the preflight result; empty = all profiles load.
 */
export async function verifyCodexProfiles(
  rigSpec: PodRigSpec,
  probe: CodexProfileProbe,
  codexHome: () => string,
): Promise<string[]> {
  const { verifyCodexProfileLoads } = await import("./provider/ports.js");
  const errors: string[] = [];
  const checkedProfiles: Set<string> = new Set();
  for (const pod of rigSpec.pods) {
    for (const member of pod.members) {
      if (member.runtime !== "codex") continue;
      const profile = member.codexConfigProfile?.trim();
      if (!profile) continue;
      if (checkedProfiles.has(profile)) continue;
      checkedProfiles.add(profile);
      const result = await verifyCodexProfileLoads(profile, probe, undefined, codexHome());
      if (!result.ok) {
        errors.push(`${pod.id}.${member.id}: ${result.error}${result.migrationHint ? ` Fix: ${result.migrationHint}` : ""}`);
      }
    }
  }
  return errors;
}

function isWithinRoot(candidateRealPath: string, rootRealPath: string): boolean {
  const normCandidate = nodePath.resolve(candidateRealPath);
  const normRoot = nodePath.resolve(rootRealPath);
  if (normCandidate === normRoot) return true;
  const prefix = normRoot.endsWith(nodePath.sep) ? normRoot : `${normRoot}${nodePath.sep}`;
  return normCandidate.startsWith(prefix);
}

function resolveAllowedRoots(fsOps: GuardedRigSpecFsOps, roots: readonly string[]): string[] {
  const out: string[] = [];
  for (const r of roots) {
    if (!r) continue;
    try {
      out.push(fsOps.guardedRead.realpath(r));
    } catch {
      try {
        out.push(fsOps.realpath(r));
      } catch {
        out.push(nodePath.resolve(r));
      }
    }
  }
  return out;
}

/**
 * HarnessTax 3E.1 / U5 F3: read a guidance, startup, or skill file for boot prefix
 * estimation through the shared guarded file reader, strictly confined to the
 * resolved spec/agent source roots so symlinks escaping outside the spec are never counted.
 */
export function readContainedSpecFile(
  fsOps: GuardedRigSpecFsOps,
  filePath: string,
  allowedRoots: readonly string[],
): { ok: true; content: string; bytes: number; realPath: string } | { ok: false; reason: string } {
  const checked = checkGuardedFileWith(fsOps.guardedRead, SPEC_FILE_KIND, filePath, filePath);
  if (!checked.ok) {
    return { ok: false, reason: `${filePath} (${checked.reason})` };
  }
  const resolvedRoots = resolveAllowedRoots(fsOps, allowedRoots);
  if (!resolvedRoots.some((root) => isWithinRoot(checked.realPath, root))) {
    return { ok: false, reason: `${filePath} (escapes resolved spec sources)` };
  }
  return { ok: true, content: checked.content, bytes: checked.bytes, realPath: checked.realPath };
}

function measureSeatFootprint(input: {
  logicalId: string;
  runtime: string;
  cultureBytes: number;
  config: ReturnType<typeof resolveNodeConfig> extends infer R ? R extends { ok: true; config: infer C } ? C : never : never;
  resolvedAgentSourcePath: string;
  rigRoot: string;
  allowedRoots: readonly string[];
  member: RigSpecPodMember;
  fsOps: GuardedRigSpecFsOps;
}): SeatPrefixFootprint {
  let guidanceAndStartupBytes = 0;
  const seenFiles: Set<string> = new Set();
  const unmeasuredFiles: string[] = [];

  const addFile = (abs: string, roots: readonly string[]): void => {
    const key = nodePath.resolve(abs);
    if (seenFiles.has(key)) return;
    seenFiles.add(key);
    const read = readContainedSpecFile(input.fsOps, key, roots);
    if (read.ok) {
      guidanceAndStartupBytes += read.bytes;
    } else {
      unmeasuredFiles.push(read.reason);
    }
  };

  for (const g of input.config.selectedResources.guidance) {
    const abs = nodePath.resolve(g.sourcePath, (g.resource as { path: string }).path);
    addFile(abs, [g.sourcePath, ...input.allowedRoots]);
  }
  for (const sf of input.config.startup.files) {
    if (nodePath.isAbsolute(sf.path)) {
      addFile(sf.path, input.allowedRoots);
      continue;
    }
    const agentCandidate = nodePath.resolve(input.resolvedAgentSourcePath, sf.path);
    const rigCandidate = nodePath.resolve(input.rigRoot, sf.path);
    if (input.fsOps.exists(agentCandidate)) {
      addFile(agentCandidate, [input.resolvedAgentSourcePath, input.rigRoot, ...input.allowedRoots]);
    } else if (input.fsOps.exists(rigCandidate)) {
      addFile(rigCandidate, [input.rigRoot, input.resolvedAgentSourcePath, ...input.allowedRoots]);
    } else {
      unmeasuredFiles.push(`${sf.path} (not_found)`);
    }
  }

  let skillsFrontmatterBytes = 0;
  for (const sk of input.config.selectedResources.skills) {
    const skillPath = nodePath.resolve(sk.sourcePath, (sk.resource as { path: string }).path, "SKILL.md");
    const read = readContainedSpecFile(input.fsOps, skillPath, [sk.sourcePath, ...input.allowedRoots]);
    if (read.ok) {
      skillsFrontmatterBytes += extractSkillFrontmatterBytes(read.content);
    } else {
      unmeasuredFiles.push(read.reason);
    }
  }

  const allowlistedMcpToolCount = Object.values(input.member.mcpServers ?? {}).reduce(
    (sum, srv) => sum + srv.enabledTools.length,
    0,
  );
  const staticMcpFragmentCount = input.config.selectedResources.runtimeResources.filter((rr) => {
    const res = rr.resource as { runtime?: string; type?: string };
    return res.runtime === input.member.runtime
      && (res.type === "claude_mcp_fragment" || res.type === "codex_config_fragment");
  }).length;

  return estimateSeatPrefixFootprint({
    logicalId: input.logicalId,
    runtime: input.runtime,
    cultureBytes: input.cultureBytes,
    guidanceAndStartupBytes,
    skillsFrontmatterBytes,
    allowlistedMcpToolCount,
    staticMcpFragmentCount,
    unmeasuredFiles,
  });
}

/**
 * Offline per-seat prefix footprint collector for `rig spec audit` (no daemon, no runtime probes).
 * Uses the exact same guarded spec-bounded reader and estimator as `preflightValidatedSpec`.
 */
export function collectRigSpecFootprints(
  rigSpec: PodRigSpec,
  ctx: Pick<
    PreflightSpecContext,
    "rigRoot" | "fsOps" | "host" | "catalogPathJudgeIo" | "catalogGitReads" | "catalogTreeReads"
  > & { pluginHome?: string },
): SeatPrefixFootprint[] {
  let cultureBytes = 0;
  if (rigSpec.cultureFile) {
    const target = resolveCultureFileWith(ctx.fsOps.guardedRead, rigSpec.cultureFile, ctx.rigRoot);
    if (target.ok) {
      const checked = checkCultureFileWith(ctx.fsOps.guardedRead, rigSpec.cultureFile, target.absolutePath);
      if (checked.ok) cultureBytes = checked.bytes;
    }
  }

  const footprints: SeatPrefixFootprint[] = [];
  for (const pod of rigSpec.pods) {
    for (const member of pod.members) {
      if (member.agentRef === "builtin:terminal") continue;
      const resolveResult = resolveAgentRef(member.agentRef, ctx.rigRoot, ctx.fsOps);
      if (!resolveResult.ok) continue;
      const configResult = resolveNodeConfig({
        homedir: ctx.host.homeDir(),
        env: ctx.host.environment(),
        pluginHome: ctx.pluginHome ?? nodePath.join(ctx.host.homeDir(), ".openrig"),
        baseSpec: resolveResult.resolved,
        importedSpecs: resolveResult.imports,
        collisions: resolveResult.collisions,
        profileName: member.profile,
        specRoot: ctx.rigRoot,
        systemSkills: [],
        member,
        pod,
        rig: rigSpec,
        catalogPathJudgeIo: ctx.catalogPathJudgeIo,
        catalogGitReads: ctx.catalogGitReads,
        catalogTreeReads: ctx.catalogTreeReads,
      });
      if (!configResult.ok) continue;
      const allowedRoots = [
        ctx.rigRoot,
        resolveResult.resolved.sourcePath,
        ...resolveResult.imports.map((imp) => imp.sourcePath),
        ...configResult.config.selectedResources.guidance.map((g) => g.sourcePath),
        ...configResult.config.selectedResources.skills.map((s) => s.sourcePath),
      ];
      footprints.push(measureSeatFootprint({
        logicalId: `${pod.id}.${member.id}`,
        runtime: member.runtime,
        cultureBytes,
        config: configResult.config,
        resolvedAgentSourcePath: resolveResult.resolved.sourcePath,
        rigRoot: ctx.rigRoot,
        allowedRoots,
        member,
        fsOps: ctx.fsOps,
      }));
    }
  }
  return footprints;
}
