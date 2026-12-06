import { describe, it, expect, vi } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AgyRuntimeAdapter, type AgyAdapterFsOps, type AgyTmuxSurface } from "../src/adapters/agy-runtime-adapter.js";
import { AgyResumeAdapter } from "../src/adapters/agy-resume.js";
import {
  agySeatPaths, buildAgyCommand, buildAgyDisabledMcpConfig, buildAgyExcludeManifest,
  buildAgyHooksJson, buildAgySettingsJson, buildPendingAgyStatusState, classifyAgyPaneAttention,
  isAgyMissingConversationPane, isAgyPaneReady, parseAgyStatusState, resolveAgyPosture,
} from "../src/adapters/agy-protocol.js";
import { createSeatSelfReportReader, readAgySelfReportEvidence } from "../src/adapters/runner-self-report.js";
import { validateResumeToken, resumeTypeForRuntime } from "../src/domain/resume-token-validation.js";
import { deriveResumeToken } from "../src/domain/resume-token-capture.js";
import { classifyPaneRuntimeMatch } from "../src/domain/seat-identity-reconciler.js";
import { RuntimeVerifier } from "../src/domain/runtime-verifier.js";
import type { NodeBinding } from "../src/domain/runtime-adapter.js";
import type { ProjectionPlan } from "../src/domain/projection-planner.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { timeTextOf } from "../src/domain/time-values.js";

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
  const files = new Map<string, string>(Object.entries(initial));
  return {
    files,
    readFile: (p) => {
      const value = files.get(p);
      if (value === undefined) throw new Error(`ENOENT: ${p}`);
      return value;
    },
    writeFile: (p, content) => { files.set(p, content); },
    exists: (p) => files.has(p) || [...files.keys()].some((k) => k.startsWith(`${p}/`)),
    mkdirp: () => {},
    readdir: (dir) => {
      const prefix = dir.endsWith("/") ? dir : `${dir}/`;
      const children = new Set<string>();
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

describe("agy-protocol", () => {
  it("builds isolated per-seat paths and rejects path-traversal session names", () => {
    const p = agySeatPaths("/state/agy", "build-impl@openrig");
    expect(p.seatDir).toBe("/state/agy/build-impl@openrig");
    expect(p.skillsDir).toBe("/state/agy/build-impl@openrig/.agents/skills");
    expect(p.hooksPath).toBe("/state/agy/build-impl@openrig/.agents/hooks.json");
    expect(p.skillsManifestPath).toBe("/state/agy/build-impl@openrig/.agents/skills.json");
    expect(p.pluginsManifestPath).toBe("/state/agy/build-impl@openrig/.agents/plugins.json");
    expect(p.rulesManifestPath).toBe("/state/agy/build-impl@openrig/.agents/rules.json");
    expect(p.agentsManifestPath).toBe("/state/agy/build-impl@openrig/.agents/agents.json");
    expect(p.mcpConfigPath).toBe("/state/agy/build-impl@openrig/.agents/mcp_config.json");
    expect(p.agentsMdPath).toBe("/state/agy/build-impl@openrig/AGENTS.md");
    expect(p.settingsPath).toBe("/state/agy/build-impl@openrig/settings.json");
    expect(p.statusPath).toBe("/state/agy/build-impl@openrig/status.json");
    expect(() => agySeatPaths("/state/agy", "../escape")).toThrow(/Invalid agy session name/);
    expect(() => agySeatPaths("/state/agy", "a/b")).toThrow(/Invalid agy session name/);
  });

  it("generates session-only settings.json trusting cwd and isolated seatDir", () => {
    const parsed = JSON.parse(buildAgySettingsJson("/work/repo", "/state/agy/build-impl@openrig")) as {
      trustedWorkspaces: string[];
      allowNonWorkspaceAccess: boolean;
    };
    expect(parsed.trustedWorkspaces).toEqual(["/work/repo", "/state/agy/build-impl@openrig"]);
    expect(parsed.allowNonWorkspaceAccess).toBe(true);
  });

  it("builds lean-seat exclude manifests and ambient MCP disable config", () => {
    const manifest = JSON.parse(buildAgyExcludeManifest(["aws-cdk", "house-doctrine", "aws-bedrock"], new Set(["house-doctrine"]))) as { exclude: string[] };
    expect(manifest.exclude).toEqual(["aws-bedrock", "aws-cdk"]);

    const disabledMcp = buildAgyDisabledMcpConfig(JSON.stringify({
      mcpServers: {
        personalGithub: { command: "npx" },
        allowedServer: { command: "node" },
      },
    }), new Set(["allowedServer"]));
    expect(disabledMcp).not.toBeNull();
    expect(JSON.parse(disabledMcp!)).toEqual({
      mcpServers: { personalGithub: { disabled: true } },
    });
    expect(buildAgyDisabledMcpConfig("")).toBeNull();
  });

  it("builds agy command with model, effort, posture, isolated add-dir, and optional resume", () => {
    const cmd = buildAgyCommand({
      seatDir: "/state/agy/build-impl@openrig",
      settingsPath: "/state/agy/build-impl@openrig/settings.json",
      logPath: "/state/agy/build-impl@openrig/agy.log",
      model: "gemini-4-neon-high",
      effort: "high",
      posture: "full_bypass",
      resumeToken: "c637bdf6-8fb4-480b-ad20-20682d2269ee",
    });
    expect(cmd).toContain("agy --settings '/state/agy/build-impl@openrig/settings.json'");
    expect(cmd).toContain("--add-dir '/state/agy/build-impl@openrig'");
    expect(cmd).toContain("--log-file '/state/agy/build-impl@openrig/agy.log'");
    expect(cmd).toContain("--dangerously-skip-permissions");
    expect(cmd).toContain("--model 'gemini-4-neon-high'");
    expect(cmd).toContain("--effort 'high'");
    expect(cmd).toContain("--resume 'c637bdf6-8fb4-480b-ad20-20682d2269ee'");

    const autoCmd = buildAgyCommand({
      seatDir: "/s",
      settingsPath: "/s/settings.json",
      logPath: "/s/agy.log",
      posture: "auto",
    });
    expect(autoCmd).toContain("--mode auto");
    expect(autoCmd).not.toContain("--dangerously-skip-permissions");
  });

  it("resolves agy permission posture cleanly", () => {
    expect(resolveAgyPosture({ launchPosture: "floor", yolo: true })).toBe("floor");
    expect(resolveAgyPosture({ launchPosture: "full_bypass" })).toBe("full_bypass");
    expect(resolveAgyPosture({ yolo: true })).toBe("full_bypass");
    expect(resolveAgyPosture({ teamPermissionDefault: true })).toBe("full_bypass");
    expect(resolveAgyPosture({})).toBe("auto");
  });

  it("classifies ready panes, early-boot panes, silent keyring sign-in, login/trust gates, and missing conversations", () => {
    expect(isAgyPaneReady("? for shortcuts    auto · Gemini 4 Neon · low")).toBe(true);
    expect(isAgyPaneReady("Antigravity CLI 1.5.25\n> \n? for shortcuts")).toBe(false);
    expect(isAgyPaneReady("Select your login method: Google OAuth")).toBe(false);
    expect(classifyAgyPaneAttention("Select your login method: Google OAuth")?.code).toBe("login_required");
    expect(classifyAgyPaneAttention("Welcome to the Antigravity CLI. You are currently not signed in.\n⣷  Signing in...")).toBeNull();
    expect(classifyAgyPaneAttention("Do you trust this workspace?")?.code).toBe("trust_gate");
    expect(isAgyMissingConversationPane("Error: conversation abc-123 not found")).toBe(true);
    expect(isAgyMissingConversationPane("? for shortcuts")).toBe(false);
  });

  it("round-trips pending and live AgyStatusState records", () => {
    const pending = buildPendingAgyStatusState("launch-1", "build-impl@openrig", 1_796_560_000_000);
    const parsed = parseAgyStatusState(JSON.stringify(pending));
    expect(parsed).toMatchObject({ version: 1, launchId: "launch-1", ready: false, pending: true });
    expect(parseAgyStatusState("not json")).toBeNull();
    expect(parseAgyStatusState(JSON.stringify({ version: 2 }))).toBeNull();
  });
});

describe("agy-status-hook.mjs", () => {
  it("writes atomic status.json on SessionStart and Stop and always emits {}", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "openrig-agy-hook-"));
    try {
      const statusPath = path.join(tmpDir, "status.json");
      const hookPath = path.resolve(import.meta.dirname, "../assets/agy-status-hook.mjs");

      const startOut = execFileSync(process.execPath, [
        hookPath, "--status", statusPath, "--launch-id", "launch-42", "--session", "build-impl@openrig",
      ], {
        input: JSON.stringify({
          hookEventName: "SessionStart",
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

      const stopOut = execFileSync(process.execPath, [
        hookPath, "--status", statusPath, "--launch-id", "launch-42", "--session", "build-impl@openrig",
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
      const afterStop = parseAgyStatusState(fs.readFileSync(statusPath, "utf8"));
      expect(afterStop).toMatchObject({
        ready: true,
        state: "idle",
        busy: false,
        fullyIdle: true,
        terminationReason: "NO_TOOL_CALL",
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("AgyRuntimeAdapter", () => {
  it("projects skills and guidance into isolated per-seat stateDir without touching cwd", async () => {
    const memFs = makeMemFs({
      "/src/skills/house-doctrine/SKILL.md": "# House Doctrine\n",
      "/src/guidance/culture.md": "# Rig Culture\n",
    });
    const tmux = makeTmux();
    const adapter = new AgyRuntimeAdapter({
      tmux,
      fsOps: memFs,
      stateRoot: "/state/agy",
      statusHookPath: "/assets/agy-status-hook.mjs",
    });
    const binding = makeBinding();
    expect(adapter.skillTargetPath(binding.tmuxSession, "house-doctrine")).toBe(
      "/state/agy/build-impl@openrig/.agents/skills/house-doctrine/SKILL.md",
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
    expect(memFs.files.get("/state/agy/build-impl@openrig/.agents/skills/house-doctrine/SKILL.md")).toBe("# House Doctrine\n");
    expect(memFs.files.get("/state/agy/build-impl@openrig/AGENTS.md")).toContain("# Rig Culture");
    expect(memFs.files.has("/work/repo/AGENTS.md")).toBe(false);
  });

  it("launches lean agy seat with isolated settings/hooks/exclude manifests and becomes ready on TUI prompt chrome", async () => {
    const memFs = makeMemFs({
      "/home/op/.gemini/config/skills/aws-bedrock/SKILL.md": "# ambient\n",
      "/home/op/.gemini/config/skills/house-doctrine/SKILL.md": "# ambient copy\n",
      "/home/op/.gemini/config/plugins/personal-plugin/plugin.json": "{}",
      "/home/op/.gemini/config/mcp_config.json": JSON.stringify({ mcpServers: { personalSlack: { command: "npx" } } }),
      "/state/agy/build-impl@openrig/.agents/skills/house-doctrine/SKILL.md": "# projected\n",
    });
    const sendShellCommand = vi.fn(() => Promise.resolve({ ok: true as const }));
    const tmux = makeTmux({
      sendShellCommand,
      getPaneCommand: vi.fn(() => Promise.resolve("agy")),
      capturePaneContent: vi.fn(() => Promise.resolve("Antigravity CLI 1.5.25\n? for shortcuts   auto · Gemini 4 Neon · high")),
      hasSession: vi.fn(() => Promise.resolve(true)),
    });
    const adapter = new AgyRuntimeAdapter({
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
    const result = await adapter.launchHarness(binding, { name: binding.tmuxSession! });

    expect(result).toEqual({ ok: true });
    expect(sendShellCommand).toHaveBeenCalledTimes(1);
    const sentCmd = (sendShellCommand.mock.calls[0] as unknown[])[1] as string;
    expect(sentCmd).toContain("--dangerously-skip-permissions");
    expect(sentCmd).toContain("--add-dir '/state/agy/build-impl@openrig'");
    expect(sentCmd).toContain("--model 'gemini-4-neon-high'");
    expect(sentCmd).toContain("--effort 'high'");
    expect(memFs.files.has("/state/agy/build-impl@openrig/settings.json")).toBe(true);
    expect(memFs.files.has("/state/agy/build-impl@openrig/.agents/hooks.json")).toBe(true);

    // Lean-seat verification: projected `house-doctrine` kept, ambient `aws-bedrock`, `personal-plugin`, and `personalSlack` excluded/disabled
    const skillsManifest = JSON.parse(memFs.files.get("/state/agy/build-impl@openrig/.agents/skills.json")!) as { exclude: string[] };
    expect(skillsManifest.exclude).toEqual(["aws-bedrock"]);
    const pluginsManifest = JSON.parse(memFs.files.get("/state/agy/build-impl@openrig/.agents/plugins.json")!) as { exclude: string[] };
    expect(pluginsManifest.exclude).toEqual(["personal-plugin"]);
    const mcpDisabled = JSON.parse(memFs.files.get("/state/agy/build-impl@openrig/.agents/mcp_config.json")!) as { mcpServers: Record<string, { disabled: boolean }> };
    expect(mcpDisabled.mcpServers["personalSlack"]).toEqual({ disabled: true });

    const ready = await adapter.checkReady(binding);
    expect(ready).toEqual({ ready: true });
  });

  it("surfaces login_required attention_required when agy prompts for OAuth sign-in", async () => {
    const memFs = makeMemFs();
    const tmux = makeTmux({
      sendShellCommand: vi.fn(() => Promise.resolve({ ok: true as const })),
      getPaneCommand: vi.fn(() => Promise.resolve("agy")),
      capturePaneContent: vi.fn(() => Promise.resolve("Select your login method:\n> Google OAuth")),
    });
    const adapter = new AgyRuntimeAdapter({
      tmux,
      fsOps: memFs,
      stateRoot: "/state/agy",
      statusHookPath: "/assets/agy-status-hook.mjs",
      sleep: () => Promise.resolve(),
      readinessAttempts: 2,
      readinessPollMs: 1,
    });
    const binding = makeBinding();
    const result = await adapter.launchHarness(binding, { name: binding.tmuxSession! });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.recovery).toBe("attention_required");
      expect(result.error).toContain("login_required");
    }
  });
});

describe("AgyResumeAdapter", () => {
  it("resumes by agy_id conversation ID and returns retry_fresh on missing conversation", async () => {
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
      "full_bypass",
      "high",
    );
    expect(okRes).toEqual({ ok: true });
    const sentCmd = (sendShellCommand.mock.calls[0] as unknown[])[1] as string;
    expect(sentCmd).toContain("--resume 'c637bdf6-8fb4-480b-ad20-20682d2269ee'");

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

  it("reads agy self-report evidence from status.json", () => {
    const seatNodeId = mintNodeId("node-agy-sr");
    const busyState = parseAgyStatusState(JSON.stringify({
      version: 1,
      sessionName: "build-impl@openrig",
      launchId: "l1",
      ready: true,
      state: "busy",
      busy: true,
      updatedAt: "2026-12-06T12:00:00.000Z",
      statusUpdatedAt: 1_796_558_400_000,
    }));
    expect(readAgySelfReportEvidence({ state: busyState, sessionName: "build-impl@openrig", seatNodeId, nowMs: 1_796_558_401_000 })?.activity).toBe("working");

    const reader = createSeatSelfReportReader({
      openrigHome: "/openrig",
      runtimeOf: () => "agy",
      readFile: () => JSON.stringify({
        version: 1,
        sessionName: "build-impl@openrig",
        launchId: "l1",
        ready: true,
        state: "idle",
        busy: false,
        updatedAt: "2026-12-06T12:00:05.000Z",
        statusUpdatedAt: 1_796_558_405_000,
      }),
      claude: () => null,
      now: () => 1_796_558_406_000,
    });
    expect(reader("build-impl@openrig", seatNodeId)?.activity).toBe("idle-at-prompt");
  });

  it("classifies agy pane runtime matches and contradictions", () => {
    expect(classifyPaneRuntimeMatch("agy", "agy")).toBe("match");
    expect(classifyPaneRuntimeMatch("zsh", "agy")).toBe("mismatch");
    expect(classifyPaneRuntimeMatch("claude", "agy")).toBe("mismatch");
    expect(classifyPaneRuntimeMatch("agy", "claude-code")).toBe("mismatch");
    expect(classifyPaneRuntimeMatch("agy", "pi")).toBe("mismatch");
  });

  it("verifies agy binary via RuntimeVerifier.verifyAll(['agy'])", async () => {
    const verifier = new RuntimeVerifier({
      exec: (cmd) => Promise.resolve(cmd === "agy --version" ? "1.5.25\n" : ""),
      verifications: {
        sharesConnectionWith: () => true,
        record: (v) => v.id,
        latestVersion: () => null,
      },
    });
    const [res] = await verifier.verifyAll(["agy"]);
    expect(res).toMatchObject({ runtime: "agy", status: "verified", version: "1.5.25" });
  });

  it("builds valid hooks.json pointing to the status hook script", () => {
    const json = JSON.parse(buildAgyHooksJson({
      hookScriptPath: "/assets/agy-status-hook.mjs",
      statusPath: "/state/agy/s/status.json",
      launchId: "l1",
      sessionName: "s",
      nodeExecPath: "/usr/bin/node",
    })) as Record<string, Record<string, Array<{ type: string; command: string }>>>;
    expect(Object.keys(json["openrig-status"]!)).toEqual(["SessionStart", "PreInvocation", "PostInvocation", "Stop"]);
    expect(json["openrig-status"]!["SessionStart"]![0]!.command).toContain("agy-status-hook.mjs");
  });
});
