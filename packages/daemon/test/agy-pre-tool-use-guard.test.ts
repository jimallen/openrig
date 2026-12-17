// workspaces-x0hp3: unit, subprocess, adapter-site, and wiring-parity pins for
// operator-configured Antigravity (`agy`) PreToolUse run_command guard injection (bash-guard).
import { systemClock } from "../src/adapters/system-clock.js";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AGY_PRE_TOOL_USE_GUARD_HOOK_NAME,
  AGY_PRE_TOOL_USE_GUARD_HOOK_TIMEOUT_SEC,
  AGY_PRE_TOOL_USE_GUARD_INNER_TIMEOUT_MS,
  buildAgyPreToolUseGuardHookCommand,
  buildAgyPreToolUseGuardHookConfig,
  parseAgyPreToolUseGuardCommand,
  resolveAgyPreToolUseGuardForLaunch,
  type AgyPreToolUseGuardBinaryProbe,
  type AgyPreToolUseGuardSetting,
} from "../src/domain/provider/agy/agy-pre-tool-use-guard.js";
import { nodeAgyPreToolUseGuardBinaryProbe } from "../src/adapters/node-agy-pre-tool-use-guard-probe.js";
import { buildAgyHooksJson, type AgyConfinementFsOps } from "../src/adapters/agy-protocol.js";
import { AgyRuntimeAdapter, type AgyAdapterFsOps, type AgyTmuxSurface } from "../src/adapters/agy-runtime-adapter.js";
import { AgyResumeAdapter, type AgyResumeFsOps } from "../src/adapters/agy-resume.js";
import { SETTINGS_VALID_KEYS, SettingsStore } from "../src/domain/user-settings/settings-store.js";
import type { SettingsFile } from "../src/domain/user-settings/settings-file.js";
import { NOOP_DIAGNOSTIC_SINK } from "../src/domain/diagnostic-sink.js";
import type { NodeBinding } from "../src/domain/runtime-adapter.js";
import { nodeId } from "../src/domain/node-id.js";
import { sessionName } from "../src/domain/session-name.js";
import { timeTextOf } from "../src/domain/time-values.js";
import { must } from "./helpers/must.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");
const BRIDGE_SCRIPT_PATH = fileURLToPath(new URL("../assets/agy-pre-tool-use-guard.mjs", import.meta.url));
const STATUS_HOOK_PATH = fileURLToPath(new URL("../assets/agy-status-hook.mjs", import.meta.url));

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeMemSettingsFile(initialContent: string | null = null): SettingsFile & { text: string | null } {
  const box: SettingsFile & { text: string | null } = {
    path: "/mem/.openrig/config.json",
    text: initialContent,
    exists: () => box.text !== null,
    read: () => (box.text === null ? { ok: false, problem: "missing", message: "missing" } : { ok: true, content: box.text }),
    write: (content: string) => {
      box.text = content;
    },
    remove: () => {
      box.text = null;
    },
  };
  return box;
}

function makeFakeProbe(overrides?: Partial<AgyPreToolUseGuardBinaryProbe>): AgyPreToolUseGuardBinaryProbe {
  return {
    checkExecutable: overrides?.checkExecutable ?? (() => ({ ok: true })),
    checkReadableFile: overrides?.checkReadableFile ?? (() => ({ ok: true })),
  };
}

function makeFakeFsOps(): AgyAdapterFsOps & AgyResumeFsOps & { files: Map<string, string> } {
  const files: Map<string, string> = new Map();
  const dirs: Set<string> = new Set(["/"]);
  const addDirTree = (dir: string): void => {
    let cur = path.resolve(dir);
    while (!dirs.has(cur)) {
      dirs.add(cur);
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  };
  return {
    files,
    exists: (p: string) => files.has(p) || dirs.has(p),
    mkdirp: (d: string) => { addDirTree(d); },
    readFile: (p: string) => {
      const content = files.get(p);
      if (content === undefined) throw new Error(`ENOENT: ${p}`);
      return content;
    },
    writeFile: (p: string, c: string) => {
      addDirTree(path.dirname(p));
      files.set(p, c);
    },
    readdir: () => [],
    listFiles: () => [],
    removeFile: (p: string) => { files.delete(p); },
    removeEmptyDir: () => false,
    realpath: (p: string) => p,
    statMode: () => 0o600,
    chmod: () => undefined,
    lstat: (p: string) => {
      if (files.has(p)) return "file";
      if (dirs.has(p)) return "directory";
      return null;
    },
    mkdir0700: (d: string) => { addDirTree(d); },
    writeFileAtomic: (p: string, c: string | Uint8Array) => {
      addDirTree(path.dirname(p));
      files.set(p, typeof c === "string" ? c : Buffer.from(c).toString("utf8"));
    },
  } satisfies AgyConfinementFsOps & AgyAdapterFsOps & AgyResumeFsOps & { files: Map<string, string> };
}

function makeReadyTmux(): { tmux: AgyTmuxSurface; sendShellCommand: ReturnType<typeof vi.fn> } {
  const sendShellCommand = vi.fn().mockResolvedValue({ ok: true });
  const tmux: AgyTmuxSurface = {
    sendShellCommand,
    hasSession: vi.fn().mockResolvedValue(true),
    getPaneCommand: vi.fn().mockResolvedValue("agy"),
    capturePaneContent: vi.fn().mockResolvedValue("? for shortcuts   auto · Gemini 4 Neon · high"),
  };
  return { tmux, sendShellCommand };
}

function makeBinding(seatSession: string, cwd: string): NodeBinding {
  return {
    id: "binding-x0hp3-1",
    nodeId: nodeId("01TESTAGYPRETOOLUSE000001"),
    tmuxSession: sessionName(seatSession),
    tmuxWindow: null,
    tmuxPane: null,
    updatedAt: timeTextOf("2026-12-15T14:00:00.000Z"),
    cwd,
    launchPosture: "full_bypass",
  };
}

describe("workspaces-x0hp3 — domain policy & settings contract", () => {
  it("keeps domain/provider/agy/agy-pre-tool-use-guard.ts pure (zero node:fs, child_process, process, or adapter imports)", () => {
    const src = fs.readFileSync(
      path.join(REPO_ROOT, "packages/daemon/src/domain/provider/agy/agy-pre-tool-use-guard.ts"),
      "utf8",
    );
    expect(src).not.toMatch(/from\s+["'](?:node:)?(?:fs|child_process|os)(?:\/promises)?["']/);
    expect(src).not.toMatch(/from\s+["'][^"']*\/adapters\//);
    expect(src).not.toMatch(/\bprocess\.[A-Za-z_]/);
  });

  it("registers runtime.agy.pre_tool_use_guard in SETTINGS_VALID_KEYS and enforces argv validation", () => {
    expect(SETTINGS_VALID_KEYS as readonly string[]).toContain("runtime.agy.pre_tool_use_guard");

    const file = makeMemSettingsFile();
    const store = new SettingsStore(file, "/mem/.openrig", {}, NOOP_DIAGNOSTIC_SINK);
    expect(store.resolveOne("runtime.agy.pre_tool_use_guard")).toMatchObject({
      value: "",
      source: "default",
      defaultValue: "",
    });
    expect(store.resolveRawStrict("runtime.agy.pre_tool_use_guard")).toEqual({
      source: "unset",
      raw: undefined,
    });

    const validArgv = '["/home/op/.local/bin/bash-guard","--rules=kill-narrow,pipe-hint-narrow,hc-server-narrow,rm-shared"]';
    store.set("runtime.agy.pre_tool_use_guard", validArgv);
    expect(store.resolveOne("runtime.agy.pre_tool_use_guard")).toMatchObject({
      value: validArgv,
      source: "file",
    });
    expect(store.resolveRawStrict("runtime.agy.pre_tool_use_guard")).toEqual({
      source: "file",
      raw: validArgv,
    });

    expect(() => { store.set("runtime.agy.pre_tool_use_guard", "/home/op/.local/bin/bash-guard --rules=kill-narrow"); }).toThrow(
      /Invalid value for runtime\.agy\.pre_tool_use_guard/,
    );
    expect(() => { store.set("runtime.agy.pre_tool_use_guard", '["bash-guard"]'); }).toThrow(
      /absolute path/,
    );
  });

  it("resolveRawStrict surfaces malformed env or hand-edited config.json instead of silently falling back to off", () => {
    const badFile = makeMemSettingsFile(JSON.stringify({
      runtime: { agy: { preToolUseGuard: "/home/op/.local/bin/bash-guard --rules=rm-shared" } },
    }));
    const storeFromBadFile = new SettingsStore(badFile, "/mem/.openrig", {}, NOOP_DIAGNOSTIC_SINK);
    const strictFile = storeFromBadFile.resolveRawStrict("runtime.agy.pre_tool_use_guard");
    expect(strictFile.source).toBe("file");
    expect(parseAgyPreToolUseGuardCommand(strictFile.raw).kind).toBe("invalid");

    const storeFromBadEnv = new SettingsStore(
      makeMemSettingsFile(),
      "/mem/.openrig",
      { OPENRIG_RUNTIME_AGY_PRE_TOOL_USE_GUARD: "not-json" },
      NOOP_DIAGNOSTIC_SINK,
    );
    const strictEnv = storeFromBadEnv.resolveRawStrict("runtime.agy.pre_tool_use_guard");
    expect(strictEnv.source).toBe("env");
    expect(parseAgyPreToolUseGuardCommand(strictEnv.raw).kind).toBe("invalid");
  });

  it("parseAgyPreToolUseGuardCommand accepts off and absolute JSON argv, and rejects every invalid shape", () => {
    expect(parseAgyPreToolUseGuardCommand(undefined)).toEqual({ kind: "off" });
    expect(parseAgyPreToolUseGuardCommand(null)).toEqual({ kind: "off" });
    expect(parseAgyPreToolUseGuardCommand("")).toEqual({ kind: "off" });
    expect(parseAgyPreToolUseGuardCommand('["/usr/local/bin/bash-guard","--rules=kill-narrow"]')).toEqual({
      kind: "argv",
      argv: ["/usr/local/bin/bash-guard", "--rules=kill-narrow"],
    });

    for (const bad of [
      42,
      "   ",
      "/usr/local/bin/bash-guard",
      "[]",
      "{}",
      '["bash-guard"]',
      '["~/.local/bin/bash-guard"]',
      '["/bin/guard", 123]',
      '["/bin/guard\\u0000x"]',
      '["/bin/guard", "--a\\u0000b"]',
    ]) {
      expect(parseAgyPreToolUseGuardCommand(bad).kind, `bad=${JSON.stringify(bad)}`).toBe("invalid");
    }
  });

  it("resolveAgyPreToolUseGuardForLaunch enforces fail-closed checks on setting, bridge, and guard binary", () => {
    const argvSetting: AgyPreToolUseGuardSetting = {
      kind: "argv",
      argv: ["/opt/bin/bash-guard", "--rules=kill-narrow"],
    };

    expect(resolveAgyPreToolUseGuardForLaunch({
      setting: { kind: "off" },
      bridgeScriptPath: undefined,
      probe: makeFakeProbe({
        checkExecutable: () => ({ ok: false, reason: "should not be called" }),
      }),
    })).toEqual({ ok: true, guard: null });

    const invalid = resolveAgyPreToolUseGuardForLaunch({
      setting: { kind: "invalid", error: "bad json" },
      bridgeScriptPath: "/assets/agy-pre-tool-use-guard.mjs",
      probe: makeFakeProbe(),
    });
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) expect(invalid.error).toContain("misconfigured");

    const missingBridgePath = resolveAgyPreToolUseGuardForLaunch({
      setting: argvSetting,
      bridgeScriptPath: "relative/bridge.mjs",
      probe: makeFakeProbe(),
    });
    expect(missingBridgePath.ok).toBe(false);

    const unreadableBridge = resolveAgyPreToolUseGuardForLaunch({
      setting: argvSetting,
      bridgeScriptPath: "/assets/agy-pre-tool-use-guard.mjs",
      probe: makeFakeProbe({ checkReadableFile: () => ({ ok: false, reason: "ENOENT" }) }),
    });
    expect(unreadableBridge.ok).toBe(false);
    if (!unreadableBridge.ok) expect(unreadableBridge.error).toContain("bridge");

    const missingBinary = resolveAgyPreToolUseGuardForLaunch({
      setting: argvSetting,
      bridgeScriptPath: "/assets/agy-pre-tool-use-guard.mjs",
      probe: makeFakeProbe({ checkExecutable: () => ({ ok: false, reason: "ENOENT" }) }),
    });
    expect(missingBinary.ok).toBe(false);
    if (!missingBinary.ok) expect(missingBinary.error).toContain("/opt/bin/bash-guard");

    const ok = resolveAgyPreToolUseGuardForLaunch({
      setting: argvSetting,
      bridgeScriptPath: "/assets/agy-pre-tool-use-guard.mjs",
      probe: makeFakeProbe(),
      seatHome: "/state/agy/seat/home",
      daemonHome: "/home/op",
    });
    expect(ok).toEqual({
      ok: true,
      guard: {
        bridgeScriptPath: "/assets/agy-pre-tool-use-guard.mjs",
        guardArgv: ["/opt/bin/bash-guard", "--rules=kill-narrow"],
        innerTimeoutMs: AGY_PRE_TOOL_USE_GUARD_INNER_TIMEOUT_MS,
        hookTimeoutSec: AGY_PRE_TOOL_USE_GUARD_HOOK_TIMEOUT_SEC,
        seatHome: "/state/agy/seat/home",
        daemonHome: "/home/op",
      },
    });
    expect(AGY_PRE_TOOL_USE_GUARD_HOOK_TIMEOUT_SEC * 1000).toBeGreaterThan(AGY_PRE_TOOL_USE_GUARD_INNER_TIMEOUT_MS);
  });

  it("names the agy guard and uses agy's timeout by default; a caller reusing the check passes its own (workspaces-vqugr)", () => {
    const argvSetting: AgyPreToolUseGuardSetting = { kind: "argv", argv: ["/opt/bin/bash-guard"] };
    const missing = makeFakeProbe({ checkExecutable: () => ({ ok: false, reason: "ENOENT" }) });
    const agyDefault = resolveAgyPreToolUseGuardForLaunch({ setting: { kind: "invalid", error: "bad json" }, bridgeScriptPath: "/b.mjs", probe: makeFakeProbe() });
    expect(agyDefault).toEqual({ ok: false, error: "agy PreToolUse guard misconfigured: bad json" });
    const labelled = resolveAgyPreToolUseGuardForLaunch({ setting: argvSetting, bridgeScriptPath: "/b.mjs", probe: missing, label: "EDG PreToolUse guard" });
    expect(labelled).toEqual({ ok: false, error: 'EDG PreToolUse guard binary "/opt/bin/bash-guard" is unavailable: ENOENT' });
    const agyTimed = resolveAgyPreToolUseGuardForLaunch({ setting: argvSetting, bridgeScriptPath: "/b.mjs", probe: makeFakeProbe() });
    expect(agyTimed.ok && agyTimed.guard?.innerTimeoutMs).toBe(AGY_PRE_TOOL_USE_GUARD_INNER_TIMEOUT_MS);
    const ownTimed = resolveAgyPreToolUseGuardForLaunch({ setting: argvSetting, bridgeScriptPath: "/b.mjs", probe: makeFakeProbe(), innerTimeoutMs: 1234 });
    expect(ownTimed.ok && ownTimed.guard?.innerTimeoutMs).toBe(1234);
  });

  it("buildAgyHooksJson omits PreToolUse when unset and injects shell-quoted run_command hook when configured", () => {
    const withoutGuard = JSON.parse(buildAgyHooksJson({
      hookScriptPath: "/assets/agy-status-hook.mjs",
      statusPath: "/state/agy/seat/daemon/status.json",
      stateRoot: "/state/agy",
      launchId: "launch-1",
      sessionName: "build-impl3@openrig",
      nodeExecPath: "/usr/bin/node",
    })) as Record<string, unknown>;
    expect(Object.keys(withoutGuard)).toEqual(["openrig-status"]);

    const spec = {
      bridgeScriptPath: "/assets/agy-pre-tool-use-guard.mjs",
      guardArgv: ["/home/op/.local/bin/bash-guard", "--rules=kill-narrow,rm-shared"] as const,
      innerTimeoutMs: 5000,
      hookTimeoutSec: 10,
      seatHome: "/state/agy/seat/home",
      daemonHome: "/home/op",
    };
    const withGuard = JSON.parse(buildAgyHooksJson({
      hookScriptPath: "/assets/agy-status-hook.mjs",
      statusPath: "/state/agy/seat/daemon/status.json",
      stateRoot: "/state/agy",
      launchId: "launch-1",
      sessionName: "build-impl3@openrig",
      nodeExecPath: "/usr/bin/node",
      preToolUseGuard: spec,
    })) as Record<string, unknown>;
    expect(Object.keys(withGuard)).toEqual(["openrig-status", AGY_PRE_TOOL_USE_GUARD_HOOK_NAME]);
    expect(withGuard[AGY_PRE_TOOL_USE_GUARD_HOOK_NAME]).toEqual(
      buildAgyPreToolUseGuardHookConfig(spec, "/usr/bin/node"),
    );

    const renderedCmd = buildAgyPreToolUseGuardHookCommand(spec, "/usr/bin/node");
    expect(renderedCmd).toContain("--timeout-ms 5000");
    expect(renderedCmd).toContain("--seat-home '/state/agy/seat/home'");
    expect(renderedCmd).toContain("--daemon-home '/home/op'");
    expect(renderedCmd).toContain("-- '/home/op/.local/bin/bash-guard' '--rules=kill-narrow,rm-shared'");
    expect(buildAgyPreToolUseGuardHookConfig(spec, "/usr/bin/node").PreToolUse[0]?.matcher).toBe(
      "run_command|manage_task|send_command_input",
    );
  });
});

describe("workspaces-x0hp3 — nodeAgyPreToolUseGuardBinaryProbe (real fs)", () => {
  it("accepts executable regular files and symlinks to them; rejects missing, dangling, dirs, non-executable, and group/world-writable files", () => {
    const dir = makeTempDir("openrig-x0hp3-probe-");
    const execFile = path.join(dir, "guard.sh");
    fs.writeFileSync(execFile, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const linkFile = path.join(dir, "guard-link");
    fs.symlinkSync(execFile, linkFile);
    const nonExecFile = path.join(dir, "plain.txt");
    fs.writeFileSync(nonExecFile, "hello\n", { mode: 0o644 });
    const groupWritableExec = path.join(dir, "group-writable.sh");
    fs.writeFileSync(groupWritableExec, "#!/bin/sh\nexit 0\n", { mode: 0o775 });
    fs.chmodSync(groupWritableExec, 0o775);
    const worldWritableExec = path.join(dir, "world-writable.sh");
    fs.writeFileSync(worldWritableExec, "#!/bin/sh\nexit 0\n", { mode: 0o777 });
    fs.chmodSync(worldWritableExec, 0o777);
    const danglingLink = path.join(dir, "dangling");
    fs.symlinkSync(path.join(dir, "nonexistent"), danglingLink);
    const subDir = path.join(dir, "subdir");
    fs.mkdirSync(subDir, { mode: 0o755 });

    const realExec = fs.realpathSync(execFile);
    expect(nodeAgyPreToolUseGuardBinaryProbe.checkExecutable(execFile)).toEqual({ ok: true, realPath: realExec });
    expect(nodeAgyPreToolUseGuardBinaryProbe.checkExecutable(linkFile)).toEqual({ ok: true, realPath: realExec });
    expect(nodeAgyPreToolUseGuardBinaryProbe.checkReadableFile(nonExecFile)).toEqual({ ok: true });
    expect(nodeAgyPreToolUseGuardBinaryProbe.checkReadableFile(BRIDGE_SCRIPT_PATH)).toEqual({ ok: true });

    expect(nodeAgyPreToolUseGuardBinaryProbe.checkExecutable(path.join(dir, "missing")).ok).toBe(false);
    expect(nodeAgyPreToolUseGuardBinaryProbe.checkExecutable(danglingLink).ok).toBe(false);
    expect(nodeAgyPreToolUseGuardBinaryProbe.checkExecutable(subDir).ok).toBe(false);
    expect(nodeAgyPreToolUseGuardBinaryProbe.checkExecutable(nonExecFile).ok).toBe(false);
    expect(nodeAgyPreToolUseGuardBinaryProbe.checkExecutable(groupWritableExec).ok).toBe(false);
    expect(nodeAgyPreToolUseGuardBinaryProbe.checkExecutable(worldWritableExec).ok).toBe(false);
    expect(nodeAgyPreToolUseGuardBinaryProbe.checkReadableFile(subDir).ok).toBe(false);
    expect(nodeAgyPreToolUseGuardBinaryProbe.checkReadableFile(path.join(dir, "missing")).ok).toBe(false);
  });

  it("F1: resolveAgyPreToolUseGuardForLaunch refuses guard binaries inside agy state root, seat dir, workspace, per-seat home, or seat cwd (direct, .., and symlink)", () => {
    const tmp = makeTempDir("openrig-x0hp3-f1-");
    const stateRoot = path.join(tmp, "state", "agy");
    const seatDir = path.join(stateRoot, "build-impl3@openrig");
    const workspaceDir = path.join(seatDir, "workspace");
    const daemonDir = path.join(seatDir, "daemon");
    const seatHome = path.join(seatDir, "home");
    const seatCwd = path.join(tmp, "seat-cwd");
    const safeBinDir = path.join(tmp, "safe-bin");
    for (const d of [workspaceDir, daemonDir, seatHome, seatCwd, safeBinDir]) {
      fs.mkdirSync(d, { recursive: true, mode: 0o755 });
    }

    const writeExec = (p: string): string => {
      fs.writeFileSync(p, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      fs.chmodSync(p, 0o755);
      return p;
    };

    const safeGuard = writeExec(path.join(safeBinDir, "bash-guard"));
    const inStateRoot = writeExec(path.join(stateRoot, "bash-guard"));
    const inSeatDir = writeExec(path.join(seatDir, "bash-guard"));
    const inWorkspace = writeExec(path.join(workspaceDir, "bash-guard"));
    const inWorkspaceViaDotDot = path.join(daemonDir, "..", "workspace", "bash-guard");
    const inSeatHome = writeExec(path.join(seatHome, "bash-guard"));
    const inSeatCwd = writeExec(path.join(seatCwd, "bash-guard"));

    // Symlink outside forbidden roots whose realpath lands inside seat workspace
    const externalLinkIntoWorkspace = path.join(safeBinDir, "symlink-to-workspace-guard");
    fs.symlinkSync(inWorkspace, externalLinkIntoWorkspace);
    // Symlink inside seat workspace pointing out to a safe binary (seat can replace the link!)
    const workspaceLinkToSafe = path.join(workspaceDir, "symlink-to-safe-guard");
    fs.symlinkSync(safeGuard, workspaceLinkToSafe);

    const forbiddenRoots = [
      { label: "agy state root", path: stateRoot },
      { label: "seat directory", path: seatDir },
      { label: "seat workspace", path: workspaceDir },
      { label: "per-seat home", path: seatHome },
      { label: "seat cwd", path: seatCwd },
    ];

    const check = (candidate: string) => resolveAgyPreToolUseGuardForLaunch({
      setting: parseAgyPreToolUseGuardCommand(JSON.stringify([candidate])),
      bridgeScriptPath: BRIDGE_SCRIPT_PATH,
      probe: nodeAgyPreToolUseGuardBinaryProbe,
      seatHome,
      daemonHome: safeBinDir,
      forbiddenRoots,
    });

    // Control: safe executable outside all seat-writable roots is accepted
    expect(check(safeGuard).ok).toBe(true);
    // Control: relative path refused
    expect(check("bash-guard").ok).toBe(false);

    for (const [label, candidate] of [
      ["stateRoot", inStateRoot],
      ["seatDir", inSeatDir],
      ["workspace", inWorkspace],
      ["workspace via ..", inWorkspaceViaDotDot],
      ["per-seat home", inSeatHome],
      ["seat cwd", inSeatCwd],
      ["external symlink -> workspace", externalLinkIntoWorkspace],
      ["workspace symlink -> safe", workspaceLinkToSafe],
    ] as const) {
      const res = check(candidate);
      expect(res.ok, `expected refusal for ${label} (${candidate})`).toBe(false);
      if (!res.ok) expect(res.error, label).toContain("seat-writable");
    }
  });
});

describe("workspaces-x0hp3 — agy-pre-tool-use-guard.mjs bridge subprocess contract", () => {
  function writeFakeGuard(dir: string, name: string, jsBody: string): string {
    const file = path.join(dir, name);
    fs.writeFileSync(file, `#!${process.execPath}\n${jsBody}\n`, { mode: 0o755 });
    return file;
  }

  function runBridge(bridgeArgs: string[], stdinText: string, env?: NodeJS.ProcessEnv): {
    status: number | null;
    stdout: string;
    json: Record<string, unknown>;
  } {
    const res = spawnSync(process.execPath, [BRIDGE_SCRIPT_PATH, ...bridgeArgs], {
      input: stdinText,
      encoding: "utf8",
      timeout: 10_000,
      env: env ?? process.env,
    });
    expect(res.error).toBeUndefined();
    expect(res.status, `bridge must always exit 0; stderr=${res.stderr}`).toBe(0);
    const json = JSON.parse(res.stdout.trim()) as Record<string, unknown>;
    return { status: res.status, stdout: res.stdout, json };
  }

  function agyPreToolUseStdin(commandLine: string, extra?: Record<string, unknown>): string {
    return JSON.stringify({
      hookEventName: "PreToolUse",
      cwd: "/repo/worktree",
      artifactDirectoryPath: "/home/op/.gemini/antigravity-cli/brain/conv-123",
      toolCall: {
        id: "call_1",
        name: "run_command",
        args: { CommandLine: commandLine, WaitMsBeforeAsync: 5000 },
      },
      ...extra,
    });
  }

  it("translates agy stdin to Claude/Codex Bash payload, restores per-seat HOME, strips BASH_ENV, and never fabricates scratchpad_dir", () => {
    const dir = makeTempDir("openrig-x0hp3-bridge-");
    const capturePath = path.join(dir, "captured.json");
    const guard = writeFakeGuard(
      dir,
      "capture-guard.mjs",
      `
import fs from "node:fs";
const input = JSON.parse(fs.readFileSync(0, "utf8"));
fs.writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify({
  argv: process.argv.slice(2),
  home: process.env.HOME,
  bashEnv: process.env.BASH_ENV ?? null,
  input,
}));
process.stdout.write(JSON.stringify({
  hookSpecificOutput: {
    hookEventName: "PreToolUse",
    permissionDecision: "deny",
    permissionDecisionReason: "blocked by fake bash-guard",
  },
}) + "\\n");
      `,
    );

    const out = runBridge(
      [
        "--timeout-ms", "5000",
        "--seat-home", "/state/agy/seat/home",
        "--daemon-home", "/home/real-op",
        "--",
        guard,
        "--rules=kill-narrow,rm-shared",
      ],
      agyPreToolUseStdin("pkill -f node"),
      { ...process.env, HOME: "/state/agy/seat/home", BASH_ENV: "/state/agy/seat/daemon/restore-child-home.sh" },
    );

    expect(out.json).toEqual({
      decision: "deny",
      reason: "blocked by fake bash-guard",
    });

    const captured = JSON.parse(fs.readFileSync(capturePath, "utf8")) as {
      argv: string[];
      home: string;
      bashEnv: string | null;
      input: Record<string, unknown>;
    };
    expect(captured.argv).toEqual(["--rules=kill-narrow,rm-shared"]);
    expect(captured.home).toBe("/home/real-op");
    expect(captured.bashEnv).toBeNull();
    expect(captured.input["tool_name"]).toBe("Bash");
    expect(captured.input["tool_input"]).toEqual({ command: "pkill -f node" });
    expect(captured.input["cwd"]).toBe("/repo/worktree");
    expect(captured.input["scratchpad_dir"]).toBeUndefined();
    expect(captured.input["artifactDirectoryPath"]).toBe("/home/op/.gemini/antigravity-cli/brain/conv-123");

    // When HOME does not equal --seat-home, HOME is preserved unchanged.
    runBridge(
      [
        "--timeout-ms", "5000",
        "--seat-home", "/state/agy/seat/home",
        "--daemon-home", "/home/real-op",
        "--",
        guard,
      ],
      agyPreToolUseStdin("echo ok"),
      { ...process.env, HOME: "/tmp/custom-home" },
    );
    const capturedOther = JSON.parse(fs.readFileSync(capturePath, "utf8")) as { home: string };
    expect(capturedOther.home).toBe("/tmp/custom-home");
  });

  it("allows empty stdout and Claude hint-only additionalContext, and preserves native agy decisions", () => {
    const dir = makeTempDir("openrig-x0hp3-allow-");
    const allowGuard = writeFakeGuard(dir, "allow.mjs", "process.exit(0);");
    const hintGuard = writeFakeGuard(
      dir,
      "hint.mjs",
      `process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: "use pipefail" } }) + "\\n");`,
    );
    const askGuard = writeFakeGuard(
      dir,
      "ask.mjs",
      `process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: "confirm" } }) + "\\n");`,
    );
    const nativeDenyGuard = writeFakeGuard(
      dir,
      "native-deny.mjs",
      `process.stdout.write(JSON.stringify({ decision: "deny", reason: "native agy deny" }) + "\\n");`,
    );

    expect(runBridge(["--", allowGuard], agyPreToolUseStdin("echo ok")).json).toEqual({});
    expect(runBridge(["--", hintGuard], agyPreToolUseStdin("make -n | tail -1")).json).toEqual({});
    expect(runBridge(["--", askGuard], agyPreToolUseStdin("git push")).json).toEqual({
      decision: "ask",
      reason: "confirm",
    });
    expect(runBridge(["--", nativeDenyGuard], agyPreToolUseStdin("rm -rf /tmp")).json).toEqual({
      decision: "deny",
      reason: "native agy deny",
    });
  });

  it("fails closed (exit 0 + decision: deny) on missing binary, non-zero exit, timeout, invalid JSON, unknown fields, and bad stdin", () => {
    const dir = makeTempDir("openrig-x0hp3-failclosed-");
    const exit2Guard = writeFakeGuard(dir, "exit2.mjs", "process.stderr.write('boom'); process.exit(2);");
    const slowGuard = writeFakeGuard(dir, "slow.mjs", "setTimeout(() => {}, 5000);");
    const badJsonGuard = writeFakeGuard(dir, "badjson.mjs", "process.stdout.write('not-json\\n');");
    const unknownFieldsGuard = writeFakeGuard(dir, "unknown.mjs", `process.stdout.write('{"foo":"bar"}\\n');`);
    const badDecisionGuard = writeFakeGuard(dir, "baddec.mjs", `process.stdout.write('{"decision":"bogus"}\\n');`);

    // Missing binary at runtime (e.g. removed after seat launch)
    const missingOut = runBridge(["--", path.join(dir, "deleted-guard")], agyPreToolUseStdin("echo ok"));
    expect(missingOut.json["decision"]).toBe("deny");
    expect(String(missingOut.json["reason"])).toContain("fail-closed");

    // Non-zero exit
    const exit2Out = runBridge(["--", exit2Guard], agyPreToolUseStdin("echo ok"));
    expect(exit2Out.json["decision"]).toBe("deny");
    expect(String(exit2Out.json["reason"])).toContain("status 2");

    // Timeout strictly shorter than agy hook timeout
    const slowOut = runBridge(["--timeout-ms", "150", "--", slowGuard], agyPreToolUseStdin("echo ok"));
    expect(slowOut.json["decision"]).toBe("deny");
    expect(String(slowOut.json["reason"])).toContain("fail-closed");

    // Invalid JSON / unknown fields / invalid decision
    expect(runBridge(["--", badJsonGuard], agyPreToolUseStdin("echo ok")).json["decision"]).toBe("deny");
    expect(runBridge(["--", unknownFieldsGuard], agyPreToolUseStdin("echo ok")).json["decision"]).toBe("deny");
    expect(runBridge(["--", badDecisionGuard], agyPreToolUseStdin("echo ok")).json["decision"]).toBe("deny");

    // Malformed stdin / missing CommandLine / wrong tool name / missing bridge argv
    const allowGuard = writeFakeGuard(dir, "allow-for-x5.mjs", "process.exit(0);");
    expect(runBridge(["--", allowGuard], "{broken").json["decision"]).toBe("deny");
    expect(runBridge(["--", allowGuard], JSON.stringify({ toolCall: { name: "run_command", args: {} } })).json["decision"]).toBe("deny");
    // X5 kill pin: an allowing guard + valid CommandLine/Input under a non-shell tool name MUST still deny on tool-name check.
    const wrongToolOut = runBridge(
      ["--", allowGuard],
      JSON.stringify({
        hookEventName: "PreToolUse",
        toolCall: { name: "read_file", args: { Path: "/a", CommandLine: "echo ok", Input: "echo ok" } },
      }),
    );
    expect(wrongToolOut.json["decision"]).toBe("deny");
    expect(String(wrongToolOut.json["reason"])).toContain("unexpected PreToolUse tool name");
    expect(runBridge([], agyPreToolUseStdin("echo ok")).json["decision"]).toBe("deny");
  });

  it("U1: inspects manage_task send_input and send_command_input, allows non-input manage_task actions, and fails closed on unknown actions", () => {
    const dir = makeTempDir("openrig-x0hp3-u1-");
    const denyIfPkillGuard = writeFakeGuard(
      dir,
      "deny-pkill.mjs",
      `
import fs from "node:fs";
const ev = JSON.parse(fs.readFileSync(0, "utf8"));
const cmd = ev?.tool_input?.command ?? "";
if (cmd.includes("pkill")) {
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: "blocked pkill via send_input",
    },
  }) + "\\n");
}
      `,
    );
    const alwaysDenyGuard = writeFakeGuard(
      dir,
      "always-deny.mjs",
      `process.stdout.write(JSON.stringify({ decision: "deny", reason: "always deny" }) + "\\n");`,
    );

    // manage_task Action=send_input forwards Input to guard: refused command blocked, safe input allowed
    const sendInputDenied = runBridge(
      ["--", denyIfPkillGuard],
      JSON.stringify({
        hookEventName: "PreToolUse",
        cwd: "/repo",
        toolCall: { name: "manage_task", args: { Action: "send_input", Input: "pkill -f foo\n", TaskId: "t1" } },
      }),
    );
    expect(sendInputDenied.json).toEqual({ decision: "deny", reason: "blocked pkill via send_input" });

    const sendInputAllowed = runBridge(
      ["--", denyIfPkillGuard],
      JSON.stringify({
        hookEventName: "PreToolUse",
        cwd: "/repo",
        toolCall: { name: "manage_task", args: { Action: "send_input", Input: "y\n", TaskId: "t1" } },
      }),
    );
    expect(sendInputAllowed.json).toEqual({});

    // Non-input manage_task actions (list, status, kill) bypass guard cleanly
    for (const action of ["list", "status", "kill"]) {
      const res = runBridge(
        ["--", alwaysDenyGuard],
        JSON.stringify({
          hookEventName: "PreToolUse",
          toolCall: { name: "manage_task", args: { Action: action, TaskId: "t1" } },
        }),
      );
      expect(res.json, `action=${action}`).toEqual({});
    }

    // Missing Input on send_input or unknown manage_task Action fails closed
    expect(runBridge(
      ["--", denyIfPkillGuard],
      JSON.stringify({ hookEventName: "PreToolUse", toolCall: { name: "manage_task", args: { Action: "send_input" } } }),
    ).json["decision"]).toBe("deny");
    expect(runBridge(
      ["--", denyIfPkillGuard],
      JSON.stringify({ hookEventName: "PreToolUse", toolCall: { name: "manage_task", args: { Action: "exec_shell" } } }),
    ).json["decision"]).toBe("deny");

    // send_command_input also forwarded and guarded
    const sciDenied = runBridge(
      ["--", denyIfPkillGuard],
      JSON.stringify({
        hookEventName: "PreToolUse",
        toolCall: { name: "send_command_input", args: { Input: "pkill -f bar\n", CommandId: "c1" } },
      }),
    );
    expect(sciDenied.json).toEqual({ decision: "deny", reason: "blocked pkill via send_input" });
    expect(runBridge(
      ["--", denyIfPkillGuard],
      JSON.stringify({ hookEventName: "PreToolUse", toolCall: { name: "send_command_input", args: { CommandId: "c1" } } }),
    ).json["decision"]).toBe("deny");
  });
});

describe("workspaces-x0hp3 — AgyRuntimeAdapter & AgyResumeAdapter fail-closed injection & startup parity", () => {
  it("AgyRuntimeAdapter.preflightFreshLaunch refuses when configured guard binary is missing or setting is invalid", () => {
    const fsOps = makeFakeFsOps();
    const { tmux } = makeReadyTmux();
    const missingGuardAdapter = new AgyRuntimeAdapter({
      clock: systemClock,
      tmux,
      fsOps,
      stateRoot: "/state/agy",
      statusHookPath: STATUS_HOOK_PATH,
      preToolUseGuardBridgePath: BRIDGE_SCRIPT_PATH,
      preToolUseGuard: () => ({ kind: "argv", argv: ["/missing/bash-guard"] }),
      preToolUseGuardProbe: makeFakeProbe({
        checkExecutable: () => ({ ok: false, reason: "ENOENT" }),
      }),
      perSeatHome: false,
    });
    const res = missingGuardAdapter.preflightFreshLaunch(
      makeBinding("build-impl3@openrig", "/repo"),
      { name: sessionName("build-impl3@openrig") },
    );
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain("/missing/bash-guard");

    const throwingReaderAdapter = new AgyRuntimeAdapter({
      clock: systemClock,
      tmux,
      fsOps,
      stateRoot: "/state/agy",
      statusHookPath: STATUS_HOOK_PATH,
      preToolUseGuardBridgePath: BRIDGE_SCRIPT_PATH,
      preToolUseGuard: () => { throw new Error("config.json malformed"); },
      preToolUseGuardProbe: makeFakeProbe(),
      perSeatHome: false,
    });
    const resThrow = throwingReaderAdapter.preflightFreshLaunch(
      makeBinding("build-impl3@openrig", "/repo"),
      { name: sessionName("build-impl3@openrig") },
    );
    expect(resThrow.ok).toBe(false);
    if (!resThrow.ok) expect(resThrow.error).toContain("config.json malformed");
  });

  it("AgyRuntimeAdapter.launchHarness injects PreToolUse guard when valid and fails closed before launch when binary is missing", async () => {
    const fsOps = makeFakeFsOps();
    const { tmux, sendShellCommand } = makeReadyTmux();
    const adapter = new AgyRuntimeAdapter({
      clock: systemClock,
      tmux,
      fsOps,
      stateRoot: "/state/agy",
      statusHookPath: STATUS_HOOK_PATH,
      preToolUseGuardBridgePath: BRIDGE_SCRIPT_PATH,
      preToolUseGuard: { kind: "argv", argv: ["/opt/bin/bash-guard", "--rules=kill-narrow,rm-shared"] },
      preToolUseGuardProbe: makeFakeProbe(),
      perSeatHome: false,
      readinessAttempts: 1,
      sleep: () => Promise.resolve(),
      newLaunchId: () => "launch-ok",
    });

    const launched = await adapter.launchHarness(makeBinding("build-impl3@openrig", "/repo"), {
      name: sessionName("build-impl3@openrig"),
    });
    expect(launched.ok).toBe(true);
    expect(sendShellCommand).toHaveBeenCalledTimes(1);

    const hooksRaw = fsOps.files.get("/state/agy/build-impl3@openrig/workspace/.agents/hooks.json");
    expect(hooksRaw).toBeDefined();
    const hooks = JSON.parse(must(hooksRaw)) as Record<string, { PreToolUse?: { matcher: string; hooks: { command: string; timeout: number }[] }[] }>;
    expect(hooks[AGY_PRE_TOOL_USE_GUARD_HOOK_NAME]?.PreToolUse?.[0]?.matcher).toBe("run_command|manage_task|send_command_input");
    expect(hooks[AGY_PRE_TOOL_USE_GUARD_HOOK_NAME]?.PreToolUse?.[0]?.hooks[0]?.timeout).toBe(10);
    expect(hooks[AGY_PRE_TOOL_USE_GUARD_HOOK_NAME]?.PreToolUse?.[0]?.hooks[0]?.command).toContain("'/opt/bin/bash-guard' '--rules=kill-narrow,rm-shared'");

    // When perSeatHome is active on linux, launch injects --seat-home and --daemon-home so bash-guard expands ~ to daemonHome.
    const fsPerSeat = makeFakeFsOps();
    fsPerSeat.mkdirp("/home/op");
    const tmuxPerSeat = makeReadyTmux();
    const perSeatAdapter = new AgyRuntimeAdapter({
      clock: systemClock,
      tmux: tmuxPerSeat.tmux,
      fsOps: fsPerSeat,
      stateRoot: "/state/agy",
      statusHookPath: STATUS_HOOK_PATH,
      preToolUseGuardBridgePath: BRIDGE_SCRIPT_PATH,
      preToolUseGuard: { kind: "argv", argv: ["/opt/bin/bash-guard"] },
      preToolUseGuardProbe: makeFakeProbe(),
      perSeatHome: true,
      platform: "linux",
      daemonHome: "/home/op",
      readinessAttempts: 1,
      sleep: () => Promise.resolve(),
      newLaunchId: () => "launch-home",
    });
    const launchedPerSeat = await perSeatAdapter.launchHarness(makeBinding("build-impl3@openrig", "/repo"), {
      name: sessionName("build-impl3@openrig"),
    });
    expect(launchedPerSeat.ok).toBe(true);
    const perSeatHooksRaw = fsPerSeat.files.get("/state/agy/build-impl3@openrig/workspace/.agents/hooks.json") ?? "";
    expect(perSeatHooksRaw).toContain("--seat-home '/state/agy/build-impl3@openrig/home'");
    expect(perSeatHooksRaw).toContain("--daemon-home '/home/op'");

    // Missing binary fails closed BEFORE touching hooks.json or tmux
    const fsMissing = makeFakeFsOps();
    const tmuxMissing = makeReadyTmux();
    const missingAdapter = new AgyRuntimeAdapter({
      clock: systemClock,
      tmux: tmuxMissing.tmux,
      fsOps: fsMissing,
      stateRoot: "/state/agy",
      statusHookPath: STATUS_HOOK_PATH,
      preToolUseGuardBridgePath: BRIDGE_SCRIPT_PATH,
      preToolUseGuard: { kind: "argv", argv: ["/missing/bash-guard"] },
      preToolUseGuardProbe: makeFakeProbe({
        checkExecutable: () => ({ ok: false, reason: "ENOENT" }),
      }),
      perSeatHome: false,
    });
    const refused = await missingAdapter.launchHarness(makeBinding("build-impl3@openrig", "/repo"), {
      name: sessionName("build-impl3@openrig"),
    });
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.error).toContain("/missing/bash-guard");
    expect(tmuxMissing.sendShellCommand).not.toHaveBeenCalled();
    expect(fsMissing.files.size).toBe(0);
  });

  it("F1 adapter parity: preflightFreshLaunch, launchHarness, and AgyResumeAdapter.resume all refuse seat-writable guard binaries", async () => {
    const seatWritablePaths = [
      "/state/agy/bash-guard",
      "/state/agy/build-impl3@openrig/workspace/bash-guard",
      "/state/agy/build-impl3@openrig/daemon/../workspace/bash-guard",
      "/state/agy/build-impl3@openrig/home/bash-guard",
      "/repo/bash-guard",
    ];
    for (const candidate of seatWritablePaths) {
      const fsOps = makeFakeFsOps();
      const { tmux, sendShellCommand } = makeReadyTmux();
      const adapter = new AgyRuntimeAdapter({
      clock: systemClock,
        tmux,
        fsOps,
        stateRoot: "/state/agy",
        statusHookPath: STATUS_HOOK_PATH,
        preToolUseGuardBridgePath: BRIDGE_SCRIPT_PATH,
        preToolUseGuard: { kind: "argv", argv: [candidate] },
        preToolUseGuardProbe: makeFakeProbe(),
        perSeatHome: false,
      });

      const pf = adapter.preflightFreshLaunch(
        makeBinding("build-impl3@openrig", "/repo"),
        { name: sessionName("build-impl3@openrig") },
      );
      expect(pf.ok, `preflight should refuse ${candidate}`).toBe(false);

      const launched = await adapter.launchHarness(makeBinding("build-impl3@openrig", "/repo"), {
        name: sessionName("build-impl3@openrig"),
      });
      expect(launched.ok, `launch should refuse ${candidate}`).toBe(false);
      expect(sendShellCommand).not.toHaveBeenCalled();

      const resume = new AgyResumeAdapter(
        tmux,
        fsOps,
        { stateRoot: "/state/agy", statusHookPath: STATUS_HOOK_PATH },
        {
          preToolUseGuardBridgePath: BRIDGE_SCRIPT_PATH,
          preToolUseGuard: { kind: "argv", argv: [candidate] },
          preToolUseGuardProbe: makeFakeProbe(),
          perSeatHome: false,
        },
      );
      const resumed = await resume.resume(
        sessionName("build-impl3@openrig"),
        "agy_id",
        "11111111-2222-3333-4444-555555555555",
        "/repo",
      );
      expect(resumed.ok, `resume should refuse ${candidate}`).toBe(false);
      expect(sendShellCommand).not.toHaveBeenCalled();
    }
  });

  it("AgyResumeAdapter.resume injects PreToolUse guard in parity with launch and fails closed before resume when binary is missing", async () => {
    const fsOps = makeFakeFsOps();
    const { tmux, sendShellCommand } = makeReadyTmux();
    const resume = new AgyResumeAdapter(
      tmux,
      fsOps,
      { stateRoot: "/state/agy", statusHookPath: STATUS_HOOK_PATH },
      {
        preToolUseGuardBridgePath: BRIDGE_SCRIPT_PATH,
        preToolUseGuard: { kind: "argv", argv: ["/opt/bin/bash-guard", "--rules=hc-server-narrow"] },
        preToolUseGuardProbe: makeFakeProbe(),
        perSeatHome: false,
        pollMs: 1,
        maxWaitMs: 50,
        sleep: () => Promise.resolve(),
        newLaunchId: () => "resume-ok",
      },
    );

    const resumed = await resume.resume(
      sessionName("build-impl3@openrig"),
      "agy_id",
      "11111111-2222-3333-4444-555555555555",
      "/repo",
    );
    expect(resumed.ok).toBe(true);
    expect(sendShellCommand).toHaveBeenCalledTimes(1);

    const hooksRaw = fsOps.files.get("/state/agy/build-impl3@openrig/workspace/.agents/hooks.json");
    expect(hooksRaw).toBeDefined();
    const hooks = JSON.parse(must(hooksRaw)) as Record<string, { PreToolUse?: { matcher: string; hooks: { command: string }[] }[] }>;
    expect(hooks[AGY_PRE_TOOL_USE_GUARD_HOOK_NAME]?.PreToolUse?.[0]?.matcher).toBe("run_command|manage_task|send_command_input");
    expect(hooks[AGY_PRE_TOOL_USE_GUARD_HOOK_NAME]?.PreToolUse?.[0]?.hooks[0]?.command).toContain("'/opt/bin/bash-guard' '--rules=hc-server-narrow'");

    // Missing binary fails closed BEFORE writing hooks or sending tmux command
    const fsMissing = makeFakeFsOps();
    const tmuxMissing = makeReadyTmux();
    const missingResume = new AgyResumeAdapter(
      tmuxMissing.tmux,
      fsMissing,
      { stateRoot: "/state/agy", statusHookPath: STATUS_HOOK_PATH },
      {
        preToolUseGuardBridgePath: BRIDGE_SCRIPT_PATH,
        preToolUseGuard: { kind: "argv", argv: ["/missing/bash-guard"] },
        preToolUseGuardProbe: makeFakeProbe({
          checkExecutable: () => ({ ok: false, reason: "ENOENT" }),
        }),
        perSeatHome: false,
      },
    );
    const refused = await missingResume.resume(
      sessionName("build-impl3@openrig"),
      "agy_id",
      "11111111-2222-3333-4444-555555555555",
      "/repo",
    );
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      expect(refused.code).toBe("resume_failed");
      expect(refused.message).toContain("/missing/bash-guard");
    }
    expect(tmuxMissing.sendShellCommand).not.toHaveBeenCalled();
    expect(fsMissing.files.size).toBe(0);
  });

  it("F1 adapter parity: preflightFreshLaunch, launchHarness, and AgyResumeAdapter.resume all refuse seat-writable guard binaries", async () => {
    const seatWritablePaths = [
      "/state/agy/bash-guard",
      "/state/agy/build-impl3@openrig/workspace/bash-guard",
      "/state/agy/build-impl3@openrig/daemon/../workspace/bash-guard",
      "/state/agy/build-impl3@openrig/home/bash-guard",
      "/repo/bash-guard",
    ];
    for (const candidate of seatWritablePaths) {
      const fsOps = makeFakeFsOps();
      const { tmux, sendShellCommand } = makeReadyTmux();
      const adapter = new AgyRuntimeAdapter({
      clock: systemClock,
        tmux,
        fsOps,
        stateRoot: "/state/agy",
        statusHookPath: STATUS_HOOK_PATH,
        preToolUseGuardBridgePath: BRIDGE_SCRIPT_PATH,
        preToolUseGuard: { kind: "argv", argv: [candidate] },
        preToolUseGuardProbe: makeFakeProbe(),
        perSeatHome: false,
      });

      const pf = adapter.preflightFreshLaunch(
        makeBinding("build-impl3@openrig", "/repo"),
        { name: sessionName("build-impl3@openrig") },
      );
      expect(pf.ok, `preflight should refuse ${candidate}`).toBe(false);

      const launched = await adapter.launchHarness(makeBinding("build-impl3@openrig", "/repo"), {
        name: sessionName("build-impl3@openrig"),
      });
      expect(launched.ok, `launch should refuse ${candidate}`).toBe(false);
      expect(sendShellCommand).not.toHaveBeenCalled();

      const resume = new AgyResumeAdapter(
        tmux,
        fsOps,
        { stateRoot: "/state/agy", statusHookPath: STATUS_HOOK_PATH },
        {
          preToolUseGuardBridgePath: BRIDGE_SCRIPT_PATH,
          preToolUseGuard: { kind: "argv", argv: [candidate] },
          preToolUseGuardProbe: makeFakeProbe(),
          perSeatHome: false,
        },
      );
      const resumed = await resume.resume(
        sessionName("build-impl3@openrig"),
        "agy_id",
        "11111111-2222-3333-4444-555555555555",
        "/repo",
      );
      expect(resumed.ok, `resume should refuse ${candidate}`).toBe(false);
      expect(sendShellCommand).not.toHaveBeenCalled();
    }
  });

  it("startup.ts wires preToolUseGuardBridgePath, strict runtime.agy.pre_tool_use_guard reader, and binary probe into both AgyResumeAdapter and AgyRuntimeAdapter", () => {
    const startupSrc = fs.readFileSync(path.join(REPO_ROOT, "packages/daemon/src/startup.ts"), "utf8");
    expect(startupSrc).toContain("agy-pre-tool-use-guard.mjs");
    expect(startupSrc).toContain('resolveRawStrict("runtime.agy.pre_tool_use_guard")');
    expect(startupSrc).toMatch(/new AgyResumeAdapter\([\s\S]*?preToolUseGuardBridgePath/);
    expect(startupSrc).toMatch(/new AgyResumeAdapter\([\s\S]*?preToolUseGuard:/);
    expect(startupSrc).toMatch(/new AgyResumeAdapter\([\s\S]*?preToolUseGuardProbe:/);
    expect(startupSrc).toMatch(/new AgyRuntimeAdapter\([\s\S]*?preToolUseGuardBridgePath/);
    expect(startupSrc).toMatch(/new AgyRuntimeAdapter\([\s\S]*?preToolUseGuard:/);
    expect(startupSrc).toMatch(/new AgyRuntimeAdapter\([\s\S]*?preToolUseGuardProbe:/);
  });
});
