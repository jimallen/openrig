// workspaces-pszz: OpenRig per-seat Claude LSP wrapper (Option 2).
// When OpenRig launches or resumes a Claude seat whose cwd is <runDir>/.workspaces/<seat>,
// it generates a per-seat wrapper plugin under its own state root copying each ENABLED
// marketplace lspServers entry with workspaceFolder set to the literal <runDir>, passes
// --plugin-dir <wrapperDir>, and disables ONLY the wrapped plugin IDs in the session's
// one --settings JSON. Never writes ~/.claude or the marketplace copy. Fails open with
// a logged warning if generation fails. Non-seat sessions and non-Claude runtimes unchanged.
//
// Documented limitation: Claude Code 2.1.339 runs one LSP server per file extension and
// never sends workspace/didChangeWorkspaceFolders; files edited inside .rig-worktrees/<x>
// still go to the <runDir>-rooted server, so `swift build` stays the cross-file check there.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import nodePath from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ClaudeCodeAdapter, type ClaudeAdapterFsOps } from "../src/adapters/claude-code-adapter.js";
import {
  prepareClaudeSeatLspWrapper,
  resolveClaudeSeatConfigDir,
  type ClaudeLspLstatKind,
} from "../src/adapters/claude-lsp-wrapper.js";
import { ClaudeResumeAdapter } from "../src/adapters/claude-resume.js";
import { operationalLaunchArgs, withDisabledPluginsSettings } from "../src/adapters/kernel-authority.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import {
  buildClaudeLspWrapperPlan,
  collectEnabledClaudePlugins,
  extractValidLspServers,
  parseMarketplacePluginId,
  resolveSafeChildPath,
  resolveSeatWorkspaceRunDir,
  type ClaudeLspServerConfig,
} from "../src/domain/provider/claude/claude-lsp-wrapper.js";
import type { ClaudeManagedLaunch } from "../src/domain/provider/claude/claude-managed-launch.js";
import type { NodeBinding } from "../src/domain/runtime-adapter.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { mockShellCommand } from "./helpers/shell-command-mock.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { must } from "./helpers/must.js";

const tempDirs: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix = "claude-lsp-wrapper-"): string {
  const dir = fs.mkdtempSync(nodePath.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

interface Fixture {
  root: string;
  repoDir: string;
  seatCwd: string;
  claudeConfigDir: string;
  marketplaceDir: string;
  lspWrapperRoot: string;
  fakeLspScript: string;
}

function createMarketplaceFixture(opts?: {
  enabledPlugins?: Record<string, boolean>;
  corruptSettings?: boolean;
  corruptMarketplace?: boolean;
  extraPlugins?: Record<string, unknown>[];
}): Fixture {
  const root = makeTempDir();
  const repoDir = nodePath.join(root, "repo");
  const seatCwd = nodePath.join(repoDir, ".workspaces", "build-impl");
  const claudeConfigDir = nodePath.join(root, "claude-home");
  const marketplaceDir = nodePath.join(claudeConfigDir, "plugins", "marketplaces", "claude-plugins-official");
  const lspWrapperRoot = nodePath.join(root, "openrig-state", "claude-lsp");

  fs.mkdirSync(seatCwd, { recursive: true });
  fs.mkdirSync(nodePath.join(repoDir, "Sources", "Core"), { recursive: true });
  fs.writeFileSync(nodePath.join(repoDir, "Package.swift"), "// swift-tools-version: 5.9\n", "utf-8");
  fs.writeFileSync(nodePath.join(repoDir, "Sources", "Core", "A.swift"), "public struct A {}\n", "utf-8");

  const fakeLspScript = nodePath.join(root, "fake-lsp.mjs");
  fs.writeFileSync(
    fakeLspScript,
    [
      "#!/usr/bin/env node",
      'import { pathToFileURL } from "node:url";',
      "let buf = '';",
      "process.stdin.setEncoding('utf8');",
      "process.stdin.on('data', (chunk) => {",
      "  buf += chunk;",
      "  for (;;) {",
      "    const sep = buf.indexOf('\\r\\n\\r\\n');",
      "    if (sep === -1) break;",
      "    const header = buf.slice(0, sep);",
      "    const match = /Content-Length:\\s*(\\d+)/i.exec(header);",
      "    if (!match) break;",
      "    const len = Number(match[1]);",
      "    const start = sep + 4;",
      "    if (Buffer.byteLength(buf.slice(start), 'utf8') < len) break;",
      "    const body = buf.slice(start, start + len);",
      "    buf = buf.slice(start + len);",
      "    const msg = JSON.parse(body);",
      "    if (msg.method === 'initialize') {",
      "      const resp = JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { capabilities: {}, observed: { cwd: process.cwd(), rootUri: msg.params?.rootUri ?? pathToFileURL(process.cwd()).href } } });",
      "      process.stdout.write(`Content-Length: ${Buffer.byteLength(resp, 'utf8')}\\r\\n\\r\\n${resp}`);",
      "    } else if (msg.method === 'exit') { process.exit(0); }",
      "  }",
      "});",
    ].join("\n"),
    { encoding: "utf-8", mode: 0o755 },
  );

  fs.mkdirSync(nodePath.join(claudeConfigDir, "plugins"), { recursive: true });
  fs.mkdirSync(nodePath.join(marketplaceDir, ".claude-plugin"), { recursive: true });
  fs.mkdirSync(nodePath.join(marketplaceDir, "plugins", "swift-lsp", ".claude-plugin"), { recursive: true });

  const enabledPlugins = opts?.enabledPlugins ?? {
    "swift-lsp@claude-plugins-official": true,
    "pyright-lsp@claude-plugins-official": false,
    "helper-skills@claude-plugins-official": true,
  };
  fs.writeFileSync(
    nodePath.join(claudeConfigDir, "settings.json"),
    opts?.corruptSettings ? "{not valid json" : JSON.stringify({ enabledPlugins }, null, 2),
    "utf-8",
  );
  fs.writeFileSync(
    nodePath.join(claudeConfigDir, "plugins", "known_marketplaces.json"),
    JSON.stringify({
      "claude-plugins-official": {
        source: { source: "github", repo: "anthropics/claude-plugins-official" },
        installLocation: marketplaceDir,
      },
    }, null, 2),
    "utf-8",
  );
  const plugins = [
    {
      name: "swift-lsp",
      source: "./plugins/swift-lsp",
      lspServers: {
        "sourcekit-lsp": {
          command: process.execPath,
          args: [fakeLspScript],
          extensionToLanguage: { ".swift": "swift" },
          startupTimeout: 30000,
        },
      },
    },
    {
      name: "pyright-lsp",
      source: "./plugins/pyright-lsp",
      lspServers: {
        pyright: {
          command: "pyright-langserver",
          args: ["--stdio"],
          extensionToLanguage: { ".py": "python" },
        },
      },
    },
    {
      name: "helper-skills",
      source: "./plugins/helper-skills",
    },
    ...(opts?.extraPlugins ?? []),
  ];
  fs.writeFileSync(
    nodePath.join(marketplaceDir, ".claude-plugin", "marketplace.json"),
    opts?.corruptMarketplace ? "{corrupt" : JSON.stringify({ name: "claude-plugins-official", plugins }, null, 2),
    "utf-8",
  );

  return { root, repoDir, seatCwd, claudeConfigDir, marketplaceDir, lspWrapperRoot, fakeLspScript };
}

function makeTrackedFsOps(
  homedir: string,
  writtenPaths: string[],
  overrides?: Partial<ClaudeAdapterFsOps>,
): ClaudeAdapterFsOps {
  return {
    readFile: (p: string) => fs.readFileSync(p, "utf-8"),
    writeFile: (p: string, c: string) => {
      writtenPaths.push(p);
      fs.writeFileSync(p, c, "utf-8");
    },
    exists: (p: string) => fs.existsSync(p),
    mkdirp: (p: string) => fs.mkdirSync(p, { recursive: true }),
    copyFile: (src: string, dest: string) => { fs.copyFileSync(src, dest); },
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
    homedir,
    ...overrides,
  };
}

/** Parse POSIX shell-quoted single-token arguments from a generated Claude command line. */
function extractSettingsJsonFromCommand(cmd: string): Record<string, unknown>[] {
  const results: Record<string, unknown>[] = [];
  const re = /(?:'--settings'|--settings) '((?:[^']|'"'"')*)'/g;
  for (const match of cmd.matchAll(re)) {
    const raw = must(match[1]).split(`'"'"'`).join("'");
    results.push(JSON.parse(raw) as Record<string, unknown>);
  }
  return results;
}

function extractPluginDirsFromCommand(cmd: string): string[] {
  const results: string[] = [];
  const re = /(?:'--plugin-dir'|--plugin-dir) '((?:[^']|'"'"')*)'/g;
  for (const match of cmd.matchAll(re)) {
    results.push(must(match[1]).split(`'"'"'`).join("'"));
  }
  return results;
}

function makeBinding(cwd: string, overrides?: Partial<NodeBinding>): NodeBinding {
  return stubOf<NodeBinding>({
    id: "binding-pszz",
    nodeId: mintNodeId("node-pszz"),
    cwd,
    tmuxSession: mintSessionName("build-impl@eztrack"),
    launchPosture: "floor",
    ...overrides,
  });
}

function makeTmuxRecorder() {
  const sent: string[] = [];
  const sendShellCommand = vi.fn((_session: string, cmd: string) => {
    sent.push(cmd);
    return Promise.resolve({ ok: true as const });
  });
  const tmux = stubOf<TmuxAdapter>({
    sendShellCommand,
    sendText: vi.fn(() => Promise.resolve({ ok: true as const })),
    sendKeys: vi.fn(() => Promise.resolve({ ok: true as const })),
    getPaneCommand: vi.fn(() => Promise.resolve("claude")),
    capturePaneContent: vi.fn(() => Promise.resolve("Claude Code\n❯ ")),
    getPanePid: vi.fn(() => Promise.resolve(null)),
    hasSession: vi.fn(() => Promise.resolve(true)),
    listPanes: vi.fn(() => Promise.resolve([])),
  });
  return { tmux, sent, sendShellCommand };
}

function makeManagedLaunchStub(seatConfigDir: string | null = null) {
  const recordedArgvs: (readonly string[])[] = [];
  const managed = stubOf<ClaudeManagedLaunch>({
    seatConfigDir: () => seatConfigDir,
    knownSeatHomes: () => (seatConfigDir ? [seatConfigDir] : []),
    prepare: vi.fn(() =>
      Promise.resolve({
        executable: "claude",
        configDir: seatConfigDir ?? "/inert/claude",
        assertCurrent: () => undefined,
        command: (argv: readonly string[]) => {
          recordedArgvs.push(argv);
          return `claude ${argv.map((a) => `'${a.replace(/'/g, `'"'"'`)}'`).join(" ")}`;
        },
      }),
    ),
  });
  return { managed, recordedArgvs };
}

function runFakeLspInitialize(
  server: { command: string; args?: string[]; workspaceFolder?: string },
  fallbackCwd: string,
): { cwd: string; rootUri: string } {
  expect(server.command).toBe(process.execPath);
  const spawnCwd = server.workspaceFolder ?? fallbackCwd;
  const initReq = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { processId: process.pid, rootUri: pathToFileURL(spawnCwd).href, capabilities: {} },
  });
  const exitNotif = JSON.stringify({ jsonrpc: "2.0", method: "exit" });
  const payload =
    `Content-Length: ${String(Buffer.byteLength(initReq, "utf8"))}\r\n\r\n${initReq}` +
    `Content-Length: ${String(Buffer.byteLength(exitNotif, "utf8"))}\r\n\r\n${exitNotif}`;
  const rawOut = execFileSync(process.execPath, server.args ?? [], {
    cwd: spawnCwd,
    input: payload,
    encoding: "utf-8",
  });
  const body = rawOut.slice(rawOut.indexOf("\r\n\r\n") + 4);
  const parsed = JSON.parse(body) as { result: { observed: { cwd: string; rootUri: string } } };
  return parsed.result.observed;
}

describe("workspaces-pszz: pure domain model (claude-lsp-wrapper)", () => {
  it("resolveSeatWorkspaceRunDir matches only direct <runDir>/.workspaces/<seat> paths", () => {
    expect(resolveSeatWorkspaceRunDir("/Users/jim/Code/eztrack/.workspaces/build-impl")).toBe("/Users/jim/Code/eztrack");
    expect(resolveSeatWorkspaceRunDir("/Users/jim/Code/eztrack/.workspaces/build-impl/")).toBe("/Users/jim/Code/eztrack");
    expect(resolveSeatWorkspaceRunDir("/Users/jim/Code/eztrack")).toBeNull();
    expect(resolveSeatWorkspaceRunDir("/Users/jim/Code/eztrack/.workspaces")).toBeNull();
    expect(resolveSeatWorkspaceRunDir("/Users/jim/Code/eztrack/.workspaces/build-impl/sub")).toBeNull();
    expect(resolveSeatWorkspaceRunDir("/.workspaces/build-impl")).toBeNull();
    expect(resolveSeatWorkspaceRunDir("relative/.workspaces/build-impl")).toBeNull();
    expect(resolveSeatWorkspaceRunDir("")).toBeNull();
  });

  it("parseMarketplacePluginId validates <plugin>@<marketplace> identifiers", () => {
    expect(parseMarketplacePluginId("swift-lsp@claude-plugins-official")).toEqual({
      pluginName: "swift-lsp",
      marketplaceName: "claude-plugins-official",
    });
    expect(parseMarketplacePluginId("no-at-sign")).toBeNull();
    expect(parseMarketplacePluginId("@only-market")).toBeNull();
    expect(parseMarketplacePluginId("only-plugin@")).toBeNull();
    expect(parseMarketplacePluginId("a@b@c")).toBeNull();
    expect(parseMarketplacePluginId("../evil@market")).toBeNull();
    expect(parseMarketplacePluginId("plugin@../evil")).toBeNull();
  });

  it("resolveSafeChildPath refuses absolute paths, NUL bytes, and parent traversal", () => {
    expect(resolveSafeChildPath("/mkt", "./plugins/swift-lsp")).toBe("/mkt/plugins/swift-lsp");
    expect(resolveSafeChildPath("/mkt", ".")).toBe("/mkt");
    expect(resolveSafeChildPath("/mkt", "../etc/passwd")).toBeNull();
    expect(resolveSafeChildPath("/mkt", "/etc/passwd")).toBeNull();
    expect(resolveSafeChildPath("/mkt", "plugins/\0bad")).toBeNull();
  });

  it("collectEnabledClaudePlugins applies layer precedence and fails closed on corrupt JSON", () => {
    const res = collectEnabledClaudePlugins([
      JSON.stringify({ enabledPlugins: { "swift-lsp@m": true, "pyright-lsp@m": true, "gopls-lsp@m": false } }),
      null,
      JSON.stringify({ enabledPlugins: { "pyright-lsp@m": false } }),
      JSON.stringify({ enabledPlugins: { "gopls-lsp@m": true } }),
    ]);
    expect(res).toEqual({
      ok: true,
      enabled: new Set(["swift-lsp@m", "gopls-lsp@m"]),
    });

    const badJson = collectEnabledClaudePlugins([null, "{corrupt"]);
    expect(badJson.ok).toBe(false);

    const badRoot = collectEnabledClaudePlugins(["[]"]);
    expect(badRoot.ok).toBe(false);
  });

  it("extractValidLspServers validates required fields and preserves optional properties", () => {
    const servers = extractValidLspServers({
      valid: {
        command: "sourcekit-lsp",
        args: ["--stdio", 123],
        extensionToLanguage: { ".swift": "swift", "": "ignored" },
        startupTimeout: 120000,
      },
      missingCmd: { extensionToLanguage: { ".py": "python" } },
      emptyExt: { command: "gopls", extensionToLanguage: {} },
    });
    expect(Object.keys(servers)).toEqual(["valid"]);
    expect(servers["valid"]).toEqual({
      command: "sourcekit-lsp",
      args: ["--stdio"],
      extensionToLanguage: { ".swift": "swift" },
      startupTimeout: 120000,
    });
  });

  it("buildClaudeLspWrapperPlan disambiguates colliding server names and sets workspaceFolder=<runDir>", () => {
    const resolvedServersByPlugin: Map<string, Record<string, ClaudeLspServerConfig>> = new Map([
      ["a-lsp@mkt1", { shared: { command: "cmd-a1", extensionToLanguage: { ".a": "a" }, workspaceFolder: "/old" } }],
      ["a-lsp@mkt2", { shared: { command: "cmd-a2", extensionToLanguage: { ".a2": "a2" } } }],
      ["b-lsp@mkt1", { shared: { command: "cmd-b1", extensionToLanguage: { ".b": "b" } } }],
    ]);
    const plan = buildClaudeLspWrapperPlan({
      runDir: "/repo",
      enabledPluginIds: new Set(["b-lsp@mkt1", "a-lsp@mkt1", "a-lsp@mkt2", "non-lsp@mkt1"]),
      resolvedServersByPlugin,
    });
    expect(plan).not.toBeNull();
    expect(must(plan).wrappedPluginIds).toEqual(["a-lsp@mkt1", "a-lsp@mkt2", "b-lsp@mkt1"]);
    expect(Object.keys(must(plan).lspServers)).toEqual(["a-lsp@mkt1:shared", "a-lsp@mkt2:shared", "b-lsp:shared"]);
    expect(must(must(plan).lspServers["a-lsp@mkt1:shared"]).workspaceFolder).toBe("/repo");
    expect(must(must(plan).lspServers["a-lsp@mkt2:shared"]).workspaceFolder).toBe("/repo");
    expect(must(must(plan).lspServers["b-lsp:shared"]).workspaceFolder).toBe("/repo");
  });
});

describe("workspaces-pszz: adapter edge cases (symlink safety, fallback resolution, settings merge)", () => {
  it("resolves lspServers from relative .lsp.json string and installed_plugins.json fallback", () => {
    const root = makeTempDir();
    const repoDir = nodePath.join(root, "repo");
    const seatCwd = nodePath.join(repoDir, ".workspaces", "build-impl");
    const claudeConfigDir = nodePath.join(root, "claude-home");
    const mktDir = nodePath.join(claudeConfigDir, "plugins", "marketplaces", "custom-mkt");
    const installedDir = nodePath.join(claudeConfigDir, "plugins", "cache", "custom-mkt", "liquid-lsp", "1.0.0");
    const lspWrapperRoot = nodePath.join(root, "state", "claude-lsp");

    fs.mkdirSync(seatCwd, { recursive: true });
    fs.mkdirSync(nodePath.join(mktDir, ".claude-plugin"), { recursive: true });
    fs.mkdirSync(nodePath.join(mktDir, "plugins", "rel-lsp"), { recursive: true });
    fs.mkdirSync(nodePath.join(installedDir, ".claude-plugin"), { recursive: true });

    fs.writeFileSync(
      nodePath.join(claudeConfigDir, "settings.json"),
      JSON.stringify({
        enabledPlugins: {
          "rel-lsp@custom-mkt": true,
          "liquid-lsp@custom-mkt": true,
        },
      }),
      "utf-8",
    );
    fs.writeFileSync(
      nodePath.join(claudeConfigDir, "plugins", "known_marketplaces.json"),
      JSON.stringify({ "custom-mkt": { installLocation: mktDir } }),
      "utf-8",
    );
    fs.writeFileSync(
      nodePath.join(mktDir, ".claude-plugin", "marketplace.json"),
      JSON.stringify({
        plugins: [
          { name: "rel-lsp", source: "./plugins/rel-lsp", lspServers: "./.lsp.json" },
          { name: "liquid-lsp", source: { source: "git-subdir", url: "https://example.invalid" }, lspServers: null },
        ],
      }),
      "utf-8",
    );
    fs.writeFileSync(
      nodePath.join(mktDir, "plugins", "rel-lsp", ".lsp.json"),
      JSON.stringify({ rel: { command: "rel-ls", extensionToLanguage: { ".rel": "rel" } } }),
      "utf-8",
    );
    fs.writeFileSync(
      nodePath.join(claudeConfigDir, "plugins", "installed_plugins.json"),
      JSON.stringify({
        version: 2,
        plugins: {
          "liquid-lsp@custom-mkt": [{ scope: "user", installPath: installedDir }],
        },
      }),
      "utf-8",
    );
    fs.writeFileSync(
      nodePath.join(installedDir, ".claude-plugin", "plugin.json"),
      JSON.stringify({
        name: "liquid-lsp",
        lspServers: { liquid: { command: "liquid-ls", extensionToLanguage: { ".liquid": "liquid" } } },
      }),
      "utf-8",
    );

    const written: string[] = [];
    const res = prepareClaudeSeatLspWrapper({
      cwd: seatCwd,
      sessionName: "build-impl@eztrack",
      lspWrapperRoot,
      claudeConfigDir,
      fsOps: makeTrackedFsOps(root, written),
    });

    expect(res.active).toBe(true);
    if (!res.active) throw new Error("expected active wrapper");
    expect(res.disabledPluginIds).toEqual(["liquid-lsp@custom-mkt", "rel-lsp@custom-mkt"]);
    const lspJson = JSON.parse(fs.readFileSync(nodePath.join(res.pluginDir, ".lsp.json"), "utf-8")) as Record<
      string,
      { workspaceFolder?: string; command?: string }
    >;
    expect(lspJson["rel"]).toEqual({
      command: "rel-ls",
      extensionToLanguage: { ".rel": "rel" },
      workspaceFolder: repoDir,
    });
    expect(lspJson["liquid"]).toEqual({
      command: "liquid-ls",
      extensionToLanguage: { ".liquid": "liquid" },
      workspaceFolder: repoDir,
    });
  });

  it("refuses symlinked lspWrapperRoot and fails open with a warning without writing", () => {
    const fx = createMarketplaceFixture();
    const written: string[] = [];
    const fsOps = makeTrackedFsOps(fx.root, written, {
      lstat: (p: string): ClaudeLspLstatKind => (p === fx.lspWrapperRoot ? "symlink" : null),
    });
    const res = prepareClaudeSeatLspWrapper({
      cwd: fx.seatCwd,
      sessionName: "build-impl@eztrack",
      lspWrapperRoot: fx.lspWrapperRoot,
      claudeConfigDir: fx.claudeConfigDir,
      fsOps,
    });
    expect(res.active).toBe(false);
    if (res.active) throw new Error("expected inactive");
    expect(res.warning).toMatch(/refused unsafe target/i);
    expect(written).toEqual([]);
  });

  it("is idempotent across repeated launches when wrapper directories and files already exist", () => {
    const fx = createMarketplaceFixture();
    const written: string[] = [];
    const fsOps = makeTrackedFsOps(fx.root, written);
    const first = prepareClaudeSeatLspWrapper({
      cwd: fx.seatCwd,
      sessionName: "build-impl@eztrack",
      lspWrapperRoot: fx.lspWrapperRoot,
      claudeConfigDir: fx.claudeConfigDir,
      fsOps,
    });
    const second = prepareClaudeSeatLspWrapper({
      cwd: fx.seatCwd,
      sessionName: "build-impl@eztrack",
      lspWrapperRoot: fx.lspWrapperRoot,
      claudeConfigDir: fx.claudeConfigDir,
      fsOps,
    });
    expect(first.active).toBe(true);
    expect(second.active).toBe(true);
    if (!first.active || !second.active) throw new Error("expected active wrappers");
    expect(second.pluginDir).toBe(first.pluginDir);
    expect(second.disabledPluginIds).toEqual(first.disabledPluginIds);
  });

  it("refuses marketplace source path traversal and fails open with a warning", () => {
    const fx = createMarketplaceFixture({
      enabledPlugins: { "evil-lsp@claude-plugins-official": true },
      extraPlugins: [{ name: "evil-lsp", source: "../../outside", lspServers: "./.lsp.json" }],
    });
    const written: string[] = [];
    const res = prepareClaudeSeatLspWrapper({
      cwd: fx.seatCwd,
      sessionName: "build-impl@eztrack",
      lspWrapperRoot: fx.lspWrapperRoot,
      claudeConfigDir: fx.claudeConfigDir,
      fsOps: makeTrackedFsOps(fx.root, written),
    });
    expect(res.active).toBe(false);
    if (res.active) throw new Error("expected inactive");
    expect(res.warning).toMatch(/escapes marketplace/i);
    expect(written).toEqual([]);
  });

  it("withDisabledPluginsSettings merges into the ONE --settings JSON without dropping existing keys", () => {
    const base = ["--settings", JSON.stringify({ permissions: { allow: ["Read"] }, enabledPlugins: { "other@m": true } })];
    const merged = withDisabledPluginsSettings(base, ["swift-lsp@m"]);
    expect(merged.filter((a) => a === "--settings")).toHaveLength(1);
    const parsed = JSON.parse(must(merged[1])) as Record<string, unknown>;
    expect(parsed).toEqual({
      permissions: { allow: ["Read"] },
      enabledPlugins: { "other@m": true, "swift-lsp@m": false },
    });
    expect(withDisabledPluginsSettings(base, [])).toBe(base);
    expect(withDisabledPluginsSettings([], ["swift-lsp@m"])).toEqual([
      "--settings",
      JSON.stringify({ enabledPlugins: { "swift-lsp@m": false } }),
    ]);
  });

  it("resolveClaudeSeatConfigDir follows seatConfigDir -> explicit -> CLAUDE_CONFIG_DIR -> homedir/.claude", () => {
    expect(resolveClaudeSeatConfigDir({ seatConfigDir: "/seat", explicitConfigDir: "/exp", env: { CLAUDE_CONFIG_DIR: "/env" }, homedir: "/h" })).toBe("/seat");
    expect(resolveClaudeSeatConfigDir({ seatConfigDir: null, explicitConfigDir: "/exp", env: { CLAUDE_CONFIG_DIR: "/env" }, homedir: "/h" })).toBe("/exp");
    expect(resolveClaudeSeatConfigDir({ seatConfigDir: null, explicitConfigDir: null, env: { CLAUDE_CONFIG_DIR: "/env" }, homedir: "/h" })).toBe("/env");
    expect(resolveClaudeSeatConfigDir({ seatConfigDir: null, explicitConfigDir: null, env: {}, homedir: "/h" })).toBe("/h/.claude");
  });

  it("N2a: leaves multi-component plugins (LSP + hooks/skills/MCP) enabled and unwrapped with a logged warning while still wrapping pure LSP plugins", async () => {
    const fx = createMarketplaceFixture({
      enabledPlugins: {
        "swift-lsp@claude-plugins-official": true,
        "mixed-manifest-lsp@claude-plugins-official": true,
        "mixed-dir-lsp@claude-plugins-official": true,
      },
      extraPlugins: [
        {
          name: "mixed-manifest-lsp",
          source: "./plugins/mixed-manifest-lsp",
          hooks: { PreToolUse: [{ matcher: "Bash", hooks: [] }] },
          lspServers: {
            mixed1: { command: "mixed1-ls", extensionToLanguage: { ".m1": "m1" } },
          },
        },
        {
          name: "mixed-dir-lsp",
          source: "./plugins/mixed-dir-lsp",
          lspServers: {
            mixed2: { command: "mixed2-ls", extensionToLanguage: { ".m2": "m2" } },
          },
        },
      ],
    });
    fs.mkdirSync(nodePath.join(fx.marketplaceDir, "plugins", "mixed-dir-lsp", "skills", "extra"), { recursive: true });
    fs.writeFileSync(nodePath.join(fx.marketplaceDir, "plugins", "mixed-dir-lsp", "skills", "extra", "SKILL.md"), "# extra\n", "utf-8");

    const warnSpy = vi.spyOn(console, "error").mockImplementation(() => { return; });
    const written: string[] = [];
    const { tmux, sent } = makeTmuxRecorder();
    const adapter = new ClaudeCodeAdapter({
      tmux,
      fsOps: makeTrackedFsOps(fx.root, written),
      lspWrapperRoot: fx.lspWrapperRoot,
      claudeConfigDir: fx.claudeConfigDir,
      sessionIdFactory: () => "66666666-6666-4666-8666-666666666666",
    });

    const result = await adapter.launchHarness(makeBinding(fx.seatCwd), {
      name: mintSessionName("build-impl@eztrack"),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected ok");

    // Only pure swift-lsp is wrapped and disabled; both mixed plugins stay enabled and unwrapped.
    const settingsList = extractSettingsJsonFromCommand(must(sent[0]));
    expect(settingsList).toHaveLength(1);
    expect(must(settingsList[0])["enabledPlugins"]).toEqual({
      "swift-lsp@claude-plugins-official": false,
    });
    const wrapperDir = must(extractPluginDirsFromCommand(must(sent[0]))[0]);
    const lspJson = JSON.parse(fs.readFileSync(nodePath.join(wrapperDir, ".lsp.json"), "utf-8")) as Record<string, unknown>;
    expect(Object.keys(lspJson)).toEqual(["sourcekit-lsp"]);

    // Warnings emitted and logged for both skipped multi-component plugins.
    expect(result.warnings?.some((w) => w.includes("mixed-manifest-lsp@claude-plugins-official"))).toBe(true);
    expect(result.warnings?.some((w) => w.includes("mixed-dir-lsp@claude-plugins-official"))).toBe(true);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("mixed-manifest-lsp@claude-plugins-official"));
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("mixed-dir-lsp@claude-plugins-official"));
  });

  it("N2b: rewrites ${CLAUDE_PLUGIN_ROOT} in copied command, args, and env to the original plugin root", () => {
    const fx = createMarketplaceFixture({
      enabledPlugins: { "rooted-lsp@claude-plugins-official": true },
      extraPlugins: [
        {
          name: "rooted-lsp",
          source: "./plugins/rooted-lsp",
          lspServers: {
            rooted: {
              command: "${CLAUDE_PLUGIN_ROOT}/bin/lsp-server",
              args: ["--config", "${CLAUDE_PLUGIN_ROOT}/config.json", "--stdio"],
              env: {
                PLUGIN_DATA: "${CLAUDE_PLUGIN_ROOT}/data",
                STATIC_FLAG: "1",
              },
              extensionToLanguage: { ".rot": "rot" },
            },
          },
        },
      ],
    });
    const expectedRoot = nodePath.join(fx.marketplaceDir, "plugins", "rooted-lsp");
    const written: string[] = [];
    const res = prepareClaudeSeatLspWrapper({
      cwd: fx.seatCwd,
      sessionName: "build-impl@eztrack",
      lspWrapperRoot: fx.lspWrapperRoot,
      claudeConfigDir: fx.claudeConfigDir,
      fsOps: makeTrackedFsOps(fx.root, written),
    });

    expect(res.active).toBe(true);
    if (!res.active) throw new Error("expected active wrapper");
    const lspJson = JSON.parse(fs.readFileSync(nodePath.join(res.pluginDir, ".lsp.json"), "utf-8")) as Record<string, unknown>;
    expect(lspJson["rooted"]).toEqual({
      command: `${expectedRoot}/bin/lsp-server`,
      args: ["--config", `${expectedRoot}/config.json`, "--stdio"],
      env: {
        PLUGIN_DATA: `${expectedRoot}/data`,
        STATIC_FLAG: "1",
      },
      extensionToLanguage: { ".rot": "rot" },
      workspaceFolder: fx.repoDir,
    });
  });

  it("N2a/N2b: skips plugin with warning (active: false) when sole enabled LSP plugin has hooks or unresolvable ${CLAUDE_PLUGIN_ROOT}", () => {
    const fx = createMarketplaceFixture({
      enabledPlugins: {
        "mixed-only@claude-plugins-official": true,
        "unrooted-lsp@claude-plugins-official": true,
      },
      extraPlugins: [
        {
          name: "mixed-only",
          source: "./plugins/mixed-only",
          mcpServers: { srv: { command: "mcp" } },
          lspServers: { s1: { command: "s1", extensionToLanguage: { ".s1": "s1" } } },
        },
        {
          name: "unrooted-lsp",
          source: { source: "git-subdir", url: "https://example.invalid" },
          lspServers: { s2: { command: "${CLAUDE_PLUGIN_ROOT}/bin/s2", extensionToLanguage: { ".s2": "s2" } } },
        },
      ],
    });
    const written: string[] = [];
    const res = prepareClaudeSeatLspWrapper({
      cwd: fx.seatCwd,
      sessionName: "build-impl@eztrack",
      lspWrapperRoot: fx.lspWrapperRoot,
      claudeConfigDir: fx.claudeConfigDir,
      fsOps: makeTrackedFsOps(fx.root, written),
    });
    expect(res.active).toBe(false);
    expect(written).toEqual([]);
    expect(res.warnings?.some((w) => w.includes("mixed-only@claude-plugins-official") && w.includes("mcpServers"))).toBe(true);
    expect(res.warnings?.some((w) => w.includes("unrooted-lsp@claude-plugins-official") && w.includes("CLAUDE_PLUGIN_ROOT"))).toBe(true);
  });
});

describe("workspaces-pszz: ClaudeCodeAdapter seat LSP wrapper (all 6 launch sites)", () => {
  it.each(["fresh", "resume", "fork"] as const)(
    "classic %s launch roots enabled marketplace LSP servers at <runDir>, passes --plugin-dir, disables only wrapped plugins in the ONE --settings JSON, and never writes ~/.claude",
    async (mode) => {
      const fx = createMarketplaceFixture();
      const written: string[] = [];
      const fsOps = makeTrackedFsOps(fx.root, written);
      const { tmux, sent } = makeTmuxRecorder();
      const adapter = new ClaudeCodeAdapter({
        tmux,
        fsOps,
        lspWrapperRoot: fx.lspWrapperRoot,
        claudeConfigDir: fx.claudeConfigDir,
        sessionIdFactory: () => "11111111-1111-4111-8111-111111111111",
        sleep: () => Promise.resolve(),
      });

      const result = await adapter.launchHarness(makeBinding(fx.seatCwd), {
        name: mintSessionName("build-impl@eztrack"),
        ...(mode === "resume" ? { resumeToken: "prev-session-id", readinessTimeoutMs: 10 } : {}),
        ...(mode === "fork" ? { forkSource: { kind: "native_id", value: "parent-session-id" } } : {}),
      });

      expect(result.ok).toBe(true);
      expect(sent).toHaveLength(1);
      const cmd = must(sent[0]);

      // Exactly one --plugin-dir pointing inside lspWrapperRoot
      const pluginDirs = extractPluginDirsFromCommand(cmd);
      expect(pluginDirs).toHaveLength(1);
      const wrapperDir = must(pluginDirs[0]);
      expect(wrapperDir.startsWith(fx.lspWrapperRoot + nodePath.sep)).toBe(true);

      // Generated plugin.json + .lsp.json with literal workspaceFolder = repoDir
      const pluginManifest = JSON.parse(
        fs.readFileSync(nodePath.join(wrapperDir, ".claude-plugin", "plugin.json"), "utf-8"),
      ) as Record<string, unknown>;
      expect(pluginManifest["name"]).toBe("openrig-seat-lsp");
      const lspConfig = JSON.parse(
        fs.readFileSync(nodePath.join(wrapperDir, ".lsp.json"), "utf-8"),
      ) as Record<string, Record<string, unknown>>;
      expect(Object.keys(lspConfig)).toEqual(["sourcekit-lsp"]);
      expect(lspConfig["sourcekit-lsp"]).toEqual({
        command: process.execPath,
        args: [fx.fakeLspScript],
        extensionToLanguage: { ".swift": "swift" },
        startupTimeout: 30000,
        workspaceFolder: fx.repoDir,
      });

      // Exactly ONE --settings JSON, disabling ONLY the wrapped plugin ID
      const settingsList = extractSettingsJsonFromCommand(cmd);
      expect(settingsList).toHaveLength(1);
      expect(must(settingsList[0])["enabledPlugins"]).toEqual({
        "swift-lsp@claude-plugins-official": false,
      });
      // Rig-body guard hook is still preserved in the same --settings JSON
      expect(must(settingsList[0])["hooks"]).toBeDefined();

      // Never wrote to claudeConfigDir or marketplace
      expect(written.length).toBeGreaterThan(0);
      for (const pathWritten of written) {
        expect(pathWritten.startsWith(fx.lspWrapperRoot + nodePath.sep)).toBe(true);
        expect(pathWritten.startsWith(fx.claudeConfigDir)).toBe(false);
      }
    },
  );

  it.each(["fresh", "resume", "fork"] as const)(
    "managed %s launch passes --plugin-dir and merges enabledPlugins into the ONE --settings JSON",
    async (mode) => {
      const fx = createMarketplaceFixture();
      const written: string[] = [];
      const fsOps = makeTrackedFsOps(fx.root, written);
      const { tmux } = makeTmuxRecorder();
      const { managed, recordedArgvs } = makeManagedLaunchStub(fx.claudeConfigDir);
      const adapter = new ClaudeCodeAdapter({
        tmux,
        fsOps,
        claudeManagedLaunch: managed,
        lspWrapperRoot: fx.lspWrapperRoot,
        sessionIdFactory: () => "22222222-2222-4222-8222-222222222222",
        sleep: () => Promise.resolve(),
      });

      const result = await adapter.launchHarness(
        makeBinding(fx.seatCwd, { permissionMode: "acceptEdits" }),
        {
          name: mintSessionName("build-impl@eztrack"),
          ...(mode === "resume" ? { resumeToken: "prev-session-id", readinessTimeoutMs: 10 } : {}),
          ...(mode === "fork" ? { forkSource: { kind: "native_id", value: "parent-session-id" } } : {}),
        },
      );

      expect(result.ok).toBe(true);
      expect(recordedArgvs).toHaveLength(1);
      const argv = must(recordedArgvs[0]);
      const pluginIdx = argv.indexOf("--plugin-dir");
      expect(pluginIdx).toBeGreaterThan(-1);
      expect(must(argv[pluginIdx + 1]).startsWith(fx.lspWrapperRoot + nodePath.sep)).toBe(true);

      // Exactly one --settings flag in argv
      const settingsIndices = argv.flatMap((v, idx) => (v === "--settings" ? [idx] : []));
      expect(settingsIndices).toHaveLength(1);
      const settings = JSON.parse(must(argv[must(settingsIndices[0]) + 1])) as Record<string, unknown>;
      expect(settings["enabledPlugins"]).toEqual({ "swift-lsp@claude-plugins-official": false });
    },
  );

  it("leaves non-seat sessions (cwd not <runDir>/.workspaces/<seat>) completely unchanged", async () => {
    const fx = createMarketplaceFixture();
    const written: string[] = [];
    const fsOps = makeTrackedFsOps(fx.root, written);
    const { tmux, sent } = makeTmuxRecorder();
    const adapter = new ClaudeCodeAdapter({
      tmux,
      fsOps,
      lspWrapperRoot: fx.lspWrapperRoot,
      claudeConfigDir: fx.claudeConfigDir,
      sessionIdFactory: () => "33333333-3333-4333-8333-333333333333",
    });

    const result = await adapter.launchHarness(makeBinding(fx.repoDir), {
      name: mintSessionName("operator@eztrack"),
    });
    expect(result.ok).toBe(true);
    expect(extractPluginDirsFromCommand(must(sent[0]))).toEqual([]);
    const settingsList = extractSettingsJsonFromCommand(must(sent[0]));
    expect(settingsList).toHaveLength(1);
    expect(must(settingsList[0])["enabledPlugins"]).toBeUndefined();
    expect(written).toEqual([]);
  });

  it("leaves seat sessions with zero enabled LSP plugins completely unchanged", async () => {
    const fx = createMarketplaceFixture({
      enabledPlugins: { "helper-skills@claude-plugins-official": true, "swift-lsp@claude-plugins-official": false },
    });
    const written: string[] = [];
    const fsOps = makeTrackedFsOps(fx.root, written);
    const { tmux, sent } = makeTmuxRecorder();
    const adapter = new ClaudeCodeAdapter({
      tmux,
      fsOps,
      lspWrapperRoot: fx.lspWrapperRoot,
      claudeConfigDir: fx.claudeConfigDir,
      sessionIdFactory: () => "33333333-3333-4333-8333-333333333334",
    });

    const result = await adapter.launchHarness(makeBinding(fx.seatCwd), {
      name: mintSessionName("build-impl@eztrack"),
    });
    expect(result.ok).toBe(true);
    expect(extractPluginDirsFromCommand(must(sent[0]))).toEqual([]);
    const settingsList = extractSettingsJsonFromCommand(must(sent[0]));
    expect(settingsList).toHaveLength(1);
    expect(must(settingsList[0])["enabledPlugins"]).toBeUndefined();
    expect(written).toEqual([]);
  });

  it("fails open with a logged warning and launches byte-identically when wrapper generation fails", async () => {
    const fx = createMarketplaceFixture({ corruptMarketplace: true });
    const warnSpy = vi.spyOn(console, "error").mockImplementation(() => { return; });
    const written: string[] = [];
    const fsOps = makeTrackedFsOps(fx.root, written);
    const { tmux, sent } = makeTmuxRecorder();
    const adapter = new ClaudeCodeAdapter({
      tmux,
      fsOps,
      lspWrapperRoot: fx.lspWrapperRoot,
      claudeConfigDir: fx.claudeConfigDir,
      sessionIdFactory: () => "44444444-4444-4444-8444-444444444444",
    });

    // Baseline command without lspWrapperRoot for byte-identical comparison
    const baseRec = makeTmuxRecorder();
    const baseAdapter = new ClaudeCodeAdapter({
      tmux: baseRec.tmux,
      fsOps: makeTrackedFsOps(fx.root, []),
      sessionIdFactory: () => "44444444-4444-4444-8444-444444444444",
    });
    await baseAdapter.launchHarness(makeBinding(fx.seatCwd), {
      name: mintSessionName("build-impl@eztrack"),
    });

    const result = await adapter.launchHarness(makeBinding(fx.seatCwd), {
      name: mintSessionName("build-impl@eztrack"),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected ok");
    expect(sent[0]).toBe(baseRec.sent[0]);
    expect(result.warnings?.some((w) => /lsp wrapper/i.test(w))).toBe(true);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringMatching(/lsp wrapper/i));
  });
});

describe("workspaces-pszz: ClaudeResumeAdapter seat LSP wrapper (classic and managed)", () => {
  it("classic resume roots enabled marketplace LSP servers at <runDir>, passes --plugin-dir, and disables only wrapped plugins", async () => {
    const fx = createMarketplaceFixture();
    const sent: string[] = [];
    const tmux = mockShellCommand(stubOf<TmuxAdapter>({
      sendText: vi.fn((_target: string, text: string) => {
        sent.push(text);
        return Promise.resolve({ ok: true as const });
      }),
      sendKeys: vi.fn(() => Promise.resolve({ ok: true as const })),
      getPaneCommand: vi.fn(() => Promise.resolve("claude")),
      capturePaneContent: vi.fn(() => Promise.resolve("Claude Code\n❯ ")),
      getPanePid: vi.fn(() => Promise.resolve(null)),
    }));
    const adapter = new ClaudeResumeAdapter(tmux, {
      settleMs: 0,
      sleep: () => Promise.resolve(),
      lspWrapperRoot: fx.lspWrapperRoot,
      claudeConfigDir: fx.claudeConfigDir,
    });

    const result = await adapter.resume(
      mintSessionName("build-impl@eztrack"),
      "claude_id",
      "resume-token-123",
      fx.seatCwd,
    );
    expect(result.ok).toBe(true);
    const cmd = must(sent[0]);
    expect(extractPluginDirsFromCommand(cmd)).toHaveLength(1);
    const settingsList = extractSettingsJsonFromCommand(cmd);
    expect(settingsList).toHaveLength(1);
    expect(must(settingsList[0])["enabledPlugins"]).toEqual({ "swift-lsp@claude-plugins-official": false });
  });

  it("managed resume passes --plugin-dir and disables only wrapped plugins in the ONE --settings JSON", async () => {
    const fx = createMarketplaceFixture();
    const { managed, recordedArgvs } = makeManagedLaunchStub(fx.claudeConfigDir);
    const tmux = mockShellCommand(stubOf<TmuxAdapter>({
      sendText: vi.fn(() => Promise.resolve({ ok: true as const })),
      sendKeys: vi.fn(() => Promise.resolve({ ok: true as const })),
      getPaneCommand: vi.fn(() => Promise.resolve("claude")),
      capturePaneContent: vi.fn(() => Promise.resolve("Claude Code\n❯ ")),
      getPanePid: vi.fn(() => Promise.resolve(null)),
    }));
    const adapter = new ClaudeResumeAdapter(tmux, {
      settleMs: 0,
      sleep: () => Promise.resolve(),
      claudeManagedLaunch: managed,
      lspWrapperRoot: fx.lspWrapperRoot,
    });

    const result = await adapter.resume(
      mintSessionName("build-impl@eztrack"),
      "claude_id",
      "resume-token-456",
      fx.seatCwd,
      "floor",
      null,
      "acceptEdits",
      mintNodeId("node-pszz"),
    );
    expect(result.ok).toBe(true);
    expect(recordedArgvs).toHaveLength(1);
    const argv = must(recordedArgvs[0]);
    expect(argv).toContain("--plugin-dir");
    const settingsIndices = argv.flatMap((v, idx) => (v === "--settings" ? [idx] : []));
    expect(settingsIndices).toHaveLength(1);
    const parsedSettings = JSON.parse(must(argv[must(settingsIndices[0]) + 1])) as Record<string, unknown>;
    expect(parsedSettings["enabledPlugins"]).toEqual({
      "swift-lsp@claude-plugins-official": false,
    });
  });

  it("resume leaves non-seat cwd unchanged and fails open with a warning on corrupt settings", async () => {
    const fx = createMarketplaceFixture({ corruptSettings: true });
    const warnSpy = vi.spyOn(console, "error").mockImplementation(() => { return; });
    const sent: string[] = [];
    const tmux = mockShellCommand(stubOf<TmuxAdapter>({
      sendText: vi.fn((_target: string, text: string) => {
        sent.push(text);
        return Promise.resolve({ ok: true as const });
      }),
      sendKeys: vi.fn(() => Promise.resolve({ ok: true as const })),
      getPaneCommand: vi.fn(() => Promise.resolve("claude")),
      capturePaneContent: vi.fn(() => Promise.resolve("Claude Code\n❯ ")),
      getPanePid: vi.fn(() => Promise.resolve(null)),
    }));
    const adapter = new ClaudeResumeAdapter(tmux, {
      settleMs: 0,
      sleep: () => Promise.resolve(),
      lspWrapperRoot: fx.lspWrapperRoot,
      claudeConfigDir: fx.claudeConfigDir,
    });

    const nonSeat = await adapter.resume(mintSessionName("op@eztrack"), "claude_id", "tok-1", fx.repoDir);
    expect(nonSeat.ok).toBe(true);
    expect(extractPluginDirsFromCommand(must(sent[0]))).toEqual([]);

    const failOpen = await adapter.resume(mintSessionName("build-impl@eztrack"), "claude_id", "tok-2", fx.seatCwd);
    expect(failOpen.ok).toBe(true);
    expect(extractPluginDirsFromCommand(must(sent[1]))).toEqual([]);
    if (!failOpen.ok) throw new Error("expected ok");
    expect(failOpen.warnings?.some((w) => /lsp wrapper/i.test(w))).toBe(true);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringMatching(/lsp wrapper/i));
  });

  it("non-Claude runtimes ignore disabledPlugins in operationalLaunchArgs", () => {
    for (const runtime of ["codex", "pi", "agy"]) {
      const base = operationalLaunchArgs(runtime, { launchPosture: "floor" });
      const withDisabled = operationalLaunchArgs(runtime, {
        launchPosture: "floor",
        disabledPlugins: ["swift-lsp@claude-plugins-official"],
      });
      expect(withDisabled).toEqual(base);
    }
  });

  it("fake-LSP harness proves rootUri=<runDir> from OpenRig's generated wrapper vs seat folder at base", async () => {
    const fx = createMarketplaceFixture();
    // Base (marketplace entry has no workspaceFolder -> server starts in seatCwd)
    const mkt = JSON.parse(
      fs.readFileSync(nodePath.join(fx.marketplaceDir, ".claude-plugin", "marketplace.json"), "utf-8"),
    ) as { plugins: { name: string; lspServers?: Record<string, { command: string; args?: string[]; workspaceFolder?: string }> }[] };
    const baseServer = must(must(must(mkt.plugins.find((p) => p.name === "swift-lsp")).lspServers)["sourcekit-lsp"]);
    const baseObserved = runFakeLspInitialize(baseServer, fx.seatCwd);
    expect(baseObserved.cwd).toBe(fx.seatCwd);
    expect(baseObserved.rootUri).toBe(pathToFileURL(fx.seatCwd).href);

    // Tip (OpenRig's generated wrapper sets literal workspaceFolder = <runDir>)
    const written: string[] = [];
    const fsOps = makeTrackedFsOps(fx.root, written);
    const { tmux, sent } = makeTmuxRecorder();
    const adapter = new ClaudeCodeAdapter({
      tmux,
      fsOps,
      lspWrapperRoot: fx.lspWrapperRoot,
      claudeConfigDir: fx.claudeConfigDir,
      sessionIdFactory: () => "55555555-5555-4555-8555-555555555555",
    });

    const result = await adapter.launchHarness(makeBinding(fx.seatCwd), {
      name: mintSessionName("build-impl@eztrack"),
    });
    expect(result.ok).toBe(true);
    const pluginDir = must(extractPluginDirsFromCommand(must(sent[0]))[0]);
    expect(pluginDir).toBeTruthy();

    const lspConfig = JSON.parse(
      fs.readFileSync(nodePath.join(pluginDir, ".lsp.json"), "utf-8"),
    ) as Record<string, { command: string; args?: string[]; workspaceFolder?: string }>;
    const tipObserved = runFakeLspInitialize(must(lspConfig["sourcekit-lsp"]), fx.seatCwd);
    expect(tipObserved.cwd).toBe(fx.repoDir);
    expect(tipObserved.rootUri).toBe(pathToFileURL(fx.repoDir).href);
  });
});
