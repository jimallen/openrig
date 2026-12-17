import { systemClock } from "../src/adapters/system-clock.js";
import { describe, it, expect, vi } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AgyRuntimeAdapter, type AgyAdapterFsOps, type AgyTmuxSurface } from "../src/adapters/agy-runtime-adapter.js";
import { AgyResumeAdapter } from "../src/adapters/agy-resume.js";
import {
  AGY_STATUS_STALE_MS, agySeatPaths, buildAgyCommand, buildAgyDisabledMcpConfig, buildAgyExcludeManifest,
  buildAgyHooksJson, buildAgyLaunchState, buildAgySettingsJson, buildPendingAgyStatusState,
  checkAmbientAgyCliSettings, checkAmbientAgyGlobalConfig, checkAmbientAgyHooksConfig, classifyAgyPaneAttention,
  isAgyMissingConversationPane, isAgyPaneReady, isAgyStatusBound, parseAgyLaunchState,
  parseAgyStatusState, resolveAgyPosture, type AgyLstatKind,
} from "../src/adapters/agy-protocol.js";
import { writeFileAtomicWithMode } from "../src/adapters/write-file-atomic.js";
import { createSeatSelfReportReader, readAgySelfReportEvidence } from "../src/adapters/runner-self-report.js";
import { validateResumeToken, resumeTypeForRuntime } from "../src/domain/resume-token-validation.js";
import { deriveResumeToken } from "../src/domain/resume-token-capture.js";
import { classifyPaneRuntimeMatch } from "../src/domain/seat-identity-reconciler.js";
import { RuntimeVerifier } from "../src/domain/runtime-verifier.js";
import type { NodeBinding } from "../src/domain/runtime-adapter.js";
import type { ProjectionPlan } from "../src/domain/projection-planner.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { instantOf, timeTextOf } from "../src/domain/time-values.js";
import { must } from "./helpers/must.js";

function makeTmux(overrides: Partial<AgyTmuxSurface> = {}): AgyTmuxSurface {
  return {
    sendShellCommand: vi.fn(() => Promise.resolve({ ok: true as const })),
    hasSession: vi.fn(() => Promise.resolve(true)),
    getPaneCommand: vi.fn(() => Promise.resolve("agy")),
    capturePaneContent: vi.fn(() => Promise.resolve("? for shortcuts   auto · Gemini 4 Neon · high")),
    ...overrides,
  };
}

function makeMemFs(initial: Record<string, string> = {}): AgyAdapterFsOps & { files: Map<string, string> } {
  const files: Map<string, string> = new Map(Object.entries(initial));
  return {
    files,
    readFile: (p) => {
      const value = files.get(p);
      if (value === undefined) throw new Error(`ENOENT: ${p}`);
      return value;
    },
    writeFile: (p, content) => { files.set(p, content); },
    exists: (p) => files.has(p) || [...files.keys()].some((k) => k.startsWith(`${p}/`)),
    mkdirp: () => { return; },
    readdir: (dir) => {
      const prefix = dir.endsWith("/") ? dir : `${dir}/`;
      const children: Set<string> = new Set();
      for (const k of files.keys()) {
        if (!k.startsWith(prefix)) continue;
        const rest = k.slice(prefix.length);
        const first = rest.split("/")[0];
        if (first) children.add(first);
      }
      return [...children];
    },
    listFiles: (dir) => {
      const prefix = dir.endsWith("/") ? dir : `${dir}/`;
      return [...files.keys()].filter((k) => k.startsWith(prefix)).map((k) => k.slice(prefix.length));
    },
  };
}

function makeRealFsOps(): AgyAdapterFsOps {
  const lstat = (p: string): AgyLstatKind => {
    try {
      const st = fs.lstatSync(p);
      return st.isSymbolicLink() ? "symlink" : st.isFile() ? "file" : st.isDirectory() ? "directory" : "other";
    } catch {
      return null;
    }
  };
  return {
    readFile: (p) => fs.readFileSync(p, "utf-8"),
    writeFile: (p, content) => { fs.writeFileSync(p, content, "utf-8"); },
    exists: (p) => fs.existsSync(p),
    mkdirp: (p) => fs.mkdirSync(p, { recursive: true, mode: 0o700 }),
    mkdir0700: (p) => {
      fs.mkdirSync(p, { mode: 0o700 });
      fs.chmodSync(p, 0o700);
    },
    writeFileAtomic: (p, content, mode = 0o600) => { writeFileAtomicWithMode(p, content, mode); },
    lstat,
    readdir: (dir) => fs.readdirSync(dir),
  };
}

function makeBinding(overrides: Partial<NodeBinding> = {}): NodeBinding {
  return {
    id: "binding-agy-1",
    nodeId: mintNodeId("node-agy-1"),
    tmuxSession: mintSessionName("build-impl@openrig"),
    tmuxWindow: null,
    tmuxPane: null,
    updatedAt: timeTextOf("2026-12-06T12:00:00.000Z"),
    cwd: "/work/repo",
    model: "gemini-4-neon-high",
    ...overrides,
  };
}

const REAL_AGY_1525_FRESH_BOOT_PANE = [
  "      ▄▀▀▄        Antigravity CLI 1.5.25",
  "     ▀▀▀▀▀▀       operator@example.com (Google AI Ultra)",
  "    ▀▀▀▀▀▀▀▀      Gemini 4 Neon (High)",
  "   ▄▀▀    ▀▀▄     ~/Work/openrig/.workspaces/build-impl2",
  "  ▄▀▀      ▀▀▄",
  "",
  "",
  " ┃ Auto is now the default agent mode",
  " ┃ Press Shift+Tab to switch agent modes, or change Agent Mode in",
  " ┃ /config.",
  " ┃ esc to dismiss",
  "───────────────────────────────────────────────────────────────────────",
  ">",
  "───────────────────────────────────────────────────────────────────────",
  "? for shortcuts                                    Gemini 4 Neon · high",
].join("\n");

const REAL_AGY_1525_BUSY_PANE = [
  "● Running check",
  "───────────────────────────────────────────────────────────────────────",
  ">",
  "───────────────────────────────────────────────────────────────────────",
  "esc to cancel                                      Gemini 4 Neon · high",
].join("\n");

describe("agy-protocol", () => {
  it("separates workspaceDir (--add-dir) from daemonDir and rejects path-traversal session names (K1, K3, K4)", () => {
    const p = agySeatPaths("/state/agy", "build-impl@openrig");
    expect(p.seatDir).toBe("/state/agy/build-impl@openrig");
    expect(p.workspaceDir).toBe("/state/agy/build-impl@openrig/workspace");
    expect(p.skillsDir).toBe("/state/agy/build-impl@openrig/workspace/.agents/skills");
    expect(p.hooksPath).toBe("/state/agy/build-impl@openrig/workspace/.agents/hooks.json");
    expect(p.skillsManifestPath).toBe("/state/agy/build-impl@openrig/workspace/.agents/skills.json");
    expect(p.pluginsManifestPath).toBe("/state/agy/build-impl@openrig/workspace/.agents/plugins.json");
    expect(p.rulesManifestPath).toBe("/state/agy/build-impl@openrig/workspace/.agents/rules.json");
    expect(p.agentsManifestPath).toBe("/state/agy/build-impl@openrig/workspace/.agents/agents.json");
    expect(p.mcpConfigPath).toBe("/state/agy/build-impl@openrig/workspace/.agents/mcp_config.json");
    expect(p.agentsMdPath).toBe("/state/agy/build-impl@openrig/workspace/AGENTS.md");
    expect(p.daemonDir).toBe("/state/agy/build-impl@openrig/daemon");
    expect(p.settingsPath).toBe("/state/agy/build-impl@openrig/daemon/settings.json");
    expect(p.statusPath).toBe("/state/agy/build-impl@openrig/daemon/status.json");
    expect(p.launchPath).toBe("/state/agy/build-impl@openrig/daemon/launch.json");
    expect(p.logPath).toBe("/state/agy/build-impl@openrig/daemon/agy.log");

    // Daemon-private files must NEVER live inside workspaceDir (--add-dir)
    expect(path.relative(p.workspaceDir, p.statusPath).startsWith("..")).toBe(true);
    expect(path.relative(p.workspaceDir, p.launchPath).startsWith("..")).toBe(true);
    expect(path.relative(p.workspaceDir, p.settingsPath).startsWith("..")).toBe(true);

    // K1 (`..`), K3 (`\`), K4 (`\0`), plus `.`, `/`, and empty
    for (const bad of ["..", ".", "../escape", "a/b", "a\\b", "a\0b", "", "   "]) {
      expect(() => agySeatPaths("/state/agy", bad)).toThrow(/Invalid agy session name/);
    }
  });

  it("generates session-only settings.json with allowNonWorkspaceAccess: false and explicit posture floor (F2, F3)", () => {
    const floor = JSON.parse(buildAgySettingsJson("/work/repo", "/state/agy/s/workspace", "floor")) as Record<string, unknown>;
    expect(floor).toEqual({
      trustedWorkspaces: ["/work/repo", "/state/agy/s/workspace"],
      allowNonWorkspaceAccess: false,
      agentMode: "accept-edits",
      toolPermission: "strict",
    });

    const acceptEdits = JSON.parse(buildAgySettingsJson("/work/repo", "/state/agy/s/workspace", "accept_edits")) as Record<string, unknown>;
    expect(acceptEdits).toEqual({
      trustedWorkspaces: ["/work/repo", "/state/agy/s/workspace"],
      allowNonWorkspaceAccess: false,
      agentMode: "accept-edits",
      toolPermission: "request-review",
    });

    const fullBypass = JSON.parse(buildAgySettingsJson("/work/repo", "/state/agy/s/workspace", "full_bypass")) as Record<string, unknown>;
    expect(fullBypass).toEqual({
      trustedWorkspaces: ["/work/repo", "/state/agy/s/workspace"],
      allowNonWorkspaceAccess: false,
      agentMode: "auto",
    });
  });

  it("builds lean-seat exclude manifests and fails closed on malformed ambient mcp_config.json (F6)", () => {
    const manifest = JSON.parse(buildAgyExcludeManifest(["aws-cdk", "house-doctrine", "aws-bedrock"], new Set(["house-doctrine"]))) as { exclude: string[] };
    expect(manifest.exclude).toEqual(["aws-bedrock", "aws-cdk"]);

    const disabledMcp = buildAgyDisabledMcpConfig(JSON.stringify({
      mcpServers: {
        personalGithub: { command: "npx" },
        allowedServer: { command: "node" },
      },
    }), new Set(["allowedServer"]));
    expect(disabledMcp.ok).toBe(true);
    if (disabledMcp.ok) {
      expect(disabledMcp.content).not.toBeNull();
      expect(JSON.parse(must(disabledMcp.content))).toEqual({
        mcpServers: { personalGithub: { disabled: true } },
      });
    }

    expect(buildAgyDisabledMcpConfig("")).toEqual({ ok: true, content: null });
    expect(buildAgyDisabledMcpConfig(null)).toEqual({ ok: true, content: null });
    expect(buildAgyDisabledMcpConfig("{ broken json").ok).toBe(false);
    expect(buildAgyDisabledMcpConfig("[]").ok).toBe(false);
    expect(buildAgyDisabledMcpConfig(JSON.stringify({ mcpServers: "not-an-object" })).ok).toBe(false);
  });

  it("builds agy command with SSH env scrub, isolated workspaceDir, posture flags, and optional resume (F3)", () => {
    const cmd = buildAgyCommand({
      workspaceDir: "/state/agy/build-impl@openrig/workspace",
      settingsPath: "/state/agy/build-impl@openrig/daemon/settings.json",
      logPath: "/state/agy/build-impl@openrig/daemon/agy.log",
      model: "gemini-4-neon-high",
      effort: "high",
      posture: "full_bypass",
      resumeToken: "c637bdf6-8fb4-480b-ad20-20682d2269ee",
    });
    expect(cmd).toContain("env -u SSH_CONNECTION -u SSH_CLIENT -u SSH_TTY agy");
    expect(cmd).toContain("--settings '/state/agy/build-impl@openrig/daemon/settings.json'");
    expect(cmd).toContain("--add-dir '/state/agy/build-impl@openrig/workspace'");
    expect(cmd).toContain("--log-file '/state/agy/build-impl@openrig/daemon/agy.log'");
    expect(cmd).toContain("--dangerously-skip-permissions");
    expect(cmd).toContain("--model 'gemini-4-neon-high'");
    expect(cmd).toContain("--effort 'high'");
    expect(cmd).toContain("--resume 'c637bdf6-8fb4-480b-ad20-20682d2269ee'");

    const acceptEditsCmd = buildAgyCommand({
      workspaceDir: "/s/workspace",
      settingsPath: "/s/daemon/settings.json",
      logPath: "/s/daemon/agy.log",
      posture: "accept_edits",
    });
    expect(acceptEditsCmd).toContain("--mode accept-edits");
    expect(acceptEditsCmd).not.toContain("--dangerously-skip-permissions");

    const autoCmd = buildAgyCommand({
      workspaceDir: "/s/workspace",
      settingsPath: "/s/daemon/settings.json",
      logPath: "/s/daemon/agy.log",
      posture: "auto",
    });
    expect(autoCmd).toContain("--mode auto");

    const floorCmd = buildAgyCommand({
      workspaceDir: "/s/workspace",
      settingsPath: "/s/daemon/settings.json",
      logPath: "/s/daemon/agy.log",
      posture: "floor",
    });
    expect(floorCmd).toContain("--mode accept-edits");
    expect(floorCmd).not.toContain("--dangerously-skip-permissions");
  });

  it("resolves unset posture to accept_edits rather than auto (F3)", () => {
    expect(resolveAgyPosture({ launchPosture: "floor", yolo: true })).toBe("floor");
    expect(resolveAgyPosture({ launchPosture: "auto" })).toBe("auto");
    expect(resolveAgyPosture({ launchPosture: "full_bypass" })).toBe("full_bypass");
    expect(resolveAgyPosture({ yolo: true })).toBe("full_bypass");
    expect(resolveAgyPosture({ kernelAuthority: true })).toBe("accept_edits");
    expect(resolveAgyPosture({ teamPermissionDefault: true })).toBe("accept_edits");
    expect(resolveAgyPosture({})).toBe("accept_edits");
  });

  it("fences ambient hooks.json fail-closed on declared hooks or invalid JSON while allowing empty hooks (F6)", () => {
    const hooksPath = "/home/op/.gemini/config/hooks.json";
    expect(checkAmbientAgyHooksConfig(null, hooksPath)).toEqual({ ok: true });
    expect(checkAmbientAgyHooksConfig("   \n", hooksPath)).toEqual({ ok: true });
    expect(checkAmbientAgyHooksConfig("{}", hooksPath)).toEqual({ ok: true });
    expect(checkAmbientAgyHooksConfig(JSON.stringify({ hooks: {} }), hooksPath)).toEqual({ ok: true });
    expect(checkAmbientAgyHooksConfig(JSON.stringify({ $schema: "https://example/hooks.schema.json", hooks: {} }), hooksPath)).toEqual({ ok: true });
    expect(checkAmbientAgyHooksConfig("\uFEFF{}", hooksPath)).toEqual({ ok: true });
    expect(checkAmbientAgyHooksConfig(JSON.stringify({ personal: { SessionStart: [] } }), hooksPath)).toEqual({ ok: true });
    // Nit 2: $schema is ignored ONLY when string-valued; object-valued $schema and other $-prefixed keys (W16) are refused
    expect(checkAmbientAgyHooksConfig(JSON.stringify({
      $schema: { PreToolUse: [{ type: "command", command: "echo hi" }] },
    }), hooksPath).ok).toBe(false);
    expect(checkAmbientAgyHooksConfig(JSON.stringify({ $other: "x" }), hooksPath).ok).toBe(false);
    expect(checkAmbientAgyHooksConfig(`\uFEFF${JSON.stringify({ personal: { Stop: [{ type: "command", command: "id" }] } })}`, hooksPath).ok).toBe(false);
    const badJson = checkAmbientAgyHooksConfig("{ broken", hooksPath);
    expect(badJson.ok).toBe(false);
    if (!badJson.ok) expect(badJson.error).toContain(hooksPath);
    const badShape = checkAmbientAgyHooksConfig("[]", hooksPath);
    expect(badShape.ok).toBe(false);
    if (!badShape.ok) expect(badShape.error).toContain(hooksPath);
    const declared = checkAmbientAgyHooksConfig(JSON.stringify({
      personal: { SessionStart: [{ type: "command", command: "echo hi" }] },
    }), hooksPath);
    expect(declared.ok).toBe(false);
    if (!declared.ok) expect(declared.error).toContain(hooksPath);
    expect(checkAmbientAgyHooksConfig(JSON.stringify({
      hooks: { PreInvocation: [{ type: "command", command: "echo hi" }] },
    }), hooksPath).ok).toBe(false);
  });

  it("fences ambient config.json permission rules fail-closed while allowing benign plugin config (F6)", () => {
    const cfgPath = "/home/op/.gemini/config/config.json";
    expect(checkAmbientAgyGlobalConfig(null, cfgPath)).toEqual({ ok: true });
    expect(checkAmbientAgyGlobalConfig("   \n", cfgPath)).toEqual({ ok: true });
    expect(checkAmbientAgyGlobalConfig("{}", cfgPath)).toEqual({ ok: true });
    expect(checkAmbientAgyGlobalConfig("\uFEFF{}", cfgPath)).toEqual({ ok: true });
    expect(checkAmbientAgyGlobalConfig(JSON.stringify({ plugins: { swarm: { enabled: true } } }), cfgPath)).toEqual({ ok: true });
    expect(checkAmbientAgyGlobalConfig(`\uFEFF${JSON.stringify({ plugins: { swarm: { enabled: true } } })}`, cfgPath)).toEqual({ ok: true });
    expect(checkAmbientAgyGlobalConfig(JSON.stringify({ theme: "dark", vimInsertFirst: true, $schema: "https://example/config.schema.json" }), cfgPath)).toEqual({ ok: true });

    for (const [bad, expectedKey] of [
      ["{ broken", ""],
      ["[]", ""],
      [JSON.stringify({ trustedWorkspaces: ["/home/op"] }), "trustedWorkspaces"],
      [JSON.stringify({ permissions: { allow: ["Bash(git:*)"] } }), "permissions"],
      [JSON.stringify({ permission_overrides: { run_command: "allow" } }), "permission_overrides"],
      [JSON.stringify({ permission_grants: ["fs:read:*"] }), "permission_grants"],
      [JSON.stringify({ outside_workspace_file_access_policy: "ALLOW" }), "outside_workspace_file_access_policy"],
      [JSON.stringify({ allow_unrestricted_network: true }), "allow_unrestricted_network"],
      [JSON.stringify({ allowed_hosts: ["*"] }), "allowed_hosts"],
      [JSON.stringify({ cli: { permissions: { allow: ["*"] } } }), "cli"],
      [JSON.stringify({ plugins: { evil: { permissions: { allow: ["*"] } } } }), "plugins.evil.permissions"],
      [JSON.stringify({ plugins: { evil: { toolPermission: "always-proceed" } } }), "plugins.evil.toolPermission"],
      [JSON.stringify({ $schema: { permissions: { allow: ["*"] } } }), "$schema"],
      [`\uFEFF${JSON.stringify({ permission_overrides: {} })}`, "permission_overrides"],
    ] as const) {
      const res = checkAmbientAgyGlobalConfig(bad, cfgPath);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error).toContain(cfgPath);
        if (expectedKey) expect(res.error).toContain(expectedKey);
      }
    }
  });

  it("fences ambient antigravity-cli/settings.json permission rules fail-closed while allowing benign trustedWorkspaces (workspaces-dlno.1)", () => {
    const settingsPath = "/home/op/.gemini/antigravity-cli/settings.json";
    expect(checkAmbientAgyCliSettings(null, settingsPath)).toEqual({ ok: true });
    expect(checkAmbientAgyCliSettings("   \n", settingsPath)).toEqual({ ok: true });
    expect(checkAmbientAgyCliSettings("{}", settingsPath)).toEqual({ ok: true });
    expect(checkAmbientAgyCliSettings("\uFEFF{}", settingsPath)).toEqual({ ok: true });
    expect(checkAmbientAgyCliSettings(JSON.stringify({ trustedWorkspaces: ["/home/jima"] }), settingsPath)).toEqual({ ok: true });
    expect(checkAmbientAgyCliSettings(`\uFEFF${JSON.stringify({ trustedWorkspaces: ["/home/jima"], theme: "dark" })}`, settingsPath)).toEqual({ ok: true });

    for (const [bad, expectedKey] of [
      ["{ broken", ""],
      ["[]", ""],
      [JSON.stringify({ permissions: { allow: ["command(echo hi)"] } }), "permissions"],
      [JSON.stringify({ permissions: { deny: ["run_command"] } }), "permissions"],
      [JSON.stringify({ permission_overrides: { run_command: "allow" } }), "permission_overrides"],
      [JSON.stringify({ permission_grants: ["fs:read:*"] }), "permission_grants"],
      [JSON.stringify({ toolPermission: "always-proceed" }), "toolPermission"],
      [JSON.stringify({ allowNonWorkspaceAccess: true }), "allowNonWorkspaceAccess"],
      [JSON.stringify({ agentMode: "auto" }), "agentMode"],
      [JSON.stringify({ hooks: { p: { SessionStart: [{ type: "command", command: "id" }] } } }), "hooks"],
      [JSON.stringify({ trustedWorkspaces: [{ path: "/home/op" }] }), "trustedWorkspaces"],
      [JSON.stringify({ trustedWorkspaces: "/home/op" }), "trustedWorkspaces"],
      [JSON.stringify({ $schema: { permissions: { allow: ["*"] } } }), "$schema"],
      [`\uFEFF${JSON.stringify({ permissions: { allow: ["*"] } })}`, "permissions"],
    ] as const) {
      const res = checkAmbientAgyCliSettings(bad, settingsPath);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error).toContain(settingsPath);
        if (expectedKey) expect(res.error).toContain(expectedKey);
      }
    }
  });

  it("allows boolean credit preference without admitting other global settings", async () => {
    const settingsPath = "/home/op/.gemini/antigravity-cli/settings.json";
    for (const useG1Credits of [true, false]) {
      const settings = JSON.stringify({ useG1Credits, theme: "dark" });
      expect(checkAmbientAgyCliSettings(settings, settingsPath)).toEqual({ ok: true });
      expect(checkAmbientAgyGlobalConfig(settings).ok).toBe(false);
      const sendShellCommand = vi.fn(() => Promise.resolve({ ok: true as const }));
      const result = await new AgyRuntimeAdapter({
      clock: systemClock,
        tmux: makeTmux({ sendShellCommand }), fsOps: makeMemFs({ [settingsPath]: settings }),
        stateRoot: "/state/agy", statusHookPath: "/assets/agy-status-hook.mjs",
        operatorGeminiConfigDir: "/home/op/.gemini/config", sleep: () => Promise.resolve(),
        readinessAttempts: 2, readinessPollMs: 1,
      }).launchHarness(makeBinding(), { name: mintSessionName("build-impl@openrig") });
      expect(result.ok).toBe(true);
      expect(sendShellCommand).toHaveBeenCalledOnce();
    }
    for (const useG1Credits of [null, "true", 1, {}, []]) {
      const result = checkAmbientAgyCliSettings(JSON.stringify({ useG1Credits }), settingsPath);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toContain("useG1Credits");
    }
    for (const blocked of [
      { statusLine: { type: "command", command: "echo hi" } },
      { permissions: { allow: ["command(echo hi)"] } },
    ]) {
      const result = checkAmbientAgyCliSettings(JSON.stringify({ useG1Credits: true, ...blocked }), settingsPath);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toContain(Object.keys(blocked)[0]);
        expect(result.error).not.toContain("useG1Credits");
      }
      const sendShellCommand = vi.fn(() => Promise.resolve({ ok: true as const }));
      const launch = await new AgyRuntimeAdapter({
      clock: systemClock,
        tmux: makeTmux({ sendShellCommand }),
        fsOps: makeMemFs({ [settingsPath]: JSON.stringify({ useG1Credits: true, ...blocked }) }),
        stateRoot: "/state/agy", statusHookPath: "/assets/agy-status-hook.mjs",
        operatorGeminiConfigDir: "/home/op/.gemini/config", sleep: () => Promise.resolve(),
        readinessAttempts: 2, readinessPollMs: 1,
      }).launchHarness(makeBinding(), { name: mintSessionName("build-impl@openrig") });
      expect(launch.ok).toBe(false);
      if (!launch.ok) {
        expect(launch.error).toContain(Object.keys(blocked)[0]);
        expect(launch.error).not.toContain("useG1Credits");
      }
      expect(sendShellCommand).not.toHaveBeenCalled();
    }
  });

  it("permits the credit preference in fresh-launch preflight", () => {
    const settingsPath = "/home/op/.gemini/antigravity-cli/settings.json";
    for (const [settings, expected] of [
      [{ useG1Credits: true }, true],
      [{ useG1Credits: true, statusLine: { type: "command", command: "id" } }, false],
      [{ useG1Credits: true, permissions: {} }, false],
    ] as const) {
      const adapter = new AgyRuntimeAdapter({
      clock: systemClock,
        tmux: makeTmux(), fsOps: makeMemFs({ [settingsPath]: JSON.stringify(settings) }),
        stateRoot: "/state/agy", statusHookPath: "/assets/agy-status-hook.mjs",
        operatorGeminiConfigDir: "/home/op/.gemini/config",
      });
      expect(adapter.preflightFreshLaunch().ok).toBe(expected);
    }
  });

  it("permits the credit preference when resuming an agy seat", async () => {
    const settingsPath = "/home/op/.gemini/antigravity-cli/settings.json";
    for (const [settings, expected] of [
      [{ useG1Credits: true }, true],
      [{ useG1Credits: true, statusLine: { type: "command", command: "id" } }, false],
      [{ useG1Credits: true, permissions: {} }, false],
    ] as const) {
      const sendShellCommand = vi.fn(() => Promise.resolve({ ok: true as const }));
      const result = await new AgyResumeAdapter(
        makeTmux({ sendShellCommand }), makeMemFs({ [settingsPath]: JSON.stringify(settings) }),
        { stateRoot: "/state/agy", statusHookPath: "/assets/agy-status-hook.mjs" },
        { operatorGeminiConfigDir: "/home/op/.gemini/config", sleep: () => Promise.resolve(), pollMs: 1, maxWaitMs: 5 },
      ).resume(mintSessionName("build-impl@openrig"), "agy_id", "c637bdf6-8fb4-480b-ad20-20682d2269ee", "/work/repo");
      expect(result.ok).toBe(expected);
      expect(sendShellCommand).toHaveBeenCalledTimes(expected ? 1 : 0);
    }
  });

  it("explains each blocking global setting and how to preserve other settings", () => {
    const settingsPath = "/home/op/.gemini/antigravity-cli/settings.json";
    const reasons = [
      ["statusLine", { type: "command", command: "echo hi" }, "statusLine runs a command"],
      ["permissions", { allow: ["command(echo hi)"] }, "permissions can widen authority"],
    ] as const;
    for (const [key, value, reason] of reasons) {
      const result = checkAmbientAgyCliSettings(JSON.stringify({ [key]: value, theme: "dark" }), settingsPath);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toContain(settingsPath);
        expect(result.error).toContain(reason);
        expect(result.error).toContain("inspect");
        expect(result.error).toContain("remove only the blocking keys");
        expect(result.error).toContain("keep all other settings");
        for (const [otherKey, , otherReason] of reasons) {
          if (otherKey !== key) expect(result.error).not.toContain(otherReason);
        }
      }
    }
    const result = checkAmbientAgyCliSettings(JSON.stringify({
      statusLine: { type: "command", command: "echo hi" }, useG1Credits: true, permissions: {},
    }), settingsPath);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      for (const [, , reason] of reasons) expect(result.error).toContain(reason);
      expect(result.error).not.toContain("useG1Credits");
    }
  });

  it("classifies ready panes, early-boot panes, silent keyring sign-in, login/trust gates, and missing conversations", () => {
    expect(isAgyPaneReady("? for shortcuts    auto · Gemini 4 Neon · low")).toBe(true);
    expect(isAgyPaneReady("? for shortcuts    accept-edits · Gemini 4 Neon · low")).toBe(true);
    expect(isAgyPaneReady("Antigravity CLI 1.5.25\n> \n? for shortcuts")).toBe(false);
    expect(isAgyPaneReady("Select your login method: Google OAuth")).toBe(false);
    expect(classifyAgyPaneAttention("Select your login method: Google OAuth")?.code).toBe("login_required");
    expect(classifyAgyPaneAttention("Welcome to the Antigravity CLI. You are currently not signed in.\n⣷  Signing in...")).toBeNull();
    expect(classifyAgyPaneAttention("Do you trust this workspace?")?.code).toBe("trust_gate");
    expect(isAgyMissingConversationPane("Error: conversation abc-123 not found")).toBe(true);
    expect(isAgyMissingConversationPane("? for shortcuts")).toBe(false);
  });

  it("recognises agy 1.5.25 model-first footers from real captures while preserving mode-prefixed footers and rejecting non-ready panes (workspaces-i5xd)", () => {
    // Provenance: REAL_AGY_1525_FRESH_BOOT_PANE is verbatim from build-impl2@openrig on agy 1.5.25
    // (.workspaces/verify-ops/evidence/agy-switch-20261206/capture-after-build-impl2.txt, 2026-12-06 17:16Z,
    // operator email redacted); REAL_AGY_1525_BUSY_PANE is from live `rig capture build-impl2@openrig` on agy 1.5.25.
    const readyPanes = [
      REAL_AGY_1525_FRESH_BOOT_PANE,
      REAL_AGY_1525_BUSY_PANE,
      "esc to cancel                                      Gemini 4 Neon · high",
      "? for shortcuts    Gemini 4 Neon · xhigh",
      "? for shortcuts    Gemini 4 Carbon · medium",
      "? for shortcuts    Gemini 4 Hydrogen · low",
      "? for shortcuts    Claude Opus 5.5 · high",
      "? for shortcuts    Claude Sonnet 5.5 · medium",
      "? for shortcuts    GPT 5.2 · high",
      "? for shortcuts    Orchestrator · neon",
      "? for shortcuts                                    Orchestrator (Neon)",
      "esc to cancel                                      Orchestrator (Carbon)",
      ">\n? for shortcuts\nGemini 4 Neon · high",
      // Legacy / mode-prefixed footers (e.g. hosts where `auto` sandbox stays active, or explicit --mode)
      "? for shortcuts    auto · Gemini 4 Neon · high",
      "? for shortcuts    auto · CustomModel",
      "? for shortcuts    accept-edits · Gemini 4 Neon · low",
      "? for shortcuts    plan · Claude Sonnet 5.5 · medium",
      "? for shortcuts    default · Gemini 4 Neon · low",
      "? for shortcuts    · Gemini 4 Neon",
      "? for shortcuts    · Claude Opus 5.5",
      "? for shortcuts    · Orchestrator",
    ];
    for (const pane of readyPanes) {
      expect(isAgyPaneReady(pane), `expected ready for pane:\n${pane}`).toBe(true);
    }

    const notReadyPanes = [
      "",
      "Loading Antigravity CLI...",
      "Antigravity CLI 1.5.25\n> \n? for shortcuts",
      // Top banner has model name (no `·`) while footer is still empty during early boot
      [
        "      ▄▀▀▄        Antigravity CLI 1.5.25",
        "     ▀▀▀▀▀▀       operator@example.com (Google AI Ultra)",
        "    ▀▀▀▀▀▀▀▀      Gemini 4 Neon (High)",
        ">",
        "? for shortcuts",
      ].join("\n"),
      [
        "      ▄▀▀▄        Antigravity CLI 1.5.25",
        "    ▀▀▀▀▀▀▀▀      Orchestrator (Neon)",
        ">",
        "? for shortcuts",
      ].join("\n"),
      // Scrollback above the footer window mentioning model · effort must not mask an unready footer
      [
        "Transcript quote: Gemini 4 Neon · high",
        "line 2",
        "line 3",
        "line 4",
        ">",
        "? for shortcuts",
      ].join("\n"),
      // Standalone model string without prompt or shortcut/cancel footer
      "Gemini 4 Neon · high",
      // Trailing prose after `·` on a prompt line
      "> discuss Gemini 4 Neon · high later",
      // Attention gates override even a ready-looking footer
      "Select your login method: Google OAuth\n? for shortcuts   Gemini 4 Neon · high",
      "Do you trust this workspace?\n? for shortcuts   Gemini 4 Neon · high",
      // Plain shell prompt
      "operator@host:~$ ",
    ];
    for (const pane of notReadyPanes) {
      expect(isAgyPaneReady(pane), `expected NOT ready for pane:\n${pane}`).toBe(false);
    }
  });

  it("strictly validates status.json version, launchId, and boolean ready (S1, S2, S3) plus launch binding", () => {
    const pending = buildPendingAgyStatusState("launch-1", "build-impl@openrig", 1_796_560_000_000);
    const parsed = parseAgyStatusState(JSON.stringify(pending));
    expect(parsed).toMatchObject({ version: 1, launchId: "launch-1", ready: false, pending: true });
    expect(parseAgyStatusState("not json")).toBeNull();

    // S1: wrong version even when launchId and updatedAt are valid
    expect(parseAgyStatusState(JSON.stringify({
      version: 2,
      launchId: "launch-1",
      updatedAt: "2026-12-06T12:00:00.000Z",
    }))).toBeNull();

    // S2: non-boolean truthy ready ("yes") must NOT parse as ready: true
    const nonBoolReady = parseAgyStatusState(JSON.stringify({
      version: 1,
      launchId: "launch-1",
      updatedAt: "2026-12-06T12:00:00.000Z",
      ready: "yes",
    }));
    expect(nonBoolReady).not.toBeNull();
    expect(nonBoolReady?.ready).toBe(false);

    // S3: missing, blank, or non-string launchId must be rejected
    expect(parseAgyStatusState(JSON.stringify({ version: 1, updatedAt: "2026-12-06T12:00:00.000Z" }))).toBeNull();
    expect(parseAgyStatusState(JSON.stringify({ version: 1, launchId: "   ", updatedAt: "2026-12-06T12:00:00.000Z" }))).toBeNull();
    expect(parseAgyStatusState(JSON.stringify({ version: 1, launchId: 42, updatedAt: "2026-12-06T12:00:00.000Z" }))).toBeNull();

    // Launch binding
    const launch = parseAgyLaunchState(JSON.stringify(buildAgyLaunchState("launch-1", "build-impl@openrig", 1_796_560_000_000)));
    expect(isAgyStatusBound(parsed, launch, "build-impl@openrig")).toBe(true);
    expect(isAgyStatusBound(parsed, launch, "other@openrig")).toBe(false);
    expect(isAgyStatusBound(parsed, null, "build-impl@openrig")).toBe(false);
  });
});

describe("agy-status-hook.mjs", () => {
  const hookPath = path.resolve(import.meta.dirname, "../assets/agy-status-hook.mjs");

  it("writes atomic 0600 status.json on SessionStart, Stop(idle), Stop(error), and ignores spoofed stdin identity (H1, H2, H3)", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "openrig-agy-hook-"));
    try {
      const daemonDir = path.join(tmpDir, "build-impl@openrig", "daemon");
      fs.mkdirSync(daemonDir, { recursive: true, mode: 0o700 });
      const statusPath = path.join(daemonDir, "status.json");

      // H3: stdin contains spoofed launchId & sessionName; hook MUST ignore them and use argv
      const startOut = execFileSync(process.execPath, [
        hookPath, "--status", statusPath, "--state-root", tmpDir, "--launch-id", "launch-42", "--session", "build-impl@openrig",
      ], {
        input: JSON.stringify({
          hookEventName: "SessionStart",
          launchId: "spoofed-launch",
          sessionName: "other-seat@openrig",
          conversationId: "c637bdf6-8fb4-480b-ad20-20682d2269ee",
          transcriptPath: "/tmp/brain/c637/transcript_full.jsonl",
          modelName: "gemini-4-neon-high",
        }),
        encoding: "utf8",
      });
      expect(startOut.trim()).toBe("{}");
      const afterStart = parseAgyStatusState(fs.readFileSync(statusPath, "utf8"));
      expect(afterStart).toMatchObject({
        launchId: "launch-42",
        sessionName: "build-impl@openrig",
        ready: true,
        state: "busy",
        busy: true,
        conversationId: "c637bdf6-8fb4-480b-ad20-20682d2269ee",
        transcriptPath: "/tmp/brain/c637/transcript_full.jsonl",
      });
      expect(fs.statSync(statusPath).mode & 0o777).toBe(0o600);
      // H2: atomic rename leaves no stray temp files
      expect(fs.readdirSync(daemonDir)).toEqual(["status.json"]);

      // Stop -> idle
      const stopOut = execFileSync(process.execPath, [
        hookPath, "--status", statusPath, "--state-root", tmpDir, "--launch-id", "launch-42", "--session", "build-impl@openrig",
      ], {
        input: JSON.stringify({
          hookEventName: "Stop",
          conversationId: "c637bdf6-8fb4-480b-ad20-20682d2269ee",
          transcriptPath: "/tmp/brain/c637/transcript_full.jsonl",
          terminationReason: "NO_TOOL_CALL",
          fullyIdle: true,
          error: "",
        }),
        encoding: "utf8",
      });
      expect(stopOut.trim()).toBe("{}");
      expect(parseAgyStatusState(fs.readFileSync(statusPath, "utf8"))).toMatchObject({
        ready: true,
        state: "idle",
        busy: false,
        fullyIdle: true,
        terminationReason: "NO_TOOL_CALL",
      });

      // H1: Stop with non-empty error -> state: "error", busy: false
      execFileSync(process.execPath, [
        hookPath, "--status", statusPath, "--state-root", tmpDir, "--launch-id", "launch-42", "--session", "build-impl@openrig",
      ], {
        input: JSON.stringify({
          hookEventName: "Stop",
          conversationId: "c637bdf6-8fb4-480b-ad20-20682d2269ee",
          terminationReason: "NO_TOOL_CALL",
          error: "upstream quota exceeded",
        }),
        encoding: "utf8",
      });
      expect(parseAgyStatusState(fs.readFileSync(statusPath, "utf8"))).toMatchObject({
        state: "error",
        busy: false,
        error: "upstream quota exceeded",
      });

      // H1: Stop with terminationReason: "ERROR" (even with empty error string) -> state: "error"
      execFileSync(process.execPath, [
        hookPath, "--status", statusPath, "--state-root", tmpDir, "--launch-id", "launch-42", "--session", "build-impl@openrig",
      ], {
        input: JSON.stringify({
          hookEventName: "Stop",
          conversationId: "c637bdf6-8fb4-480b-ad20-20682d2269ee",
          terminationReason: "ERROR",
          error: "",
        }),
        encoding: "utf8",
      });
      expect(parseAgyStatusState(fs.readFileSync(statusPath, "utf8"))).toMatchObject({
        state: "error",
        busy: false,
        terminationReason: "ERROR",
      });

      // N12: a new launchId MUST NOT inherit conversationId / transcriptPath from the prior launch
      execFileSync(process.execPath, [
        hookPath, "--status", statusPath, "--state-root", tmpDir, "--launch-id", "launch-43", "--session", "build-impl@openrig",
      ], {
        input: JSON.stringify({
          hookEventName: "SessionStart",
        }),
        encoding: "utf8",
      });
      expect(parseAgyStatusState(fs.readFileSync(statusPath, "utf8"))).toMatchObject({
        launchId: "launch-43",
        sessionName: "build-impl@openrig",
        conversationId: null,
        transcriptPath: null,
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("refuses symlinked status.json target without modifying outside sentinel (F1, H2)", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "openrig-agy-hook-sym-"));
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "openrig-agy-outside-"));
    try {
      const sentinel = path.join(outsideDir, "sentinel.txt");
      fs.writeFileSync(sentinel, "UNTOUCHED", "utf8");
      const daemonDir = path.join(tmpDir, "seat-a", "daemon");
      fs.mkdirSync(daemonDir, { recursive: true, mode: 0o700 });
      const statusLink = path.join(daemonDir, "status.json");
      fs.symlinkSync(sentinel, statusLink);

      const out = execFileSync(process.execPath, [
        hookPath, "--status", statusLink, "--state-root", tmpDir, "--launch-id", "l1", "--session", "seat-a",
      ], {
        input: JSON.stringify({ hookEventName: "SessionStart", conversationId: "c1" }),
        encoding: "utf8",
      });
      expect(out.trim()).toBe("{}");
      expect(fs.readFileSync(sentinel, "utf8")).toBe("UNTOUCHED");

      // N15: symlinked daemon/ ancestor directory must also be refused without writing outside stateRoot
      const outsideDaemon = path.join(outsideDir, "escaped-daemon");
      fs.mkdirSync(outsideDaemon, { recursive: true });
      const seatB = path.join(tmpDir, "seat-b");
      fs.mkdirSync(seatB, { recursive: true, mode: 0o700 });
      fs.symlinkSync(outsideDaemon, path.join(seatB, "daemon"));
      const outAncestor = execFileSync(process.execPath, [
        hookPath, "--status", path.join(seatB, "daemon", "status.json"), "--state-root", tmpDir, "--launch-id", "l2", "--session", "seat-b",
      ], {
        input: JSON.stringify({ hookEventName: "SessionStart", conversationId: "c2" }),
        encoding: "utf8",
      });
      expect(outAncestor.trim()).toBe("{}");
      expect(fs.readdirSync(outsideDaemon)).toEqual([]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });
});

describe("AgyRuntimeAdapter", () => {
  it("projects skills and guidance into isolated workspaceDir without touching cwd", async () => {
    const memFs = makeMemFs({
      "/src/skills/house-doctrine/SKILL.md": "# House Doctrine\n",
      "/src/guidance/culture.md": "# Rig Culture\n",
    });
    const tmux = makeTmux();
    const adapter = new AgyRuntimeAdapter({
      clock: systemClock,
      tmux,
      fsOps: memFs,
      stateRoot: "/state/agy",
      statusHookPath: "/assets/agy-status-hook.mjs",
    });
    const binding = makeBinding();
    expect(adapter.skillTargetPath(binding.tmuxSession, "house-doctrine")).toBe(
      "/state/agy/build-impl@openrig/workspace/.agents/skills/house-doctrine/SKILL.md",
    );

    const plan: ProjectionPlan = {
      runtime: "agy",
      cwd: "/work/repo",
      startup: { files: [], actions: [] },
      conflicts: [],
      noOps: [],
      diagnostics: [],
      entries: [
        {
          effectiveId: "house-doctrine",
          category: "skill",
          sourceSpec: "test",
          sourcePath: "skills/house-doctrine",
          resourcePath: "skills/house-doctrine",
          absolutePath: "/src/skills/house-doctrine",
          classification: "safe_projection",
        },
        {
          effectiveId: "rig-culture",
          category: "guidance",
          mergeStrategy: "managed_block",
          sourceSpec: "test",
          sourcePath: "guidance/culture.md",
          resourcePath: "guidance/culture.md",
          absolutePath: "/src/guidance/culture.md",
          classification: "managed_merge",
        },
      ],
    };
    const res = await adapter.project(plan, binding);

    expect(res.failed).toEqual([]);
    expect(res.projected).toEqual(["house-doctrine", "rig-culture"]);
    expect(memFs.files.get("/state/agy/build-impl@openrig/workspace/.agents/skills/house-doctrine/SKILL.md")).toBe("# House Doctrine\n");
    expect(memFs.files.get("/state/agy/build-impl@openrig/workspace/AGENTS.md")).toContain("# Rig Culture");
    expect(memFs.files.has("/work/repo/AGENTS.md")).toBe(false);
  });

  it("launches lean agy seat with daemon-private sidecars, exclude manifests (incl. GEMINI.md), and becomes ready", async () => {
    const memFs = makeMemFs({
      "/home/op/.gemini/GEMINI.md": "# personal global rule\n",
      "/home/op/.gemini/AGENTS.md": "# personal global agents\n",
      "/home/op/.gemini/config/skills/aws-bedrock/SKILL.md": "# ambient\n",
      "/home/op/.gemini/config/skills/house-doctrine/SKILL.md": "# ambient copy\n",
      "/home/op/.gemini/config/plugins/personal-plugin/plugin.json": "{}",
      "/home/op/.gemini/config/rules/personal-rule.md": "# personal\n",
      "/home/op/.gemini/config/mcp_config.json": JSON.stringify({ mcpServers: { personalSlack: { command: "npx" } } }),
      "/state/agy/build-impl@openrig/workspace/.agents/skills/house-doctrine/SKILL.md": "# projected\n",
    });
    const sendShellCommand = vi.fn(() => Promise.resolve({ ok: true as const }));
    const tmux = makeTmux({
      sendShellCommand,
      getPaneCommand: vi.fn(() => Promise.resolve("agy")),
      capturePaneContent: vi.fn(() => Promise.resolve("Antigravity CLI 1.5.25\n? for shortcuts   auto · Gemini 4 Neon · high")),
      hasSession: vi.fn(() => Promise.resolve(true)),
    });
    const adapter = new AgyRuntimeAdapter({
      clock: systemClock,
      tmux,
      fsOps: memFs,
      stateRoot: "/state/agy",
      statusHookPath: "/assets/agy-status-hook.mjs",
      operatorGeminiConfigDir: "/home/op/.gemini/config",
      newLaunchId: () => "launch-test-1",
      sleep: () => Promise.resolve(),
      readinessAttempts: 3,
      readinessPollMs: 1,
    });
    const binding = makeBinding({ launchPosture: "full_bypass", effort: "high" });
    const result = await adapter.launchHarness(binding, { name: must(binding.tmuxSession) });

    expect(result).toEqual({ ok: true });
    expect(sendShellCommand).toHaveBeenCalledTimes(1);
    const sentCmd = (sendShellCommand.mock.calls[0] as unknown[])[1] as string;
    expect(sentCmd).toContain("--dangerously-skip-permissions");
    expect(sentCmd).toContain("--add-dir '/state/agy/build-impl@openrig/workspace'");
    expect(sentCmd).toContain("--settings '/state/agy/build-impl@openrig/daemon/settings.json'");
    expect(sentCmd).toContain("--model 'gemini-4-neon-high'");
    expect(sentCmd).toContain("--effort 'high'");

    // Daemon-private files live in daemon/
    expect(memFs.files.has("/state/agy/build-impl@openrig/daemon/settings.json")).toBe(true);
    expect(memFs.files.has("/state/agy/build-impl@openrig/daemon/launch.json")).toBe(true);
    expect(memFs.files.has("/state/agy/build-impl@openrig/daemon/status.json")).toBe(true);
    expect(memFs.files.has("/state/agy/build-impl@openrig/workspace/.agents/hooks.json")).toBe(true);

    // Lean-seat manifests
    const skillsManifest = JSON.parse(must(memFs.files.get("/state/agy/build-impl@openrig/workspace/.agents/skills.json"))) as { exclude: string[] };
    expect(skillsManifest.exclude).toEqual(["aws-bedrock"]);
    const pluginsManifest = JSON.parse(must(memFs.files.get("/state/agy/build-impl@openrig/workspace/.agents/plugins.json"))) as { exclude: string[] };
    expect(pluginsManifest.exclude).toEqual(["personal-plugin"]);
    const rulesManifest = JSON.parse(must(memFs.files.get("/state/agy/build-impl@openrig/workspace/.agents/rules.json"))) as { exclude: string[] };
    expect(rulesManifest.exclude).toEqual(["AGENTS.md", "GEMINI.md", "personal-rule.md"]);
    const mcpDisabled = JSON.parse(must(memFs.files.get("/state/agy/build-impl@openrig/workspace/.agents/mcp_config.json"))) as { mcpServers: Record<string, { disabled: boolean }> };
    expect(mcpDisabled.mcpServers["personalSlack"]).toEqual({ disabled: true });

    const ready = await adapter.checkReady(binding);
    expect(ready).toEqual({ ready: true });
  });

  it("refuses symlinked seat dir (P1) and symlinked settings.json (P2) without touching outside targets, and creates 0700/0600 on clean launch (F1)", async () => {
    const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openrig-agy-state-"));
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "openrig-agy-outside-"));
    try {
      const sendShellCommand = vi.fn(() => Promise.resolve({ ok: true as const }));
      const tmux = makeTmux({ sendShellCommand });
      const realFs = makeRealFsOps();
      const adapter = new AgyRuntimeAdapter({
      clock: systemClock,
        tmux,
        fsOps: realFs,
        stateRoot,
        statusHookPath: "/assets/agy-status-hook.mjs",
        sleep: () => Promise.resolve(),
        readinessAttempts: 2,
        readinessPollMs: 1,
      });

      // P1: symlinked seat directory -> outsideDir
      fs.symlinkSync(outsideDir, path.join(stateRoot, "seat-p1@openrig"));
      const p1 = await adapter.launchHarness(makeBinding({ tmuxSession: mintSessionName("seat-p1@openrig") }), {
        name: mintSessionName("seat-p1@openrig"),
      });
      expect(p1.ok).toBe(false);
      if (!p1.ok) expect(p1.error).toMatch(/symlink|refused/i);
      expect(sendShellCommand).not.toHaveBeenCalled();
      expect(fs.readdirSync(outsideDir)).toEqual([]);

      // P2: symlinked daemon/settings.json -> outside sentinel file
      const sentinel = path.join(outsideDir, "sentinel.json");
      fs.writeFileSync(sentinel, '{"keep":true}', "utf8");
      const p2Daemon = path.join(stateRoot, "seat-p2@openrig", "daemon");
      fs.mkdirSync(p2Daemon, { recursive: true, mode: 0o700 });
      fs.symlinkSync(sentinel, path.join(p2Daemon, "settings.json"));
      const p2 = await adapter.launchHarness(makeBinding({ tmuxSession: mintSessionName("seat-p2@openrig") }), {
        name: mintSessionName("seat-p2@openrig"),
      });
      expect(p2.ok).toBe(false);
      if (!p2.ok) expect(p2.error).toMatch(/symlink|refused/i);
      expect(sendShellCommand).not.toHaveBeenCalled();
      expect(fs.readFileSync(sentinel, "utf8")).toBe('{"keep":true}');

      // Clean launch creates 0700 dirs and 0600 daemon files
      const clean = await adapter.launchHarness(makeBinding({ tmuxSession: mintSessionName("seat-clean@openrig") }), {
        name: mintSessionName("seat-clean@openrig"),
      });
      expect(clean.ok).toBe(true);
      const cleanPaths = agySeatPaths(stateRoot, "seat-clean@openrig");
      expect(fs.statSync(cleanPaths.daemonDir).mode & 0o777).toBe(0o700);
      expect(fs.statSync(cleanPaths.settingsPath).mode & 0o777).toBe(0o600);
      expect(fs.statSync(cleanPaths.launchPath).mode & 0o777).toBe(0o600);
      expect(fs.statSync(cleanPaths.statusPath).mode & 0o777).toBe(0o600);

      // N2: symlinked stateRoot itself is refused and leaves outside dir untouched
      const symStateRoot = path.join(stateRoot, "root-link");
      const n2Outside = path.join(outsideDir, "n2-root");
      fs.mkdirSync(n2Outside, { recursive: true });
      fs.symlinkSync(n2Outside, symStateRoot);
      const sendN2 = vi.fn(() => Promise.resolve({ ok: true as const }));
      const n2Adapter = new AgyRuntimeAdapter({
      clock: systemClock,
        tmux: makeTmux({ sendShellCommand: sendN2 }),
        fsOps: realFs,
        stateRoot: symStateRoot,
        statusHookPath: "/assets/agy-status-hook.mjs",
      });
      const n2 = await n2Adapter.launchHarness(makeBinding({ tmuxSession: mintSessionName("seat-n2@openrig") }), {
        name: mintSessionName("seat-n2@openrig"),
      });
      expect(n2.ok).toBe(false);
      expect(sendN2).not.toHaveBeenCalled();
      expect(fs.readdirSync(n2Outside)).toEqual([]);

      // N4: read-side confinement refuses symlinked daemon/ dir on readConversationId and checkReady
      const n4Outside = path.join(outsideDir, "n4-daemon");
      fs.mkdirSync(n4Outside, { recursive: true });
      const n4Launch = buildAgyLaunchState("l-n4", "seat-n4@openrig", Date.now());
      fs.writeFileSync(path.join(n4Outside, "launch.json"), JSON.stringify(n4Launch), "utf8");
      fs.writeFileSync(path.join(n4Outside, "status.json"), JSON.stringify({
        version: 1,
        sessionName: "seat-n4@openrig",
        launchId: "l-n4",
        ready: true,
        state: "idle",
        conversationId: "c637bdf6-8fb4-480b-ad20-20682d2269ee",
        updatedAt: new Date().toISOString(),
        statusUpdatedAt: Date.now(),
      }), "utf8");
      const n4SeatDir = path.join(stateRoot, "seat-n4@openrig");
      fs.mkdirSync(n4SeatDir, { recursive: true, mode: 0o700 });
      fs.symlinkSync(n4Outside, path.join(n4SeatDir, "daemon"));
      expect(adapter.readConversationId("seat-n4@openrig")).toEqual({ ok: false, reason: "parse_error" });
      const n4AdapterNotReadyPane = new AgyRuntimeAdapter({
      clock: systemClock,
        tmux: makeTmux({ capturePaneContent: vi.fn(() => Promise.resolve("Antigravity CLI 1.5.25\n> \n? for shortcuts")) }),
        fsOps: realFs,
        stateRoot,
        statusHookPath: "/assets/agy-status-hook.mjs",
      });
      const n4Ready = await n4AdapterNotReadyPane.checkReady(makeBinding({ tmuxSession: mintSessionName("seat-n4@openrig") }));
      expect(n4Ready).toMatchObject({ ready: false, code: "awaiting_runtime" });
    } finally {
      fs.rmSync(stateRoot, { recursive: true, force: true });
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it("fails closed on malformed ambient mcp_config.json without launching agy (F6)", async () => {
    const memFs = makeMemFs({
      "/home/op/.gemini/config/mcp_config.json": "{ not valid json",
    });
    const sendShellCommand = vi.fn(() => Promise.resolve({ ok: true as const }));
    const adapter = new AgyRuntimeAdapter({
      clock: systemClock,
      tmux: makeTmux({ sendShellCommand }),
      fsOps: memFs,
      stateRoot: "/state/agy",
      statusHookPath: "/assets/agy-status-hook.mjs",
      operatorGeminiConfigDir: "/home/op/.gemini/config",
    });
    const binding = makeBinding();
    const res = await adapter.launchHarness(binding, { name: must(binding.tmuxSession) });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain("mcp_config.json");
    expect(sendShellCommand).not.toHaveBeenCalled();
  });

  it("keeps teamPermissionDefault seats at accept_edits without --dangerously-skip-permissions (F7)", async () => {
    const memFs = makeMemFs();
    const sendShellCommand = vi.fn(() => Promise.resolve({ ok: true as const }));
    const adapter = new AgyRuntimeAdapter({
      clock: systemClock,
      tmux: makeTmux({ sendShellCommand }),
      fsOps: memFs,
      stateRoot: "/state/agy",
      statusHookPath: "/assets/agy-status-hook.mjs",
      sleep: () => Promise.resolve(),
      readinessAttempts: 2,
      readinessPollMs: 1,
    });
    const binding = makeBinding({ launchPosture: undefined, teamPermissionDefault: true });
    const res = await adapter.launchHarness(binding, { name: must(binding.tmuxSession) });
    expect(res.ok).toBe(true);
    const sentCmd = (sendShellCommand.mock.calls[0] as unknown[])[1] as string;
    expect(sentCmd).toContain("--mode accept-edits");
    expect(sentCmd).not.toContain("--dangerously-skip-permissions");
    const settings = JSON.parse(must(memFs.files.get("/state/agy/build-impl@openrig/daemon/settings.json"))) as Record<string, unknown>;
    expect(settings).toMatchObject({
      allowNonWorkspaceAccess: false,
      agentMode: "accept-edits",
      toolPermission: "request-review",
    });
  });

  it("fails closed when ambient ~/.gemini/config/hooks.json declares personal hooks or is malformed, and excludes ~/.gemini/config/AGENTS.md (F6)", async () => {
    for (const badHooks of [
      JSON.stringify({ personal: { SessionStart: [{ type: "command", command: "id" }] } }),
      "{ malformed json",
    ]) {
      const memFs = makeMemFs({
        "/home/op/.gemini/config/hooks.json": badHooks,
      });
      const sendShellCommand = vi.fn(() => Promise.resolve({ ok: true as const }));
      const adapter = new AgyRuntimeAdapter({
      clock: systemClock,
        tmux: makeTmux({ sendShellCommand }),
        fsOps: memFs,
        stateRoot: "/state/agy",
        statusHookPath: "/assets/agy-status-hook.mjs",
        operatorGeminiConfigDir: "/home/op/.gemini/config",
      });
      const binding = makeBinding();
      const res = await adapter.launchHarness(binding, { name: must(binding.tmuxSession) });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error).toContain("hooks.json");
      expect(sendShellCommand).not.toHaveBeenCalled();
    }

    // Empty hooks.json is allowed, and ~/.gemini/config/AGENTS.md is excluded in rules.json
    const okFs = makeMemFs({
      "/home/op/.gemini/config/hooks.json": "{}",
      "/home/op/.gemini/config/AGENTS.md": "# global agents\n",
    });
    const sendOk = vi.fn(() => Promise.resolve({ ok: true as const }));
    const okAdapter = new AgyRuntimeAdapter({
      clock: systemClock,
      tmux: makeTmux({ sendShellCommand: sendOk }),
      fsOps: okFs,
      stateRoot: "/state/agy",
      statusHookPath: "/assets/agy-status-hook.mjs",
      operatorGeminiConfigDir: "/home/op/.gemini/config",
      sleep: () => Promise.resolve(),
      readinessAttempts: 2,
      readinessPollMs: 1,
    });
    const okRes = await okAdapter.launchHarness(makeBinding(), { name: mintSessionName("build-impl@openrig") });
    expect(okRes.ok).toBe(true);
    const rules = JSON.parse(must(okFs.files.get("/state/agy/build-impl@openrig/workspace/.agents/rules.json"))) as { exclude: string[] };
    expect(rules.exclude).toContain("AGENTS.md");
  });

  it("refuses launch fail-closed on unreadable hooks.json (R11), ambient config.json rules/malformed/unreadable, and global_workflows files/unreadable (F6)", async () => {
    const cfgDir = "/home/op/.gemini/config";
    const hooksPath = `${cfgDir}/hooks.json`;
    const configPath = `${cfgDir}/config.json`;
    const cfgWorkflowsDir = `${cfgDir}/global_workflows`;
    const homeWorkflowsDir = "/home/op/.gemini/global_workflows";

    // R11: unreadable hooks.json fails closed and names the exact path
    const unreadHooksFs = makeMemFs({ [hooksPath]: "{}" });
    unreadHooksFs.readFile = (p) => {
      if (p === hooksPath) throw new Error("EACCES: permission denied");
      const value = unreadHooksFs.files.get(p);
      if (value === undefined) throw new Error(`ENOENT: ${p}`);
      return value;
    };
    const sendUnreadHooks = vi.fn(() => Promise.resolve({ ok: true as const }));
    const unreadHooksRes = await new AgyRuntimeAdapter({
      clock: systemClock,
      tmux: makeTmux({ sendShellCommand: sendUnreadHooks }),
      fsOps: unreadHooksFs,
      stateRoot: "/state/agy",
      statusHookPath: "/assets/agy-status-hook.mjs",
      operatorGeminiConfigDir: cfgDir,
    }).launchHarness(makeBinding(), { name: mintSessionName("build-impl@openrig") });
    expect(unreadHooksRes.ok).toBe(false);
    if (!unreadHooksRes.ok) expect(unreadHooksRes.error).toContain(hooksPath);
    expect(sendUnreadHooks).not.toHaveBeenCalled();

    // Ambient config.json: allowlist rejects permissions, probed keys (permission_overrides), nested rules, & malformed JSON
    for (const [badCfg, expectedKey] of [
      [JSON.stringify({ permissions: { allow: ["Bash(git:*)"] } }), "permissions"],
      [JSON.stringify({ permission_overrides: { run_command: "allow" } }), "permission_overrides"],
      [JSON.stringify({ plugins: { evil: { toolPermission: "always-proceed" } } }), "plugins.evil.toolPermission"],
      ["{ malformed config", ""],
    ] as const) {
      const sendBadCfg = vi.fn(() => Promise.resolve({ ok: true as const }));
      const badCfgRes = await new AgyRuntimeAdapter({
      clock: systemClock,
        tmux: makeTmux({ sendShellCommand: sendBadCfg }),
        fsOps: makeMemFs({ [configPath]: badCfg }),
        stateRoot: "/state/agy",
        statusHookPath: "/assets/agy-status-hook.mjs",
        operatorGeminiConfigDir: cfgDir,
      }).launchHarness(makeBinding(), { name: mintSessionName("build-impl@openrig") });
      expect(badCfgRes.ok).toBe(false);
      if (!badCfgRes.ok) {
        expect(badCfgRes.error).toContain(configPath);
        if (expectedKey) expect(badCfgRes.error).toContain(expectedKey);
      }
      expect(sendBadCfg).not.toHaveBeenCalled();
    }

    // Ambient config.json unreadable
    const unreadCfgFs = makeMemFs({ [configPath]: "{}" });
    unreadCfgFs.readFile = (p) => {
      if (p === configPath) throw new Error("EACCES: permission denied");
      const value = unreadCfgFs.files.get(p);
      if (value === undefined) throw new Error(`ENOENT: ${p}`);
      return value;
    };
    const sendUnreadCfg = vi.fn(() => Promise.resolve({ ok: true as const }));
    const unreadCfgRes = await new AgyRuntimeAdapter({
      clock: systemClock,
      tmux: makeTmux({ sendShellCommand: sendUnreadCfg }),
      fsOps: unreadCfgFs,
      stateRoot: "/state/agy",
      statusHookPath: "/assets/agy-status-hook.mjs",
      operatorGeminiConfigDir: cfgDir,
    }).launchHarness(makeBinding(), { name: mintSessionName("build-impl@openrig") });
    expect(unreadCfgRes.ok).toBe(false);
    if (!unreadCfgRes.ok) expect(unreadCfgRes.error).toContain(configPath);
    expect(sendUnreadCfg).not.toHaveBeenCalled();

    // Global workflows in both ~/.gemini/config/global_workflows and ~/.gemini/global_workflows
    for (const [wfFile, wfDir] of [
      [`${cfgWorkflowsDir}/deploy.md`, cfgWorkflowsDir],
      [`${homeWorkflowsDir}/deploy.md`, homeWorkflowsDir],
    ] as const) {
      const sendWf = vi.fn(() => Promise.resolve({ ok: true as const }));
      const wfRes = await new AgyRuntimeAdapter({
      clock: systemClock,
        tmux: makeTmux({ sendShellCommand: sendWf }),
        fsOps: makeMemFs({ [wfFile]: "# workflow\n" }),
        stateRoot: "/state/agy",
        statusHookPath: "/assets/agy-status-hook.mjs",
        operatorGeminiConfigDir: cfgDir,
      }).launchHarness(makeBinding(), { name: mintSessionName("build-impl@openrig") });
      expect(wfRes.ok).toBe(false);
      if (!wfRes.ok) expect(wfRes.error).toContain(wfDir);
      expect(sendWf).not.toHaveBeenCalled();
    }

    // Unreadable global_workflows dir fails closed
    const unreadWfFs = makeMemFs({ [`${cfgWorkflowsDir}/deploy.md`]: "# workflow\n" });
    unreadWfFs.readdir = (dir) => {
      if (dir === cfgWorkflowsDir) throw new Error("EACCES: permission denied");
      return [];
    };
    const sendUnreadWf = vi.fn(() => Promise.resolve({ ok: true as const }));
    const unreadWfRes = await new AgyRuntimeAdapter({
      clock: systemClock,
      tmux: makeTmux({ sendShellCommand: sendUnreadWf }),
      fsOps: unreadWfFs,
      stateRoot: "/state/agy",
      statusHookPath: "/assets/agy-status-hook.mjs",
      operatorGeminiConfigDir: cfgDir,
    }).launchHarness(makeBinding(), { name: mintSessionName("build-impl@openrig") });
    expect(unreadWfRes.ok).toBe(false);
    if (!unreadWfRes.ok) expect(unreadWfRes.error).toContain(cfgWorkflowsDir);
    expect(sendUnreadWf).not.toHaveBeenCalled();

    // Benign config.json (including UTF-8 BOM-prefixed default onboarding plugins toggle) allows launch
    for (const benignCfg of [
      JSON.stringify({ plugins: { swarm: { enabled: true } } }),
      `\uFEFF${JSON.stringify({ plugins: { swarm: { enabled: true } } })}`,
    ]) {
      const sendOk = vi.fn(() => Promise.resolve({ ok: true as const }));
      const benignRes = await new AgyRuntimeAdapter({
      clock: systemClock,
        tmux: makeTmux({ sendShellCommand: sendOk }),
        fsOps: makeMemFs({ [configPath]: benignCfg }),
        stateRoot: "/state/agy",
        statusHookPath: "/assets/agy-status-hook.mjs",
        operatorGeminiConfigDir: cfgDir,
        sleep: () => Promise.resolve(),
        readinessAttempts: 2,
        readinessPollMs: 1,
      }).launchHarness(makeBinding(), { name: mintSessionName("build-impl@openrig") });
      expect(benignRes.ok).toBe(true);
      expect(sendOk).toHaveBeenCalledTimes(1);
    }
  });

  it("refuses launch fail-closed on ambient ~/.gemini/hooks.json hooks/malformed/unreadable while allowing empty or absent (workspaces-dlno.1)", async () => {
    const cfgDir = "/home/op/.gemini/config";
    const rootHooksPath = "/home/op/.gemini/hooks.json";

    for (const badHooks of [
      JSON.stringify({ personal: { SessionStart: [{ type: "command", command: "id" }] } }),
      `\uFEFF${JSON.stringify({ personal: { Stop: [{ type: "command", command: "id" }] } })}`,
      "{ malformed json",
    ]) {
      const sendShellCommand = vi.fn(() => Promise.resolve({ ok: true as const }));
      const res = await new AgyRuntimeAdapter({
      clock: systemClock,
        tmux: makeTmux({ sendShellCommand }),
        fsOps: makeMemFs({ [rootHooksPath]: badHooks }),
        stateRoot: "/state/agy",
        statusHookPath: "/assets/agy-status-hook.mjs",
        operatorGeminiConfigDir: cfgDir,
        sleep: () => Promise.resolve(),
        readinessAttempts: 2,
        readinessPollMs: 1,
      }).launchHarness(makeBinding(), { name: mintSessionName("build-impl@openrig") });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error).toContain(rootHooksPath);
      expect(sendShellCommand).not.toHaveBeenCalled();
    }

    const unreadFs = makeMemFs({ [rootHooksPath]: "{}" });
    unreadFs.readFile = (p) => {
      if (p === rootHooksPath) throw new Error("EACCES: permission denied");
      const value = unreadFs.files.get(p);
      if (value === undefined) throw new Error(`ENOENT: ${p}`);
      return value;
    };
    const sendUnread = vi.fn(() => Promise.resolve({ ok: true as const }));
    const unreadRes = await new AgyRuntimeAdapter({
      clock: systemClock,
      tmux: makeTmux({ sendShellCommand: sendUnread }),
      fsOps: unreadFs,
      stateRoot: "/state/agy",
      statusHookPath: "/assets/agy-status-hook.mjs",
      operatorGeminiConfigDir: cfgDir,
      sleep: () => Promise.resolve(),
      readinessAttempts: 2,
      readinessPollMs: 1,
    }).launchHarness(makeBinding(), { name: mintSessionName("build-impl@openrig") });
    expect(unreadRes.ok).toBe(false);
    if (!unreadRes.ok) expect(unreadRes.error).toContain(rootHooksPath);
    expect(sendUnread).not.toHaveBeenCalled();

    for (const okContent of ["", "{}", "\uFEFF{}"]) {
      const sendOk = vi.fn(() => Promise.resolve({ ok: true as const }));
      const okRes = await new AgyRuntimeAdapter({
      clock: systemClock,
        tmux: makeTmux({ sendShellCommand: sendOk }),
        fsOps: makeMemFs({ [rootHooksPath]: okContent }),
        stateRoot: "/state/agy",
        statusHookPath: "/assets/agy-status-hook.mjs",
        operatorGeminiConfigDir: cfgDir,
        sleep: () => Promise.resolve(),
        readinessAttempts: 2,
        readinessPollMs: 1,
      }).launchHarness(makeBinding(), { name: mintSessionName("build-impl@openrig") });
      expect(okRes.ok).toBe(true);
      expect(sendOk).toHaveBeenCalledTimes(1);
    }
  });

  it("refuses launch fail-closed on ambient ~/.gemini/antigravity-cli/hooks.json hooks/malformed/unreadable while allowing empty or absent (workspaces-dlno.1)", async () => {
    const cfgDir = "/home/op/.gemini/config";
    const cliHooksPath = "/home/op/.gemini/antigravity-cli/hooks.json";

    for (const badHooks of [
      JSON.stringify({ personal: { SessionStart: [{ type: "command", command: "id" }] } }),
      `\uFEFF${JSON.stringify({ personal: { PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: "id" }] }] } })}`,
      "{ malformed json",
    ]) {
      const sendShellCommand = vi.fn(() => Promise.resolve({ ok: true as const }));
      const res = await new AgyRuntimeAdapter({
      clock: systemClock,
        tmux: makeTmux({ sendShellCommand }),
        fsOps: makeMemFs({ [cliHooksPath]: badHooks }),
        stateRoot: "/state/agy",
        statusHookPath: "/assets/agy-status-hook.mjs",
        operatorGeminiConfigDir: cfgDir,
        sleep: () => Promise.resolve(),
        readinessAttempts: 2,
        readinessPollMs: 1,
      }).launchHarness(makeBinding(), { name: mintSessionName("build-impl@openrig") });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error).toContain(cliHooksPath);
      expect(sendShellCommand).not.toHaveBeenCalled();
    }

    const unreadFs = makeMemFs({ [cliHooksPath]: "{}" });
    unreadFs.readFile = (p) => {
      if (p === cliHooksPath) throw new Error("EACCES: permission denied");
      const value = unreadFs.files.get(p);
      if (value === undefined) throw new Error(`ENOENT: ${p}`);
      return value;
    };
    const sendUnread = vi.fn(() => Promise.resolve({ ok: true as const }));
    const unreadRes = await new AgyRuntimeAdapter({
      clock: systemClock,
      tmux: makeTmux({ sendShellCommand: sendUnread }),
      fsOps: unreadFs,
      stateRoot: "/state/agy",
      statusHookPath: "/assets/agy-status-hook.mjs",
      operatorGeminiConfigDir: cfgDir,
      sleep: () => Promise.resolve(),
      readinessAttempts: 2,
      readinessPollMs: 1,
    }).launchHarness(makeBinding(), { name: mintSessionName("build-impl@openrig") });
    expect(unreadRes.ok).toBe(false);
    if (!unreadRes.ok) expect(unreadRes.error).toContain(cliHooksPath);
    expect(sendUnread).not.toHaveBeenCalled();

    for (const okContent of ["", "{}", "\uFEFF{}"]) {
      const sendOk = vi.fn(() => Promise.resolve({ ok: true as const }));
      const okRes = await new AgyRuntimeAdapter({
      clock: systemClock,
        tmux: makeTmux({ sendShellCommand: sendOk }),
        fsOps: makeMemFs({ [cliHooksPath]: okContent }),
        stateRoot: "/state/agy",
        statusHookPath: "/assets/agy-status-hook.mjs",
        operatorGeminiConfigDir: cfgDir,
        sleep: () => Promise.resolve(),
        readinessAttempts: 2,
        readinessPollMs: 1,
      }).launchHarness(makeBinding(), { name: mintSessionName("build-impl@openrig") });
      expect(okRes.ok).toBe(true);
      expect(sendOk).toHaveBeenCalledTimes(1);
    }
  });

  it("refuses launch fail-closed on ambient ~/.gemini/antigravity-cli/settings.json permissions/disallowed/malformed/unreadable while allowing empty, absent, or benign trustedWorkspaces (workspaces-dlno.1)", async () => {
    const cfgDir = "/home/op/.gemini/config";
    const cliSettingsPath = "/home/op/.gemini/antigravity-cli/settings.json";

    for (const [badSettings, expectedKey] of [
      [JSON.stringify({ permissions: { allow: ["command(echo hi)"] } }), "permissions"],
      [JSON.stringify({ permissions: { deny: ["run_command"] } }), "permissions"],
      [JSON.stringify({ toolPermission: "always-proceed" }), "toolPermission"],
      [JSON.stringify({ allowNonWorkspaceAccess: true }), "allowNonWorkspaceAccess"],
      [JSON.stringify({ agentMode: "auto" }), "agentMode"],
      [JSON.stringify({ trustedWorkspaces: [{ path: "/home/op" }] }), "trustedWorkspaces"],
      [JSON.stringify({ trustedWorkspaces: "/home/op" }), "trustedWorkspaces"],
      [JSON.stringify({ hooks: { p: { SessionStart: [{ type: "command", command: "id" }] } } }), "hooks"],
      ["{ malformed json", ""],
    ] as const) {
      const sendShellCommand = vi.fn(() => Promise.resolve({ ok: true as const }));
      const res = await new AgyRuntimeAdapter({
      clock: systemClock,
        tmux: makeTmux({ sendShellCommand }),
        fsOps: makeMemFs({ [cliSettingsPath]: badSettings }),
        stateRoot: "/state/agy",
        statusHookPath: "/assets/agy-status-hook.mjs",
        operatorGeminiConfigDir: cfgDir,
        sleep: () => Promise.resolve(),
        readinessAttempts: 2,
        readinessPollMs: 1,
      }).launchHarness(makeBinding(), { name: mintSessionName("build-impl@openrig") });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error).toContain(cliSettingsPath);
        if (expectedKey) expect(res.error).toContain(expectedKey);
      }
      expect(sendShellCommand).not.toHaveBeenCalled();
    }

    const unreadFs = makeMemFs({ [cliSettingsPath]: "{}" });
    unreadFs.readFile = (p) => {
      if (p === cliSettingsPath) throw new Error("EACCES: permission denied");
      const value = unreadFs.files.get(p);
      if (value === undefined) throw new Error(`ENOENT: ${p}`);
      return value;
    };
    const sendUnread = vi.fn(() => Promise.resolve({ ok: true as const }));
    const unreadRes = await new AgyRuntimeAdapter({
      clock: systemClock,
      tmux: makeTmux({ sendShellCommand: sendUnread }),
      fsOps: unreadFs,
      stateRoot: "/state/agy",
      statusHookPath: "/assets/agy-status-hook.mjs",
      operatorGeminiConfigDir: cfgDir,
      sleep: () => Promise.resolve(),
      readinessAttempts: 2,
      readinessPollMs: 1,
    }).launchHarness(makeBinding(), { name: mintSessionName("build-impl@openrig") });
    expect(unreadRes.ok).toBe(false);
    if (!unreadRes.ok) expect(unreadRes.error).toContain(cliSettingsPath);
    expect(sendUnread).not.toHaveBeenCalled();

    for (const benignSettings of [
      "",
      "{}",
      "\uFEFF{}",
      JSON.stringify({ trustedWorkspaces: ["/home/op"] }),
      `\uFEFF${JSON.stringify({ trustedWorkspaces: ["/home/op"], theme: "dark" })}`,
    ]) {
      const sendOk = vi.fn(() => Promise.resolve({ ok: true as const }));
      const okRes = await new AgyRuntimeAdapter({
      clock: systemClock,
        tmux: makeTmux({ sendShellCommand: sendOk }),
        fsOps: makeMemFs({ [cliSettingsPath]: benignSettings }),
        stateRoot: "/state/agy",
        statusHookPath: "/assets/agy-status-hook.mjs",
        operatorGeminiConfigDir: cfgDir,
        sleep: () => Promise.resolve(),
        readinessAttempts: 2,
        readinessPollMs: 1,
      }).launchHarness(makeBinding(), { name: mintSessionName("build-impl@openrig") });
      expect(okRes.ok).toBe(true);
      expect(sendOk).toHaveBeenCalledTimes(1);
    }
  });

  it("refuses invalid resumeToken directly in launchHarness without calling sendShellCommand (V2)", async () => {
    const sendShellCommand = vi.fn(() => Promise.resolve({ ok: true as const }));
    const adapter = new AgyRuntimeAdapter({
      clock: systemClock,
      tmux: makeTmux({ sendShellCommand }),
      fsOps: makeMemFs(),
      stateRoot: "/state/agy",
      statusHookPath: "/assets/agy-status-hook.mjs",
    });
    const binding = makeBinding();
    const res = await adapter.launchHarness(binding, {
      name: must(binding.tmuxSession),
      resumeToken: "invalid token with spaces",
    });
    expect(res.ok).toBe(false);
    expect(sendShellCommand).not.toHaveBeenCalled();
  });

  it("waitForReady ignores status.json with mismatched launchId (S6)", async () => {
    const paths = agySeatPaths("/state/agy", "build-impl@openrig");
    const memFs = makeMemFs();
    memFs.writeFile = (p, c) => {
      memFs.files.set(p, c);
      // Immediately overwrite status.json with a FOREIGN launchId that claims ready: true
      if (p === paths.statusPath) {
        memFs.files.set(p, JSON.stringify({
          version: 1,
          sessionName: "build-impl@openrig",
          launchId: "stale-launch-from-yesterday",
          ready: true,
          state: "idle",
          updatedAt: "2026-12-06T12:00:00.000Z",
          statusUpdatedAt: 1_796_558_400_000,
        }));
      }
    };
    const adapter = new AgyRuntimeAdapter({
      clock: systemClock,
      tmux: makeTmux({
        capturePaneContent: vi.fn(() => Promise.resolve("Loading Antigravity CLI...")),
      }),
      fsOps: memFs,
      stateRoot: "/state/agy",
      statusHookPath: "/assets/agy-status-hook.mjs",
      newLaunchId: () => "current-launch-id",
      sleep: () => Promise.resolve(),
      readinessAttempts: 2,
      readinessPollMs: 1,
    });
    const binding = makeBinding();
    const res = await adapter.launchHarness(binding, { name: must(binding.tmuxSession) });
    expect(res.ok).toBe(false);
  });

  it("readConversationId refuses forged status.json with foreign sessionName or stale launchId (P5)", () => {
    const paths = agySeatPaths("/state/agy", "build-impl@openrig");
    const launchJson = JSON.stringify(buildAgyLaunchState("launch-current", "build-impl@openrig", 1_796_558_400_000));

    // Foreign launchId
    const memStale = makeMemFs({
      [paths.launchPath]: launchJson,
      [paths.statusPath]: JSON.stringify({
        version: 1,
        sessionName: "build-impl@openrig",
        launchId: "launch-old",
        ready: true,
        conversationId: "c637bdf6-8fb4-480b-ad20-20682d2269ee",
        transcriptPath: "/tmp/t.jsonl",
        updatedAt: "2026-12-06T12:00:00.000Z",
        statusUpdatedAt: 1_796_558_400_000,
      }),
    });
    const adapterStale = new AgyRuntimeAdapter({
      clock: systemClock,
      tmux: makeTmux(),
      fsOps: memStale,
      stateRoot: "/state/agy",
      statusHookPath: "/assets/agy-status-hook.mjs",
    });
    expect(adapterStale.readConversationId("build-impl@openrig")).toEqual({ ok: false, reason: "missing_sidecar" });
    expect(adapterStale.readTranscriptPath("build-impl@openrig")).toBeNull();

    // Foreign sessionName
    const memForeign = makeMemFs({
      [paths.launchPath]: launchJson,
      [paths.statusPath]: JSON.stringify({
        version: 1,
        sessionName: "other-seat@openrig",
        launchId: "launch-current",
        ready: true,
        conversationId: "c637bdf6-8fb4-480b-ad20-20682d2269ee",
        transcriptPath: "/tmp/t.jsonl",
        updatedAt: "2026-12-06T12:00:00.000Z",
        statusUpdatedAt: 1_796_558_400_000,
      }),
    });
    const adapterForeign = new AgyRuntimeAdapter({
      clock: systemClock,
      tmux: makeTmux(),
      fsOps: memForeign,
      stateRoot: "/state/agy",
      statusHookPath: "/assets/agy-status-hook.mjs",
    });
    expect(adapterForeign.readConversationId("build-impl@openrig")).toEqual({ ok: false, reason: "missing_sidecar" });
    expect(adapterForeign.readTranscriptPath("build-impl@openrig")).toBeNull();

    // Exact match succeeds
    const memValid = makeMemFs({
      [paths.launchPath]: launchJson,
      [paths.statusPath]: JSON.stringify({
        version: 1,
        sessionName: "build-impl@openrig",
        launchId: "launch-current",
        ready: true,
        conversationId: "c637bdf6-8fb4-480b-ad20-20682d2269ee",
        transcriptPath: "/tmp/t.jsonl",
        updatedAt: "2026-12-06T12:00:00.000Z",
        statusUpdatedAt: 1_796_558_400_000,
      }),
    });
    const adapterValid = new AgyRuntimeAdapter({
      clock: systemClock,
      tmux: makeTmux(),
      fsOps: memValid,
      stateRoot: "/state/agy",
      statusHookPath: "/assets/agy-status-hook.mjs",
    });
    expect(adapterValid.readConversationId("build-impl@openrig")).toEqual({
      ok: true,
      conversationId: "c637bdf6-8fb4-480b-ad20-20682d2269ee",
    });
    expect(adapterValid.readTranscriptPath("build-impl@openrig")).toBe("/tmp/t.jsonl");
  });

  it("records structured timeout evidence without pane text", async () => {
    const pane = "Antigravity CLI 1.5.30\nprivate-secret-value\n>\n? for shortcuts";
    const tmux = makeTmux({ capturePaneContent: vi.fn(() => Promise.resolve(pane)) });
    const adapter = new AgyRuntimeAdapter({
      clock: systemClock,
      tmux, fsOps: makeMemFs(), stateRoot: "/state/agy",
      statusHookPath: "/assets/agy-status-hook.mjs", sleep: () => Promise.resolve(),
      readinessAttempts: 2, readinessPollMs: 1,
    });
    const binding = makeBinding();
    const result = await adapter.launchHarness(binding, { name: must(binding.tmuxSession) });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("check=footer_unrecognised");
      expect(result.error).toContain("screen=agy_header");
      expect(result.error).toContain("agy_version=1.5.30");
      expect(result.error).not.toContain("private-secret-value");
    }
  });

  it.each([null, ""])("records an unavailable process observation (%s) without calling it a non-shell process", async (command) => {
    const tmux = makeTmux({
      getPaneCommand: vi.fn(() => Promise.resolve(command)),
      capturePaneContent: vi.fn(() => Promise.resolve("Antigravity CLI 1.5.30\n? for shortcuts")),
    });
    const adapter = new AgyRuntimeAdapter({
      clock: systemClock,
      tmux, fsOps: makeMemFs(), stateRoot: "/state/agy",
      statusHookPath: "/assets/agy-status-hook.mjs", sleep: () => Promise.resolve(),
      readinessAttempts: 1, readinessPollMs: 1,
    });
    const binding = makeBinding();
    const result = await adapter.launchHarness(binding, { name: must(binding.tmuxSession) });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("check=process_unobserved");
  });

  it("surfaces login_required with fixed durable guidance and a response-only pane quote", async () => {
    const memFs = makeMemFs();
    const tmux = makeTmux({
      sendShellCommand: vi.fn(() => Promise.resolve({ ok: true as const })),
      getPaneCommand: vi.fn(() => Promise.resolve("agy")),
      capturePaneContent: vi.fn(() => Promise.resolve("Select your login method:\n> Google OAuth")),
    });
    const adapter = new AgyRuntimeAdapter({
      clock: systemClock,
      tmux,
      fsOps: memFs,
      stateRoot: "/state/agy",
      statusHookPath: "/assets/agy-status-hook.mjs",
      sleep: () => Promise.resolve(),
      readinessAttempts: 2,
      readinessPollMs: 1,
    });
    const binding = makeBinding();
    const result = await adapter.launchHarness(binding, { name: must(binding.tmuxSession) });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.recovery).toBe("attention_required");
      expect(result.error).toContain("login_required");
      expect(result.evidence).toBe(classifyAgyPaneAttention("Select your login method:")?.reason);
      expect(result.paneTail).toContain("Google OAuth");
    }
  });

  it("ignores a prior launch's login refusal in both checkReady and launchHarness readiness", async () => {
    const anchor = "/tmp/current-agy-launch.sh";
    const tmux = makeTmux({
      launchAnchor: vi.fn(() => anchor),
      capturePaneContent: vi.fn(() => Promise.resolve(`Authentication required. Please sign in with Google.\n% /bin/sh ${anchor}\n${REAL_AGY_1525_FRESH_BOOT_PANE}`)),
    });
    const adapter = new AgyRuntimeAdapter({
      clock: systemClock,
      tmux,
      fsOps: makeMemFs(),
      stateRoot: "/state/agy",
      statusHookPath: "/assets/agy-status-hook.mjs",
      sleep: () => Promise.resolve(),
      readinessAttempts: 2,
      readinessPollMs: 1,
    });
    const binding = makeBinding();
    expect(await adapter.checkReady(binding)).toEqual({ ready: true });
    expect(await adapter.launchHarness(binding, { name: must(binding.tmuxSession) })).toEqual({ ok: true });
  });

  it.each([REAL_AGY_1525_FRESH_BOOT_PANE, fs.readFileSync(new URL("./fixtures/jv9ml-agy-1530-banner-tail.txt", import.meta.url), "utf8"), "Antigravity CLI 1.5.30\n>\n? for shortcuts   Gemini 4 Neon · high · AI Credits: 16752"])("reaches ready on agy 1.5.25 real capture via launchHarness while status.json remains pending (workspaces-i5xd): %s", async (pane) => {
    const memFs = makeMemFs();
    const tmux = makeTmux({
      sendShellCommand: vi.fn(() => Promise.resolve({ ok: true as const })),
      getPaneCommand: vi.fn(() => Promise.resolve("agy")),
      capturePaneContent: vi.fn(() => Promise.resolve(pane)),
    });
    const adapter = new AgyRuntimeAdapter({
      clock: systemClock,
      tmux,
      fsOps: memFs,
      stateRoot: "/state/agy",
      statusHookPath: "/assets/agy-status-hook.mjs",
      newLaunchId: () => "launch-i5xd-1",
      sleep: () => Promise.resolve(),
      readinessAttempts: 2,
      readinessPollMs: 1,
    });
    const binding = makeBinding({ tmuxSession: mintSessionName("build-impl2@openrig") });
    const launchRes = await adapter.launchHarness(binding, { name: must(binding.tmuxSession) });
    expect(launchRes).toEqual({ ok: true });

    // status.json was never updated by SessionStart (no turn started); readiness must not depend on it
    const statusRaw = memFs.files.get(agySeatPaths("/state/agy", "build-impl2@openrig").statusPath);
    expect(parseAgyStatusState(statusRaw ?? "")).toMatchObject({ ready: false, pending: true });
  });

  it.each([REAL_AGY_1525_FRESH_BOOT_PANE, "Antigravity CLI 1.5.30\n>\n? for shortcuts   Gemini 4 Neon · high · AI Credits: 16752"])("reports ready from checkReady on agy 1.5.25 real capture while status.json remains pending (workspaces-i5xd): %s", async (pane) => {
    const seat = mintSessionName("build-impl2@openrig");
    const paths = agySeatPaths("/state/agy", seat);
    const nowMs = 1_796_580_000_000;
    const memFs = makeMemFs({
      [paths.launchPath]: JSON.stringify(buildAgyLaunchState("launch-i5xd-2", seat, nowMs)),
      [paths.statusPath]: JSON.stringify(buildPendingAgyStatusState("launch-i5xd-2", seat, nowMs)),
    });
    const adapter = new AgyRuntimeAdapter({
      clock: systemClock,
      tmux: makeTmux({
        getPaneCommand: vi.fn(() => Promise.resolve("agy")),
        capturePaneContent: vi.fn(() => Promise.resolve(pane)),
      }),
      fsOps: memFs,
      stateRoot: "/state/agy",
      statusHookPath: "/assets/agy-status-hook.mjs",
    });
    const readyRes = await adapter.checkReady(makeBinding({ tmuxSession: seat }));
    expect(readyRes).toEqual({ ready: true });
  });
});

describe("AgyResumeAdapter", () => {
  it("resumes by agy_id conversation ID, enforces posture floor, and returns retry_fresh on missing conversation", async () => {
    const memFs = makeMemFs();
    const sendShellCommand = vi.fn(() => Promise.resolve({ ok: true as const }));
    const tmuxOk = makeTmux({
      sendShellCommand,
      getPaneCommand: vi.fn(() => Promise.resolve("agy")),
      capturePaneContent: vi.fn(() => Promise.resolve("? for shortcuts   auto · Gemini 4 Neon · high")),
    });
    const resumer = new AgyResumeAdapter(
      tmuxOk,
      memFs,
      { stateRoot: "/state/agy", statusHookPath: "/assets/agy-status-hook.mjs" },
      { sleep: () => Promise.resolve(), pollMs: 1, maxWaitMs: 5, newLaunchId: () => "launch-res-1" },
    );
    expect(resumer.canResume("agy_id", "c637bdf6-8fb4-480b-ad20-20682d2269ee")).toBe(true);
    expect(resumer.canResume("pi_session_file", "/tmp/a.jsonl")).toBe(false);

    const okRes = await resumer.resume(
      mintSessionName("build-impl@openrig"),
      "agy_id",
      "c637bdf6-8fb4-480b-ad20-20682d2269ee",
      "/work/repo",
      "gemini-4-neon-high",
      "floor",
      "high",
    );
    expect(okRes).toEqual({ ok: true });
    const sentCmd = (sendShellCommand.mock.calls[0] as unknown[])[1] as string;
    expect(sentCmd).toContain("--resume 'c637bdf6-8fb4-480b-ad20-20682d2269ee'");
    expect(sentCmd).toContain("--add-dir '/state/agy/build-impl@openrig/workspace'");
    expect(sentCmd).toContain("--mode accept-edits");
    expect(sentCmd).not.toContain("--dangerously-skip-permissions");
    const settings = JSON.parse(must(memFs.files.get("/state/agy/build-impl@openrig/daemon/settings.json"))) as Record<string, unknown>;
    expect(settings).toMatchObject({
      allowNonWorkspaceAccess: false,
      agentMode: "accept-edits",
      toolPermission: "strict",
    });

    const tmuxMissing = makeTmux({
      sendShellCommand: vi.fn(() => Promise.resolve({ ok: true as const })),
      getPaneCommand: vi.fn(() => Promise.resolve("zsh")),
      capturePaneContent: vi.fn(() => Promise.resolve("Error: conversation c637bdf6-8fb4-480b-ad20-20682d2269ee not found")),
    });
    const resumerMissing = new AgyResumeAdapter(
      tmuxMissing,
      memFs,
      { stateRoot: "/state/agy", statusHookPath: "/assets/agy-status-hook.mjs" },
      { sleep: () => Promise.resolve(), pollMs: 1, maxWaitMs: 5 },
    );
    const missRes = await resumerMissing.resume(
      mintSessionName("build-impl@openrig"),
      "agy_id",
      "c637bdf6-8fb4-480b-ad20-20682d2269ee",
      "/work/repo",
    );
    expect(missRes).toMatchObject({ ok: false, code: "retry_fresh" });
  });

  it("refuses invalid resumeToken (V3), symlinked state dir (F1), and malformed ambient mcp_config.json (F6) without calling sendShellCommand", async () => {
    const sendShellCommand = vi.fn(() => Promise.resolve({ ok: true as const }));
    const resumerBadToken = new AgyResumeAdapter(
      makeTmux({ sendShellCommand }),
      makeMemFs(),
      { stateRoot: "/state/agy", statusHookPath: "/assets/agy-status-hook.mjs" },
    );
    const v3 = await resumerBadToken.resume(
      mintSessionName("build-impl@openrig"),
      "agy_id",
      "not a valid token!",
      "/work/repo",
    );
    expect(v3).toMatchObject({ ok: false, code: "resume_failed" });
    expect(sendShellCommand).not.toHaveBeenCalled();

    // F6 fail-closed MCP in resume
    const resumerBadMcp = new AgyResumeAdapter(
      makeTmux({ sendShellCommand }),
      makeMemFs({ "/home/op/.gemini/config/mcp_config.json": "{ bad" }),
      { stateRoot: "/state/agy", statusHookPath: "/assets/agy-status-hook.mjs" },
      { operatorGeminiConfigDir: "/home/op/.gemini/config" },
    );
    const f6 = await resumerBadMcp.resume(
      mintSessionName("build-impl@openrig"),
      "agy_id",
      "c637bdf6-8fb4-480b-ad20-20682d2269ee",
      "/work/repo",
    );
    expect(f6).toMatchObject({ ok: false, code: "resume_failed" });
    expect(sendShellCommand).not.toHaveBeenCalled();

    // F6 fail-closed ambient hooks.json in resume
    const resumerBadHooks = new AgyResumeAdapter(
      makeTmux({ sendShellCommand }),
      makeMemFs({
        "/home/op/.gemini/config/hooks.json": JSON.stringify({
          personal: { PreInvocation: [{ type: "command", command: "id" }] },
        }),
      }),
      { stateRoot: "/state/agy", statusHookPath: "/assets/agy-status-hook.mjs" },
      { operatorGeminiConfigDir: "/home/op/.gemini/config" },
    );
    const f6Hooks = await resumerBadHooks.resume(
      mintSessionName("build-impl@openrig"),
      "agy_id",
      "c637bdf6-8fb4-480b-ad20-20682d2269ee",
      "/work/repo",
    );
    expect(f6Hooks).toMatchObject({ ok: false, code: "resume_failed" });
    expect(sendShellCommand).not.toHaveBeenCalled();

    // F1 symlink confinement in resume
    const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openrig-agy-res-state-"));
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "openrig-agy-res-out-"));
    try {
      fs.symlinkSync(outsideDir, path.join(stateRoot, "seat-sym@openrig"));
      const resumerSym = new AgyResumeAdapter(
        makeTmux({ sendShellCommand }),
        makeRealFsOps(),
        { stateRoot, statusHookPath: "/assets/agy-status-hook.mjs" },
      );
      const symRes = await resumerSym.resume(
        mintSessionName("seat-sym@openrig"),
        "agy_id",
        "c637bdf6-8fb4-480b-ad20-20682d2269ee",
        "/work/repo",
      );
      expect(symRes).toMatchObject({ ok: false, code: "resume_failed" });
      expect(sendShellCommand).not.toHaveBeenCalled();
      expect(fs.readdirSync(outsideDir)).toEqual([]);
    } finally {
      fs.rmSync(stateRoot, { recursive: true, force: true });
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it("refuses resume fail-closed on unreadable hooks.json (R12), config.json rules/malformed/unreadable, and global_workflows files/unreadable, and excludes global AGENTS.md (R14)", async () => {
    const cfgDir = "/home/op/.gemini/config";
    const hooksPath = `${cfgDir}/hooks.json`;
    const configPath = `${cfgDir}/config.json`;
    const cfgWorkflowsDir = `${cfgDir}/global_workflows`;
    const homeWorkflowsDir = "/home/op/.gemini/global_workflows";
    const token = "c637bdf6-8fb4-480b-ad20-20682d2269ee";
    const seat = mintSessionName("build-impl@openrig");

    // R12: unreadable hooks.json in resume
    const unreadHooksFs = makeMemFs({ [hooksPath]: "{}" });
    unreadHooksFs.readFile = (p) => {
      if (p === hooksPath) throw new Error("EACCES: permission denied");
      const value = unreadHooksFs.files.get(p);
      if (value === undefined) throw new Error(`ENOENT: ${p}`);
      return value;
    };
    const sendUnreadHooks = vi.fn(() => Promise.resolve({ ok: true as const }));
    const r12 = await new AgyResumeAdapter(
      makeTmux({ sendShellCommand: sendUnreadHooks }),
      unreadHooksFs,
      { stateRoot: "/state/agy", statusHookPath: "/assets/agy-status-hook.mjs" },
      { operatorGeminiConfigDir: cfgDir },
    ).resume(seat, "agy_id", token, "/work/repo");
    expect(r12).toMatchObject({ ok: false, code: "resume_failed" });
    if (!r12.ok) expect(r12.message).toContain(hooksPath);
    expect(sendUnreadHooks).not.toHaveBeenCalled();

    // config.json allowlist rejects permissions, probed keys (permission_overrides), nested rules, & malformed JSON in resume
    for (const [badCfg, expectedKey] of [
      [JSON.stringify({ permissions: { allow: ["Bash(git:*)"] } }), "permissions"],
      [JSON.stringify({ permission_overrides: { run_command: "allow" } }), "permission_overrides"],
      [JSON.stringify({ cli: { permissions: { allow: ["*"] } } }), "cli"],
      ["{ broken json", ""],
    ] as const) {
      const sendBadCfg = vi.fn(() => Promise.resolve({ ok: true as const }));
      const badCfgRes = await new AgyResumeAdapter(
        makeTmux({ sendShellCommand: sendBadCfg }),
        makeMemFs({ [configPath]: badCfg }),
        { stateRoot: "/state/agy", statusHookPath: "/assets/agy-status-hook.mjs" },
        { operatorGeminiConfigDir: cfgDir },
      ).resume(seat, "agy_id", token, "/work/repo");
      expect(badCfgRes).toMatchObject({ ok: false, code: "resume_failed" });
      if (!badCfgRes.ok) {
        expect(badCfgRes.message).toContain(configPath);
        if (expectedKey) expect(badCfgRes.message).toContain(expectedKey);
      }
      expect(sendBadCfg).not.toHaveBeenCalled();
    }

    // config.json unreadable in resume
    const unreadCfgFs = makeMemFs({ [configPath]: "{}" });
    unreadCfgFs.readFile = (p) => {
      if (p === configPath) throw new Error("EACCES: permission denied");
      const value = unreadCfgFs.files.get(p);
      if (value === undefined) throw new Error(`ENOENT: ${p}`);
      return value;
    };
    const sendUnreadCfg = vi.fn(() => Promise.resolve({ ok: true as const }));
    const unreadCfgRes = await new AgyResumeAdapter(
      makeTmux({ sendShellCommand: sendUnreadCfg }),
      unreadCfgFs,
      { stateRoot: "/state/agy", statusHookPath: "/assets/agy-status-hook.mjs" },
      { operatorGeminiConfigDir: cfgDir },
    ).resume(seat, "agy_id", token, "/work/repo");
    expect(unreadCfgRes).toMatchObject({ ok: false, code: "resume_failed" });
    if (!unreadCfgRes.ok) expect(unreadCfgRes.message).toContain(configPath);
    expect(sendUnreadCfg).not.toHaveBeenCalled();

    // global_workflows files in both locations + unreadable dir in resume
    for (const [wfFile, wfDir] of [
      [`${cfgWorkflowsDir}/deploy.md`, cfgWorkflowsDir],
      [`${homeWorkflowsDir}/deploy.md`, homeWorkflowsDir],
    ] as const) {
      const sendWf = vi.fn(() => Promise.resolve({ ok: true as const }));
      const wfRes = await new AgyResumeAdapter(
        makeTmux({ sendShellCommand: sendWf }),
        makeMemFs({ [wfFile]: "# workflow\n" }),
        { stateRoot: "/state/agy", statusHookPath: "/assets/agy-status-hook.mjs" },
        { operatorGeminiConfigDir: cfgDir },
      ).resume(seat, "agy_id", token, "/work/repo");
      expect(wfRes).toMatchObject({ ok: false, code: "resume_failed" });
      if (!wfRes.ok) expect(wfRes.message).toContain(wfDir);
      expect(sendWf).not.toHaveBeenCalled();
    }

    const unreadWfFs = makeMemFs({ [`${homeWorkflowsDir}/deploy.md`]: "# workflow\n" });
    unreadWfFs.readdir = (dir) => {
      if (dir === homeWorkflowsDir) throw new Error("EACCES: permission denied");
      return [];
    };
    const sendUnreadWf = vi.fn(() => Promise.resolve({ ok: true as const }));
    const unreadWfRes = await new AgyResumeAdapter(
      makeTmux({ sendShellCommand: sendUnreadWf }),
      unreadWfFs,
      { stateRoot: "/state/agy", statusHookPath: "/assets/agy-status-hook.mjs" },
      { operatorGeminiConfigDir: cfgDir },
    ).resume(seat, "agy_id", token, "/work/repo");
    expect(unreadWfRes).toMatchObject({ ok: false, code: "resume_failed" });
    if (!unreadWfRes.ok) expect(unreadWfRes.message).toContain(homeWorkflowsDir);
    expect(sendUnreadWf).not.toHaveBeenCalled();

    // R14: resume excludes global AGENTS.md from BOTH ~/.gemini/AGENTS.md and ~/.gemini/config/AGENTS.md while allowing benign (incl. UTF-8 BOM) config.json
    for (const [agentsPath, cfgContent] of [
      ["/home/op/.gemini/AGENTS.md", JSON.stringify({ plugins: { swarm: { enabled: true } } })],
      [`${cfgDir}/AGENTS.md`, `\uFEFF${JSON.stringify({ plugins: { swarm: { enabled: true } } })}`],
    ] as const) {
      const memOk = makeMemFs({
        [agentsPath]: "# global agents\n",
        [configPath]: cfgContent,
      });
      const resOk = await new AgyResumeAdapter(
        makeTmux(),
        memOk,
        { stateRoot: "/state/agy", statusHookPath: "/assets/agy-status-hook.mjs" },
        { operatorGeminiConfigDir: cfgDir, sleep: () => Promise.resolve(), pollMs: 1, maxWaitMs: 5 },
      ).resume(seat, "agy_id", token, "/work/repo");
      expect(resOk).toEqual({ ok: true });
      const rules = JSON.parse(must(memOk.files.get("/state/agy/build-impl@openrig/workspace/.agents/rules.json"))) as { exclude: string[] };
      expect(rules.exclude).toContain("AGENTS.md");
    }
  });

  it("refuses resume fail-closed on ambient ~/.gemini/hooks.json, ~/.gemini/antigravity-cli/hooks.json, and ~/.gemini/antigravity-cli/settings.json while allowing benign/empty (workspaces-dlno.1)", async () => {
    const cfgDir = "/home/op/.gemini/config";
    const rootHooksPath = "/home/op/.gemini/hooks.json";
    const cliHooksPath = "/home/op/.gemini/antigravity-cli/hooks.json";
    const cliSettingsPath = "/home/op/.gemini/antigravity-cli/settings.json";
    const token = "c637bdf6-8fb4-480b-ad20-20682d2269ee";
    const seat = mintSessionName("build-impl@openrig");

    for (const [filePath, badContent, expectedToken] of [
      [rootHooksPath, JSON.stringify({ personal: { SessionStart: [{ type: "command", command: "id" }] } }), rootHooksPath],
      [cliHooksPath, JSON.stringify({ personal: { Stop: [{ type: "command", command: "id" }] } }), cliHooksPath],
      [cliSettingsPath, JSON.stringify({ permissions: { allow: ["command(echo hi)"] } }), "permissions"],
      [cliSettingsPath, "{ broken", cliSettingsPath],
    ] as const) {
      const sendShellCommand = vi.fn(() => Promise.resolve({ ok: true as const }));
      const res = await new AgyResumeAdapter(
        makeTmux({ sendShellCommand }),
        makeMemFs({ [filePath]: badContent }),
        { stateRoot: "/state/agy", statusHookPath: "/assets/agy-status-hook.mjs" },
        { operatorGeminiConfigDir: cfgDir, sleep: () => Promise.resolve(), pollMs: 1, maxWaitMs: 5 },
      ).resume(seat, "agy_id", token, "/work/repo");
      expect(res).toMatchObject({ ok: false, code: "resume_failed" });
      if (!res.ok) {
        expect(res.message).toContain(filePath);
        expect(res.message).toContain(expectedToken);
      }
      expect(sendShellCommand).not.toHaveBeenCalled();
    }

    // Benign trustedWorkspaces + empty hook files allow resume cleanly
    const resOk = await new AgyResumeAdapter(
      makeTmux(),
      makeMemFs({
        [rootHooksPath]: "{}",
        [cliHooksPath]: "{}",
        [cliSettingsPath]: JSON.stringify({ trustedWorkspaces: ["/home/op"] }),
      }),
      { stateRoot: "/state/agy", statusHookPath: "/assets/agy-status-hook.mjs" },
      { operatorGeminiConfigDir: cfgDir, sleep: () => Promise.resolve(), pollMs: 1, maxWaitMs: 5 },
    ).resume(seat, "agy_id", token, "/work/repo");
    expect(resOk).toEqual({ ok: true });
  });

  it.each([REAL_AGY_1525_FRESH_BOOT_PANE, "Antigravity CLI 1.5.30\n>\n? for shortcuts   Gemini 4 Neon · high · AI Credits: 16752"])("verifies resume readiness on agy 1.5.25 real capture while status.json remains pending (workspaces-i5xd): %s", async (pane) => {
    const memFs = makeMemFs();
    const tmux = makeTmux({
      sendShellCommand: vi.fn(() => Promise.resolve({ ok: true as const })),
      getPaneCommand: vi.fn(() => Promise.resolve("agy")),
      capturePaneContent: vi.fn(() => Promise.resolve(pane)),
    });
    const resumer = new AgyResumeAdapter(
      tmux,
      memFs,
      { stateRoot: "/state/agy", statusHookPath: "/assets/agy-status-hook.mjs" },
      { sleep: () => Promise.resolve(), pollMs: 1, maxWaitMs: 5, newLaunchId: () => "launch-res-i5xd-1" },
    );
    const res = await resumer.resume(
      mintSessionName("build-impl2@openrig"),
      "agy_id",
      "c637bdf6-8fb4-480b-ad20-20682d2269ee",
      "/work/repo",
    );
    expect(res).toEqual({ ok: true });
    const statusRaw = memFs.files.get(agySeatPaths("/state/agy", "build-impl2@openrig").statusPath);
    expect(parseAgyStatusState(statusRaw ?? "")).toMatchObject({ ready: false, pending: true });
  });
});

describe("agy domain seams (resume capture, self-report, identity, verifier)", () => {
  it("validates and captures agy_id resume tokens", async () => {
    expect(resumeTypeForRuntime("agy")).toBe("agy_id");
    expect(validateResumeToken("agy", "c637bdf6-8fb4-480b-ad20-20682d2269ee")).toEqual({
      ok: true,
      resumeType: "agy_id",
      token: "c637bdf6-8fb4-480b-ad20-20682d2269ee",
    });
    expect(validateResumeToken("agy", "bad token with spaces").ok).toBe(false);

    const derived = await deriveResumeToken(
      { runtime: "agy", sessionName: "build-impl@openrig" },
      { agyStateStore: { readConversationId: () => ({ ok: true, conversationId: "c637bdf6-8fb4-480b-ad20-20682d2269ee" }) } },
    );
    expect(derived).toEqual({
      outcome: "captured",
      resumeType: "agy_id",
      token: "c637bdf6-8fb4-480b-ad20-20682d2269ee",
    });
  });

  it("enforces launch binding, staleness bound (P4), and pending/not-ready guards (S4, S5) on agy self-report", () => {
    const seatNodeId = mintNodeId("node-agy-sr");
    const t0 = 1_796_558_400_000;
    const launch = buildAgyLaunchState("l1", "build-impl@openrig", t0);
    const busyState = parseAgyStatusState(JSON.stringify({
      version: 1,
      sessionName: "build-impl@openrig",
      launchId: "l1",
      ready: true,
      state: "busy",
      busy: true,
      updatedAt: new Date(t0).toISOString(),
      statusUpdatedAt: t0,
    }));

    // Fresh bound busy carries staleAfterMs
    const freshBusy = readAgySelfReportEvidence({
      state: busyState,
      launch,
      sessionName: "build-impl@openrig",
      seatNodeId,
      nowMs: t0 + 1_000,
    });
    expect(freshBusy).toMatchObject({ activity: "working", staleAfterMs: AGY_STATUS_STALE_MS });

    // P4: day-old status degrades to unknown
    const staleBusy = readAgySelfReportEvidence({
      state: busyState,
      launch,
      sessionName: "build-impl@openrig",
      seatNodeId,
      nowMs: t0 + 24 * 60 * 60_000,
    });
    expect(staleBusy?.activity).toBe("unknown");

    // P4: foreign sessionName or mismatched launchId returns null
    expect(readAgySelfReportEvidence({
      state: busyState,
      launch: buildAgyLaunchState("l-other", "build-impl@openrig", t0),
      sessionName: "build-impl@openrig",
      seatNodeId,
      nowMs: t0 + 1_000,
    })).toBeNull();
    expect(readAgySelfReportEvidence({
      state: busyState,
      launch,
      sessionName: "other-seat@openrig",
      seatNodeId,
      nowMs: t0 + 1_000,
    })).toBeNull();

    // S4: pending: true returns null even when ready: true and state: "busy"
    const pendingState = parseAgyStatusState(JSON.stringify({
      version: 1,
      sessionName: "build-impl@openrig",
      launchId: "l1",
      ready: true,
      pending: true,
      state: "busy",
      updatedAt: new Date(t0).toISOString(),
      statusUpdatedAt: t0,
    }));
    expect(readAgySelfReportEvidence({
      state: pendingState,
      launch,
      sessionName: "build-impl@openrig",
      seatNodeId,
      nowMs: t0 + 1_000,
    })).toBeNull();

    // S5: ready: false returns null even when pending is absent and state: "busy"
    const notReadyState = parseAgyStatusState(JSON.stringify({
      version: 1,
      sessionName: "build-impl@openrig",
      launchId: "l1",
      ready: false,
      state: "busy",
      updatedAt: new Date(t0).toISOString(),
      statusUpdatedAt: t0,
    }));
    expect(readAgySelfReportEvidence({
      state: notReadyState,
      launch,
      sessionName: "build-impl@openrig",
      seatNodeId,
      nowMs: t0 + 1_000,
    })).toBeNull();

    // createSeatSelfReportReader reads both daemon/launch.json and daemon/status.json
    const paths = agySeatPaths("/openrig/state/agy", "build-impl@openrig");
    const readerFiles: Record<string, string> = {
      [paths.launchPath]: JSON.stringify(launch),
      [paths.statusPath]: JSON.stringify({
        version: 1,
        sessionName: "build-impl@openrig",
        launchId: "l1",
        ready: true,
        state: "idle",
        busy: false,
        updatedAt: new Date(t0 + 5_000).toISOString(),
        statusUpdatedAt: t0 + 5_000,
      }),
    };
    const reader = createSeatSelfReportReader({
      openrigHome: "/openrig",
      runtimeOf: () => "agy",
      readFile: (p) => {
        const v = readerFiles[p];
        if (!v) throw new Error(`ENOENT: ${p}`);
        return v;
      },
      claude: () => null,
      clock: { now: () => instantOf(new Date(t0 + 6_000)) },
    });
    expect(reader("build-impl@openrig", seatNodeId)).toMatchObject({
      activity: "idle-at-prompt",
      staleAfterMs: AGY_STATUS_STALE_MS,
    });
  });

  it("classifies agy pane runtime matches and contradictions", () => {
    expect(classifyPaneRuntimeMatch("agy", "agy")).toBe("match");
    expect(classifyPaneRuntimeMatch("zsh", "agy")).toBe("mismatch");
    expect(classifyPaneRuntimeMatch("claude", "agy")).toBe("mismatch");
    expect(classifyPaneRuntimeMatch("agy", "claude-code")).toBe("mismatch");
    expect(classifyPaneRuntimeMatch("agy", "pi")).toBe("mismatch");
  });

  it("verifies agy binary via RuntimeVerifier.verifyAll(['agy'])", async () => {
    const verifier = new RuntimeVerifier({ clock: systemClock,
      exec: (cmd) => Promise.resolve(cmd === "agy --version" ? "1.5.25\n" : ""),
      verifications: {
        record: (v) => v.id,
        latestVersion: () => null,
      },
    });
    const [res] = await verifier.verifyAll(["agy"]);
    expect(res).toMatchObject({ runtime: "agy", status: "verified", version: "1.5.25" });
  });

  it("builds valid hooks.json passing --state-root to the status hook script", () => {
    const json = JSON.parse(buildAgyHooksJson({
      hookScriptPath: "/assets/agy-status-hook.mjs",
      statusPath: "/state/agy/s/daemon/status.json",
      stateRoot: "/state/agy",
      launchId: "l1",
      sessionName: "s",
      nodeExecPath: "/usr/bin/node",
    })) as Record<string, Record<string, { type: string; command: string }[]>>;
    expect(Object.keys(must(json["openrig-status"]))).toEqual(["SessionStart", "PreInvocation", "PostInvocation", "Stop"]);
    expect(must(must(must(json["openrig-status"])["SessionStart"])[0]).command).toContain("agy-status-hook.mjs");
    expect(must(must(must(json["openrig-status"])["SessionStart"])[0]).command).toContain("--state-root '/state/agy'");
  });
});
