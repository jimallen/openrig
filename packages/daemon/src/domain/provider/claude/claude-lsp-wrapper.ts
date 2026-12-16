import nodePath from "node:path";
import { psArgvTokenHasWhitespace } from "../../native-process-lineage.js";

/**
 * Pure domain model for OpenRig's per-seat Claude LSP wrapper plugin (workspaces-pszz).
 *
 * When a Claude seat runs with cwd `<runDir>/.workspaces/<seat>`, marketplace LSP
 * plugins without an explicit `workspaceFolder` root their language servers at the
 * seat directory instead of the repository run directory. This module holds the pure
 * path-matching, settings-layer precedence, server validation, and wrapper-plugin
 * planning rules, free of filesystem or process I/O.
 */

export interface ClaudeLspServerConfig {
  command: string;
  extensionToLanguage: Record<string, string>;
  args?: string[];
  workspaceFolder?: string;
  [key: string]: unknown;
}

export interface ClaudeLspWrapperPlan {
  readonly runDir: string;
  readonly wrappedPluginIds: readonly string[];
  readonly lspServers: Readonly<Record<string, ClaudeLspServerConfig>>;
  readonly pluginManifestJson: string;
  readonly lspConfigJson: string;
}

export interface MarketplacePluginId {
  readonly pluginName: string;
  readonly marketplaceName: string;
}

export type EnabledPluginsResult =
  | { readonly ok: true; readonly enabled: ReadonlySet<string> }
  | { readonly ok: false; readonly error: string };

export const OPENRIG_SEAT_LSP_PLUGIN_NAME = "openrig-seat-lsp";
export const CLAUDE_PLUGIN_ROOT_TOKEN = "${CLAUDE_PLUGIN_ROOT}";

export const NON_LSP_PLUGIN_MANIFEST_KEYS = [
  "hooks",
  "mcpServers",
  "skills",
  "commands",
  "agents",
  "outputStyles",
] as const;

export const NON_LSP_PLUGIN_DIR_ENTRIES = [
  "hooks",
  "skills",
  "commands",
  "agents",
  "outputStyles",
  ".mcp.json",
  "mcp.json",
] as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyComponentValue(value: unknown): boolean {
  if (value === null || value === undefined || value === false) return false;
  if (typeof value === "string") return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  if (isPlainObject(value)) return Object.keys(value).length > 0;
  return true;
}

/**
 * Detect non-LSP plugin components declared in a `marketplace.json` entry or
 * `.claude-plugin/plugin.json` manifest (N2a). A plugin shipping hooks, MCP servers,
 * skills, commands, agents, or outputStyles must not be disabled to swap in an LSP wrapper.
 */
export function findNonLspPluginManifestComponents(manifest: unknown): string[] {
  if (!isPlainObject(manifest)) return [];
  const found: string[] = [];
  for (const key of NON_LSP_PLUGIN_MANIFEST_KEYS) {
    if (isNonEmptyComponentValue(manifest[key])) {
      found.push(key);
    }
  }
  return found.sort();
}

/** True when a copied LSP server references `${CLAUDE_PLUGIN_ROOT}` in `command`, `args`, or `env`. */
export function serverUsesClaudePluginRoot(config: ClaudeLspServerConfig): boolean {
  if (config.command.includes(CLAUDE_PLUGIN_ROOT_TOKEN)) return true;
  if (Array.isArray(config.args) && config.args.some((arg) => arg.includes(CLAUDE_PLUGIN_ROOT_TOKEN))) {
    return true;
  }
  const env = config["env"];
  if (isPlainObject(env)) {
    for (const val of Object.values(env)) {
      if (typeof val === "string" && val.includes(CLAUDE_PLUGIN_ROOT_TOKEN)) return true;
    }
  }
  return false;
}

/**
 * Rewrite `${CLAUDE_PLUGIN_ROOT}` references in `command`, `args`, and string `env` values
 * to the original marketplace plugin root directory (N2b) without adding fields that were
 * not present on the source entry.
 */
export function rewriteClaudePluginRoot(
  config: ClaudeLspServerConfig,
  pluginRoot: string,
): ClaudeLspServerConfig {
  const replaceToken = (s: string): string => s.split(CLAUDE_PLUGIN_ROOT_TOKEN).join(pluginRoot);
  const next: ClaudeLspServerConfig = {
    ...config,
    command: replaceToken(config.command),
  };
  if (Array.isArray(config.args)) {
    next.args = config.args.map(replaceToken);
  }
  const env = config["env"];
  if (isPlainObject(env)) {
    const rewrittenEnv: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(env)) {
      rewrittenEnv[k] = typeof v === "string" ? replaceToken(v) : v;
    }
    next["env"] = rewrittenEnv;
  }
  return next;
}

/**
 * Resolve `<runDir>` when `cwd` is a direct OpenRig seat workspace `<runDir>/.workspaces/<seat>`.
 * Returns `null` for non-seat paths, nested paths beneath `<seat>`, non-absolute paths,
 * or filesystem root (`/.workspaces/<seat>`).
 */
export function resolveSeatWorkspaceRunDir(cwd: string): string | null {
  if (!cwd || !cwd.startsWith("/")) return null;
  const normalized = nodePath.posix.normalize(cwd).replace(/\/+$/, "");
  if (!normalized || normalized === "/") return null;
  const seat = nodePath.posix.basename(normalized);
  if (!seat || seat === "." || seat === "..") return null;
  const workspacesDir = nodePath.posix.dirname(normalized);
  if (nodePath.posix.basename(workspacesDir) !== ".workspaces") return null;
  const runDir = nodePath.posix.dirname(workspacesDir);
  if (!runDir || runDir === "/" || runDir === "." || runDir === workspacesDir) return null;
  return runDir;
}

/**
 * Parse a Claude marketplace plugin identifier `<pluginName>@<marketplaceName>`.
 * Returns `null` for malformed identifiers or identifiers containing path separators/traversal.
 */
export function parseMarketplacePluginId(pluginId: string): MarketplacePluginId | null {
  const parts = pluginId.split("@");
  const [rawPluginName, rawMarketplaceName] = parts;
  if (parts.length !== 2 || rawPluginName === undefined || rawMarketplaceName === undefined) return null;
  const pluginName = rawPluginName.trim();
  const marketplaceName = rawMarketplaceName.trim();
  if (!pluginName || !marketplaceName) return null;
  if (pluginName !== rawPluginName || marketplaceName !== rawMarketplaceName) return null;
  if (/[\\/\0]/.test(pluginName) || /[\\/\0]/.test(marketplaceName)) return null;
  if (pluginName === "." || pluginName === ".." || marketplaceName === "." || marketplaceName === "..") {
    return null;
  }
  return { pluginName, marketplaceName };
}

/**
 * Resolve `relativePath` strictly inside `rootDir` (POSIX). Refuses absolute paths,
 * NUL bytes, and any path escaping `rootDir`.
 */
export function resolveSafeChildPath(rootDir: string, relativePath: string): string | null {
  if (!rootDir || !relativePath || relativePath.includes("\0")) return null;
  if (nodePath.posix.isAbsolute(relativePath)) return null;
  const normalizedRoot = nodePath.posix.resolve(rootDir);
  const resolved = nodePath.posix.resolve(normalizedRoot, relativePath);
  if (resolved !== normalizedRoot && !resolved.startsWith(`${normalizedRoot}/`)) return null;
  return resolved;
}

/**
 * Compute the effective set of enabled plugin IDs across Claude settings layers ordered
 * from lowest precedence (user settings.json) to highest precedence (seat settings.local.json).
 * Malformed JSON in any existing layer fails closed on this parser so the caller can fail open
 * with a warning rather than silently misclassifying enabled plugins.
 */
export function collectEnabledClaudePlugins(
  settingsLayers: readonly (string | null)[],
): EnabledPluginsResult {
  const enabled: Set<string> = new Set();
  for (let i = 0; i < settingsLayers.length; i++) {
    const raw = settingsLayers[i];
    if (raw === null || raw === undefined || raw.trim() === "") continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      return {
        ok: false,
        error: `invalid JSON in Claude settings layer #${String(i + 1)}: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    if (!isPlainObject(parsed)) {
      return {
        ok: false,
        error: `Claude settings layer #${String(i + 1)} must be a JSON object`,
      };
    }
    const enabledPlugins = parsed["enabledPlugins"];
    if (!isPlainObject(enabledPlugins)) continue;
    for (const [pluginId, state] of Object.entries(enabledPlugins)) {
      if (state === true) enabled.add(pluginId);
      else if (state === false) enabled.delete(pluginId);
    }
  }
  return { ok: true, enabled };
}

/**
 * Extract valid Claude `lspServers` entries from a parsed JSON value.
 * A valid server entry has a non-empty string `command` and a non-empty
 * `extensionToLanguage` string-to-string map. All additional server fields
 * (`args`, `startupTimeout`, `initializationOptions`, `env`, etc.) are preserved.
 */
export function extractValidLspServers(raw: unknown): Record<string, ClaudeLspServerConfig> {
  if (!isPlainObject(raw)) return {};
  const result: Record<string, ClaudeLspServerConfig> = {};
  for (const [serverName, candidate] of Object.entries(raw)) {
    if (!serverName || !isPlainObject(candidate)) continue;
    const command = candidate["command"];
    if (typeof command !== "string" || command.trim() === "") continue;
    const extMap = candidate["extensionToLanguage"];
    if (!isPlainObject(extMap)) continue;
    const cleanedExt: Record<string, string> = {};
    for (const [ext, lang] of Object.entries(extMap)) {
      if (ext.trim() !== "" && typeof lang === "string" && lang.trim() !== "") {
        cleanedExt[ext] = lang;
      }
    }
    if (Object.keys(cleanedExt).length === 0) continue;

    const cloned: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(candidate)) {
      if (k === "extensionToLanguage") {
        cloned[k] = cleanedExt;
      } else if (k === "args" && Array.isArray(v)) {
        cloned[k] = v.filter((item): item is string => typeof item === "string");
      } else {
        cloned[k] = v;
      }
    }
    result[serverName] = {
      ...cloned,
      command,
      extensionToLanguage: cleanedExt,
    };
  }
  return result;
}

/**
 * Build a deterministic per-seat LSP wrapper plugin plan for the enabled marketplace
 * plugins that declare valid `lspServers`. Returns `null` when no enabled plugin
 * contributes any LSP server.
 */
export function buildClaudeLspWrapperPlan(opts: {
  runDir: string;
  enabledPluginIds: ReadonlySet<string>;
  resolvedServersByPlugin: ReadonlyMap<string, Record<string, ClaudeLspServerConfig>>;
}): ClaudeLspWrapperPlan | null {
  const candidates: { pluginId: string; parsed: MarketplacePluginId; servers: Record<string, ClaudeLspServerConfig> }[] = [];
  for (const pluginId of [...opts.enabledPluginIds].sort()) {
    const parsed = parseMarketplacePluginId(pluginId);
    if (!parsed) continue;
    const servers = opts.resolvedServersByPlugin.get(pluginId);
    if (!servers || Object.keys(servers).length === 0) continue;
    candidates.push({ pluginId, parsed, servers });
  }
  if (candidates.length === 0) return null;

  // Detect collisions across plugins up front so colliding server names are
  // disambiguated symmetrically and deterministically.
  const serverNameCount: Map<string, number> = new Map();
  const pluginNameServerCount: Map<string, number> = new Map();
  for (const { parsed, servers } of candidates) {
    for (const serverName of Object.keys(servers)) {
      serverNameCount.set(serverName, (serverNameCount.get(serverName) ?? 0) + 1);
      const scoped = `${parsed.pluginName}:${serverName}`;
      pluginNameServerCount.set(scoped, (pluginNameServerCount.get(scoped) ?? 0) + 1);
    }
  }

  const wrappedPluginIds: string[] = [];
  const entries: [string, ClaudeLspServerConfig][] = [];

  for (const { pluginId, parsed, servers } of candidates) {
    wrappedPluginIds.push(pluginId);
    for (const serverName of Object.keys(servers).sort()) {
      const cfg = servers[serverName];
      if (!cfg) {
        throw new Error(`buildClaudeLspWrapperPlan: missing server config for ${pluginId}:${serverName}`);
      }
      let key = serverName;
      if ((serverNameCount.get(serverName) ?? 0) > 1) {
        const pluginScoped = `${parsed.pluginName}:${serverName}`;
        key = (pluginNameServerCount.get(pluginScoped) ?? 0) > 1
          ? `${pluginId}:${serverName}`
          : pluginScoped;
      }
      entries.push([key, { ...cfg, workspaceFolder: opts.runDir }]);
    }
  }

  entries.sort(([a], [b]) => a.localeCompare(b));
  const lspServers: Record<string, ClaudeLspServerConfig> = {};
  for (const [key, cfg] of entries) {
    lspServers[key] = cfg;
  }

  const pluginManifest = {
    name: OPENRIG_SEAT_LSP_PLUGIN_NAME,
    version: "1.0.0",
    description: "OpenRig per-seat LSP wrapper rooting enabled marketplace LSP servers at the repository run directory",
  };

  return {
    runDir: opts.runDir,
    wrappedPluginIds,
    lspServers,
    pluginManifestJson: `${JSON.stringify(pluginManifest, null, 2)}\n`,
    lspConfigJson: `${JSON.stringify(lspServers, null, 2)}\n`,
  };
}

export type ResolvedClaudeLspWrapperDir =
  | { readonly ok: true; readonly wrapperDir: string }
  | { readonly ok: false; readonly warning: string };

/**
 * Resolve `<lspWrapperRoot>/<safeName>` for Claude's `--plugin-dir` flag and enforce the
 * ps-argv single-token invariant (workspaces-t2u2). Because LSP wrapping is optional and fails
 * open with a warning, a wrapper path containing whitespace is skipped rather than emitted into
 * a flattened `ps` line where strict Claude identity verification would fail closed.
 */
export function resolveClaudeLspWrapperDir(
  lspWrapperRoot: string,
  sessionName: string,
): ResolvedClaudeLspWrapperDir {
  const safeName = sessionName.replace(/[^A-Za-z0-9._@-]/g, "_") || "seat";
  const wrapperDir = nodePath.join(lspWrapperRoot, safeName);
  if (psArgvTokenHasWhitespace(wrapperDir)) {
    return {
      ok: false,
      warning: `claude LSP wrapper skipped: --plugin-dir path ${JSON.stringify(wrapperDir)} contains whitespace (ps flattens argv on whitespace and strict Claude identity verification would fail closed; set OPENRIG_HOME to a path without whitespace)`,
    };
  }
  return { ok: true, wrapperDir };
}
