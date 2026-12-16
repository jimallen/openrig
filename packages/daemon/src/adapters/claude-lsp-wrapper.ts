import fs from "node:fs";
import os from "node:os";
import nodePath from "node:path";
import {
  NON_LSP_PLUGIN_DIR_ENTRIES,
  buildClaudeLspWrapperPlan,
  collectEnabledClaudePlugins,
  extractValidLspServers,
  findNonLspPluginManifestComponents,
  parseMarketplacePluginId,
  resolveClaudeLspWrapperDir,
  resolveSafeChildPath,
  resolveSeatWorkspaceRunDir,
  rewriteClaudePluginRoot,
  serverUsesClaudePluginRoot,
  type ClaudeLspServerConfig,
} from "../domain/provider/claude/claude-lsp-wrapper.js";

/**
 * Adapter edge for OpenRig's per-seat Claude LSP wrapper (workspaces-pszz).
 *
 * Reads the seat's effective Claude settings and marketplace catalogs READ-ONLY
 * (never writes ~/.claude or marketplace directories), materializes the per-seat
 * wrapper plugin strictly under `<lspWrapperRoot>/<safeSessionName>/`, and fails
 * open with a warning on any read/parse/symlink/write error so LSP wrapper issues
 * never block a seat launch or resume.
 */

export type ClaudeLspLstatKind = "file" | "directory" | "symlink" | "other" | null;

export interface ClaudeLspWrapperFsOps {
  exists: (p: string) => boolean;
  readFile: (p: string) => string;
  writeFile: (p: string, content: string) => void;
  mkdirp: (p: string) => void;
  chmod?: (p: string, mode: number) => void;
  lstat?: (p: string) => ClaudeLspLstatKind;
  homedir?: string;
}

export type ClaudeLspWrapperResult =
  | { readonly active: false; readonly warning?: string; readonly warnings?: string[] }
  | {
      readonly active: true;
      readonly pluginDir: string;
      readonly disabledPluginIds: string[];
      readonly runDir: string;
      readonly warnings?: string[];
    };

export interface PrepareClaudeSeatLspWrapperOptions {
  readonly cwd: string;
  readonly sessionName: string;
  readonly lspWrapperRoot: string | null;
  readonly claudeConfigDir: string | null;
  readonly fsOps: ClaudeLspWrapperFsOps;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Default Node.js filesystem operations for adapter callers without an injected fsOps. */
export function nodeClaudeLspWrapperFsOps(): ClaudeLspWrapperFsOps {
  return {
    exists: (p: string) => fs.existsSync(p),
    readFile: (p: string) => fs.readFileSync(p, "utf-8"),
    writeFile: (p: string, content: string) => { fs.writeFileSync(p, content, "utf-8"); },
    mkdirp: (p: string) => fs.mkdirSync(p, { recursive: true }),
    chmod: (p: string, mode: number) => { fs.chmodSync(p, mode); },
    lstat: (p: string): ClaudeLspLstatKind => {
      try {
        const st = fs.lstatSync(p);
        if (st.isSymbolicLink()) return "symlink";
        if (st.isFile()) return "file";
        if (st.isDirectory()) return "directory";
        return "other";
      } catch {
        return null;
      }
    },
    homedir: os.homedir(),
  };
}

/**
 * Resolve the effective Claude config directory for a seat (read-only).
 * Matches Claude Code and `ClaudeCodeAdapter`: seat-specific `claudeConfigDir` first,
 * then explicit override, then `CLAUDE_CONFIG_DIR`, then `<homedir>/.claude`.
 */
export function resolveClaudeSeatConfigDir(opts: {
  seatConfigDir?: string | null;
  explicitConfigDir?: string | null | undefined;
  env?: NodeJS.ProcessEnv;
  homedir?: string | undefined;
}): string | null {
  if (opts.seatConfigDir) return opts.seatConfigDir;
  if (opts.explicitConfigDir) return opts.explicitConfigDir;
  const envDir = (opts.env ?? process.env)["CLAUDE_CONFIG_DIR"];
  if (envDir && envDir.trim() !== "") return envDir;
  const home = opts.homedir ?? (opts.env ?? process.env)["HOME"];
  return home ? nodePath.join(home, ".claude") : null;
}

function readOptionalFile(fsOps: ClaudeLspWrapperFsOps, filePath: string): string | null {
  if (!fsOps.exists(filePath)) return null;
  return fsOps.readFile(filePath);
}

function parseJsonObjectFile(fsOps: ClaudeLspWrapperFsOps, filePath: string): Record<string, unknown> | null {
  const raw = readOptionalFile(fsOps, filePath);
  if (raw === null || raw.trim() === "") return null;
  const parsed: unknown = JSON.parse(raw);
  if (!isPlainObject(parsed)) {
    throw new Error(`${filePath} must be a JSON object`);
  }
  return parsed;
}

function readLspServersFromPathRef(
  fsOps: ClaudeLspWrapperFsOps,
  rootDir: string,
  relRef: string,
): Record<string, ClaudeLspServerConfig> {
  const target = resolveSafeChildPath(rootDir, relRef);
  if (!target) {
    throw new Error(`LSP config path '${relRef}' escapes plugin root '${rootDir}'`);
  }
  const parsed = parseJsonObjectFile(fsOps, target);
  if (!parsed) return {};
  return extractValidLspServers(parsed);
}

function findNonLspPluginDirComponents(
  fsOps: ClaudeLspWrapperFsOps,
  pluginDir: string,
): string[] {
  const found: string[] = [];
  for (const entry of NON_LSP_PLUGIN_DIR_ENTRIES) {
    if (fsOps.exists(nodePath.join(pluginDir, entry))) {
      found.push(entry);
    }
  }
  return found;
}

function readLspServersFromPluginDir(
  fsOps: ClaudeLspWrapperFsOps,
  pluginDir: string,
): { servers: Record<string, ClaudeLspServerConfig>; manifest: Record<string, unknown> | null } {
  const manifestPath = nodePath.join(pluginDir, ".claude-plugin", "plugin.json");
  const manifest = parseJsonObjectFile(fsOps, manifestPath);
  if (manifest && "lspServers" in manifest) {
    const declared = manifest["lspServers"];
    if (typeof declared === "string") {
      const fromRef = readLspServersFromPathRef(fsOps, pluginDir, declared);
      if (Object.keys(fromRef).length > 0) return { servers: fromRef, manifest };
    } else {
      const inline = extractValidLspServers(declared);
      if (Object.keys(inline).length > 0) return { servers: inline, manifest };
    }
  }
  const dotLspPath = nodePath.join(pluginDir, ".lsp.json");
  const dotLsp = parseJsonObjectFile(fsOps, dotLspPath);
  return { servers: dotLsp ? extractValidLspServers(dotLsp) : {}, manifest };
}

function resolveInstalledPluginPath(
  installedPlugins: Record<string, unknown> | null,
  pluginId: string,
  cwd: string,
  runDir: string,
): string | null {
  if (!installedPlugins) return null;
  const plugins = installedPlugins["plugins"];
  if (!isPlainObject(plugins)) return null;
  const records = plugins[pluginId];
  if (!Array.isArray(records)) return null;
  const valid: { installPath: string; projectPath: unknown; scope: unknown }[] = [];
  for (const r of records) {
    if (!isPlainObject(r)) continue;
    const installPath = r["installPath"];
    if (typeof installPath === "string" && installPath.trim() !== "") {
      valid.push({ installPath, projectPath: r["projectPath"], scope: r["scope"] });
    }
  }
  const first = valid[0];
  if (!first) return null;
  const exactCwd = valid.find((r) => r.projectPath === cwd);
  if (exactCwd) return exactCwd.installPath;
  const exactRunDir = valid.find((r) => r.projectPath === runDir);
  if (exactRunDir) return exactRunDir.installPath;
  const userScoped = valid.find((r) => r.scope === "user");
  if (userScoped) return userScoped.installPath;
  return first.installPath;
}

function assertSafeTargetKind(
  fsOps: ClaudeLspWrapperFsOps,
  targetPath: string,
  expected: "directory" | "file",
): string | null {
  if (!fsOps.lstat) return null;
  const kind = fsOps.lstat(targetPath);
  if (kind === null || kind === expected) return null;
  return `refused unsafe target '${targetPath}' (expected ${expected} or missing, found ${kind})`;
}

/**
 * Prepare a per-seat Claude LSP wrapper plugin under `lspWrapperRoot` when `cwd` is
 * `<runDir>/.workspaces/<seat>` and at least one enabled marketplace plugin defines
 * `lspServers`. Fails open with a warning on any error so launches are never blocked.
 */
export function prepareClaudeSeatLspWrapper(
  opts: PrepareClaudeSeatLspWrapperOptions,
): ClaudeLspWrapperResult {
  try {
    const runDir = resolveSeatWorkspaceRunDir(opts.cwd);
    if (!runDir || !opts.lspWrapperRoot || !opts.claudeConfigDir) {
      return { active: false };
    }

    // Claude settings precedence: user -> repo runDir -> seat cwd (each: settings.json -> settings.local.json).
    const settingsPaths = [
      nodePath.join(opts.claudeConfigDir, "settings.json"),
      nodePath.join(opts.claudeConfigDir, "settings.local.json"),
      nodePath.join(runDir, ".claude", "settings.json"),
      nodePath.join(runDir, ".claude", "settings.local.json"),
      nodePath.join(opts.cwd, ".claude", "settings.json"),
      nodePath.join(opts.cwd, ".claude", "settings.local.json"),
    ];
    const layers = settingsPaths.map((p) => readOptionalFile(opts.fsOps, p));
    const collected = collectEnabledClaudePlugins(layers);
    if (!collected.ok) {
      return { active: false, warning: `claude LSP wrapper skipped: ${collected.error}` };
    }

    const enabledMarketplaceIds: Set<string> = new Set();
    for (const id of collected.enabled) {
      if (parseMarketplacePluginId(id) !== null) enabledMarketplaceIds.add(id);
    }
    if (enabledMarketplaceIds.size === 0) {
      return { active: false };
    }

    const pluginsRoot = nodePath.join(opts.claudeConfigDir, "plugins");
    const knownMarketplaces = parseJsonObjectFile(
      opts.fsOps,
      nodePath.join(pluginsRoot, "known_marketplaces.json"),
    );
    const installedPlugins = parseJsonObjectFile(
      opts.fsOps,
      nodePath.join(pluginsRoot, "installed_plugins.json"),
    );

    const marketplaceCatalogCache: Map<string, Record<string, unknown> | null> = new Map();
    const loadMarketplaceCatalog = (installLocation: string): Record<string, unknown> | null => {
      if (marketplaceCatalogCache.has(installLocation)) {
        return marketplaceCatalogCache.get(installLocation) ?? null;
      }
      const catalog = parseJsonObjectFile(
        opts.fsOps,
        nodePath.join(installLocation, ".claude-plugin", "marketplace.json"),
      );
      marketplaceCatalogCache.set(installLocation, catalog);
      return catalog;
    };

    const warnings: string[] = [];
    const resolvedServersByPlugin: Map<string, Record<string, ClaudeLspServerConfig>> = new Map();
    for (const pluginId of [...enabledMarketplaceIds].sort()) {
      const parsedId = parseMarketplacePluginId(pluginId);
      if (!parsedId) continue;

      let servers: Record<string, ClaudeLspServerConfig> = {};
      let marketplaceEntry: Record<string, unknown> | null = null;
      let pluginManifest: Record<string, unknown> | null = null;
      let pluginRoot: string | null = null;

      const mktRecord = knownMarketplaces?.[parsedId.marketplaceName];
      const installLocation =
        isPlainObject(mktRecord) && typeof mktRecord["installLocation"] === "string"
          ? mktRecord["installLocation"]
          : null;

      if (installLocation) {
        const catalog = loadMarketplaceCatalog(installLocation);
        const pluginsList = catalog?.["plugins"];
        if (Array.isArray(pluginsList)) {
          const entry = pluginsList.find(
            (item): item is Record<string, unknown> =>
              isPlainObject(item) && item["name"] === parsedId.pluginName,
          );
          if (entry) {
            marketplaceEntry = entry;
            const sourceRel = typeof entry["source"] === "string" ? entry["source"] : null;
            const pluginDir = sourceRel ? resolveSafeChildPath(installLocation, sourceRel) : null;
            if (sourceRel && !pluginDir) {
              throw new Error(`plugin '${pluginId}' source '${sourceRel}' escapes marketplace '${installLocation}'`);
            }
            pluginRoot = pluginDir;
            const declared = entry["lspServers"];
            if (typeof declared === "string") {
              servers = readLspServersFromPathRef(opts.fsOps, pluginDir ?? installLocation, declared);
            } else {
              servers = extractValidLspServers(declared);
            }
            if (pluginDir) {
              const fromDir = readLspServersFromPluginDir(opts.fsOps, pluginDir);
              pluginManifest = fromDir.manifest;
              if (Object.keys(servers).length === 0) {
                servers = fromDir.servers;
              }
            }
          }
        }
      }

      if (Object.keys(servers).length === 0) {
        const installPath = resolveInstalledPluginPath(installedPlugins, pluginId, opts.cwd, runDir);
        if (installPath) {
          pluginRoot = installPath;
          const fromInstalled = readLspServersFromPluginDir(opts.fsOps, installPath);
          pluginManifest = fromInstalled.manifest;
          servers = fromInstalled.servers;
        }
      }

      if (Object.keys(servers).length === 0) continue;

      // N2a: wrap ONLY plugins whose sole component is lspServers; disabling a multi-component
      // plugin would drop its hooks/skills/commands/agents/MCP servers in the seat.
      const nonLspComponents: Set<string> = new Set([
        ...findNonLspPluginManifestComponents(marketplaceEntry),
        ...findNonLspPluginManifestComponents(pluginManifest),
        ...(pluginRoot ? findNonLspPluginDirComponents(opts.fsOps, pluginRoot) : []),
      ]);
      if (nonLspComponents.size > 0) {
        const list = [...nonLspComponents].sort().join(", ");
        warnings.push(
          `claude LSP wrapper skipped plugin '${pluginId}': plugin also ships non-LSP components (${list}); left enabled and unwrapped`,
        );
        continue;
      }

      // N2b: rewrite ${CLAUDE_PLUGIN_ROOT} in copied command/args/env to the original plugin root.
      let unresolvableRoot = false;
      const rewritten: Record<string, ClaudeLspServerConfig> = {};
      for (const [serverName, cfg] of Object.entries(servers)) {
        if (serverUsesClaudePluginRoot(cfg)) {
          if (!pluginRoot) {
            warnings.push(
              `claude LSP wrapper skipped plugin '${pluginId}': server '${serverName}' uses \${CLAUDE_PLUGIN_ROOT} without a resolvable plugin root; left enabled and unwrapped`,
            );
            unresolvableRoot = true;
            break;
          }
          rewritten[serverName] = rewriteClaudePluginRoot(cfg, pluginRoot);
        } else {
          rewritten[serverName] = cfg;
        }
      }
      if (unresolvableRoot) continue;

      resolvedServersByPlugin.set(pluginId, rewritten);
    }

    const plan = buildClaudeLspWrapperPlan({
      runDir,
      enabledPluginIds: enabledMarketplaceIds,
      resolvedServersByPlugin,
    });
    if (!plan) {
      return {
        active: false,
        ...(warnings.length === 1 ? { warning: warnings[0] } : {}),
        ...(warnings.length > 0 ? { warnings } : {}),
      };
    }

    const resolvedDir = resolveClaudeLspWrapperDir(opts.lspWrapperRoot, opts.sessionName);
    if (!resolvedDir.ok) {
      warnings.push(resolvedDir.warning);
      return {
        active: false,
        ...(warnings.length === 1 ? { warning: warnings[0] } : {}),
        warnings,
      };
    }
    const wrapperDir = resolvedDir.wrapperDir;
    const manifestDir = nodePath.join(wrapperDir, ".claude-plugin");
    const manifestPath = nodePath.join(manifestDir, "plugin.json");
    const lspConfigPath = nodePath.join(wrapperDir, ".lsp.json");

    const safetyChecks: [string, "directory" | "file"][] = [
      [opts.lspWrapperRoot, "directory"],
      [wrapperDir, "directory"],
      [manifestDir, "directory"],
      [manifestPath, "file"],
      [lspConfigPath, "file"],
    ];
    for (const [targetPath, expected] of safetyChecks) {
      const problem = assertSafeTargetKind(opts.fsOps, targetPath, expected);
      if (problem) {
        return { active: false, warning: `claude LSP wrapper skipped: ${problem}` };
      }
    }

    opts.fsOps.mkdirp(manifestDir);
    if (opts.fsOps.chmod) {
      try {
        opts.fsOps.chmod(wrapperDir, 0o700);
        opts.fsOps.chmod(manifestDir, 0o700);
      } catch {
        /* best-effort directory permissions */
      }
    }
    opts.fsOps.writeFile(manifestPath, plan.pluginManifestJson);
    opts.fsOps.writeFile(lspConfigPath, plan.lspConfigJson);
    if (opts.fsOps.chmod) {
      try {
        opts.fsOps.chmod(manifestPath, 0o600);
        opts.fsOps.chmod(lspConfigPath, 0o600);
      } catch {
        /* best-effort file permissions */
      }
    }

    return {
      active: true,
      pluginDir: wrapperDir,
      disabledPluginIds: [...plan.wrappedPluginIds],
      runDir: plan.runDir,
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  } catch (err) {
    return {
      active: false,
      warning: `claude LSP wrapper skipped: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
