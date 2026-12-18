// Phase 3a slice 3.3 — Plugin Discovery Service.
//
// SC-29 EXCEPTION #8 declared verbatim:
// "Slice 3.3 (UI plugin surface) requires daemon-side plugin-discovery-service
// + 3 HTTP routes (GET /api/plugins, GET /api/plugins/:id, GET /api/plugins/:id/used-by)
// as backing API. No additional state, no SQL migration, no mutation routes.
// Read-only discovery surface aggregating filesystem-scan unions per
// DESIGN.md §5.4. Per IMPL-PRD §3.3 'Code touches' this allocation is explicit;
// documenting in compliance with banked SC-29 verbatim-declaration rule."
//
// What it does (DESIGN.md §5.4 — auto-discovery library = derived view):
//   - Scans 3 filesystem roots for plugin manifests:
//       * ~/.openrig/plugins/<id>/                         (vendored)
//       * ~/.claude/plugins/cache/<marketplace>/<plugin>/<version>/   (claude cache)
//       * ~/.codex/plugins/cache/<marketplace>/<plugin>/<version>/    (codex cache)
//   - Returns aggregated list with provenance labels per source root.
//   - For getPlugin(id), reads .claude-plugin/plugin.json and/or .codex-plugin/plugin.json
//     and summarizes the tree (skills/, hooks, mcp_servers, etc.) so the UI
//     viewer can show what the plugin ships without re-reading files.
//   - For findUsedBy(id), parses agent.yaml files in the spec library and
//     walks resource declarations and profile uses.plugins[] to collect references.
//     Profile consumers are distinct from definition-only resource pools. Operates on parsed
//     YAML structure (NOT string-grep) so comments + adjacent text don't
//     produce false positives.
//
// Branch-merge-friendly: this service operates on filesystem reads + parsed
// YAML; doesn't depend on batch 1's PluginResource type from
// plugin-primitive-v0 branch. The agent YAML structure it reads
// (resources.plugins[].id + profile.uses.plugins[]) is exactly what batch 1
// produces, so post-merge the service continues to work unchanged.

import { join, basename, dirname, isAbsolute, relative, sep } from "node:path";
import { parse as parseYaml } from "yaml";
import { checkGuardedFileWith, PLUGIN_JSON_KIND, SPEC_FILE_KIND } from "./culture-file-guard.js";
import type { GuardedReadOps } from "./credential-file.js";
import type { Vendor } from "./runtime.js";
import type { ProcessIdentity } from "./time-values.js";

export type PluginRuntime = Vendor;
// Slice 3.3 fix-C — `rig-cwd` source per DESIGN §5.4 union (4th category):
// rig-bundled `<cwd>/.claude/plugins/*` + `<cwd>/.codex/plugins/*` (the
// projection target from IMPL-PRD §1.2). velocity-qa VM verify failure #3.
export type PluginSourceKind = "vendored" | "claude-cache" | "codex-cache" | "rig-cwd";

export interface PluginEntry {
  /** Stable id for routing (`openrig-core`, `<marketplace>:<plugin>:<version>`). */
  id: string;
  /** Plugin's declared name from manifest. */
  name: string;
  /** Plugin's declared version. */
  version: string;
  /** Optional description from manifest. */
  description: string | null;
  /** Source root where this plugin was discovered. */
  source: PluginSourceKind;
  /**
   * Human-readable provenance label per DESIGN.md §5.4 + IMPL-PRD §3.2:
   *   - `vendored:<plugin>`
   *   - `claude-cache:<marketplace>/<plugin>/<version>`
   *   - `codex-cache:<marketplace>/<plugin>/<version>`
   */
  sourceLabel: string;
  /** Which runtimes this plugin supports (presence of manifest dirs). */
  runtimes: PluginRuntime[];
  /** Filesystem path to the plugin root. */
  path: string;
  /**
   * mtime of the manifest file (used as a soft "last loaded" approximation
   * for the UI list view; exact "loaded by runtime" timestamp is out of
   * scope at v0).
   */
  lastSeenAt: string | null;
  /**
   * Slice 28 — number of skill folders shipped under `<plugin>/skills/`.
   * Surfaced in the list response so the PluginsIndexPage can render a
   * skill-count column without an N+1 detail fetch per plugin row.
   * Counted at detectPlugin time (one readdir of skills/).
   *
   * SC-29 EXCEPTION #11 (slice 28 library-explorer-finishing):
   * adds skillCount field to PluginEntry — additive shape change to
   * the plugin discovery API contract. Per banked inline-ledger
   * discipline; declared verbatim in routes/plugins.ts header.
   */
  skillCount: number;
}

export interface PluginManifestSummary {
  /** Original manifest object from `<plugin>/.claude-plugin/plugin.json`. */
  raw: Record<string, unknown>;
  /** Convenience-extracted fields (best-effort; null if missing). */
  name: string | null;
  version: string | null;
  description: string | null;
  homepage: string | null;
  repository: string | null;
  license: string | null;
}

export interface PluginSkillSummary {
  /** Skill folder name. */
  name: string;
  /** Path relative to plugin root. */
  relativePath: string;
}

export interface PluginHookSummary {
  /** Which runtime this hook config targets. */
  runtime: PluginRuntime;
  /** Path relative to plugin root. */
  relativePath: string;
  /** Hook event names declared (best-effort parse). */
  events: string[];
}

// Slice 3.3 fix-A — MCP server discovery (DESIGN §5.7 + IMPL-PRD §3.2).
// MCP servers shipped via plugins are handled by the runtime's plugin
// loader; OpenRig only surfaces what the manifest declares so the UI
// viewer can list "this plugin ships these MCP servers." Implementation:
// read manifest.mcpServers (Claude/Codex spec key) and emit one summary
// per declared server. Best-effort: when the field is missing or shaped
// differently, we return [] rather than throwing.
export interface PluginMcpServerSummary {
  /** Which runtime manifest declared this MCP server. */
  runtime: PluginRuntime;
  /** Server name (object key in the manifest's mcpServers map). */
  name: string;
  /** Declared command if the entry is a stdio-style spec. */
  command: string | null;
  /** Declared transport (stdio/http/etc) if the entry exposes it. */
  transport: string | null;
}

export interface PluginDetail {
  /** The list-view entry. */
  entry: PluginEntry;
  /** Parsed `.claude-plugin/plugin.json` if present. */
  claudeManifest: PluginManifestSummary | null;
  /** Parsed `.codex-plugin/plugin.json` if present. */
  codexManifest: PluginManifestSummary | null;
  /** Skill folders shipped under `<plugin>/skills/`. */
  skills: PluginSkillSummary[];
  /** Hook configs shipped under `<plugin>/hooks/`. */
  hooks: PluginHookSummary[];
  /**
   * MCP server declarations from claude/codex manifest's `mcpServers`
   * field. Slice 3.3 fix-A — velocity-qa VM verify failure #1.
   */
  mcpServers: PluginMcpServerSummary[];
}

export interface AgentReference {
  /** agent name (from agent.yaml `name` field). */
  agentName: string;
  /** absolute path to agent.yaml. */
  sourcePath: string;
  /** profile names that include this plugin in their uses.plugins[]. */
  profiles: string[];
  /** Profile consumer, or a resource declaration with no consuming profile. */
  kind?: "consumer" | "definition";
}

export interface PluginDiscoveryFiles {
  exists(path: string): boolean;
  readdir(path: string): string[];
  stat(path: string): { isDirectory(): boolean; mtimeMs: number; mode: number };
  isSymbolicLink(path: string): boolean;
  writeExclusive(path: string, content: string, mode: number): void;
  rename(from: string, to: string): void;
}

export interface PluginDiscoveryServiceOpts {
  processIdentity: ProcessIdentity;
  /** Root directory for vendored OpenRig plugins (typically ~/.openrig/plugins). */
  openrigPluginsDir: string;
  /** Root directory for Claude Code plugin cache (typically ~/.claude/plugins/cache). */
  claudeCacheDir: string;
  /** Root directory for Codex plugin cache (typically ~/.codex/plugins/cache). */
  codexCacheDir: string;
  /** User spec library directory containing agent.yaml files (recursively scanned). */
  specLibraryDir: string;
  /** Additional spec roots visible in the library, including built-in and legacy user specs. */
  additionalSpecLibraryDirs?: string[];
  /**
   * Slice 3.3 fix-C — optional rig cwd roots whose `.claude/plugins/*` +
   * `.codex/plugins/*` subdirectories get scanned for rig-bundled
   * plugins (the projection target from IMPL-PRD §1.2). Default empty.
   * Population at v0 is per-call via listPlugins({ cwdScanRoots }) from
   * the API layer (?cwd=<path>); future slices may add automatic
   * enumeration from running-rig state.
   */
  cwdScanRoots?: string[];
  /** Where a plugin folder the service ignores is reported (default: console.warn). */
  warn?: (message: string) => void;
  /** The vendored-plugin folder scan (an adapter: adapters/vendored-plugin-folders.ts). Without it no folder is ignored. */
  scanVendoredPluginFolders?: VendoredPluginFolderScan;
  /** workspaces-c2w: the shared guarded file reader the plugin manifests, hook registries and agent.yaml files are read through
   *  (production: adapters/node-guarded-file-reader.ts nodeGuardedReadOps). */
  guardedRead: GuardedReadOps;
  /** Filesystem port for plugin directory scanning and atomic hook-config writes (production: adapters/node-plugin-discovery-files.ts). */
  files: PluginDiscoveryFiles;
}

/** One folder of the vendored plugins dir, as the selection rule needs it: its name, its manifests' declared names and
 *  every hook it registers. Read by an adapter; the rule never touches the filesystem. */
export interface VendoredPluginFolder {
  entry: string;
  pluginPath: string;
  manifestNames: string[];
  hooks: { identity: string; hooksPath: string }[];
}

/** The port the duplicate rule reads folders through. Must not throw on what it finds. */
export type VendoredPluginFolderScan = (pluginsDir: string) => VendoredPluginFolder[];

/** The folder seats load (spec `source.path: openrig-home:plugins/openrig-core`): it wins every hook conflict. */
export const CANONICAL_CORE_PLUGIN = "openrig-core";

/** A folder in the vendored plugins dir that is not loaded, because another folder already provides its hooks. */
export interface IgnoredVendoredPlugin {
  /** The ignored folder. */
  path: string;
  /** The folder kept instead. */
  keptPath: string;
  /** Which hook the two share, and in which files. */
  reason: string;
}

export interface ListPluginsOpts {
  /** Filter to plugins supporting a specific runtime. */
  runtimeFilter?: PluginRuntime | undefined;
  /** Filter to plugins from a specific source root. */
  sourceFilter?: PluginSourceKind | undefined;
  /**
   * Slice 3.3 fix-C — per-call rig cwd roots; overrides constructor option.
   * Each cwd contributes `<cwd>/.claude/plugins/*` + `<cwd>/.codex/plugins/*`
   * discoveries labeled `rig-cwd:<plugin>`. The API layer passes a single
   * `?cwd=<path>` query param down here.
   */
  cwdScanRoots?: string[] | undefined;
}

const CLAUDE_MANIFEST_REL = ".claude-plugin/plugin.json";
const CODEX_MANIFEST_REL = ".codex-plugin/plugin.json";
const OBSOLETE_LAB_PLUGIN_ID = "openrig-lab";

export class PluginDiscoveryService {
  private readonly opts: PluginDiscoveryServiceOpts;

  /**
   * Built while the daemon starts, so nothing here may throw on what sits in the plugins folder: one stray folder
   * (an operator's backup copy of openrig-core, say) once crash-looped the daemon (workspaces-o9o.44). A folder whose
   * hooks another folder already provides is ignored and reported, never moved or deleted.
   */
  constructor(opts: PluginDiscoveryServiceOpts) {
    this.opts = opts;
    this.retireObsoleteLabRefocusHooks();
    const dir = this.opts.openrigPluginsDir;
    for (const ignored of this.ignoredVendoredPlugins()) {
      this.warn(
        `[openrig] plugin folder ${ignored.path} ignored: ${ignored.reason}. ${ignored.keptPath} is used instead. `
        + `Nothing was moved or deleted; move ${ignored.path} out of ${dir} to clear this.`,
      );
    }
  }

  private warn(message: string): void {
    (this.opts.warn ?? console.warn)(message);
  }

  private ignoredVendoredPlugins(): IgnoredVendoredPlugin[] {
    try {
      return selectIgnoredVendoredPlugins(this.opts.scanVendoredPluginFolders?.(this.opts.openrigPluginsDir) ?? []);
    } catch (err) {
      this.warn(`[openrig] could not scan ${this.opts.openrigPluginsDir} for duplicate plugin folders: ${(err as Error).message}`);
      return [];
    }
  }

  listPlugins(filterOpts: ListPluginsOpts = {}): PluginEntry[] {
    const out: PluginEntry[] = [];

    // 1. Vendored OpenRig plugins, less any folder whose hooks another folder already provides.
    if (this.opts.files.exists(this.opts.openrigPluginsDir)) {
      const ignored = new Set(this.ignoredVendoredPlugins().map((i) => i.path));
      for (const entry of safeReaddir(this.opts.files, this.opts.openrigPluginsDir)) {
        const pluginPath = join(this.opts.openrigPluginsDir, entry);
        if (!isDir(this.opts.files, pluginPath) || ignored.has(pluginPath)) continue;
        const detected = this.detectPlugin(pluginPath, "vendored", entry);
        if (detected) out.push(detected);
      }
    }

    // 2. Claude Code cache: ~/.claude/plugins/cache/<marketplace>/<plugin>/<version>/
    if (this.opts.files.exists(this.opts.claudeCacheDir)) {
      for (const marketplace of safeReaddir(this.opts.files, this.opts.claudeCacheDir)) {
        const marketplacePath = join(this.opts.claudeCacheDir, marketplace);
        if (!isDir(this.opts.files, marketplacePath)) continue;
        for (const plugin of safeReaddir(this.opts.files, marketplacePath)) {
          const pluginRoot = join(marketplacePath, plugin);
          if (!isDir(this.opts.files, pluginRoot)) continue;
          for (const version of safeReaddir(this.opts.files, pluginRoot)) {
            const versionPath = join(pluginRoot, version);
            if (!isDir(this.opts.files, versionPath)) continue;
            const id = `claude-cache:${marketplace}/${plugin}/${version}`;
            const sourceLabel = `claude-cache:${marketplace}/${plugin}/${version}`;
            const detected = this.detectPlugin(versionPath, "claude-cache", id, sourceLabel);
            if (detected) out.push(detected);
          }
        }
      }
    }

    // 3. Codex cache: ~/.codex/plugins/cache/<marketplace>/<plugin>/<version>/
    if (this.opts.files.exists(this.opts.codexCacheDir)) {
      for (const marketplace of safeReaddir(this.opts.files, this.opts.codexCacheDir)) {
        const marketplacePath = join(this.opts.codexCacheDir, marketplace);
        if (!isDir(this.opts.files, marketplacePath)) continue;
        for (const plugin of safeReaddir(this.opts.files, marketplacePath)) {
          const pluginRoot = join(marketplacePath, plugin);
          if (!isDir(this.opts.files, pluginRoot)) continue;
          for (const version of safeReaddir(this.opts.files, pluginRoot)) {
            const versionPath = join(pluginRoot, version);
            if (!isDir(this.opts.files, versionPath)) continue;
            const id = `codex-cache:${marketplace}/${plugin}/${version}`;
            const sourceLabel = `codex-cache:${marketplace}/${plugin}/${version}`;
            const detected = this.detectPlugin(versionPath, "codex-cache", id, sourceLabel);
            if (detected) out.push(detected);
          }
        }
      }
    }

    // 4. Slice 3.3 fix-C — rig-bundled cwd plugin roots.
    // Per-call opts override constructor opts; effective cwd set is the
    // union when both are present (per-call wins by replacement, NOT
    // append-to-constructor, because the API layer's ?cwd=<path> intent
    // is "ALL plugins this specific rig sees" — predictable + cacheable).
    const effectiveCwds = filterOpts.cwdScanRoots ?? this.opts.cwdScanRoots ?? [];
    for (const cwd of effectiveCwds) {
      this.scanCwdBundledPlugins(cwd, out);
    }

    let filtered = out;
    const runtimeFilter = filterOpts.runtimeFilter;
    if (runtimeFilter) {
      filtered = filtered.filter((p) => p.runtimes.includes(runtimeFilter));
    }
    if (filterOpts.sourceFilter) {
      filtered = filtered.filter((p) => p.source === filterOpts.sourceFilter);
    }
    return filtered;
  }

  // Slice 3.3 fix-C — scan a single rig cwd for `.claude/plugins/*` +
  // `.codex/plugins/*` bundles. Emits one PluginEntry per discovered
  // plugin manifest (matches the same detection rule as the other
  // source roots: presence of `.claude-plugin/plugin.json` and/or
  // `.codex-plugin/plugin.json` inside the plugin folder).
  private scanCwdBundledPlugins(cwd: string, out: PluginEntry[]): void {
    if (!this.opts.files.exists(cwd)) return;
    const claudePluginsDir = join(cwd, ".claude", "plugins");
    if (this.opts.files.exists(claudePluginsDir)) {
      for (const entry of safeReaddir(this.opts.files, claudePluginsDir)) {
        const pluginPath = join(claudePluginsDir, entry);
        if (!isDir(this.opts.files, pluginPath)) continue;
        const id = `rig-cwd:${cwd}/.claude/plugins/${entry}`;
        const sourceLabel = `rig-cwd:${basename(cwd)}/${entry}`;
        const detected = this.detectPlugin(pluginPath, "rig-cwd", id, sourceLabel);
        if (detected) out.push(detected);
      }
    }
    const codexPluginsDir = join(cwd, ".codex", "plugins");
    if (this.opts.files.exists(codexPluginsDir)) {
      for (const entry of safeReaddir(this.opts.files, codexPluginsDir)) {
        const pluginPath = join(codexPluginsDir, entry);
        if (!isDir(this.opts.files, pluginPath)) continue;
        const id = `rig-cwd:${cwd}/.codex/plugins/${entry}`;
        const sourceLabel = `rig-cwd:${basename(cwd)}/${entry}`;
        const detected = this.detectPlugin(pluginPath, "rig-cwd", id, sourceLabel);
        if (detected) out.push(detected);
      }
    }
  }

  getPlugin(id: string): PluginDetail | null {
    // Slice 3.3 fix-iteration — rig-cwd: IDs are self-resolvable.
    // Pre-fix, getPlugin called this.listPlugins() (no opts), which
    // excluded rig-cwd entries because cwdScanRoots is empty by default.
    // Result: /api/plugins?cwd= returned a rig-cwd id, /api/plugins/:id
    // 404'd on the same id (redo-guard-2 BLOCK item 1). Fix: parse the
    // cwd out of the rig-cwd: prefix and pass it as cwdScanRoots so
    // the entry is in the list. ID format constructed in
    // scanCwdBundledPlugins:
    //   rig-cwd:<cwd>/.claude/plugins/<plugin>
    //   rig-cwd:<cwd>/.codex/plugins/<plugin>
    const cwdScanRoots = extractCwdFromRigCwdId(id);
    const entry = this.listPlugins(cwdScanRoots ? { cwdScanRoots } : {}).find((p) => p.id === id);
    if (!entry) return null;

    const claudeManifestPath = join(entry.path, CLAUDE_MANIFEST_REL);
    const codexManifestPath = join(entry.path, CODEX_MANIFEST_REL);

    const claudeManifest = readManifest(this.opts.guardedRead, this.opts.files, claudeManifestPath);
    const codexManifest = readManifest(this.opts.guardedRead, this.opts.files, codexManifestPath);

    const skills: PluginSkillSummary[] = [];
    const skillsDir = join(entry.path, "skills");
    if (this.opts.files.exists(skillsDir)) {
      for (const skillName of safeReaddir(this.opts.files, skillsDir)) {
        const skillPath = join(skillsDir, skillName);
        if (isDir(this.opts.files, skillPath)) {
          skills.push({ name: skillName, relativePath: `skills/${skillName}` });
        }
      }
    }

    const hooks: PluginHookSummary[] = [];
    const hooksDir = join(entry.path, "hooks");
    if (this.opts.files.exists(hooksDir)) {
      const claudeHooks = join(hooksDir, "claude.json");
      if (this.opts.files.exists(claudeHooks)) {
        hooks.push({
          runtime: "claude",
          relativePath: "hooks/claude.json",
          events: extractHookEvents(this.opts.guardedRead, claudeHooks),
        });
      }
      const codexHooks = join(hooksDir, "codex.json");
      if (this.opts.files.exists(codexHooks)) {
        hooks.push({
          runtime: "codex",
          relativePath: "hooks/codex.json",
          events: extractHookEvents(this.opts.guardedRead, codexHooks),
        });
      }
    }

    // Slice 3.3 fix-A — MCP server discovery from each runtime's manifest.
    const mcpServers: PluginMcpServerSummary[] = [
      ...readMcpServers(claudeManifest, "claude"),
      ...readMcpServers(codexManifest, "codex"),
    ];

    return { entry, claudeManifest, codexManifest, skills, hooks, mcpServers };
  }

  findUsedBy(pluginId: string): AgentReference[] {
    const refs: AgentReference[] = [];
    const roots = new Set([this.opts.specLibraryDir, ...(this.opts.additionalSpecLibraryDirs ?? [])]);
    const seen: Set<string> = new Set();
    const candidates = [...roots].flatMap((root) => walkAgentYamls(this.opts.guardedRead, this.opts.files, root));
    for (const candidate of candidates) {
      if (seen.has(candidate.path)) continue;
      seen.add(candidate.path);
      const parsed = safeParseYaml(candidate.content);
      if (!parsed || typeof parsed !== "object") continue;

      const resourcesPlugins = readResourcesPlugins(parsed);
      const declaresThisPlugin = resourcesPlugins.some((p) => p === pluginId);
      const profiles = readProfilesUsingPlugin(parsed, pluginId);
      if (!declaresThisPlugin && profiles.length === 0) continue;
      const agentName = readField(parsed, "name");
      if (!agentName) continue;
      refs.push({ agentName, sourcePath: candidate.path, profiles,
        kind: profiles.length > 0 ? "consumer" : "definition" });
    }
    return refs;
  }

  // -- helpers --

  /**
   * Before openrig-core became the sole refocus provider, openrig-lab shipped
   * the same registrations. Upgrade installs can retain that old lab plugin,
   * so remove only its refocus commands before validating unknown conflicts.
   * The hook registry is written first: an interrupted migration therefore
   * leaves the obsolete provider disabled even if its manifest still points
   * at the now-empty registry.
   */
  private retireObsoleteLabRefocusHooks(): void {
    const pluginPath = join(this.opts.openrigPluginsDir, OBSOLETE_LAB_PLUGIN_ID);
    if (!isDir(this.opts.files, pluginPath)) return;

    for (const manifestRel of [CLAUDE_MANIFEST_REL, CODEX_MANIFEST_REL]) {
      const manifestPath = join(pluginPath, manifestRel);
      const manifest = readManifest(this.opts.guardedRead, this.opts.files, manifestPath);
      if (manifest?.name !== OBSOLETE_LAB_PLUGIN_ID) continue;

      const hooksRef = manifest.raw["hooks"];
      if (typeof hooksRef !== "string" || !hooksRef.trim()) continue;

      const hooksPath = join(pluginPath, hooksRef);
      const registry = readJsonObject(this.opts.guardedRead, hooksPath);
      if (!registry || !removeObsoleteLabRefocusCommands(registry)) continue;

      // A folder the daemon cannot write (read-only, another owner) must not stop it starting: the lab copy
      // then keeps its refocus hook, and the duplicate rule below ignores the whole folder instead.
      try {
        // Never write through a symlink (workspaces-o9o.44, verify-qa review; the o9o.17 rule): a linked plugin folder,
        // hooks file or ancestor would carry the write outside OPENRIG_HOME.
        refuseSymlinkOnPath(this.opts.files, dirname(this.opts.openrigPluginsDir), hooksPath);
        writeJsonAtomically(this.opts.files, hooksPath, registry, this.opts.processIdentity);
        if (!hasHookRegistrations(registry)) {
          delete manifest.raw["hooks"];
          refuseSymlinkOnPath(this.opts.files, dirname(this.opts.openrigPluginsDir), manifestPath);
          writeJsonAtomically(this.opts.files, manifestPath, manifest.raw, this.opts.processIdentity);
        }
      } catch (err) {
        this.warn(`[openrig] could not retire the obsolete refocus hooks in ${pluginPath}: ${(err as Error).message}`);
      }
    }
  }

  private detectPlugin(
    pluginPath: string,
    source: PluginSourceKind,
    explicitId: string,
    explicitSourceLabel?: string,
  ): PluginEntry | null {
    const claudeManifestPath = join(pluginPath, CLAUDE_MANIFEST_REL);
    const codexManifestPath = join(pluginPath, CODEX_MANIFEST_REL);

    const hasClaude = this.opts.files.exists(claudeManifestPath);
    const hasCodex = this.opts.files.exists(codexManifestPath);
    if (!hasClaude && !hasCodex) return null;

    const runtimes: PluginRuntime[] = [];
    if (hasClaude) runtimes.push("claude");
    if (hasCodex) runtimes.push("codex");

    // Read the first available manifest for name/version/description.
    const primaryManifestPath = hasClaude ? claudeManifestPath : codexManifestPath;
    const manifest = readManifest(this.opts.guardedRead, this.opts.files, primaryManifestPath);
    if (!manifest) return null;

    const name = manifest.name ?? basename(pluginPath);
    const version = manifest.version ?? "unknown";
    const description = manifest.description;

    const sourceLabel = explicitSourceLabel ?? `vendored:${name}`;
    let lastSeenAt: string | null;
    try {
      const stat = this.opts.files.stat(primaryManifestPath);
      lastSeenAt = new Date(stat.mtimeMs).toISOString();
    } catch {
      lastSeenAt = null;
    }

    // Slice 28 — skillCount: count subdirectories under <plugin>/skills/.
    // Matches the detail-side enumeration in getPlugin() which also
    // collects subdirs under that path (no .md filtering at this level
    // — every shipped skill folder counts, whether or not it has
    // landed a SKILL.md yet).
    let skillCount = 0;
    const skillsDir = join(pluginPath, "skills");
    if (this.opts.files.exists(skillsDir)) {
      for (const entry of safeReaddir(this.opts.files, skillsDir)) {
        if (isDir(this.opts.files, join(skillsDir, entry))) skillCount += 1;
      }
    }

    return {
      id: explicitId,
      name,
      version,
      description,
      source,
      sourceLabel,
      runtimes,
      path: pluginPath,
      lastSeenAt,
      skillCount,
    };
  }
}

// Slice 3.3 fix-iteration — parse cwd from a rig-cwd: id so getPlugin
// can re-scan that cwd before the lookup. Returns the cwd in a
// single-element array (caller passes as cwdScanRoots) or null when
// the id is not a rig-cwd: id, can't be parsed, or both manifest dir
// markers are absent. Tolerant of both `/.claude/plugins/` and
// `/.codex/plugins/` markers (whichever appears first wins; in the
// canonical id one of them is always present).
const RIG_CWD_PREFIX = "rig-cwd:";
const CLAUDE_MARKER = "/.claude/plugins/";
const CODEX_MARKER = "/.codex/plugins/";
function extractCwdFromRigCwdId(id: string): string[] | null {
  if (!id.startsWith(RIG_CWD_PREFIX)) return null;
  const rest = id.slice(RIG_CWD_PREFIX.length);
  const claudeIdx = rest.indexOf(CLAUDE_MARKER);
  const codexIdx = rest.indexOf(CODEX_MARKER);
  let cwd: string | null = null;
  if (claudeIdx >= 0 && (codexIdx < 0 || claudeIdx < codexIdx)) {
    cwd = rest.slice(0, claudeIdx);
  } else if (codexIdx >= 0) {
    cwd = rest.slice(0, codexIdx);
  }
  if (!cwd) return null;
  return [cwd];
}

function safeReaddir(files: PluginDiscoveryFiles, dir: string): string[] {
  try {
    return files.readdir(dir);
  } catch {
    return [];
  }
}

/**
 * OF-111: parse one plugin JSON file through the guarded reader (regular file, one link, size cap, one descriptor).
 * Throws on a refusal or a parse error; every caller already treats a throw as "no usable file".
 */
function readGuardedJson(ops: GuardedReadOps, path: string): unknown {
  const checked = checkGuardedFileWith(ops, PLUGIN_JSON_KIND, path, path);
  if (!checked.ok) throw new Error(checked.message);
  return JSON.parse(checked.content);
}

function isDir(files: PluginDiscoveryFiles, p: string): boolean {
  try {
    return files.stat(p).isDirectory();
  } catch {
    return false;
  }
}

function readManifest(ops: GuardedReadOps, files: PluginDiscoveryFiles, manifestPath: string): PluginManifestSummary | null {
  if (!files.exists(manifestPath)) return null;
  try {
    const raw = readGuardedJson(ops, manifestPath) as Record<string, unknown>;
    return {
      raw,
      name: typeof raw["name"] === "string" ? raw["name"] : null,
      version: typeof raw["version"] === "string" ? raw["version"] : null,
      description: typeof raw["description"] === "string" ? raw["description"] : null,
      homepage: typeof raw["homepage"] === "string" ? raw["homepage"] : null,
      repository: typeof raw["repository"] === "string" ? raw["repository"] : null,
      license: typeof raw["license"] === "string" ? raw["license"] : null,
    };
  } catch {
    return null;
  }
}

// Slice 3.3 fix-A — read MCP server declarations from a manifest's
// `mcpServers` field. The Claude/Codex plugin spec convention is
// mcpServers: { <name>: { command, args, transport, ... } }. We
// surface the names + best-effort command/transport for the UI.
function readMcpServers(
  manifest: PluginManifestSummary | null,
  runtime: PluginRuntime,
): PluginMcpServerSummary[] {
  if (!manifest) return [];
  const raw: unknown = manifest.raw;
  if (!raw || typeof raw !== "object") return [];
  const mcpServers = (raw as Record<string, unknown>)["mcpServers"];
  if (!mcpServers || typeof mcpServers !== "object" || Array.isArray(mcpServers)) {
    return [];
  }
  const out: PluginMcpServerSummary[] = [];
  for (const [name, value] of Object.entries(mcpServers as Record<string, unknown>)) {
    let command: string | null = null;
    let transport: string | null = null;
    if (value && typeof value === "object") {
      const config = value as Record<string, unknown>;
      if (typeof config["command"] === "string") command = config["command"];
      if (typeof config["transport"] === "string") transport = config["transport"];
    }
    out.push({ runtime, name, command, transport });
  }
  return out;
}

function extractHookEvents(ops: GuardedReadOps, hooksJsonPath: string): string[] {
  try {
    const data = readGuardedJson(ops, hooksJsonPath) as { hooks?: Record<string, unknown> };
    if (data.hooks && typeof data.hooks === "object") {
      return Object.keys(data.hooks);
    }
  } catch {
    // best-effort
  }
  return [];
}

function readJsonObject(ops: GuardedReadOps, path: string): Record<string, unknown> | null {
  try {
    const parsed = readGuardedJson(ops, path);
    return isObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function removeObsoleteLabRefocusCommands(registry: Record<string, unknown>): boolean {
  if (!isObject(registry["hooks"])) return false;

  let changed = false;
  const kept: [string, unknown][] = [];
  for (const [event, rawGroups] of Object.entries(registry["hooks"])) {
    if (!Array.isArray(rawGroups)) {
      if (isObsoleteLabRefocusHook(rawGroups)) {
        changed = true;
      } else {
        kept.push([event, rawGroups]);
      }
      continue;
    }

    const groups: unknown[] = [];
    for (const rawGroup of rawGroups) {
      if (!isObject(rawGroup)) {
        groups.push(rawGroup);
        continue;
      }
      if (!Array.isArray(rawGroup["hooks"])) {
        if (isObsoleteLabRefocusHook(rawGroup)) {
          changed = true;
        } else {
          groups.push(rawGroup);
        }
        continue;
      }

      const hooks = rawGroup["hooks"].filter((hook) => {
        const obsolete = isObsoleteLabRefocusHook(hook);
        if (obsolete) changed = true;
        return !obsolete;
      });
      if (hooks.length > 0) {
        groups.push(hooks.length === rawGroup["hooks"].length ? rawGroup : { ...rawGroup, hooks });
      }
    }

    if (groups.length > 0) kept.push([event, groups]);
  }
  registry["hooks"] = Object.fromEntries(kept);
  return changed;
}

function isObsoleteLabRefocusHook(value: unknown): boolean {
  if (!isObject(value) || typeof value["command"] !== "string") return false;
  return /(?:^|[\\/])hooks[\\/]scripts[\\/]refocus\.cjs(?:["'\s]|$)/.test(value["command"]);
}

function hasHookRegistrations(registry: Record<string, unknown>): boolean {
  return isObject(registry["hooks"]) && Object.keys(registry["hooks"]).length > 0;
}

/**
 * The folders in the vendored plugins dir that are not loaded because another folder already registers one of their
 * hooks: the same hook from two providers would fire twice. Which one stays is deterministic: the canonical
 * openrig-core folder (the one seats load) always wins; then a folder whose manifest names the folder (an own plugin,
 * not a copy) comes before one that does not (openrig-core.bak-.../); folder order breaks the remaining ties. A folder
 * is kept or ignored whole. Pure: the folders come from the scan port. Shared by the daemon's discovery service and
 * `rig doctor` (through the adapter), so both name the same folders.
 */
export function selectIgnoredVendoredPlugins(folders: readonly VendoredPluginFolder[]): IgnoredVendoredPlugin[] {
  const rank = (folder: VendoredPluginFolder): number =>
    folder.entry === CANONICAL_CORE_PLUGIN ? 0 : folder.manifestNames.includes(folder.entry) ? 1 : 2;
  const ordered = [...folders].sort((a, b) => rank(a) - rank(b) || (a.entry < b.entry ? -1 : a.entry > b.entry ? 1 : 0));

  const claimed: Map<string, { pluginPath: string; hooksPath: string }> = new Map();
  const ignored: IgnoredVendoredPlugin[] = [];
  for (const folder of ordered) {
    const clash = folder.hooks.find((hook) => claimed.has(hook.identity));
    if (clash) {
      const kept = claimed.get(clash.identity);
      if (!kept) {
        throw new Error(`Claimed hook "${clash.identity}" missing from claimed map`);
      }
      ignored.push({
        path: folder.pluginPath,
        keptPath: kept.pluginPath,
        reason: `its hook ${clash.identity} in ${clash.hooksPath} is already registered by ${kept.hooksPath}`,
      });
      continue;
    }
    for (const hook of folder.hooks) claimed.set(hook.identity, { pluginPath: folder.pluginPath, hooksPath: hook.hooksPath });
  }
  return ignored;
}

/** Throws unless every component below `anchor` (OPENRIG_HOME) down to `target` is a real, non-symlink entry: the
 *  o9o.17 walk (PluginVendorService.unsafe), which likewise trusts the anchor itself. Residual, as there: accepted on
 *  2026-11-16 by OpenRig's 15-minute auto-answer (its Recommended option, queue record qa-f5c084b1679e94516e44aff1e88a8361;
 *  under Jim's 2026-11-08 rule that is his go): a component swapped for a link between this walk and the write that
 *  follows; that needs a concurrent same-user writer inside the tree. */
function refuseSymlinkOnPath(files: PluginDiscoveryFiles, anchor: string, target: string): void {
  const rel = relative(anchor, target);
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error(`${target} is outside ${anchor}; not written`);
  let current = anchor;
  for (const part of rel.split(sep)) {
    current = join(current, part);
    if (files.isSymbolicLink(current)) throw new Error(`${current} is a symlink; nothing was written through it`);
  }
}

function writeJsonAtomically(files: PluginDiscoveryFiles, path: string, value: Record<string, unknown>, identity: PluginDiscoveryServiceOpts["processIdentity"]): void {
  const tempPath = `${path}.openrig-migration-${String(identity.pid)}-${String(identity.now())}.tmp`;
  const mode = files.stat(path).mode & 0o777;
  files.writeExclusive(tempPath, `${JSON.stringify(value, null, 2)}\n`, mode);
  files.rename(tempPath, path);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** The identity of every hook a parsed hooks registry declares, with the plugin root normalised. Pure. */
export function hookIdentitiesOf(registry: unknown, runtime: PluginRuntime, pluginPath: string): string[] {
  const data = registry as { hooks?: Record<string, unknown> } | null;
  if (!data || typeof data !== "object" || !data.hooks || typeof data.hooks !== "object") return [];

  const identities: string[] = [];
  for (const [event, rawGroups] of Object.entries(data.hooks)) {
    const groups = Array.isArray(rawGroups) ? rawGroups : [rawGroups];
    for (const rawGroup of groups) {
      if (!rawGroup || typeof rawGroup !== "object") continue;
      const group = rawGroup as Record<string, unknown>;
      const matcher = typeof group["matcher"] === "string" ? group["matcher"] : "";
      const rawHooks = Array.isArray(group["hooks"]) ? group["hooks"] : [group];
      for (const rawHook of rawHooks) {
        if (!rawHook || typeof rawHook !== "object") continue;
        const hook = rawHook as Record<string, unknown>;
        if (typeof hook["command"] !== "string") continue;
        const type = typeof hook["type"] === "string" ? hook["type"] : "command";
        const command = hook["command"]
          .split(pluginPath).join("<plugin-root>")
          .replace(/\$\{(?:CLAUDE_)?PLUGIN_ROOT\}/g, "<plugin-root>")
          .replace(/\s+/g, " ")
          .trim();
        identities.push(JSON.stringify([runtime, event, matcher, type, command]));
      }
    }
  }
  return identities;
}

interface AgentYamlCandidate {
  path: string;
  content: string;
}

function walkAgentYamls(ops: GuardedReadOps, files: PluginDiscoveryFiles, rootDir: string): AgentYamlCandidate[] {
  const out: AgentYamlCandidate[] = [];
  walk(rootDir);
  return out;

  function walk(dir: string): void {
    for (const entry of safeReaddir(files, dir)) {
      const p = join(dir, entry);
      if (isDir(files, p)) {
        walk(p);
        continue;
      }
      if (entry === "agent.yaml" || entry === "agent.yml") {
        // Guarded read (OF-16): a FIFO, device, oversize file or hard link named agent.yaml in a scanned
        // root is skipped and logged, never read plain (a FIFO would block the scan forever).
        const checked = checkGuardedFileWith(ops, SPEC_FILE_KIND, p, p);
        if (checked.ok) out.push({ path: p, content: checked.content });
        else console.warn(`[openrig] plugin discovery skipped ${p}: ${checked.message}`);
      }
    }
  }
}

function safeParseYaml(content: string): unknown {
  try {
    return parseYaml(content);
  } catch {
    return null;
  }
}

function readField(obj: unknown, field: string): string | null {
  if (!obj || typeof obj !== "object") return null;
  const value = (obj as Record<string, unknown>)[field];
  return typeof value === "string" ? value : null;
}

function readResourcesPlugins(spec: unknown): string[] {
  if (!spec || typeof spec !== "object") return [];
  const resources = (spec as Record<string, unknown>)["resources"];
  if (!resources || typeof resources !== "object") return [];
  const plugins = (resources as Record<string, unknown>)["plugins"];
  if (!Array.isArray(plugins)) return [];
  const ids: string[] = [];
  for (const p of plugins) {
    if (p && typeof p === "object" && typeof (p as Record<string, unknown>)["id"] === "string") {
      ids.push((p as Record<string, unknown>)["id"] as string);
    } else if (typeof p === "string") {
      // tolerate shorthand string form for forward-compat
      ids.push(p);
    }
  }
  return ids;
}

function readProfilesUsingPlugin(spec: unknown, pluginId: string): string[] {
  if (!spec || typeof spec !== "object") return [];
  const profiles = (spec as Record<string, unknown>)["profiles"];
  if (!profiles || typeof profiles !== "object") return [];
  const matched: string[] = [];
  for (const [profileName, profileVal] of Object.entries(profiles as Record<string, unknown>)) {
    if (!profileVal || typeof profileVal !== "object") continue;
    const uses = (profileVal as Record<string, unknown>)["uses"];
    if (!uses || typeof uses !== "object") continue;
    const usesPlugins = (uses as Record<string, unknown>)["plugins"];
    if (!Array.isArray(usesPlugins)) continue;
    if (usesPlugins.some((p) => p === pluginId || p === `shared:${pluginId}`)) {
      matched.push(profileName);
    }
  }
  return matched;
}
