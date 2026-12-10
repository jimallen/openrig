import nodePath from "node:path";
import { createHash } from "node:crypto";
import { parse as parseYaml } from "yaml";
import { parseAgentSpec, validateAgentSpec, normalizeAgentSpec } from "./agent-manifest.js";
import type { AgentSpec, AgentResources } from "./agent-manifest.js";
import { PersonaFileRefused, resolveAgentRefDir } from "./agent-ref-guard.js";
import { hasAgentRefScheme } from "./agent-ref-grammar.js";
import type { PathJudgeIo } from "./provider/codex/codex-mcp-servers.js";
import type { GuardedReadOps } from "./credential-file.js";

// -- Types --

export interface AgentResolverFsOps {
  readFile(path: string): string;
  exists(path: string): boolean;
  /**
   * Production wiring (spread `guardedAgentRefFsOps` from adapters/node-guarded-file-reader.ts): `realpath` confines refs after
   * symlinks are followed, `readPersonaFile` is the guarded agent.yaml reader (regular file, one link, size
   * cap, one O_NOFOLLOW|O_NONBLOCK descriptor). Absent, as in in-memory test filesystems, refs are checked
   * lexically and agent.yaml is read with `readFile`.
   */
  realpath?(path: string): string;
  /** The specs folder a `shipped:` ref is relative to. Unset in production: the running install's own (agent-ref-guard.ts). */
  shippedSpecsRoot?: string;
  /** The deployed agents release an `agents-release:` ref is relative to (`<home>/.agents-release/current` in production,
   *  from adapters/agents-release-root.ts). Unset, such a ref is refused. */
  agentsReleaseRoot?: string;
  /** The judge of an `agents-release:` persona folder. Unset in production: the real filesystem (agent-ref-guard.ts). */
  pathJudgeIo?: PathJudgeIo | undefined;
  readPersonaFile?(path: string): string;
}

/**
 * The guarded file system every PRODUCTION construction must hand the services that resolve and read a rig spec's files (the
 * agent resolver, the instantiator, preflight): the guard's members (and the deployed agents release, o9o.53) are required,
 * so a new construction that forgets `...guardedAgentRefFsOps` fails to compile instead of silently reading
 * unguarded. (`AgentResolverFsOps` keeps them optional only so in-memory test filesystems stay small.)
 * workspaces-c2w: renamed from GuardedRigSpecFsOps when it began to carry `guardedRead` for culture and startup files too.
 */
export type GuardedRigSpecFsOps = AgentResolverFsOps & {
  realpath(path: string): string;
  readPersonaFile(path: string): string;
  /** workspaces-o9o.53: required here so a production construction cannot leave agents-release: refs unresolvable. */
  agentsReleaseRoot: string;
  /** workspaces-c2w: the shared guarded file reader (culture files, guarded startup files), so these services read no file of
   *  their own. Production: adapters/node-guarded-file-reader.ts `guardedAgentRefFsOps` carries nodeGuardedReadOps. */
  guardedRead: GuardedReadOps;
};

export interface ResolvedAgentSpec {
  spec: AgentSpec;
  sourcePath: string;
  hash: string;
}

export interface ResourceCollision {
  category: string;
  resourceId: string;
  sources: Array<{ specName: string; qualifiedId: string }>;
}

export interface ShippableSubstanceSource {
  path: string;
  bytes: string | Uint8Array;
}

export type ResolveResult =
  | { ok: true; resolved: ResolvedAgentSpec; imports: ResolvedAgentSpec[]; collisions: ResourceCollision[] }
  | { ok: false; code: "not_found"; error: string }
  | { ok: false; code: "parse_error"; error: string }
  | { ok: false; code: "validation_failed"; errors: string[] }
  | { ok: false; code: "version_mismatch"; error: string }
  | { ok: false; code: "import_error"; error: string; importRef: string }
  | { ok: false; code: "cycle_detected"; error: string }
  | { ok: false; code: "ref_refused"; error: string };

/** The real location of a folder (itself when it cannot be resolved): identity for cycle detection, since a recorded path may run through a symlink. */
function realOrSame(fsOps: AgentResolverFsOps, p: string): string {
  try { return fsOps.realpath ? fsOps.realpath(p) : p; } catch { return p; }
}

// -- Resource category keys --

const RESOURCE_CATEGORIES: (keyof AgentResources)[] = [
  "skills", "guidance", "subagents", "plugins", "runtimeResources",
];

// -- Public API --

/**
 * Resolve an agent_ref to a concrete AgentSpec, including flat imports.
 * @param ref - agent_ref string (e.g. "local:agents/impl", "path:/abs/agents/impl" or "shipped:agents/shared")
 * @param rigRoot - absolute path to rig root directory
 * @param fsOps - injectable filesystem operations
 * @returns structured resolve result
 */
export function resolveAgentRef(
  ref: string,
  rigRoot: string,
  fsOps: AgentResolverFsOps,
): ResolveResult {
  const target = resolveAgentRefDir(ref, rigRoot, fsOps);
  if (!target.ok) {
    return target.kind === "refused"
      ? { ok: false, code: "ref_refused", error: target.message }
      : { ok: false, code: "not_found", error: target.message };
  }
  const dirPath = target.dir;

  const baseResult = loadSpec(dirPath, fsOps);
  if (!baseResult.ok) return baseResult;

  // Resolve flat imports — import local: refs resolve relative to the base spec's directory
  return resolveWithImports(baseResult.resolved, baseResult.resolved.sourcePath, fsOps, new Set([realOrSame(fsOps, baseResult.resolved.sourcePath)]), target.importRoot);
}

/**
 * Resolve imports for an already-loaded AgentSpec.
 * Import local: refs resolve relative to the spec's own directory.
 * @param resolved - already-resolved base spec
 * @param fsOps - injectable filesystem operations
 * @returns structured resolve result with imports and collisions
 */
export function resolveImports(
  resolved: ResolvedAgentSpec,
  fsOps: AgentResolverFsOps,
): ResolveResult {
  return resolveWithImports(resolved, resolved.sourcePath, fsOps, new Set([realOrSame(fsOps, resolved.sourcePath)]));
}

/**
 * Deterministic refusal floor for content crossing a public artifact boundary.
 * The broader generic-vs-instance call remains a human judgment recorded by
 * the substance-gate receipt; this helper only enforces the two classes whose
 * answer is structural: private shared-docs paths and taxonomy: lore.
 */
export function assertShippableSubstance(sources: readonly ShippableSubstanceSource[]): void {
  const findings: Array<{ path: string; kind: "internal-path" | "lore-class"; detail: string }> = [];
  for (const source of sources) {
    const normalizedPath = source.path.replaceAll("\\", "/");
    const text = Buffer.from(source.bytes).toString("utf8");
    if (text.toLowerCase().includes("substrate/shared-docs/")) {
      findings.push({
        path: normalizedPath,
        kind: "internal-path",
        detail: "contains substrate/shared-docs/",
      });
    }
    if (declaresLoreTaxonomy(normalizedPath, text)) {
      findings.push({
        path: normalizedPath,
        kind: "lore-class",
        detail: "declares taxonomy: lore",
      });
    }
  }
  if (findings.length === 0) return;

  throw new Error([
    "Public artifact substance refusal:",
    ...findings.map(({ path, kind, detail }) => `  ${kind}: ${path} ${detail}`),
    "Fix: genericize the content, cite its public home, or re-home it to the internal pack root.",
  ].join("\n"));
}

function declaresLoreTaxonomy(path: string, text: string): boolean {
  let yamlText: string | undefined;
  if (/\.ya?ml$/i.test(path)) {
    yamlText = text;
  } else if (/\.(?:md|markdown)$/i.test(path)) {
    const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
    yamlText = frontmatter?.[1];
  }
  if (yamlText === undefined) return false;
  try {
    const parsed: unknown = parseYaml(yamlText);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      && (parsed as Record<string, unknown>)["taxonomy"] === "lore";
  } catch {
    return false;
  }
}

/**
 * Resolve a single agent_ref without following imports. Used for import targets.
 * @param ref - import ref string
 * @param basePath - directory to resolve local: refs relative to
 * @param fsOps - filesystem ops
 * @returns resolved spec or error
 */
function loadSpec(
  dirPath: string,
  fsOps: AgentResolverFsOps,
): { ok: true; resolved: ResolvedAgentSpec } | { ok: false; code: "not_found"; error: string } | { ok: false; code: "parse_error"; error: string } | { ok: false; code: "ref_refused"; error: string } | { ok: false; code: "validation_failed"; errors: string[] } {
  const manifestPath = nodePath.join(dirPath, "agent.yaml");

  if (!fsOps.exists(manifestPath)) {
    return { ok: false, code: "not_found", error: `No agent.yaml found at ${manifestPath}` };
  }

  let rawYaml: string;
  try {
    rawYaml = fsOps.readPersonaFile ? fsOps.readPersonaFile(manifestPath) : fsOps.readFile(manifestPath);
  } catch (err) {
    if (err instanceof PersonaFileRefused) return { ok: false, code: "ref_refused", error: err.message };
    return { ok: false, code: "parse_error", error: `Cannot read ${manifestPath}: ${(err as Error).message}` };
  }

  let raw: Record<string, unknown>;
  try {
    raw = parseAgentSpec(rawYaml);
  } catch (err) {
    return { ok: false, code: "parse_error", error: `Cannot parse ${manifestPath}: ${(err as Error).message}` };
  }

  const validation = validateAgentSpec(raw);
  if (!validation.valid) {
    return { ok: false, code: "validation_failed", errors: validation.errors };
  }

  const spec = normalizeAgentSpec(raw);
  const hash = createHash("sha256").update(rawYaml).digest("hex");

  return {
    ok: true,
    resolved: { spec, sourcePath: dirPath, hash },
  };
}

/**
 * Resolve base spec + flat imports, detect collisions, enforce v1 constraints.
 */
/**
 * Resolve base spec + flat imports. Import local: refs resolve relative to specDir
 * (the importing spec's own directory), not the rig root.
 */
function resolveWithImports(
  base: ResolvedAgentSpec,
  specDir: string,
  fsOps: AgentResolverFsOps,
  visitedPaths: Set<string>,
  /** The root `local:` imports are confined to when no marked spec tree surrounds the persona (see agent-ref-guard.ts). */
  importRoot?: string,
): ResolveResult {
  const resolvedImports: ResolvedAgentSpec[] = [];
  const importNames = new Set<string>();

  for (const imp of base.spec.imports) {
    // Remote sources already rejected by AS-T01 validation, but double-check at resolve time
    if (!hasAgentRefScheme(imp.ref)) {
      return { ok: false, code: "import_error", error: `Remote import source not supported in v1: "${imp.ref}"`, importRef: imp.ref };
    }

    const importTarget = resolveAgentRefDir(imp.ref, specDir, fsOps, importRoot);
    if (!importTarget.ok) {
      return {
        ok: false, code: "import_error", importRef: imp.ref,
        error: importTarget.kind === "refused" ? `Import "${imp.ref}" refused: ${importTarget.message}` : `Cannot resolve import ref "${imp.ref}"`,
      };
    }
    const importDir = importTarget.dir;

    // Cycle detection
    if (visitedPaths.has(realOrSame(fsOps, importDir))) {
      return { ok: false, code: "cycle_detected", error: `Import cycle detected: "${imp.ref}" resolves to already-visited path ${importDir}` };
    }

    const importResult = loadSpec(importDir, fsOps);
    if (!importResult.ok) {
      if (importResult.code === "not_found" || importResult.code === "ref_refused") {
        return { ok: false, code: "import_error", error: importResult.error, importRef: imp.ref };
      }
      if (importResult.code === "validation_failed") {
        return { ok: false, code: "import_error", error: `Imported spec at "${imp.ref}" has validation errors: ${importResult.errors.join("; ")}`, importRef: imp.ref };
      }
      return { ok: false, code: "import_error", error: importResult.error, importRef: imp.ref };
    }

    const importedSpec = importResult.resolved;

    // Version check
    if (imp.version && importedSpec.spec.version !== imp.version) {
      return {
        ok: false, code: "version_mismatch",
        error: `Import "${imp.ref}" requires version "${imp.version}" but spec declares "${importedSpec.spec.version}"`,
      };
    }

    // v1: imported specs must not declare their own imports (no transitive)
    if (importedSpec.spec.imports.length > 0) {
      return {
        ok: false, code: "import_error",
        error: `Imported spec "${importedSpec.spec.name}" declares nested imports, which are not supported in v1`,
        importRef: imp.ref,
      };
    }

    // Imported spec name must not contain colon (conflicts with qualified ref syntax)
    if (importedSpec.spec.name.includes(":")) {
      return {
        ok: false, code: "import_error",
        error: `Imported spec name "${importedSpec.spec.name}" contains colon, which conflicts with qualified ref syntax (namespace:id)`,
        importRef: imp.ref,
      };
    }

    // Duplicate import names
    if (importNames.has(importedSpec.spec.name)) {
      return {
        ok: false, code: "import_error",
        error: `Duplicate import name: two imports resolve to specs both named "${importedSpec.spec.name}"`,
        importRef: imp.ref,
      };
    }
    importNames.add(importedSpec.spec.name);

    resolvedImports.push(importedSpec);
  }

  // Detect resource collisions
  const collisions = detectCollisions(base, resolvedImports);

  return { ok: true, resolved: base, imports: resolvedImports, collisions };
}

// -- Collision detection --

function detectCollisions(base: ResolvedAgentSpec, imports: ResolvedAgentSpec[]): ResourceCollision[] {
  const collisions: ResourceCollision[] = [];

  for (const category of RESOURCE_CATEGORIES) {
    // Build a map of resourceId -> sources
    const idSources = new Map<string, Array<{ specName: string; qualifiedId: string }>>();

    // Base spec resources (unqualified id)
    const baseResources = base.spec.resources[category] as Array<{ id: string }>;
    for (const r of baseResources) {
      const sources = idSources.get(r.id) ?? [];
      sources.push({ specName: base.spec.name, qualifiedId: r.id });
      idSources.set(r.id, sources);
    }

    // Imported spec resources (qualified id)
    for (const imp of imports) {
      const importResources = imp.spec.resources[category] as Array<{ id: string }>;
      for (const r of importResources) {
        const sources = idSources.get(r.id) ?? [];
        sources.push({ specName: imp.spec.name, qualifiedId: `${imp.spec.name}:${r.id}` });
        idSources.set(r.id, sources);
      }
    }

    // Record collisions (any id with 2+ sources)
    for (const [resourceId, sources] of idSources) {
      if (sources.length >= 2) {
        collisions.push({ category, resourceId, sources });
      }
    }
  }

  return collisions;
}
