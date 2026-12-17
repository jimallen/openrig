import { nodePluginDiscoveryFiles } from "../src/adapters/node-plugin-discovery-files.js";
// Phase 3a slice 3.3 — plugin-discovery-service tests (TDD red→green).
//
// SC-29 EXCEPTION #8 declared verbatim:
// "Slice 3.3 (UI plugin surface) requires daemon-side plugin-discovery-service
// + 3 HTTP routes (GET /api/plugins, GET /api/plugins/:id, GET /api/plugins/:id/used-by)
// as backing API. No additional state, no SQL migration, no mutation routes.
// Read-only discovery surface aggregating filesystem-scan unions per
// DESIGN.md §5.4. Per IMPL-PRD §3.3 'Code touches' this allocation is explicit;
// documenting in compliance with banked SC-29 verbatim-declaration rule."
//
// Discovery service contract:
//   - listPlugins({ runtimeFilter?, sourceFilter?, agentRefFilter? })
//     → PluginEntry[] union of:
//       * ~/.openrig/plugins/* (vendored)
//       * ~/.claude/plugins/cache/<marketplace>/<plugin>/<version>/ (claude-cache)
//       * ~/.codex/plugins/cache/<marketplace>/<plugin>/<version>/ (codex-cache)
//       * agent-ref discoveries (plugins referenced inline in agent.yaml resources.plugins[])
//   - getPlugin(id) → PluginManifest with full manifest content + tree summary
//   - findUsedBy(id) → AgentReference[] (which agent.yamls reference this plugin id)
//
// Branch-merge-friendly: this service operates on filesystem reads + raw YAML
// string matching for used-by; doesn't depend on batch 1's PluginResource type
// from plugin-primitive-v0 branch. After convergence into plugin-primitive-v0,
// the service continues to work with the shipped PluginResource types.

import { nodeGuardedReadOps } from "../src/adapters/node-guarded-file-reader.js";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync, rmSync, linkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { PluginDiscoveryService } from "../src/domain/plugin-discovery-service.js";
import { scanVendoredPluginFolders } from "../src/adapters/vendored-plugin-folders.js";
import { must } from "./helpers/must.js";

interface TempDirs {
  root: string;
  openrigPluginsDir: string;
  claudeCacheDir: string;
  codexCacheDir: string;
  specLibraryDir: string;
}

function setupTempDirs(): TempDirs {
  const root = mkdtempSync(join(tmpdir(), "plugin-discovery-test-"));
  const openrigPluginsDir = join(root, "openrig-plugins");
  const claudeCacheDir = join(root, "claude-cache");
  const codexCacheDir = join(root, "codex-cache");
  const specLibraryDir = join(root, "specs", "agents");
  mkdirSync(openrigPluginsDir, { recursive: true });
  mkdirSync(claudeCacheDir, { recursive: true });
  mkdirSync(codexCacheDir, { recursive: true });
  mkdirSync(specLibraryDir, { recursive: true });
  return { root, openrigPluginsDir, claudeCacheDir, codexCacheDir, specLibraryDir };
}

function writeClaudePluginManifest(pluginDir: string, manifest: Record<string, unknown>): void {
  const manifestDir = join(pluginDir, ".claude-plugin");
  mkdirSync(manifestDir, { recursive: true });
  writeFileSync(join(manifestDir, "plugin.json"), JSON.stringify(manifest, null, 2));
}

function writeCodexPluginManifest(pluginDir: string, manifest: Record<string, unknown>): void {
  const manifestDir = join(pluginDir, ".codex-plugin");
  mkdirSync(manifestDir, { recursive: true });
  writeFileSync(join(manifestDir, "plugin.json"), JSON.stringify(manifest, null, 2));
}

function writeHookManifest(pluginDir: string, runtime: "claude" | "codex", event: string, command: string): void {
  writeHookRegistry(pluginDir, runtime, {
    [event]: [{ hooks: [{ type: "command", command }] }],
  });
}

function writeHookRegistry(
  pluginDir: string,
  runtime: "claude" | "codex",
  hooks: Record<string, unknown>,
): void {
  const hooksDir = join(pluginDir, "hooks");
  mkdirSync(hooksDir, { recursive: true });
  writeFileSync(join(hooksDir, `${runtime}.json`), JSON.stringify({
    hooks,
  }));
}

function readJson(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
}

describe("PluginDiscoveryService", () => {
  let dirs: TempDirs;

  beforeEach(() => {
    dirs = setupTempDirs();
  });

  afterEach(() => {
    rmSync(dirs.root, { recursive: true, force: true });
  });

  describe("listPlugins", () => {
    it("uses the supplied process identity when staging migrated hooks", () => {
      const core = join(dirs.openrigPluginsDir, "openrig-core");
      const lab = join(dirs.openrigPluginsDir, "openrig-lab");
      writeClaudePluginManifest(core, { name: "openrig-core", version: "0.1.0", hooks: "./hooks/claude.json" });
      writeClaudePluginManifest(lab, { name: "openrig-lab", version: "0.1.0", hooks: "./hooks/claude.json" });
      writeHookManifest(core, "claude", "Stop", 'node "${CLAUDE_PLUGIN_ROOT}/hooks/scripts/refocus.cjs"');
      writeHookManifest(lab, "claude", "Stop", 'node "${CLAUDE_PLUGIN_ROOT}/hooks/scripts/refocus.cjs"');
      const writeExclusive = vi.fn((path: string, content: string, mode: number) => { nodePluginDiscoveryFiles.writeExclusive(path, content, mode); });
      new PluginDiscoveryService({ openrigPluginsDir: dirs.openrigPluginsDir, claudeCacheDir: dirs.claudeCacheDir,
        codexCacheDir: dirs.codexCacheDir, specLibraryDir: dirs.specLibraryDir,
        files: { ...nodePluginDiscoveryFiles, writeExclusive }, guardedRead: nodeGuardedReadOps, processIdentity: { pid: 4321, now: () => 1000 } });
      expect(writeExclusive).toHaveBeenCalledTimes(2);
      for (const [path] of writeExclusive.mock.calls) expect(path).toContain(".openrig-migration-4321-1000.tmp");
    });

    it("returns empty list when no plugin sources contain plugins", () => {
      const service = new PluginDiscoveryService({ processIdentity: { pid: process.pid, now: () => Date.now() }, files: nodePluginDiscoveryFiles, guardedRead: nodeGuardedReadOps,
        openrigPluginsDir: dirs.openrigPluginsDir,
        claudeCacheDir: dirs.claudeCacheDir,
        codexCacheDir: dirs.codexCacheDir,
        specLibraryDir: dirs.specLibraryDir,
      });
      expect(service.listPlugins()).toEqual([]);
    });

    it("retires historical openrig-lab refocus registrations before duplicate validation", () => {
      const core = join(dirs.openrigPluginsDir, "openrig-core");
      const lab = join(dirs.openrigPluginsDir, "openrig-lab");
      writeClaudePluginManifest(core, { name: "openrig-core", version: "0.1.0", hooks: "./hooks/claude.json" });
      writeCodexPluginManifest(core, { name: "openrig-core", version: "0.1.0", hooks: "./hooks/codex.json" });
      writeClaudePluginManifest(lab, { name: "openrig-lab", version: "0.1.0", hooks: "./hooks/claude.json" });
      writeCodexPluginManifest(lab, { name: "openrig-lab", version: "0.1.0", hooks: "./hooks/codex.json" });
      writeHookRegistry(core, "claude", Object.fromEntries(
        ["SessionStart", "UserPromptSubmit", "PostCompact", "Stop"].map((event) => [
          event,
          [{ hooks: [{ type: "command", command: 'node "${CLAUDE_PLUGIN_ROOT}/hooks/scripts/refocus.cjs"' }] }],
        ]),
      ));
      writeHookRegistry(core, "codex", Object.fromEntries(
        ["SessionStart", "UserPromptSubmit", "Stop"].map((event) => [
          event,
          [{ hooks: [{ type: "command", command: 'node "${PLUGIN_ROOT}/hooks/scripts/refocus.cjs"' }] }],
        ]),
      ));
      // Exact obsolete event sets preserved in the release-boundary ops archive.
      writeHookRegistry(lab, "claude", Object.fromEntries(
        ["SessionStart", "UserPromptSubmit", "Stop", "PostCompact"].map((event) => [
          event,
          [{ hooks: [{ type: "command", command: 'node "${CLAUDE_PLUGIN_ROOT}/hooks/scripts/refocus.cjs"', timeout: 5 }] }],
        ]),
      ));
      writeHookRegistry(lab, "codex", Object.fromEntries(
        ["SessionStart", "UserPromptSubmit", "Stop"].map((event) => [
          event,
          [{ hooks: [{ type: "command", command: 'node "${PLUGIN_ROOT}/hooks/scripts/refocus.cjs"', timeout: 5 }] }],
        ]),
      ));

      const service = new PluginDiscoveryService({ processIdentity: { pid: process.pid, now: () => Date.now() }, files: nodePluginDiscoveryFiles, guardedRead: nodeGuardedReadOps,
        openrigPluginsDir: dirs.openrigPluginsDir,
        claudeCacheDir: dirs.claudeCacheDir,
        codexCacheDir: dirs.codexCacheDir,
        specLibraryDir: dirs.specLibraryDir,
      });

      expect(service.listPlugins().map((plugin) => plugin.id).sort()).toEqual(["openrig-core", "openrig-lab"]);
      expect(readJson(join(lab, ".claude-plugin", "plugin.json"))).not.toHaveProperty("hooks");
      expect(readJson(join(lab, ".codex-plugin", "plugin.json"))).not.toHaveProperty("hooks");
      expect(readJson(join(lab, "hooks", "claude.json"))).toEqual({ hooks: {} });
      expect(readJson(join(lab, "hooks", "codex.json"))).toEqual({ hooks: {} });
      expect(readJson(join(core, ".claude-plugin", "plugin.json"))).toHaveProperty("hooks", "./hooks/claude.json");
      expect(readJson(join(core, ".codex-plugin", "plugin.json"))).toHaveProperty("hooks", "./hooks/codex.json");
    });

    it("removes only obsolete refocus commands from openrig-lab", () => {
      const core = join(dirs.openrigPluginsDir, "openrig-core");
      const lab = join(dirs.openrigPluginsDir, "openrig-lab");
      writeClaudePluginManifest(core, { name: "openrig-core", version: "0.1.0", hooks: "./hooks/claude.json" });
      writeClaudePluginManifest(lab, { name: "openrig-lab", version: "0.1.0", hooks: "./hooks/claude.json" });
      writeHookManifest(core, "claude", "Stop", 'node "${CLAUDE_PLUGIN_ROOT}/hooks/scripts/refocus.cjs"');
      writeHookRegistry(lab, "claude", {
        Stop: [{ hooks: [
          { type: "command", command: 'node "${CLAUDE_PLUGIN_ROOT}/hooks/scripts/refocus.cjs"', timeout: 5 },
          { type: "command", command: 'node "${CLAUDE_PLUGIN_ROOT}/hooks/scripts/activity-relay.cjs"', timeout: 5 },
        ] }],
      });

      expect(() => new PluginDiscoveryService({ processIdentity: { pid: process.pid, now: () => Date.now() }, files: nodePluginDiscoveryFiles, guardedRead: nodeGuardedReadOps,
        openrigPluginsDir: dirs.openrigPluginsDir,
        claudeCacheDir: dirs.claudeCacheDir,
        codexCacheDir: dirs.codexCacheDir,
        specLibraryDir: dirs.specLibraryDir,
      })).not.toThrow();

      expect(readJson(join(lab, ".claude-plugin", "plugin.json"))).toHaveProperty("hooks", "./hooks/claude.json");
      expect(readJson(join(lab, "hooks", "claude.json"))).toEqual({
        hooks: {
          Stop: [{ hooks: [
            { type: "command", command: 'node "${CLAUDE_PLUGIN_ROOT}/hooks/scripts/activity-relay.cjs"', timeout: 5 },
          ] }],
        },
      });
    });

    it("o9o.44: ignores the later of two vendored plugins that duplicate a Claude hook, naming both hook files, instead of throwing", () => {
      const core = join(dirs.openrigPluginsDir, "openrig-core");
      const rogue = join(dirs.openrigPluginsDir, "openrig-rogue");
      writeClaudePluginManifest(core, { name: "openrig-core", version: "0.1.0", hooks: "./hooks/claude.json" });
      writeClaudePluginManifest(rogue, { name: "openrig-rogue", version: "0.1.0", hooks: "./hooks/claude.json" });
      writeHookManifest(core, "claude", "Stop", 'node "${CLAUDE_PLUGIN_ROOT}/hooks/scripts/refocus.cjs"');
      writeHookManifest(rogue, "claude", "Stop", 'node "${CLAUDE_PLUGIN_ROOT}/hooks/scripts/refocus.cjs"');

      const warnings: string[] = [];
      const service = new PluginDiscoveryService({ processIdentity: { pid: process.pid, now: () => Date.now() }, files: nodePluginDiscoveryFiles, guardedRead: nodeGuardedReadOps,
        openrigPluginsDir: dirs.openrigPluginsDir,
        claudeCacheDir: dirs.claudeCacheDir,
        codexCacheDir: dirs.codexCacheDir,
        specLibraryDir: dirs.specLibraryDir,
        warn: (message) => warnings.push(message),
        scanVendoredPluginFolders,
      });
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toMatch(new RegExp(`${rogue} ignored: .*${rogue}/hooks/claude\\.json.*${core}/hooks/claude\\.json`));
      expect(service.listPlugins({ sourceFilter: "vendored" }).map((p) => p.id)).toEqual(["openrig-core"]);
    });

    it("o9o.44: ignores the later of two vendored plugins that duplicate a Codex hook, naming both hook files, instead of throwing", () => {
      const core = join(dirs.openrigPluginsDir, "openrig-core");
      const rogue = join(dirs.openrigPluginsDir, "openrig-rogue");
      writeCodexPluginManifest(core, { name: "openrig-core", version: "0.1.0", hooks: "./hooks/codex.json" });
      writeCodexPluginManifest(rogue, { name: "openrig-rogue", version: "0.1.0", hooks: "./hooks/codex.json" });
      writeHookManifest(core, "codex", "Stop", 'node "${PLUGIN_ROOT}/hooks/scripts/refocus.cjs"');
      writeHookManifest(rogue, "codex", "Stop", 'node "${PLUGIN_ROOT}/hooks/scripts/refocus.cjs"');

      const warnings: string[] = [];
      const service = new PluginDiscoveryService({ processIdentity: { pid: process.pid, now: () => Date.now() }, files: nodePluginDiscoveryFiles, guardedRead: nodeGuardedReadOps,
        openrigPluginsDir: dirs.openrigPluginsDir,
        claudeCacheDir: dirs.claudeCacheDir,
        codexCacheDir: dirs.codexCacheDir,
        specLibraryDir: dirs.specLibraryDir,
        warn: (message) => warnings.push(message),
        scanVendoredPluginFolders,
      });
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toMatch(new RegExp(`${rogue} ignored: .*${rogue}/hooks/codex\\.json.*${core}/hooks/codex\\.json`));
      expect(service.listPlugins({ sourceFilter: "vendored" }).map((p) => p.id)).toEqual(["openrig-core"]);
    });

    it("discovers a vendored OpenRig plugin (dual-manifest)", () => {
      const corePluginDir = join(dirs.openrigPluginsDir, "openrig-core");
      writeClaudePluginManifest(corePluginDir, {
        name: "openrig-core",
        version: "0.1.0",
        description: "OpenRig canonical skills and hooks",
      });
      writeCodexPluginManifest(corePluginDir, {
        name: "openrig-core",
        version: "0.1.0",
        description: "OpenRig canonical skills and hooks",
      });

      const service = new PluginDiscoveryService({ processIdentity: { pid: process.pid, now: () => Date.now() }, files: nodePluginDiscoveryFiles, guardedRead: nodeGuardedReadOps,
        openrigPluginsDir: dirs.openrigPluginsDir,
        claudeCacheDir: dirs.claudeCacheDir,
        codexCacheDir: dirs.codexCacheDir,
        specLibraryDir: dirs.specLibraryDir,
      });
      const plugins = service.listPlugins();
      expect(plugins).toHaveLength(1);
      expect(plugins[0]).toMatchObject({
        id: "openrig-core",
        name: "openrig-core",
        version: "0.1.0",
        source: "vendored",
        sourceLabel: "vendored:openrig-core",
        runtimes: ["claude", "codex"],
      });
    });

    it("discovers a Claude cache plugin (claude-only manifest)", () => {
      const claudePluginPath = join(dirs.claudeCacheDir, "anthropics", "github", "1.0.0");
      writeClaudePluginManifest(claudePluginPath, {
        name: "github",
        version: "1.0.0",
        description: "GitHub integration",
      });

      const service = new PluginDiscoveryService({ processIdentity: { pid: process.pid, now: () => Date.now() }, files: nodePluginDiscoveryFiles, guardedRead: nodeGuardedReadOps,
        openrigPluginsDir: dirs.openrigPluginsDir,
        claudeCacheDir: dirs.claudeCacheDir,
        codexCacheDir: dirs.codexCacheDir,
        specLibraryDir: dirs.specLibraryDir,
      });
      const plugins = service.listPlugins();
      expect(plugins).toHaveLength(1);
      expect(plugins[0]).toMatchObject({
        name: "github",
        version: "1.0.0",
        source: "claude-cache",
        sourceLabel: "claude-cache:anthropics/github/1.0.0",
        runtimes: ["claude"],
      });
    });

    it("discovers a Codex cache plugin (codex-only manifest)", () => {
      const codexPluginPath = join(dirs.codexCacheDir, "openai", "tools", "0.5.0");
      writeCodexPluginManifest(codexPluginPath, {
        name: "tools",
        version: "0.5.0",
        description: "Codex tools",
      });

      const service = new PluginDiscoveryService({ processIdentity: { pid: process.pid, now: () => Date.now() }, files: nodePluginDiscoveryFiles, guardedRead: nodeGuardedReadOps,
        openrigPluginsDir: dirs.openrigPluginsDir,
        claudeCacheDir: dirs.claudeCacheDir,
        codexCacheDir: dirs.codexCacheDir,
        specLibraryDir: dirs.specLibraryDir,
      });
      const plugins = service.listPlugins();
      expect(plugins).toHaveLength(1);
      expect(plugins[0]).toMatchObject({
        name: "tools",
        version: "0.5.0",
        source: "codex-cache",
        sourceLabel: "codex-cache:openai/tools/0.5.0",
        runtimes: ["codex"],
      });
    });

    it("aggregates discoveries across all 3 source roots with distinct source labels", () => {
      // Drift-discriminator regression check per banked feedback_poc_regression_must_discriminate.
      // Three sources × distinct values per source so layer discrimination is
      // observable.
      writeClaudePluginManifest(join(dirs.openrigPluginsDir, "openrig-core"), {
        name: "openrig-core",
        version: "0.1.0",
        description: "vendored",
      });
      writeClaudePluginManifest(join(dirs.claudeCacheDir, "anthropics", "github", "1.0.0"), {
        name: "github",
        version: "1.0.0",
        description: "claude-cache",
      });
      writeCodexPluginManifest(join(dirs.codexCacheDir, "openai", "tools", "0.5.0"), {
        name: "tools",
        version: "0.5.0",
        description: "codex-cache",
      });

      const service = new PluginDiscoveryService({ processIdentity: { pid: process.pid, now: () => Date.now() }, files: nodePluginDiscoveryFiles, guardedRead: nodeGuardedReadOps,
        openrigPluginsDir: dirs.openrigPluginsDir,
        claudeCacheDir: dirs.claudeCacheDir,
        codexCacheDir: dirs.codexCacheDir,
        specLibraryDir: dirs.specLibraryDir,
      });
      const plugins = service.listPlugins();
      expect(plugins).toHaveLength(3);
      // Distinct source labels per layer.
      const sources = plugins.map((p) => p.source).sort();
      expect(sources).toEqual(["claude-cache", "codex-cache", "vendored"]);
    });

    it("ignores directories without plugin manifests", () => {
      mkdirSync(join(dirs.openrigPluginsDir, "not-a-plugin"), { recursive: true });
      writeFileSync(
        join(dirs.openrigPluginsDir, "not-a-plugin", "README.md"),
        "Not a plugin",
      );

      const service = new PluginDiscoveryService({ processIdentity: { pid: process.pid, now: () => Date.now() }, files: nodePluginDiscoveryFiles, guardedRead: nodeGuardedReadOps,
        openrigPluginsDir: dirs.openrigPluginsDir,
        claudeCacheDir: dirs.claudeCacheDir,
        codexCacheDir: dirs.codexCacheDir,
        specLibraryDir: dirs.specLibraryDir,
      });
      expect(service.listPlugins()).toEqual([]);
    });

    it("slice 3.3 fix-C — scans rig-bundled cwd plugin roots when cwdScanRoots provided", () => {
      // velocity-qa VM verify failure #3 — DESIGN §5.4 union-of-sources
      // must include rig-bundled <cwd>/.claude/plugins/* and
      // <cwd>/.codex/plugins/* (the projection target from IMPL-PRD §1.2).
      // Implementation: PluginDiscoveryService accepts optional
      // cwdScanRoots (constructor + per-call); each scanned cwd contributes
      // discoveries with `rig-cwd:` source label.
      const rigCwd = join(dirs.root, "rig-cwd-1");
      const claudeBundleDir = join(rigCwd, ".claude", "plugins");
      const codexBundleDir = join(rigCwd, ".codex", "plugins");
      mkdirSync(claudeBundleDir, { recursive: true });
      mkdirSync(codexBundleDir, { recursive: true });
      writeClaudePluginManifest(join(claudeBundleDir, "rig-tool"), {
        name: "rig-tool",
        version: "1.0.0",
        description: "Rig-bundled tool",
      });
      writeCodexPluginManifest(join(codexBundleDir, "rig-codex-tool"), {
        name: "rig-codex-tool",
        version: "1.0.0",
        description: "Rig-bundled codex tool",
      });

      const service = new PluginDiscoveryService({ processIdentity: { pid: process.pid, now: () => Date.now() }, files: nodePluginDiscoveryFiles, guardedRead: nodeGuardedReadOps,
        openrigPluginsDir: dirs.openrigPluginsDir,
        claudeCacheDir: dirs.claudeCacheDir,
        codexCacheDir: dirs.codexCacheDir,
        specLibraryDir: dirs.specLibraryDir,
        cwdScanRoots: [rigCwd],
      });
      const plugins = service.listPlugins();
      // Two plugins: one claude-side, one codex-side; both labeled rig-cwd.
      const cwdPlugins = plugins.filter((p) => p.source === "rig-cwd");
      expect(cwdPlugins).toHaveLength(2);
      const names = cwdPlugins.map((p) => p.name).sort();
      expect(names).toEqual(["rig-codex-tool", "rig-tool"]);
      // Source labels embed the rig cwd tail for disambiguation;
      // each plugin's label contains its name (order-independent).
      const labels = cwdPlugins.map((p) => p.sourceLabel);
      expect(labels.some((l) => /^rig-cwd:.*rig-tool$/.test(l))).toBe(true);
      expect(labels.some((l) => /^rig-cwd:.*rig-codex-tool$/.test(l))).toBe(true);
    });

    it("slice 3.3 fix-C — per-call cwdScanRoots overrides constructor option", () => {
      // Allows the API layer to pass ?cwd=<path> dynamically without
      // mutating the service singleton.
      const rigCwd = join(dirs.root, "rig-cwd-dyn");
      const claudeBundleDir = join(rigCwd, ".claude", "plugins");
      mkdirSync(claudeBundleDir, { recursive: true });
      writeClaudePluginManifest(join(claudeBundleDir, "ephemeral-tool"), {
        name: "ephemeral-tool",
        version: "0.1.0",
        description: "dynamic",
      });

      const service = new PluginDiscoveryService({ processIdentity: { pid: process.pid, now: () => Date.now() }, files: nodePluginDiscoveryFiles, guardedRead: nodeGuardedReadOps,
        openrigPluginsDir: dirs.openrigPluginsDir,
        claudeCacheDir: dirs.claudeCacheDir,
        codexCacheDir: dirs.codexCacheDir,
        specLibraryDir: dirs.specLibraryDir,
      });
      // No cwds at construction.
      expect(service.listPlugins().filter((p) => p.source === "rig-cwd")).toEqual([]);
      // Per-call cwd surfaces the bundled plugin.
      const withCwd = service.listPlugins({ cwdScanRoots: [rigCwd] });
      expect(withCwd.filter((p) => p.source === "rig-cwd")).toHaveLength(1);
      expect(withCwd.find((p) => p.name === "ephemeral-tool")).toBeDefined();
    });

    it("filters by runtime when requested", () => {
      writeClaudePluginManifest(join(dirs.openrigPluginsDir, "claude-only"), {
        name: "claude-only",
        version: "1.0.0",
        description: "x",
      });
      writeCodexPluginManifest(join(dirs.openrigPluginsDir, "codex-only"), {
        name: "codex-only",
        version: "1.0.0",
        description: "x",
      });

      const service = new PluginDiscoveryService({ processIdentity: { pid: process.pid, now: () => Date.now() }, files: nodePluginDiscoveryFiles, guardedRead: nodeGuardedReadOps,
        openrigPluginsDir: dirs.openrigPluginsDir,
        claudeCacheDir: dirs.claudeCacheDir,
        codexCacheDir: dirs.codexCacheDir,
        specLibraryDir: dirs.specLibraryDir,
      });
      const claudeOnly = service.listPlugins({ runtimeFilter: "claude" });
      expect(claudeOnly).toHaveLength(1);
      expect(claudeOnly[0]?.name).toBe("claude-only");
      const codexOnly = service.listPlugins({ runtimeFilter: "codex" });
      expect(codexOnly).toHaveLength(1);
      expect(codexOnly[0]?.name).toBe("codex-only");
    });
  });

  describe("getPlugin", () => {
    it("returns null when plugin not found", () => {
      const service = new PluginDiscoveryService({ processIdentity: { pid: process.pid, now: () => Date.now() }, files: nodePluginDiscoveryFiles, guardedRead: nodeGuardedReadOps,
        openrigPluginsDir: dirs.openrigPluginsDir,
        claudeCacheDir: dirs.claudeCacheDir,
        codexCacheDir: dirs.codexCacheDir,
        specLibraryDir: dirs.specLibraryDir,
      });
      expect(service.getPlugin("nonexistent")).toBeNull();
    });

    it("returns MCP server summaries from manifest mcpServers field (slice 3.3 fix-A)", () => {
      // velocity-qa VM verify failure #1: PluginViewer needs an MCP section
      // per DESIGN §5.7 + IMPL-PRD §3.2. Manifest's mcpServers field is
      // an object keyed by server-name → server-config. Discovery returns
      // one PluginMcpServerSummary per key (best-effort; we surface name +
      // declared command/transport metadata if present).
      const corePluginDir = join(dirs.openrigPluginsDir, "openrig-mcp");
      writeClaudePluginManifest(corePluginDir, {
        name: "openrig-mcp",
        version: "0.1.0",
        description: "MCP-bearing plugin",
        mcpServers: {
          "github-mcp": { command: "node", args: ["server.js"], transport: "stdio" },
          "linear-mcp": { command: "linear-mcp", transport: "http" },
        },
      });
      const service = new PluginDiscoveryService({ processIdentity: { pid: process.pid, now: () => Date.now() }, files: nodePluginDiscoveryFiles, guardedRead: nodeGuardedReadOps,
        openrigPluginsDir: dirs.openrigPluginsDir,
        claudeCacheDir: dirs.claudeCacheDir,
        codexCacheDir: dirs.codexCacheDir,
        specLibraryDir: dirs.specLibraryDir,
      });
      const result = service.getPlugin("openrig-mcp");
      expect(result).not.toBeNull();
      expect(result?.mcpServers).toHaveLength(2);
      const serverNames = result?.mcpServers.map((s) => s.name).sort();
      expect(serverNames).toEqual(["github-mcp", "linear-mcp"]);
      expect(result?.mcpServers.find((s) => s.name === "github-mcp")?.runtime).toBe("claude");
    });

    it("returns empty mcpServers when manifest has no mcpServers field", () => {
      const corePluginDir = join(dirs.openrigPluginsDir, "openrig-no-mcp");
      writeClaudePluginManifest(corePluginDir, {
        name: "openrig-no-mcp",
        version: "0.1.0",
        description: "no mcp",
      });
      const service = new PluginDiscoveryService({ processIdentity: { pid: process.pid, now: () => Date.now() }, files: nodePluginDiscoveryFiles, guardedRead: nodeGuardedReadOps,
        openrigPluginsDir: dirs.openrigPluginsDir,
        claudeCacheDir: dirs.claudeCacheDir,
        codexCacheDir: dirs.codexCacheDir,
        specLibraryDir: dirs.specLibraryDir,
      });
      expect(service.getPlugin("openrig-no-mcp")?.mcpServers).toEqual([]);
    });

    it("slice 3.3 fix-iteration — getPlugin self-resolves rig-cwd: IDs (claude side) without external cwd state", () => {
      // redo-guard-2 BLOCK item 1: /api/plugins?cwd=... lists rig-cwd
      // plugins but /api/plugins/:id detail call 404s because listPlugins()
      // without cwdScanRoots doesn't re-scan the cwd, so getPlugin can't
      // find the entry by id. Fix: parse the cwd out of the rig-cwd: id
      // prefix, re-scan that cwd, resolve the entry. ID format:
      //   rig-cwd:<cwd>/.claude/plugins/<plugin>
      //   rig-cwd:<cwd>/.codex/plugins/<plugin>
      const rigCwd = join(dirs.root, "rig-cwd-self-resolve");
      const claudeBundleDir = join(rigCwd, ".claude", "plugins");
      mkdirSync(claudeBundleDir, { recursive: true });
      writeClaudePluginManifest(join(claudeBundleDir, "rig-tool"), {
        name: "rig-tool",
        version: "1.0.0",
        description: "rig-bundled tool",
      });
      const service = new PluginDiscoveryService({ processIdentity: { pid: process.pid, now: () => Date.now() }, files: nodePluginDiscoveryFiles, guardedRead: nodeGuardedReadOps,
        openrigPluginsDir: dirs.openrigPluginsDir,
        claudeCacheDir: dirs.claudeCacheDir,
        codexCacheDir: dirs.codexCacheDir,
        specLibraryDir: dirs.specLibraryDir,
      });
      const listed = service.listPlugins({ cwdScanRoots: [rigCwd] });
      const rigToolEntry = listed.find((p) => p.source === "rig-cwd");
      expect(rigToolEntry).toBeDefined();
      const rigToolId = must(rigToolEntry).id;
      // Call getPlugin with that id directly (no cwd opts) — must resolve.
      const detail = service.getPlugin(rigToolId);
      expect(detail).not.toBeNull();
      expect(detail?.entry.name).toBe("rig-tool");
      expect(detail?.entry.source).toBe("rig-cwd");
    });

    it("slice 3.3 fix-iteration — getPlugin self-resolves rig-cwd: codex IDs too", () => {
      const rigCwd = join(dirs.root, "rig-cwd-self-resolve-codex");
      const codexBundleDir = join(rigCwd, ".codex", "plugins");
      mkdirSync(codexBundleDir, { recursive: true });
      writeCodexPluginManifest(join(codexBundleDir, "codex-tool"), {
        name: "codex-tool",
        version: "2.0.0",
        description: "rig-bundled codex tool",
      });
      const service = new PluginDiscoveryService({ processIdentity: { pid: process.pid, now: () => Date.now() }, files: nodePluginDiscoveryFiles, guardedRead: nodeGuardedReadOps,
        openrigPluginsDir: dirs.openrigPluginsDir,
        claudeCacheDir: dirs.claudeCacheDir,
        codexCacheDir: dirs.codexCacheDir,
        specLibraryDir: dirs.specLibraryDir,
      });
      const listed = service.listPlugins({ cwdScanRoots: [rigCwd] });
      const codexToolEntry = listed.find((p) => p.name === "codex-tool");
      expect(codexToolEntry).toBeDefined();
      const detail = service.getPlugin(must(codexToolEntry).id);
      expect(detail).not.toBeNull();
      expect(detail?.entry.name).toBe("codex-tool");
    });

    it("slice 3.3 fix-iteration — getPlugin returns null for malformed rig-cwd: ids", () => {
      // Negative: garbled prefix or unresolvable cwd → null (not throw).
      const service = new PluginDiscoveryService({ processIdentity: { pid: process.pid, now: () => Date.now() }, files: nodePluginDiscoveryFiles, guardedRead: nodeGuardedReadOps,
        openrigPluginsDir: dirs.openrigPluginsDir,
        claudeCacheDir: dirs.claudeCacheDir,
        codexCacheDir: dirs.codexCacheDir,
        specLibraryDir: dirs.specLibraryDir,
      });
      expect(service.getPlugin("rig-cwd:notapath")).toBeNull();
      expect(service.getPlugin("rig-cwd:/nonexistent/.claude/plugins/x")).toBeNull();
    });

    it("returns full manifest + tree summary for a discovered plugin", () => {
      const corePluginDir = join(dirs.openrigPluginsDir, "openrig-core");
      writeClaudePluginManifest(corePluginDir, {
        name: "openrig-core",
        version: "0.1.0",
        description: "Canonical OpenRig content",
        author: { name: "OpenRig" },
        skills: "./skills",
        hooks: "./hooks/claude.json",
      });
      // Add a skill folder + hook config so tree summary has content.
      mkdirSync(join(corePluginDir, "skills", "openrig-user"), { recursive: true });
      writeFileSync(
        join(corePluginDir, "skills", "openrig-user", "SKILL.md"),
        "---\nname: openrig-user\ndescription: User skill\n---\n",
      );
      mkdirSync(join(corePluginDir, "hooks"), { recursive: true });
      writeFileSync(join(corePluginDir, "hooks", "claude.json"), JSON.stringify({
        hooks: { SessionStart: [{ type: "command", command: "echo hi" }] },
      }));

      const service = new PluginDiscoveryService({ processIdentity: { pid: process.pid, now: () => Date.now() }, files: nodePluginDiscoveryFiles, guardedRead: nodeGuardedReadOps,
        openrigPluginsDir: dirs.openrigPluginsDir,
        claudeCacheDir: dirs.claudeCacheDir,
        codexCacheDir: dirs.codexCacheDir,
        specLibraryDir: dirs.specLibraryDir,
      });
      const result = service.getPlugin("openrig-core");
      expect(result).not.toBeNull();
      expect(result?.entry.name).toBe("openrig-core");
      expect(result?.claudeManifest).toMatchObject({
        name: "openrig-core",
        version: "0.1.0",
        description: "Canonical OpenRig content",
      });
      expect(result?.skills).toContainEqual(
        expect.objectContaining({ name: "openrig-user" }),
      );
      expect(result?.hooks).toContainEqual(
        expect.objectContaining({ runtime: "claude" }),
      );
    });
  });

  describe("findUsedBy", () => {
    it("returns empty list when no agent specs reference the plugin", () => {
      const service = new PluginDiscoveryService({ processIdentity: { pid: process.pid, now: () => Date.now() }, files: nodePluginDiscoveryFiles, guardedRead: nodeGuardedReadOps,
        openrigPluginsDir: dirs.openrigPluginsDir,
        claudeCacheDir: dirs.claudeCacheDir,
        codexCacheDir: dirs.codexCacheDir,
        specLibraryDir: dirs.specLibraryDir,
      });
      expect(service.findUsedBy("openrig-core")).toEqual([]);
    });

    it("finds agents whose resources.plugins[] references the plugin id", () => {
      const advisorDir = join(dirs.specLibraryDir, "advisor");
      mkdirSync(advisorDir, { recursive: true });
      writeFileSync(
        join(advisorDir, "agent.yaml"),
        `name: advisor-lead
version: "1.0"
defaults:
  runtime: claude-code
profiles:
  default:
    uses:
      plugins:
        - openrig-core
        - superpowers
resources:
  plugins:
    - id: openrig-core
      source:
        kind: local
        path: ~/.openrig/plugins/openrig-core
    - id: superpowers
      source:
        kind: local
        path: ~/.claude/plugins/cache/anthropics/superpowers/5.1.0
  skills: []
startup:
  files: []
  actions: []
`,
      );
      const driverDir = join(dirs.specLibraryDir, "driver");
      mkdirSync(driverDir, { recursive: true });
      writeFileSync(
        join(driverDir, "agent.yaml"),
        `name: velocity-driver
version: "1.0"
defaults:
  runtime: claude-code
profiles:
  default:
    uses:
      plugins:
        - openrig-core
resources:
  plugins:
    - id: openrig-core
      source:
        kind: local
        path: ~/.openrig/plugins/openrig-core
  skills: []
startup:
  files: []
  actions: []
`,
      );

      const service = new PluginDiscoveryService({ processIdentity: { pid: process.pid, now: () => Date.now() }, files: nodePluginDiscoveryFiles, guardedRead: nodeGuardedReadOps,
        openrigPluginsDir: dirs.openrigPluginsDir,
        claudeCacheDir: dirs.claudeCacheDir,
        codexCacheDir: dirs.codexCacheDir,
        specLibraryDir: dirs.specLibraryDir,
      });
      const usedBy = service.findUsedBy("openrig-core");
      expect(usedBy).toHaveLength(2);
      expect(usedBy.map((u) => u.agentName).sort()).toEqual(["advisor-lead", "velocity-driver"]);
      const superpowersUsedBy = service.findUsedBy("superpowers");
      expect(superpowersUsedBy).toHaveLength(1);
      expect(superpowersUsedBy[0]?.agentName).toBe("advisor-lead");
    });

    it("does NOT match plugin ids that appear only in comments or non-resource fields", () => {
      const agentDir = join(dirs.specLibraryDir, "false-positive-test");
      mkdirSync(agentDir, { recursive: true });
      writeFileSync(
        join(agentDir, "agent.yaml"),
        `name: false-positive-test
version: "1.0"
defaults:
  runtime: claude-code
# Note: this agent does NOT use openrig-core (just a comment mention).
profiles:
  default:
    uses:
      plugins: []
resources:
  plugins: []
  skills:
    - id: my-skill
      # related to openrig-core skill set but not using the plugin
      path: ./skills/my-skill.md
startup:
  files: []
  actions: []
`,
      );

      const service = new PluginDiscoveryService({ processIdentity: { pid: process.pid, now: () => Date.now() }, files: nodePluginDiscoveryFiles, guardedRead: nodeGuardedReadOps,
        openrigPluginsDir: dirs.openrigPluginsDir,
        claudeCacheDir: dirs.claudeCacheDir,
        codexCacheDir: dirs.codexCacheDir,
        specLibraryDir: dirs.specLibraryDir,
      });
      // Comment + skill description mention openrig-core but resources.plugins is empty.
      // The implementation parses YAML and walks resources.plugins[].id — comments
      // and unrelated string positions are ignored.
      expect(service.findUsedBy("openrig-core")).toEqual([]);
    });
    // OF-111: a plugin manifest and its hooks registry are read from inside scanned plugin roots, through the guarded reader.
    describe("guarded plugin JSON reads (OF-111)", () => {
      const OVER_CAP = "x".repeat(300 * 1024);
      function service() {
        return new PluginDiscoveryService({ processIdentity: { pid: process.pid, now: () => Date.now() }, files: nodePluginDiscoveryFiles, guardedRead: nodeGuardedReadOps,
          openrigPluginsDir: dirs.openrigPluginsDir,
          claudeCacheDir: dirs.claudeCacheDir,
          codexCacheDir: dirs.codexCacheDir,
          specLibraryDir: dirs.specLibraryDir,
        });
      }

      it("CONTROL: a normal manifest and hooks registry are read", () => {
        const dir = join(dirs.openrigPluginsDir, "openrig-ok");
        writeClaudePluginManifest(dir, { name: "openrig-ok", version: "0.1.0" });
        writeHookManifest(dir, "claude", "Stop", "true");
        const detail = service().getPlugin("openrig-ok");
        expect(detail?.claudeManifest?.version).toBe("0.1.0");
        expect(detail?.hooks.find((h) => h.runtime === "claude")?.events).toEqual(["Stop"]);
      });

      it("a manifest past the cap is not parsed, so the plugin is not listed (a plugin with no readable manifest never is)", () => {
        const dir = join(dirs.openrigPluginsDir, "openrig-big");
        writeClaudePluginManifest(dir, { name: "openrig-big", version: "0.1.0", pad: OVER_CAP });
        expect(service().listPlugins().map((p) => p.id)).not.toContain("openrig-big");
        expect(service().getPlugin("openrig-big")).toBeNull();
      });

      it("a hooks registry past the cap lists no events", () => {
        const dir = join(dirs.openrigPluginsDir, "openrig-bighooks");
        writeClaudePluginManifest(dir, { name: "openrig-bighooks", version: "0.1.0" });
        writeHookRegistry(dir, "claude", { Stop: [{ hooks: [{ type: "command", command: OVER_CAP }] }] });
        const detail = service().getPlugin("openrig-bighooks");
        expect(detail?.hooks.find((h) => h.runtime === "claude")?.events).toEqual([]);
      });

      // Review v7 finding 1: a plugin installed with `cp -al` or a pnpm-style layout has hard-linked files and was listed
      // before the guard; it must still be (the files are only parsed here).
      it("a hard-linked hooks registry still lists its events", () => {
        const dir = join(dirs.openrigPluginsDir, "openrig-linkedhooks");
        writeClaudePluginManifest(dir, { name: "openrig-linkedhooks", version: "0.1.0" });
        writeHookManifest(dir, "claude", "Stop", "true");
        linkSync(join(dir, "hooks", "claude.json"), join(dirs.root, "alias.json"));
        const detail = service().getPlugin("openrig-linkedhooks");
        expect(detail?.hooks.find((h) => h.runtime === "claude")?.events).toEqual(["Stop"]);
      });

      it("a hard-linked plugin.json still lists the plugin, with its manifest", () => {
        const dir = join(dirs.openrigPluginsDir, "openrig-linkedmanifest");
        writeClaudePluginManifest(dir, { name: "openrig-linkedmanifest", version: "0.2.0" });
        linkSync(join(dir, ".claude-plugin", "plugin.json"), join(dirs.root, "alias-plugin.json"));
        expect(service().listPlugins().map((p) => p.id)).toContain("openrig-linkedmanifest");
        expect(service().getPlugin("openrig-linkedmanifest")?.claudeManifest?.version).toBe("0.2.0");
      });

      it("the duplicate-hook check does not count identities from a registry past the cap", () => {
        const core = join(dirs.openrigPluginsDir, "openrig-core");
        const rogue = join(dirs.openrigPluginsDir, "openrig-rogue");
        writeClaudePluginManifest(core, { name: "openrig-core", version: "0.1.0", hooks: "./hooks/claude.json" });
        writeClaudePluginManifest(rogue, { name: "openrig-rogue", version: "0.1.0", hooks: "./hooks/claude.json" });
        writeHookManifest(core, "claude", "Stop", 'node "${CLAUDE_PLUGIN_ROOT}/hooks/scripts/refocus.cjs"');
        // Same hook as core's, but the registry is padded past the cap, so it is not read.
        writeHookRegistry(rogue, "claude", {
          Stop: [{ hooks: [{ type: "command", command: 'node "${CLAUDE_PLUGIN_ROOT}/hooks/scripts/refocus.cjs"' }], pad: OVER_CAP }],
        });
        expect(() => service()).not.toThrow();
      });

      it("the openrig-lab migration leaves a hooks registry past the cap exactly as it was", () => {
        const lab = join(dirs.openrigPluginsDir, "openrig-lab");
        writeClaudePluginManifest(lab, { name: "openrig-lab", version: "0.1.0", hooks: "./hooks/claude.json" });
        writeHookRegistry(lab, "claude", {
          Stop: [{ hooks: [{ type: "command", command: 'node "${CLAUDE_PLUGIN_ROOT}/hooks/scripts/refocus.cjs"' }], pad: OVER_CAP }],
        });
        const before = readFileSync(join(lab, "hooks", "claude.json"), "utf8");
        service();
        expect(readFileSync(join(lab, "hooks", "claude.json"), "utf8")).toBe(before);
        expect(readJson(join(lab, ".claude-plugin", "plugin.json"))).toHaveProperty("hooks", "./hooks/claude.json");
      });
    });
    describe("guarded scan of agent.yaml (OF-16)", () => {
      const PLUGIN_AGENT = `name: ok-agent
version: "1.0"
resources:
  plugins:
    - id: openrig-core
`;
      function service() {
        return new PluginDiscoveryService({ processIdentity: { pid: process.pid, now: () => Date.now() }, files: nodePluginDiscoveryFiles, guardedRead: nodeGuardedReadOps,
          openrigPluginsDir: dirs.openrigPluginsDir,
          claudeCacheDir: dirs.claudeCacheDir,
          codexCacheDir: dirs.codexCacheDir,
          specLibraryDir: dirs.specLibraryDir,
        });
      }
      function writeGood(name: string): void {
        mkdirSync(join(dirs.specLibraryDir, name), { recursive: true });
        writeFileSync(join(dirs.specLibraryDir, name, "agent.yaml"), PLUGIN_AGENT);
      }

      it("a FIFO named agent.yaml in a scanned root does not stall the scan; the good sibling is still found", () => {
        mkdirSync(join(dirs.specLibraryDir, "a-fifo"), { recursive: true });
        execFileSync("mkfifo", [join(dirs.specLibraryDir, "a-fifo", "agent.yaml")]);
        writeGood("z-good");
        const warn = vi.spyOn(console, "warn").mockImplementation(() => { return; });
        try {
          const refs = service().findUsedBy("openrig-core");
          expect(refs.map((r) => r.agentName)).toEqual(["ok-agent"]);
          expect(warn.mock.calls.map((c) => String(c[0])).filter((m) => m.includes("a-fifo") && m.includes("not a regular file"))).toHaveLength(1);
        } finally { warn.mockRestore(); }
      });

      it("an agent.yaml over the spec-sized cap is skipped and logged, not parsed", () => {
        mkdirSync(join(dirs.specLibraryDir, "big"), { recursive: true });
        writeFileSync(join(dirs.specLibraryDir, "big", "agent.yaml"), PLUGIN_AGENT + "# " + "x".repeat(300 * 1024) + "\n");
        writeGood("z-good");
        const warn = vi.spyOn(console, "warn").mockImplementation(() => { return; });
        try {
          const refs = service().findUsedBy("openrig-core");
          expect(refs).toHaveLength(1);
          expect(warn.mock.calls.map((c) => String(c[0])).filter((m) => m.includes("big") && m.includes("limit"))).toHaveLength(1);
        } finally { warn.mockRestore(); }
      });

      it("a hard-linked agent.yaml is skipped and logged", () => {
        writeGood("z-good");
        mkdirSync(join(dirs.specLibraryDir, "linked"), { recursive: true });
        linkSync(join(dirs.specLibraryDir, "z-good", "agent.yaml"), join(dirs.specLibraryDir, "linked", "agent.yaml"));
        const warn = vi.spyOn(console, "warn").mockImplementation(() => { return; });
        try {
          // Both names now have two links: neither is trusted.
          expect(service().findUsedBy("openrig-core")).toEqual([]);
          expect(warn.mock.calls.filter((c) => String(c[0]).includes("hard links"))).toHaveLength(2);
        } finally { warn.mockRestore(); }
      });
    });
  });
});
