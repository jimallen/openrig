import { parse as parseYaml } from "yaml";
import type { LifecycleDefaults, ProfileSpec, SkillResource, GuidanceResource, SubagentResource, RuntimeResource, PluginResource, PluginSource } from "./profile-spec-types.js";
import type { ValidationResult } from "./types.js";
import type { StartupBlock } from "./startup-block.js";
import {
  validateStartupBlock as sharedValidateStartupBlock,
  normalizeStartupBlock as sharedNormalizeStartupBlock,
} from "./startup-validation.js";
import { parseSessionName, validateSessionName } from "./session-name.js";
import { psArgvTokenHasWhitespace } from "./native-process-lineage.js";

// workspaces-pocg.10 C3: the AgentSpec aggregate's types live with the module that parses, validates and normalizes it.
export interface AgentResources {
  skills: SkillResource[];
  guidance: GuidanceResource[];
  subagents: SubagentResource[];
  plugins: PluginResource[];
  runtimeResources: RuntimeResource[];
}

export interface ImportSpec {
  ref: string;
  version?: string | undefined;
}

export interface AgentSpec {
  version: string;
  name: string;
  summary?: string | undefined;
  imports: ImportSpec[];
  defaults?: {
    runtime?: string | undefined;
    model?: string | undefined;
    effort?: string | undefined;
    lifecycle?: LifecycleDefaults;
  };
  startup: StartupBlock;
  resources: AgentResources;
  profiles: Record<string, ProfileSpec>;
}

// -- Constants --
const VALID_EXECUTION_MODES = new Set(["interactive_resident"]);
const VALID_COMPACTION_STRATEGIES = new Set(["default-compaction", "managed-compaction", "handover", "apprentice-handover"]);
/** OPR.0.5.6.20 A1 — the reserved-era spellings stay accepted through the deprecation
 *  window and normalize with an advisory, never silently. pod_continuity's disposition
 *  derives from the 0.5.2 source map: "the handover practice is pod_continuity's
 *  implementation, not a new concept". */
const DEPRECATED_COMPACTION_ALIASES: Record<string, string> = {
  harness_native: "default-compaction",
  pod_continuity: "handover",
};
/** Canonical form of a compaction strategy: new values pass through, deprecated aliases
 *  map, anything else is null. The ONE vocabulary site — resolvers import this rather
 *  than re-encoding the set (one-shared-resolution-path). */
export function canonicalCompactionStrategy(value: string): string | null {
  if (VALID_COMPACTION_STRATEGIES.has(value)) return value;
  return DEPRECATED_COMPACTION_ALIASES[value] ?? null;
}

/** One ingestion authority for the continuity mechanic address. */
export function canonicalContinuityMechanic(value: unknown): string | null {
  if (typeof value !== "string" || !validateSessionName(value)) return null;
  return parseSessionName(value).kind === "canonical" ? value : null;
}
const VALID_RESTORE_POLICIES = new Set(["resume_if_possible", "relaunch_fresh", "checkpoint_only"]);

import { validateSafePath } from "./path-safety.js";
import { parseAgentRef } from "./agent-ref-grammar.js";
import { isPluginType, PLUGIN_TYPES } from "./runtime.js";

// -- Import validation --

function validateImportRef(ref: unknown, index: number): string | null {
  if (!ref || typeof ref !== "string") return `imports[${String(index)}].ref: must be a non-empty string`;
  const parsed = parseAgentRef(ref);
  return parsed.ok ? null : `imports[${String(index)}].ref: ${parsed.reason}`;
}

function validateImportVersion(version: unknown, index: number): string | null {
  if (version === undefined || version === null) return null;
  if (typeof version !== "string") return `imports[${String(index)}].version: must be a string`;
  if (/[~^>=<|]/.test(version)) return `imports[${String(index)}].version: version ranges are not supported; use exact version (got "${version}")`;
  return null;
}

// Startup validation delegated to shared module
const validateStartupBlock = sharedValidateStartupBlock;

function jsonStringifyOrUndefined(value: unknown): string | undefined {
  return JSON.stringify(value);
}

function formatScalarOrJson(value: unknown): string {
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return String(value);
  return jsonStringifyOrUndefined(value) ?? String(undefined);
}

// -- Lifecycle validation --

function validateLifecycle(raw: unknown, prefix: string): { errors: string[]; advisories: string[] } {
  if (raw === undefined || raw === null) return { errors: [], advisories: [] };
  if (typeof raw !== "object") return { errors: [`${prefix}: must be an object`], advisories: [] };
  const obj = raw as Record<string, unknown>;
  const errors: string[] = [];
  const advisories: string[] = [];
  if (obj["execution_mode"] !== undefined) {
    if (obj["execution_mode"] === "wake_on_demand") {
      errors.push(`${prefix}.execution_mode: "wake_on_demand" is not supported in v1; use "interactive_resident"`);
    } else if (!VALID_EXECUTION_MODES.has(obj["execution_mode"] as string)) {
      errors.push(`${prefix}.execution_mode: must be "interactive_resident" (got "${formatScalarOrJson(obj["execution_mode"])}")`);
    }
  }
  if (obj["compaction_strategy"] !== undefined) {
    const strategyValue = obj["compaction_strategy"] as string;
    if (strategyValue === "custom_prompt") {
      // OPR.0.5.6.20 A1: this rejection is byte-preserved from the reserved era.
      errors.push(`${prefix}.compaction_strategy: "custom_prompt" is not supported in v1; use "harness_native" or "pod_continuity"`);
    } else if (DEPRECATED_COMPACTION_ALIASES[strategyValue] !== undefined) {
      advisories.push(`${prefix}.compaction_strategy: "${strategyValue}" is deprecated and now normalizes to "${DEPRECATED_COMPACTION_ALIASES[strategyValue]}" — update to the current vocabulary (${[...VALID_COMPACTION_STRATEGIES].join(", ")})`);
    } else if (!VALID_COMPACTION_STRATEGIES.has(strategyValue)) {
      errors.push(`${prefix}.compaction_strategy: must be one of ${[...VALID_COMPACTION_STRATEGIES].join(", ")} (got "${strategyValue}")`);
    }
  }
  if (
    obj["mechanic"] !== undefined &&
    canonicalContinuityMechanic(obj["mechanic"]) === null
  ) {
    errors.push(`${prefix}.mechanic: must be a canonical seat@rig session address`);
  }
  if (obj["restore_policy"] !== undefined && !VALID_RESTORE_POLICIES.has(obj["restore_policy"] as string)) {
    errors.push(`${prefix}.restore_policy: must be one of ${[...VALID_RESTORE_POLICIES].join(", ")} (got "${formatScalarOrJson(obj["restore_policy"])}")`);
  }
  return { errors, advisories };
}

// -- Resource validation --

function validateResourcePaths(resources: { id: string; path: string }[], category: string): string[] {
  const errors: string[] = [];
  const ids: Set<string> = new Set();
  for (const [i, r] of resources.entries()) {
    if (!r.id || typeof r.id !== "string") {
      errors.push(`resources.${category}[${String(i)}].id: must be a non-empty string`);
    } else if (ids.has(r.id)) {
      errors.push(`resources.${category}: duplicate id "${r.id}"`);
    } else {
      ids.add(r.id);
    }
    const pathErr = validateSafePath(r.path, `resources.${category}[${String(i)}].path`);
    if (pathErr) errors.push(pathErr);
  }
  return errors;
}

// -- Public API --

/**
 * Parse raw YAML text into an untyped object.
 * @param yamlText - raw YAML content of agent.yaml
 * @returns parsed object
 */
export function parseAgentSpec(yamlText: string): Record<string, unknown> {
  return parseYaml(yamlText) as Record<string, unknown>;
}

/**
 * Validate a parsed AgentSpec object. Collects all errors.
 * @param raw - parsed YAML object
 * @returns validation result with all errors
 */
export function validateAgentSpec(raw: unknown): ValidationResult {
  const errors: string[] = [];
  // OPR.0.5.6.20 — non-blocking deprecation advisories ride the shipped fail-open channel.
  const advisories: string[] = [];

  if (!raw || typeof raw !== "object") {
    return { valid: false, errors: ["agent spec must be an object"] };
  }

  const obj = raw as Record<string, unknown>;
  const hasImports = Array.isArray(obj["imports"]) && obj["imports"].length > 0;

  // Required fields
  if (!obj["name"] || typeof obj["name"] !== "string") errors.push("name: required non-empty string");
  if (!obj["version"] || typeof obj["version"] !== "string") errors.push("version: required non-empty string");

  // Imports
  if (obj["imports"] !== undefined) {
    if (!Array.isArray(obj["imports"])) {
      errors.push("imports: must be an array");
    } else {
      const rawImports: unknown[] = obj["imports"];
      for (const [i, imp] of rawImports.entries()) {
        const ref = typeof imp === "object" && imp !== null && "ref" in imp ? imp.ref : undefined;
        const version = typeof imp === "object" && imp !== null && "version" in imp ? imp.version : undefined;
        const refErr = validateImportRef(ref, i);
        if (refErr) errors.push(refErr);
        const verErr = validateImportVersion(version, i);
        if (verErr) errors.push(verErr);
      }
    }
  }

  // Defaults lifecycle + effort advisory
  if (obj["defaults"] && typeof obj["defaults"] === "object") {
    const defaults = obj["defaults"] as Record<string, unknown>;
    if (defaults["lifecycle"]) {
      {
        const lifecycleResult = validateLifecycle(defaults["lifecycle"], "defaults.lifecycle");
        errors.push(...lifecycleResult.errors);
        advisories.push(...lifecycleResult.advisories);
      }
    }
    if (typeof defaults["model"] === "string") {
      const trimmedModel = defaults["model"].trim();
      if (trimmedModel && (psArgvTokenHasWhitespace(trimmedModel) || trimmedModel.startsWith("-"))) {
        errors.push(`defaults.model: must be a single token without whitespace or leading "-" (got ${JSON.stringify(trimmedModel)})`);
      }
    }
    if (defaults["effort"] !== undefined && (typeof defaults["effort"] !== "string" || !defaults["effort"].trim())) {
      advisories.push(`defaults.effort: non-string value "${formatScalarOrJson(defaults["effort"])}" ignored; effort must be a text value`);
    } else if (typeof defaults["effort"] === "string" && defaults["effort"].trim()) {
      const trimmedEffort = defaults["effort"].trim();
      if (psArgvTokenHasWhitespace(trimmedEffort) || trimmedEffort.startsWith("-")) {
        errors.push(`defaults.effort: must be a single token without whitespace or leading "-" (got ${JSON.stringify(trimmedEffort)})`);
      }
    }
  }

  // Startup
  errors.push(...validateStartupBlock(obj["startup"], "startup"));

  // Profiles shape validation
  if (obj["profiles"] !== undefined && (typeof obj["profiles"] !== "object" || Array.isArray(obj["profiles"]) || obj["profiles"] === null)) {
    errors.push("profiles: must be a map (object), not an array or scalar");
  }

  // Profile startup + lifecycle + effort advisory
  if (obj["profiles"] && typeof obj["profiles"] === "object" && !Array.isArray(obj["profiles"])) {
    for (const [profileName, profileRaw] of Object.entries(obj["profiles"] as Record<string, unknown>)) {
      if (profileRaw && typeof profileRaw === "object") {
        const p = profileRaw as Record<string, unknown>;
        errors.push(...validateStartupBlock(p["startup"], `profiles.${profileName}.startup`));
        if (p["lifecycle"]) {
          {
            const lifecycleResult = validateLifecycle(p["lifecycle"], `profiles.${profileName}.lifecycle`);
            errors.push(...lifecycleResult.errors);
            advisories.push(...lifecycleResult.advisories);
          }
        }
        const prefs = p["preferences"];
        if (prefs && typeof prefs === "object") {
          const prefsObj = prefs as Record<string, unknown>;
          if (typeof prefsObj["model"] === "string") {
            const trimmedModel = prefsObj["model"].trim();
            if (trimmedModel && (psArgvTokenHasWhitespace(trimmedModel) || trimmedModel.startsWith("-"))) {
              errors.push(`profiles.${profileName}.preferences.model: must be a single token without whitespace or leading "-" (got ${JSON.stringify(trimmedModel)})`);
            }
          }
          if (prefsObj["effort"] !== undefined && (typeof prefsObj["effort"] !== "string" || !prefsObj["effort"].trim())) {
            advisories.push(`profiles.${profileName}.preferences.effort: non-string value "${formatScalarOrJson(prefsObj["effort"])}" ignored; effort must be a text value`);
          } else if (typeof prefsObj["effort"] === "string" && prefsObj["effort"].trim()) {
            const trimmedEffort = prefsObj["effort"].trim();
            if (psArgvTokenHasWhitespace(trimmedEffort) || trimmedEffort.startsWith("-")) {
              errors.push(`profiles.${profileName}.preferences.effort: must be a single token without whitespace or leading "-" (got ${JSON.stringify(trimmedEffort)})`);
            }
          }
        }
      }
    }
  }

  // Resources
  // allLocalIds is also used for profile.uses validation below; build it
  // unconditionally (empty maps when resources block absent) so profiles can
  // be validated even on specs with no resources block.
  const allLocalIds: Record<string, Set<string>> = {
    skills: new Set(),
    guidance: new Set(),
    subagents: new Set(),
    plugins: new Set(),
    runtime_resources: new Set(),
  };

  if (obj["resources"] && typeof obj["resources"] === "object") {
    const res = obj["resources"] as Record<string, unknown>;

    // Reject legacy resources.hooks field with explicit migration error.
    // Per redo-guard-2 BLOCKING-CONCERN 2026-05-10: silent-drop in normalize
    // is not adequate backward-compat — operator must get clear error
    // pointing at the migration target so they update their spec.
    if (res["hooks"] !== undefined) {
      errors.push(`resources.hooks: removed in plugin-primitive (Phase 3a). Hooks now ship inside plugins; declare a plugin under resources.plugins[] instead. See plugin-primitive DESIGN.md §3.`);
    }

    for (const category of ["skills", "guidance", "subagents", "plugins", "runtime_resources"]) {
      const items = res[category];
      if (items !== undefined) {
        if (!Array.isArray(items)) {
          errors.push(`resources.${category}: must be an array`);
        } else {
          const entries = items as Record<string, unknown>[];

          if (category === "plugins") {
            // Plugin entries have a different shape (id + source object) — validate inline
            errors.push(...validatePluginResources(entries));
            allLocalIds[category] = new Set(entries.map((e) => e["id"] as string).filter(Boolean));
          } else {
            errors.push(...validateResourcePaths(entries as { id: string; path: string }[], category));
            allLocalIds[category] = new Set(entries.map((e) => e["id"] as string).filter(Boolean));
          }

          // runtime_resources must have runtime field
          if (category === "runtime_resources") {
            for (const [i, entry] of entries.entries()) {
              if (!entry["runtime"] || typeof entry["runtime"] !== "string") {
                errors.push(`resources.runtime_resources[${String(i)}].runtime: required non-empty string`);
              }
              if (!entry["type"] || typeof entry["type"] !== "string") {
                errors.push(`resources.runtime_resources[${String(i)}].type: required non-empty string`);
              }
            }
          }
        }
      }
    }
  }

  // Profile uses validation — runs even when no resources block declared so
  // legacy profile.uses.hooks rejection + missing-ref detection cover all
  // spec shapes.
  if (obj["profiles"] && typeof obj["profiles"] === "object" && !Array.isArray(obj["profiles"])) {
    for (const [profileName, profileRaw] of Object.entries(obj["profiles"] as Record<string, unknown>)) {
      if (profileRaw && typeof profileRaw === "object") {
        const p = profileRaw as Record<string, unknown>;
        if (p["uses"] && typeof p["uses"] === "object") {
          const uses = p["uses"] as Record<string, unknown>;

          // Reject legacy profile.uses.hooks field with explicit migration error.
          // Per redo-guard-2 BLOCKING-CONCERN 2026-05-10.
          if (uses["hooks"] !== undefined) {
            errors.push(`profiles.${profileName}.uses.hooks: removed in plugin-primitive (Phase 3a). Reference plugins via profiles.${profileName}.uses.plugins[] instead.`);
          }

          for (const category of ["skills", "guidance", "subagents", "plugins", "runtime_resources"]) {
            const refs = uses[category];
            if (Array.isArray(refs)) {
              for (const ref of refs as string[]) {
                // Qualified refs (namespace:id) are accepted for later resolution
                if (typeof ref === "string" && ref.includes(":")) {
                  const parts = ref.split(":");
                  if (parts.length < 2 || !parts[0] || !parts[1]) {
                    errors.push(`profiles.${profileName}.uses.${category}: invalid qualified ref "${ref}" (must be namespace:id)`);
                  }
                  // Otherwise accepted — import resolution in AS-T03
                } else if (typeof ref === "string") {
                  // Skills can come from runtime/spec-directory discovery or the
                  // managed catalog. Resolve them with that context before launch;
                  // the syntax validator cannot decide their absence here.
                  if (category !== "skills" && !allLocalIds[category]?.has(ref) && !hasImports) {
                    errors.push(`profiles.${profileName}.uses.${category}: resource "${ref}" not found in declared resources`);
                  }
                }
              }
            }
          }

          errors.push(...validatePluginSkillSelection(uses, `profiles.${profileName}.uses`));
        }
      }
    }
  }

  return { valid: errors.length === 0, errors, ...(advisories.length > 0 ? { advisories } : {}) };
}

/** `uses.plugin_skills`: a map from a plugin ref the profile selects in `uses.plugins` to the names of that plugin's
 *  skills to project. Whether each name is one of the plugin's skills is checked when the profile is resolved
 *  (preflight and launch), where the plugin's files can be read. */
function validatePluginSkillSelection(uses: Record<string, unknown>, prefix: string): string[] {
  const raw = uses["plugin_skills"];
  if (raw === undefined) return [];
  const field = `${prefix}.plugin_skills`;
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return [`${field}: must be a map from a plugin in ${prefix}.plugins to a list of that plugin's skill names`];
  }
  const errors: string[] = [];
  const selected = Array.isArray(uses["plugins"]) ? (uses["plugins"] as unknown[]).filter((ref) => typeof ref === "string") : [];
  for (const [pluginRef, names] of Object.entries(raw as Record<string, unknown>)) {
    if (!selected.includes(pluginRef)) {
      errors.push(`${field}: "${pluginRef}" is not in ${prefix}.plugins; name a plugin this profile selects, written the same way`);
    }
    if (!Array.isArray(names)) {
      errors.push(`${field}.${pluginRef}: must be a list of skill names (an empty list projects none of its skills)`);
      continue;
    }
    const seen: Set<string> = new Set();
    for (const name of names as unknown[]) {
      if (typeof name !== "string" || !name.trim()) {
        errors.push(`${field}.${pluginRef}: skill names must be non-empty strings (got ${JSON.stringify(name)})`);
        continue;
      }
      if (seen.has(name)) errors.push(`${field}.${pluginRef}: "${name}" is listed twice`);
      seen.add(name);
    }
  }
  return errors;
}

/**
 * Normalize a validated AgentSpec into the canonical typed shape.
 * Applies defaults for optional fields.
 * @param raw - parsed YAML object (must pass validation first)
 * @returns normalized AgentSpec
 */
export function normalizeAgentSpec(raw: Record<string, unknown>): AgentSpec {
  const imports: ImportSpec[] = Array.isArray(raw["imports"])
    ? (raw["imports"] as Record<string, unknown>[]).map((imp) => ({
        ref: imp["ref"] as string,
        version: imp["version"] as string | undefined,
      }))
    : [];

  const startup = normalizeStartupBlock(raw["startup"]);

  const resources = normalizeResources(raw["resources"]);

  const profiles: Record<string, ProfileSpec> = {};
  if (raw["profiles"] && typeof raw["profiles"] === "object" && !Array.isArray(raw["profiles"])) {
    for (const [name, profileRaw] of Object.entries(raw["profiles"] as Record<string, unknown>)) {
      profiles[name] = normalizeProfile(profileRaw as Record<string, unknown>);
    }
  }

  const defaults = raw["defaults"] as Record<string, unknown> | undefined;

  const result: AgentSpec = {
    version: raw["version"] as string,
    name: raw["name"] as string,
    summary: raw["summary"] as string | undefined,
    imports,
    startup,
    resources,
    profiles,
  };

  if (defaults) {
    // OPR.0.5.6.20: lifecycle always materializes at the DEFAULTS level so the
    // defaults (default-compaction per F-6; resume_if_possible for restore) are
    // visible, not implied by absence. B-3/B-4: ONLY this level materializes —
    // profile blocks preserve absence so a non-specifying level never
    // participates in precedence.
    const lifecycle = normalizeLifecycle((defaults["lifecycle"] as Record<string, unknown> | undefined) ?? {});
    result.defaults = {
      runtime: defaults["runtime"] as string | undefined,
      model: defaults["model"] as string | undefined,
      effort: typeof defaults["effort"] === "string" && defaults["effort"].trim()
        ? defaults["effort"].trim()
        : undefined,
      lifecycle: {
        ...lifecycle,
        compactionStrategy: lifecycle.compactionStrategy ?? "default-compaction",
        restorePolicy: lifecycle.restorePolicy ?? "resume_if_possible",
      },
    };
  }

  return result;
}

// -- Normalization helpers --

const normalizeStartupBlock = sharedNormalizeStartupBlock;

function normalizeLifecycle(raw: Record<string, unknown>): LifecycleDefaults {
  // OPR.0.5.6.20 B-3/B-4: absence is preserved, never materialized — a lifecycle
  // block that omits a field must not acquire a value that later participates in
  // precedence. The defaults-level call site owns materializing the defaults.
  const rawStrategy = raw["compaction_strategy"] as string | undefined;
  return {
    executionMode: (raw["execution_mode"] as LifecycleDefaults["executionMode"] | undefined) ?? "interactive_resident",
    compactionStrategy: rawStrategy !== undefined
      ? ((canonicalCompactionStrategy(rawStrategy) ?? "default-compaction") as LifecycleDefaults["compactionStrategy"])
      : undefined,
    mechanic: raw["mechanic"] !== undefined
      ? (canonicalContinuityMechanic(raw["mechanic"]) ?? undefined)
      : undefined,
    restorePolicy: raw["restore_policy"] !== undefined
      ? (raw["restore_policy"] as LifecycleDefaults["restorePolicy"])
      : undefined,
  };
}

function normalizeResources(raw: unknown): AgentResources {
  if (!raw || typeof raw !== "object") {
    return { skills: [], guidance: [], subagents: [], plugins: [], runtimeResources: [] };
  }
  const obj = raw as Record<string, unknown>;

  return {
    skills: Array.isArray(obj["skills"])
      ? (obj["skills"] as Record<string, unknown>[]).map((s) => ({ id: s["id"] as string, path: s["path"] as string }))
      : [],
    guidance: Array.isArray(obj["guidance"])
      ? (obj["guidance"] as Record<string, unknown>[]).map((g) => ({
          id: g["id"] as string, path: g["path"] as string,
          target: g["target"] as string, merge: (g["merge"] as GuidanceResource["merge"] | undefined) ?? "managed_block",
        }))
      : [],
    subagents: Array.isArray(obj["subagents"])
      ? (obj["subagents"] as Record<string, unknown>[]).map((s) => ({ id: s["id"] as string, path: s["path"] as string }))
      : [],
    plugins: Array.isArray(obj["plugins"])
      ? (obj["plugins"] as Record<string, unknown>[]).map(normalizePluginResource)
      : [],
    runtimeResources: Array.isArray(obj["runtime_resources"])
      ? (obj["runtime_resources"] as Record<string, unknown>[]).map((r) => ({
          id: r["id"] as string, path: r["path"] as string,
          runtime: r["runtime"] as string, type: r["type"] as string,
        }))
      : [],
  };
}

function normalizePluginResource(raw: Record<string, unknown>): PluginResource {
  const sourceRaw = (raw["source"] ?? {}) as Record<string, unknown>;
  const source: PluginSource = {
    kind: "local",
    path: sourceRaw["path"] as string,
  };
  const result: PluginResource = {
    id: raw["id"] as string,
    source,
  };
  const pluginType = raw["plugin_type"] ?? raw["pluginType"];
  if (isPluginType(pluginType)) {
    result.pluginType = pluginType;
  }
  return result;
}

function validatePluginResources(entries: Record<string, unknown>[]): string[] {
  const errors: string[] = [];
  const ids: Set<string> = new Set();
  for (const [i, entry] of entries.entries()) {
    if (!entry["id"] || typeof entry["id"] !== "string") {
      errors.push(`resources.plugins[${String(i)}].id: must be a non-empty string`);
    } else if (ids.has(entry["id"])) {
      errors.push(`resources.plugins: duplicate id "${entry["id"]}"`);
    } else {
      ids.add(entry["id"]);
    }

    const source = entry["source"];
    if (!source || typeof source !== "object" || Array.isArray(source)) {
      errors.push(`resources.plugins[${String(i)}].source: must be an object with kind + source-specific fields`);
      continue;
    }
    const sourceObj = source as Record<string, unknown>;
    const kind = sourceObj["kind"];
    if (kind !== "local") {
      errors.push(`resources.plugins[${String(i)}].source.kind: only "local" is supported in v0 (got "${String(kind)}")`);
      continue;
    }
    // Plugin paths may be absolute (e.g. ~/.openrig/plugins/<id> for vendored
     // plugins, or absolute project paths). Skip the safe-path check used for
     // in-spec resources; plugin sources are explicit operator-managed paths.
    const pluginPath = sourceObj["path"];
    if (!pluginPath || typeof pluginPath !== "string") {
      errors.push(`resources.plugins[${String(i)}].source.path: must be a non-empty string`);
    }

    const pluginType = entry["plugin_type"] ?? entry["pluginType"];
    if (pluginType !== undefined && !isPluginType(pluginType)) {
      errors.push(`resources.plugins[${String(i)}].plugin_type: must be ${PLUGIN_TYPES.map((type) => `"${type}"`).join(" | ")} (got "${formatScalarOrJson(pluginType)}")`);
    }
  }
  return errors;
}

function isPluginSkillMap(value: unknown): value is Record<string, string[]> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    && Object.values(value as Record<string, unknown>).every((names) => Array.isArray(names));
}

function normalizeProfile(raw: Record<string, unknown>): ProfileSpec {
  const uses = raw["uses"] as Record<string, unknown> | undefined;
  const pluginSkills = uses?.["plugin_skills"];
  return {
    summary: raw["summary"] as string | undefined,
    preferences: raw["preferences"]
      ? {
          runtime: (raw["preferences"] as Record<string, unknown>)["runtime"] as string | undefined,
          model: (raw["preferences"] as Record<string, unknown>)["model"] as string | undefined,
          effort: typeof (raw["preferences"] as Record<string, unknown>)["effort"] === "string" && ((raw["preferences"] as Record<string, unknown>)["effort"] as string).trim()
            ? ((raw["preferences"] as Record<string, unknown>)["effort"] as string).trim()
            : undefined,
        }
      : undefined,
    startup: raw["startup"] ? normalizeStartupBlock(raw["startup"]) : undefined,
    lifecycle: raw["lifecycle"] ? normalizeLifecycle(raw["lifecycle"] as Record<string, unknown>) : undefined,
    uses: {
      skills: Array.isArray(uses?.["skills"]) ? uses["skills"] as string[] : [],
      guidance: Array.isArray(uses?.["guidance"]) ? uses["guidance"] as string[] : [],
      subagents: Array.isArray(uses?.["subagents"]) ? uses["subagents"] as string[] : [],
      plugins: Array.isArray(uses?.["plugins"]) ? uses["plugins"] as string[] : [],
      runtimeResources: Array.isArray(uses?.["runtime_resources"]) ? uses["runtime_resources"] as string[] : [],
      ...(isPluginSkillMap(pluginSkills) ? { pluginSkills: { ...pluginSkills } } : {}),
    },
    activity: normalizeActivityBlock(raw["activity"]),
  };
}

/**
 * Slice 15 — parse the `profile.activity` block. Returns undefined when
 * the block is absent or the inner `silence_window_seconds` is invalid
 * (non-integer / out of [1, 3600]); the daemon then uses its default
 * (3 seconds). Invalid values are dropped silently here; an explicit
 * validateAgentSpec error path can be added if operators report it as
 * confusing — for v0 dropping is the safer/simpler choice.
 *
 * Accepts both YAML snake_case (`silence_window_seconds`) and the
 * camelCase form the typed surface uses (`silenceWindowSeconds`).
 */
function normalizeActivityBlock(raw: unknown): { silenceWindowSeconds?: number } | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const obj = raw as Record<string, unknown>;
  const candidate = obj["silence_window_seconds"] ?? obj["silenceWindowSeconds"];
  if (typeof candidate !== "number") return undefined;
  if (!Number.isFinite(candidate)) return undefined;
  if (!Number.isInteger(candidate)) return undefined;
  if (candidate < 1 || candidate > 3600) return undefined;
  return { silenceWindowSeconds: candidate };
}
