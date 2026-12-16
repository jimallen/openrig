import nodePath from "node:path";
import type { PathJudgeIo } from "./provider/ports.js";
import { canonicalCompactionStrategy, canonicalContinuityMechanic } from "./agent-manifest.js";
import type { ProfileSpec, LifecycleDefaults, SkillResource, GuidanceResource, SubagentResource, RuntimeResource, PluginResource } from "./profile-spec-types.js";
import type { RigSpec, RigSpecPod, RigSpecPodMember } from "./rigspec-types.js";
import type { AgentSpec } from "./agent-manifest.js";
import type { StartupBlock } from "./startup-block.js";
import type { ResolvedAgentSpec, ResourceCollision } from "./agent-resolver.js";
import { resolveAuthoredCwd } from "./cwd-resolution.js";
import type { HostEnvVars } from "./host-environment.js";
import { resolveStartup } from "./startup-resolver.js";
import { discoverSkillsForRuntime, parseSkillFrontmatter, type CatalogTreeReads, CATALOG_GIT_FIX, catalogGitProblem, catalogRootRefusal, catalogRootVerdict, inspectSkillDirectory, listPluginSkillNames, resolvePluginSkills, resolveSkillLoadout, type CatalogRepositoryReads, type SkillLoadout } from "./skill/ports.js";
import { isNativeRuntime, isSkillRuntime } from "./runtime.js";
import { resolvePluginPath } from "./projection-planner.js";

// -- Types --

export interface QualifiedResource {
  effectiveId: string;
  sourceSpec: string;
  sourcePath: string;
  resource: SkillResource | GuidanceResource | SubagentResource | RuntimeResource | PluginResource;
}

export interface ResolvedResources {
  skills: QualifiedResource[];
  guidance: QualifiedResource[];
  subagents: QualifiedResource[];
  plugins: QualifiedResource[];
  runtimeResources: QualifiedResource[];
}

export interface ResolvedNodeConfig {
  runtime: string;
  model: string | undefined;
  effort: string | undefined;
  cwd: string;
  restorePolicy: string;
  /** OPR.0.5.6.20 — resolved continuity mode (canonical vocabulary; most-specific-wins). */
  compactionStrategy: string;
  /** Resolved continuity mechanic; absent unless explicitly declared. */
  mechanic: string | undefined;
  lifecycle: LifecycleDefaults | undefined;
  selectedResources: ResolvedResources;
  startup: StartupBlock;
  resolvedSpecName: string;
  resolvedSpecVersion: string;
  resolvedSpecHash: string;
  /**
   * Per-seat activity-detection tuning. Forwarded verbatim from
   * `profile.activity` after agent-manifest normalization. Currently
   * inert: the live poller uses the global 3s default and does not
   * read per-seat windows. Retained for a future per-seat decision.
   */
  activity?: { silenceWindowSeconds?: number } | undefined;
  /** Effective managed sources, including explicitly selected bundle overrides.
   *  Runtime projection uses these for exact-byte ownership reconciliation. */
  skillLoadout?: SkillLoadout;
  skillWarnings?: string[];
}

export interface ResolutionContext {
  baseSpec: ResolvedAgentSpec;
  importedSpecs: ResolvedAgentSpec[];
  collisions: ResourceCollision[];
  profileName: string;
  specRoot?: string | undefined;
  cwdOverride?: string | undefined;
  member: RigSpecPodMember;
  pod: RigSpecPod;
  rig: RigSpec;
  operatorStartup?: StartupBlock;
  /** V0.3.0 daemon-skill-discovery (SC-29 #7): operator home directory
   *  used to scan filesystem-discovered skills (~/.openrig/skills/,
   *  ~/.claude/skills/, ~/.agents/skills/). The host's home in production
   *  (HostEnvironment.homeDir); tests inject a fixture root. */
  homedir: string;
  /** The environment an authored cwd's `$VAR` names (HostEnvironment.environment in production; workspaces-ilu0). */
  env: HostEnvVars;
  /** The OpenRig home `openrig-home:` plugin paths resolve against (HostEnvironment.openrigHome in production; workspaces-egy6.13). Not `openrigHome` below: that
   *  one is optional and its absence changes the catalog-root judgement (n31). */
  pluginHome: string;
  /** Config-resolved managed skill catalog root. */
  skillsRoot?: string | undefined;
  /** The path judge for the managed skill catalog root (workspaces-n31); node:fs unless a caller (a test) passes another. */
  catalogPathJudgeIo: PathJudgeIo;
  /** Required outbound port for the catalog git judgement; production passes the adapter and tests pass an adapter or fake. */
  catalogGitReads: CatalogRepositoryReads;
  /** The file tree's reads (workspaces-je62), a sibling of the git port. */
  catalogTreeReads: CatalogTreeReads;
  /** The OpenRig home (workspaces-n31): a catalog root that resolves inside it is not judged. Absent, every root is judged. */
  openrigHome?: string;
  /** System World-owned managed skill identities. When absent, the legacy
   *  catalog.yaml selector remains the compatibility fallback. */
  systemSkills?: string[] | undefined;
  /** A selected System World that could not be resolved. This is a launch
   *  refusal, never a silent fallback to the legacy catalog selector. */
  systemWorldError?: string | undefined;
}

export type ResolutionResult =
  | { ok: true; config: ResolvedNodeConfig }
  | { ok: false; errors: string[] };

// -- Constants --

const RESOURCE_CATEGORIES = ["skills", "guidance", "subagents", "plugins", "runtimeResources"] as const;
type ResourceCategory = typeof RESOURCE_CATEGORIES[number];

const RESTORE_POLICY_LEVEL: Record<string, number> = {
  resume_if_possible: 0,
  relaunch_fresh: 1,
  checkpoint_only: 2,
};

// -- Public API --

/**
 * Resolve effective node configuration from agent spec, profile, and rig context.
 * @param ctx - resolution context with all inputs
 * @returns resolved config or errors
 */
export function resolveNodeConfig(ctx: ResolutionContext): ResolutionResult {
  const errors: string[] = [];
  if (ctx.systemWorldError) return { ok: false, errors: [`system_world_invalid: ${ctx.systemWorldError}`] };
  const { baseSpec, importedSpecs, profileName, member, pod, rig } = ctx;
  const spec = baseSpec.spec;

  // 1. Validate profile exists
  const profile = spec.profiles[profileName];
  if (!profile) {
    return { ok: false, errors: [`Profile "${profileName}" not found in spec "${spec.name}". Available: ${Object.keys(spec.profiles).join(", ") || "(none)"}` ] };
  }

  // 2. Build combined resource pool
  const pool = buildResourcePool(baseSpec, importedSpecs);

  // V0.3.0 daemon-skill-discovery (SC-29 #7): runtime + cwd must be
  // resolved BEFORE the pool is queried, so the filesystem skill scan
  // targets the right runtime's path layout (claude-code → .claude/;
  // codex → .agents/) at the right cwd. Order swapped from prior
  // versions where runtime/cwd were computed AFTER the pool.
  const runtime = member.runtime
    ?? profile.preferences?.runtime
    ?? spec.defaults?.runtime
    ?? "claude-code";

  const model = member.model
    ?? profile.preferences?.model
    ?? spec.defaults?.model;

  const rawEffort = member.effort
    ?? profile.preferences?.effort
    ?? spec.defaults?.effort;
  const effort = typeof rawEffort === "string" && rawEffort.trim()
    ? rawEffort.trim()
    : undefined;

  const cwd = ctx.cwdOverride
    ? nodePath.resolve(ctx.cwdOverride)
    : resolveAuthoredCwd(member.cwd, ctx.specRoot || null, (p) => ctx.catalogTreeReads.pathExists(p), ctx.env, ctx.homedir);

  // workspaces-n31: the managed catalog root is also discovery's shared library (below), so it is judged before anything in it is read,
  // a SKILL.md by discovery included: a root another user could change is refused, named, and nothing from it reaches the pool.
  const catalogRoot = ctx.skillsRoot ?? nodePath.join(ctx.homedir, ".openrig", "skills");
  // The verdict is decided once here and honoured by discovery and the loadout below (verify-sec2 F1): an absent root is read by neither.
  const rootVerdict = catalogRootVerdict(catalogRoot, ctx.catalogPathJudgeIo, ctx.openrigHome);
  if (rootVerdict.kind === "refused") {
    const refusal = catalogRootRefusal(rootVerdict, catalogRoot);
    return { ok: false, errors: [`${refusal.code}: ${refusal.message}`] };
  }
  // workspaces-g9q: and its git directory, which the catalog's reads run git in (an absent root is read by nothing, so has none to judge).
  const unprotectedCatalogGit = rootVerdict.kind === "absent" ? null : catalogGitProblem(catalogRoot, ctx.catalogGitReads, ctx.catalogTreeReads, ctx.catalogPathJudgeIo, ctx.openrigHome);
  if (unprotectedCatalogGit) return { ok: false, errors: [`catalog_git_unprotected: ${unprotectedCatalogGit}. ${CATALOG_GIT_FIX}`] };

  // 2b. Augment the pool with filesystem-discovered skills. Rig-local
  // resources.skills (already in the pool from buildResourcePool) win
  // over discovered same-id entries. Most-specific-wins precedence:
  // rig-local agent.yaml > rig-bundled cwd > spec-install-dir >
  // runtime-specific user library > shared ~/.openrig/skills/. The
  // internal ordering among discovery roots lives in
  // skill-discovery.listScanRoots; here we only enforce that
  // rig-local declarations are not overwritten by discovery.
  const rejectedSkillsByBasename: Map<string, { path: string; reason: string }> = new Map();
  if (isSkillRuntime(runtime)) {
    const discovery = discoverSkillsForRuntime({
      runtime,
      homedir: ctx.homedir,
      cwd,
      specInstallDir: ctx.specRoot,
      ...(ctx.skillsRoot ? { skillsRoot: ctx.skillsRoot } : {}),
      ...(rootVerdict.kind === "absent" ? { skillsRootAbsent: true } : {}),
    }, ctx.catalogTreeReads);
    for (const discovered of discovery.skills) {
      if (pool.skills.has(discovered.id)) continue; // rig-local-wins
      pool.skills.set(discovered.id, [{
        effectiveId: discovered.id,
        sourceSpec: "discovered",
        sourcePath: discovered.path,
        resource: discovered,
      }]);
    }
    // Index rejected skills by directory basename so a profile that
    // references the same name as a structurally-broken SKILL.md gets
    // the precise rejection reason instead of a bare "not found in
    // resource pool" error.
    for (const r of discovery.rejected) {
      const base = nodePath.basename(r.path);
      if (!rejectedSkillsByBasename.has(base)) rejectedSkillsByBasename.set(base, r);
    }
  }

  // S04 — compose independently-selected managed skills around the existing
  // topology selector (profile.uses.skills). System comes from catalog.yaml;
  // project comes from project.yaml install.skills. Topology resources that
  // are not catalog-managed retain the established AgentSpec/local behavior.
  const catalogResult = resolveSkillLoadout({
    catalogRoot,
    ...(ctx.systemSkills !== undefined ? { systemSkills: ctx.systemSkills } : {}),
    topologySkills: profile.uses.skills,
    projectRoot: cwd,
    allowMissingTopology: true,
    rootVerdict,
    gitProblem: unprotectedCatalogGit,   // workspaces-g9q: decided once above, with the same judge and home
    pathJudgeIo: ctx.catalogPathJudgeIo,
    catalogGitReads: ctx.catalogGitReads,
    catalogTreeReads: ctx.catalogTreeReads,
  });
  // Discovery reads only the working tree, so it can't find a catalog skill whose folder or SKILL.md was deleted or
  // whose name was edited. A profile skill the catalog skipped for uncommitted content is named below, not missing.
  const skippedTopology = new Set(catalogResult.ok
    ? (catalogResult.loadout.skipped ?? []).filter((skip) => skip.selectedBy.includes("topology")).map((skip) => skip.id)
    : []);

  // 3. Resolve profile uses against the augmented pool
  const selectedResult = resolveProfileUses(profile, pool, errors, skippedTopology);
  if (errors.length > 0 || selectedResult === null) {
    // Augment "skills: \"<id>\" not found in resource pool" errors
    // with the structural-rejection reason when the basename matches
    // a discovered-but-rejected SKILL.md directory. Operators see
    // exactly what to fix instead of a vague pool miss.
    const enhanced = errors.map((err) => {
      const m = /^Profile uses skills: "([^"]+)" not found in resource pool$/.exec(err);
      const ref = m?.[1];
      if (!m || ref === undefined) return err;
      const rejection = rejectedSkillsByBasename.get(ref);
      if (!rejection) return err;
      return `Profile uses skills: "${ref}" rejected — ${rejection.reason} (at ${rejection.path})`;
    });
    return { ok: false, errors: enhanced };
  }

  if (!catalogResult.ok) {
    return { ok: false, errors: catalogResult.errors.map((error) => `${error.code}: ${error.message}`) };
  }
  const skips = catalogResult.loadout.skipped ?? [];
  const skillWarnings: string[] = skips.map((skip) => skip.message);
  // Filesystem discovery scans the catalog's working tree too, and a profile may declare a source inside a catalog
  // folder, so a skipped folder's bytes could still reach the adapter through the profile's selection. Drop a
  // selection whose source is a skipped folder or inside one; a source elsewhere, such as a rig bundle, keeps it.
  const skippedDirs = skips.map((skip) => ({ real: realDir(ctx.catalogTreeReads, skip.sourceDir), dir: skip.sourceDir }));
  for (let i = selectedResult.skills.length - 1; i >= 0 && skippedDirs.length > 0; i--) {
    const entry = selectedResult.skills[i];
    if (entry === undefined) continue;
    const resource = entry.resource as SkillResource;
    const source = realDir(ctx.catalogTreeReads, nodePath.isAbsolute(resource.path) ? resource.path : nodePath.resolve(entry.sourcePath, resource.path));
    const skipped = skippedDirs.find(({ real }) => source === real || isWithin(real, source));
    if (!skipped) continue;
    selectedResult.skills.splice(i, 1);
    if (!skips.some((skip) => skip.id === entry.effectiveId && skip.selectedBy.length > 0)) {
      skillWarnings.push(`selected_skill_skipped: '${entry.effectiveId}' (selected by topology) is inside ${skipped.dir}, which has uncommitted content; a copy already projected is kept as it was, and the new content is not projected until it is committed or restored`);
    }
  }
  for (const managed of catalogResult.loadout.entries) {
    const qualified: QualifiedResource = {
      effectiveId: managed.id,
      sourceSpec: `skill-catalog@${managed.revision}`,
      sourcePath: managed.sourceRoot,
      resource: { id: managed.id, path: nodePath.relative(managed.sourceRoot, managed.sourceDir) },
    };
    const index = selectedResult.skills.findIndex((entry) => entry.effectiveId === managed.id);
    const existing = index >= 0 ? selectedResult.skills[index] : undefined;
    if (existing !== undefined) {
      const resource = existing.resource as SkillResource;
      const existingPath = nodePath.isAbsolute(resource.path)
        ? resource.path
        : nodePath.resolve(existing.sourcePath, resource.path);
      try {
        // The selection's bytes are compared, and later copied, through paths joined onto existingPath (`..` collapsed),
        // while its folder listing follows a link before `..`. When the two readings differ, refuse with both named
        // rather than project one folder's listing with another folder's bytes (workspaces-dnko).
        const asOpened = ctx.catalogTreeReads.realpath(existingPath);
        let collapsed: string | null;
        try { collapsed = ctx.catalogTreeReads.realpath(nodePath.resolve(existingPath)); } catch { collapsed = null; }
        if (collapsed !== asOpened) {
          throw new Error(`the source names two folders: ${asOpened} as the operating system opens it, and ${collapsed ?? `${nodePath.resolve(existingPath)} (unresolvable)`} once its ".." is collapsed`);
        }
        const tree = inspectSkillDirectory(ctx.catalogTreeReads, existingPath);
        const bundleRoot = selectedBundleRoot(ctx, existing, existingPath);
        if (bundleRoot) {
          const parsed = parseSkillFrontmatter(ctx.catalogTreeReads.readText(nodePath.join(existingPath, "SKILL.md")));
          if (!parsed.ok) throw new Error(parsed.reason);
          if (parsed.frontmatter.name !== resource.id) {
            throw new Error(`skill frontmatter name '${parsed.frontmatter.name}' does not match selected identity '${resource.id}'`);
          }
          if (tree.digest !== managed.digest) {
            skillWarnings.push(`skill_bundle_precedence: selected '${existing.effectiveId}' from ${existingPath} instead of differing managed catalog ${managed.sourceDir}; the managed catalog was not changed`);
          }
          // Keep the adapter source and the pre-launch reconciler on the same bytes.
          // The existing ownership rules still protect edits in the target workspace.
          const sourceSpec = [baseSpec, ...importedSpecs].find((item) => item.sourcePath === existing.sourcePath) ?? baseSpec;
          Object.assign(managed, {
            sourceDir: existingPath, sourceRoot: bundleRoot,
            revision: `agent-spec:${sourceSpec.hash}`, digest: tree.digest, files: tree.files,
            selectedBy: [...new Set([...managed.selectedBy, "topology" as const])],
          });
          continue;
        }
        if (tree.digest !== managed.digest) {
          return {
            ok: false,
            errors: [
              `skill_identity_conflict: topology selection '${managed.id}' resolves to different content at ${existingPath} than managed catalog ${managed.sourceDir}; remove the duplicate source or make the bytes identical`,
            ],
          };
        }
      } catch (err) {
        return {
          ok: false,
          errors: [`skill_identity_conflict: cannot compare topology selection '${managed.id}' at ${existingPath}: ${(err as Error).message}`],
        };
      }
      selectedResult.skills[index] = qualified;
    }
    else selectedResult.skills.push(qualified);
  }
  selectedResult.skills.sort((a, b) => a.effectiveId < b.effectiveId ? -1 : a.effectiveId > b.effectiveId ? 1 : 0);

  // `uses.plugin_skills` narrows which of a selected plugin's skills the seat gets. The names are checked here for
  // every runtime, so a misspelt name fails preflight and launch with the plugin's real skill names, not silently.
  const pluginSkillSelection = resolvePluginSkillSelection(ctx.catalogTreeReads, profileName, profile, pool, selectedResult.plugins, runtime, ctx.homedir, ctx.pluginHome);
  if (!pluginSkillSelection.ok) return { ok: false, errors: pluginSkillSelection.errors };

  // A selected plugin's skills reach Claude Code and Codex seats through the managed
  // loadout, because neither runtime reads skills from the plugin folder projected into
  // the working directory. A skill the profile already selects keeps that source.
  // A plugin_skills selection filters only this loadout; the plugin folder (its hooks and
  // every file they read) is still projected whole by the projection plan.
  if (runtime === "claude-code" || runtime === "codex") {
    const selectedIds = new Set(selectedResult.skills.map((skill) => skill.effectiveId));
    for (const plugin of selectedResult.plugins) {
      const resource = plugin.resource as PluginResource;
      const include = pluginSkillSelection.byPlugin.get(plugin.effectiveId);
      const pluginSkills = resolvePluginSkills({
        tree: ctx.catalogTreeReads,
        pluginId: resource.id,
        pluginRoot: resolvePluginPath(resource.source.path, plugin.sourcePath, ctx.homedir, ctx.pluginHome),
        runtime,
        pluginType: resource.pluginType,
        ...(include ? { include } : {}),
      });
      skillWarnings.push(...pluginSkills.warnings);
      for (const skill of pluginSkills.entries) {
        if (selectedIds.has(skill.id)) continue;
        selectedIds.add(skill.id);
        catalogResult.loadout.entries.push(skill);
      }
    }
    catalogResult.loadout.entries.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  }

  // 7. Resolve restorePolicy with narrowing
  const restorePolicyResult = resolveRestorePolicy(spec, profile, member);
  if (!restorePolicyResult.ok) {
    return { ok: false, errors: [restorePolicyResult.error] };
  }

  // 7b. Resolve compactionStrategy (OPR.0.5.6.20 — override-wins, aliases normalized)
  const compactionResult = resolveCompactionStrategy(spec, profile, member);
  if (!compactionResult.ok) {
    return { ok: false, errors: [compactionResult.error] };
  }
  const mechanicResult = resolveContinuityMechanic(spec, profile, member);
  if (!mechanicResult.ok) {
    return { ok: false, errors: [mechanicResult.error] };
  }

  // 8. Resolve lifecycle
  const lifecycle = profile.lifecycle ?? spec.defaults?.lifecycle;

  // 9. Resolve startup layering
  const startup = resolveStartup({
    specStartup: spec.startup,
    profileStartup: profile.startup,
    rigCultureFile: rig.cultureFile,
    rigStartup: rig.startup,
    podStartup: pod.startup,
    memberStartup: member.startup,
    operatorStartup: ctx.operatorStartup,
  });

  return {
    ok: true,
    config: {
      runtime,
      model,
      effort,
      cwd,
      restorePolicy: restorePolicyResult.policy,
      compactionStrategy: compactionResult.strategy,
      mechanic: mechanicResult.mechanic,
      lifecycle,
      selectedResources: selectedResult,
      startup,
      resolvedSpecName: spec.name,
      resolvedSpecVersion: spec.version,
      resolvedSpecHash: baseSpec.hash,
      // Slice 15 — pass through the parsed activity block (or undefined
      // when the profile didn't declare one). NodeLauncher applies the
      // default 3s when this is missing.
      activity: profile.activity,
      skillLoadout: catalogResult.loadout,
      ...(skillWarnings.length ? { skillWarnings } : {}),
    },
  };
}

/** Check a profile's `uses.plugin_skills` against the plugins it selects and the skills each plugin has. Returns, per
 *  selected plugin (by effective id), the skill names to keep; a plugin absent from the map keeps all its skills.
 *  Each map key is a distinct ref and resolves to its own pool entry, so no plugin can be named twice. */
function resolvePluginSkillSelection(
  tree: CatalogTreeReads,
  profileName: string,
  profile: ProfileSpec,
  pool: ResourcePool,
  selectedPlugins: QualifiedResource[],
  runtime: string,
  home: string,
  openrigHome: string,
): { ok: true; byPlugin: Map<string, readonly string[]> } | { ok: false; errors: string[] } {
  const byPlugin: Map<string, readonly string[]> = new Map();
  const errors: string[] = [];
  const field = `Profile "${profileName}" uses.plugin_skills`;
  for (const [ref, names] of Object.entries(profile.uses.pluginSkills ?? {})) {
    const pooled = pool.plugins.get(ref);
    const singlePooled = pooled?.length === 1 ? pooled[0] : undefined;
    const plugin = singlePooled !== undefined ? selectedPlugins.find((selected) => selected.effectiveId === singlePooled.effectiveId) : undefined;
    if (!plugin) {
      errors.push(`${field}: "${ref}" is not a plugin this profile selects in uses.plugins`);
      continue;
    }
    const resource = plugin.resource as PluginResource;
    const pluginRoot = resolvePluginPath(resource.source.path, plugin.sourcePath, home, openrigHome);
    const available = listPluginSkillNames(tree, pluginRoot, isNativeRuntime(runtime) ? runtime : "claude-code");
    const unknown = names.filter((name) => !available.includes(name));
    if (unknown.length > 0) {
      errors.push(`${field}: plugin "${ref}" has no skill named ${unknown.map((name) => `"${name}"`).join(", ")}; its skills (at ${pluginRoot}) are: ${available.join(", ") || "none"}`);
      continue;
    }
    byPlugin.set(plugin.effectiveId, [...names]);
  }
  return errors.length > 0 ? { ok: false, errors } : { ok: true, byPlugin };
}

/** The folder the OS opens for `path`, through the tree-reads port; the lexical path when it cannot be resolved. */
function realDir(tree: CatalogTreeReads, path: string): string {
  try {
    return tree.realpath(path);
  } catch {
    return nodePath.resolve(path);
  }
}

/** True when `child` is strictly inside `root`; `root-other` beside `root` is not. */
function isWithin(root: string, child: string): boolean {
  const rel = nodePath.relative(root, child);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${nodePath.sep}`) && !nodePath.isAbsolute(rel);
}

/** Only profile-selected resources reach this check. Ambient cwd/home discovery
 * does not gain precedence merely because a profile mentions its identity. */
function selectedBundleRoot(ctx: ResolutionContext, entry: QualifiedResource, source: string): string | null {
  const within = (root: string, child: string): boolean => {
    const rel = nodePath.relative(root, child);
    return rel !== "" && rel !== ".." && !rel.startsWith(`..${nodePath.sep}`) && !nodePath.isAbsolute(rel);
  };
  const roots = entry.sourceSpec === "discovered"
    ? (ctx.specRoot && within(nodePath.join(ctx.specRoot, "skills"), source) ? [ctx.specRoot] : [])
    : [ctx.specRoot, entry.sourcePath].filter((root): root is string => !!root && within(root, source));
  for (const root of roots) {
    const canonicalRoot = ctx.catalogTreeReads.realpath(root);
    if (within(canonicalRoot, ctx.catalogTreeReads.realpath(source))) return nodePath.resolve(root);
  }
  return null;
}

// -- Resource pool --

interface PoolEntry {
  effectiveId: string;
  sourceSpec: string;
  sourcePath: string;
  resource: SkillResource | GuidanceResource | SubagentResource | RuntimeResource | PluginResource;
}

type ResourcePool = Record<ResourceCategory, Map<string, PoolEntry[]>>;

function buildResourcePool(base: ResolvedAgentSpec, imports: ResolvedAgentSpec[]): ResourcePool {
  const pool: ResourcePool = {
    skills: new Map(),
    guidance: new Map(),
    subagents: new Map(),
    plugins: new Map(),
    runtimeResources: new Map(),
  };

  // Base spec resources (unqualified id)
  for (const cat of RESOURCE_CATEGORIES) {
    const resources = (base.spec.resources[cat] as { id: string }[] | undefined) ?? [];
    for (const r of resources) {
      const entries = pool[cat].get(r.id) ?? [];
      entries.push({ effectiveId: r.id, sourceSpec: base.spec.name, sourcePath: base.sourcePath, resource: r as PoolEntry["resource"] });
      pool[cat].set(r.id, entries);
    }
  }

  // Imported spec resources (qualified id only)
  // Per proposal: "base resources keep the unqualified local id" and
  // "colliding imported resources remain addressable only by qualified id"
  for (const imp of imports) {
    for (const cat of RESOURCE_CATEGORIES) {
      const resources = (imp.spec.resources[cat] as { id: string }[] | undefined) ?? [];
      for (const r of resources) {
        const qualifiedId = `${imp.spec.name}:${r.id}`;
        // Index under qualified id only
        const qualEntries = pool[cat].get(qualifiedId) ?? [];
        qualEntries.push({ effectiveId: qualifiedId, sourceSpec: imp.spec.name, sourcePath: imp.sourcePath, resource: r as PoolEntry["resource"] });
        pool[cat].set(qualifiedId, qualEntries);

        // If no base resource with this id exists, also index under unqualified id
        // so a single import's resource can be referenced without qualification.
        // If a base resource exists, the base owns the unqualified id (no collision).
        // If multiple imports share the same unqualified id (no base), it's ambiguous.
        const existing = pool[cat].get(r.id);
        if (existing === undefined) {
          pool[cat].set(r.id, [{ effectiveId: r.id, sourceSpec: imp.spec.name, sourcePath: imp.sourcePath, resource: r as PoolEntry["resource"] }]);
        } else {
          // Only add for ambiguity if the existing entry is NOT from the base spec
          const hasBase = existing.some((e) => e.sourceSpec === base.spec.name);
          if (!hasBase) {
            existing.push({ effectiveId: qualifiedId, sourceSpec: imp.spec.name, sourcePath: imp.sourcePath, resource: r as PoolEntry["resource"] });
          }
          // If base owns it, imported version is only reachable via qualified id — no unqualified indexing
        }
      }
    }
  }

  return pool;
}

function resolveProfileUses(
  profile: ProfileSpec,
  pool: ResourcePool,
  errors: string[],
  /** Skill references the managed catalog skipped for uncommitted content: reported there, never missing here. */
  skippedSkills: ReadonlySet<string> = new Set(),
): ResolvedResources | null {
  const result: ResolvedResources = {
    skills: [],
    guidance: [],
    subagents: [],
    plugins: [],
    runtimeResources: [],
  };

  const usesMap: Record<string, string[]> = {
    skills: profile.uses.skills,
    guidance: profile.uses.guidance,
    subagents: profile.uses.subagents,
    plugins: profile.uses.plugins,
    runtimeResources: profile.uses.runtimeResources,
  };

  for (const cat of RESOURCE_CATEGORIES) {
    const refs = usesMap[cat] ?? [];
    for (const ref of refs) {
      const entries = pool[cat].get(ref);
      if (!entries || entries.length === 0) {
        if (cat === "skills" && skippedSkills.has(ref)) continue;
        errors.push(`Profile uses ${cat}: "${ref}" not found in resource pool`);
        continue;
      }
      if (entries.length > 1) {
        // Ambiguous unqualified reference
        const sources = entries.map((e) => e.sourceSpec).join(", ");
        errors.push(`Profile uses ${cat}: "${ref}" is ambiguous (declared in: ${sources}). Use a qualified id like "specname:${ref}"`);
        continue;
      }
      const onlyEntry = entries[0];
      if (onlyEntry === undefined) continue;
      result[cat].push({
        effectiveId: onlyEntry.effectiveId,
        sourceSpec: onlyEntry.sourceSpec,
        sourcePath: onlyEntry.sourcePath,
        resource: onlyEntry.resource,
      });
    }
  }

  return errors.length > 0 ? null : result;
}

// -- Restore policy narrowing --

/** OPR.0.5.6.20 — most-specific-WINS (spec default < profile < member), the
 * restore-policy PATTERN without its narrowing lattice: the four continuity modes are
 * unordered, so each more-specific level simply overrides. Aliases normalize through
 * the manifest's one vocabulary site; an invalid value at any level errors naming it. */
function resolveCompactionStrategy(
  spec: AgentSpec,
  profile: ProfileSpec,
  member: RigSpecPodMember,
): { ok: true; strategy: string } | { ok: false; error: string } {
  let current = "default-compaction";
  const specValue = spec.defaults?.lifecycle?.compactionStrategy;
  if (specValue) {
    const canonical = canonicalCompactionStrategy(specValue);
    if (canonical === null) return { ok: false, error: `Invalid compactionStrategy in spec defaults: "${specValue}"` };
    current = canonical;
  }
  const profileValue = (profile.lifecycle as { compactionStrategy?: string } | undefined)?.compactionStrategy;
  if (profileValue) {
    const canonical = canonicalCompactionStrategy(profileValue);
    if (canonical === null) return { ok: false, error: `Invalid compactionStrategy in profile: "${profileValue}"` };
    current = canonical;
  }
  if (member.compactionStrategy) {
    const canonical = canonicalCompactionStrategy(member.compactionStrategy);
    if (canonical === null) return { ok: false, error: `Invalid compactionStrategy in member: "${member.compactionStrategy}"` };
    current = canonical;
  }
  return { ok: true, strategy: current };
}

/** S20 A8: mechanic follows the exact shipped strategy path: spec default < profile < member. */
function resolveContinuityMechanic(
  spec: AgentSpec,
  profile: ProfileSpec,
  member: RigSpecPodMember,
): { ok: true; mechanic: string | undefined } | { ok: false; error: string } {
  let current: string | undefined;
  for (const [level, value] of [
    ["spec defaults", spec.defaults?.lifecycle?.mechanic],
    ["profile", profile.lifecycle?.mechanic],
    ["member", member.mechanic],
  ] as const) {
    if (value === undefined) continue;
    const canonical = canonicalContinuityMechanic(value);
    if (canonical === null) {
      return { ok: false, error: `Invalid mechanic in ${level}: "${String(value)}"` };
    }
    current = canonical;
  }
  return { ok: true, mechanic: current };
}

function resolveRestorePolicy(
  spec: AgentSpec,
  profile: ProfileSpec,
  member: RigSpecPodMember,
): { ok: true; policy: string } | { ok: false; error: string } {
  let current: string = spec.defaults?.lifecycle?.restorePolicy ?? "resume_if_possible";
  let currentLevel = RESTORE_POLICY_LEVEL[current] ?? 0;

  // Profile narrows
  if (profile.lifecycle?.restorePolicy) {
    const profileLevel = RESTORE_POLICY_LEVEL[profile.lifecycle.restorePolicy];
    if (profileLevel === undefined) {
      return { ok: false, error: `Invalid restorePolicy in profile: "${profile.lifecycle.restorePolicy}"` };
    }
    if (profileLevel < currentLevel) {
      return { ok: false, error: `Profile restorePolicy "${profile.lifecycle.restorePolicy}" broadens "${current}" — only narrowing is allowed` };
    }
    current = profile.lifecycle.restorePolicy;
    currentLevel = profileLevel;
  }

  // Member narrows
  if (member.restorePolicy) {
    const memberLevel = RESTORE_POLICY_LEVEL[member.restorePolicy];
    if (memberLevel === undefined) {
      return { ok: false, error: `Invalid restorePolicy on member: "${member.restorePolicy}"` };
    }
    if (memberLevel < currentLevel) {
      return { ok: false, error: `Member restorePolicy "${member.restorePolicy}" broadens "${current}" — only narrowing is allowed` };
    }
    current = member.restorePolicy;
  }

  return { ok: true, policy: current };
}
