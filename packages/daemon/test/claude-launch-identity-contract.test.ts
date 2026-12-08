import { createHash } from "node:crypto";
import fs from "node:fs";
import nodePath from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ClaudeCodeAdapter, type ClaudeAdapterFsOps } from "../src/adapters/claude-code-adapter.js";
import type { ClaudeLspLstatKind } from "../src/adapters/claude-lsp-wrapper.js";
import type { ClaudeManagedLaunch } from "../src/domain/provider/claude/claude-managed-launch.js";
import { ClaudeResumeAdapter } from "../src/adapters/claude-resume.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import type { NodeBinding } from "../src/domain/runtime-adapter.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { SeatIdentityReconciler } from "../src/domain/seat-identity-reconciler.js";
import type { SeatWriter } from "../src/domain/seat/seat-writer.js";
import type { SeatMcpSelection } from "../src/domain/provider/codex/codex-mcp-servers.js";
import {
  claudeCommandSessionToken,
  findExactNativeResumeProcess,
  observeClaudeDelivery,
  verifyClaudePaneProcess,
  type NativeProcessRow,
} from "../src/domain/native-process-lineage.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { mcpTrustFixture } from "./helpers/mcp-trust-fixture.js";
import { stubOf } from "./helpers/tmux-stub.js";

const TOKEN = "3b18e402-9460-4128-8b78-2d68fbcb24ce";
const PARENT_TOKEN = "11111111-1111-7111-8111-111111111111";
const OTHER_TOKEN = "99999999-9999-4999-8999-999999999999";
const STARTED = "Tue Dec  8 10:54:04 2026";
const NOW = () => new Date("2026-12-08T10:37:00.000Z");
const DIST_PROXY_PATH = nodePath.resolve(import.meta.dirname, "../dist/adapters/mcp-tool-filter-proxy.js");

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** Unquote a classic shell launch command the way bash/zsh delivers argv to execve(), then flatten with spaces as `ps` does. */
function shellCommandToPsClaudeLine(shellCmd: string): string {
  const words: string[] = [];
  let current = "";
  let inWord = false;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < shellCmd.length; i += 1) {
    const ch = shellCmd[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      else current += ch;
    } else if (quote === '"') {
      if (ch === "\\") {
        const next = shellCmd[i + 1];
        if (next !== undefined) { current += next; i += 1; }
      } else if (ch === '"') {
        quote = null;
      } else {
        current += ch;
      }
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      inWord = true;
    } else if (ch === "\\") {
      const next = shellCmd[i + 1];
      if (next !== undefined) { current += next; i += 1; inWord = true; }
    } else if (/\s/.test(ch)) {
      if (inWord) { words.push(current); current = ""; inWord = false; }
    } else {
      current += ch;
      inWord = true;
    }
  }
  if (inWord) words.push(current);
  const claudeIdx = words.findIndex((w) => w === "claude" || w.endsWith("/claude"));
  expect(claudeIdx, `expected claude argv in shell command: ${shellCmd}`).toBeGreaterThanOrEqual(0);
  return words.slice(claudeIdx).join(" ");
}

function paneRows(claudeCommand: string): NativeProcessRow[] {
  return [
    { pid: 100, ppid: 1, pgid: 100, tpgid: 101, executableName: "zsh", command: "/usr/bin/zsh -l", startedAt: STARTED },
    { pid: 101, ppid: 100, pgid: 101, tpgid: 101, executableName: "zsh", command: "/usr/bin/zsh -l", startedAt: STARTED },
    { pid: 102, ppid: 101, pgid: 101, tpgid: 101, executableName: "claude", command: claudeCommand, startedAt: STARTED },
  ];
}

async function reconcileCommand(claudeCommand: string, expectedToken = TOKEN): Promise<{ verdict: string; reason: string | null } | undefined> {
  const nid = mintNodeId("arch1");
  let recorded: { verdict: string; reason: string | null } | undefined;
  const seatWriter = stubOf<SeatWriter>({
    recordIdentityVerdict: (_seat, identity) => { recorded = identity; return { kind: "done" }; },
    keepIdentityVerdictsOnly: () => {},
  });
  const tmux: Pick<TmuxAdapter, "listSessions" | "getPanePid" | "getPaneCommand"> = {
    listSessions: vi.fn(() => Promise.resolve([stubOf<Awaited<ReturnType<TmuxAdapter["listSessions"]>>[number]>({ name: "build-arch@openrig" })])),
    getPanePid: vi.fn(() => Promise.resolve(100)),
    getPaneCommand: vi.fn(() => Promise.resolve("zsh")),
  };
  const rec = new SeatIdentityReconciler({
    seatWriter,
    host: fixedHostEnvironment(),
    runningSeats: {
      listRunningSeats: () => [{
        nodeId: nid,
        rigId: "rig-1",
        logicalId: "build.arch",
        runtime: "claude-code",
        sessionName: mintSessionName("build-arch@openrig"),
        tmuxPane: "%1",
        resumeToken: expectedToken,
      }],
    },
    tmux,
    listProcesses: () => Promise.resolve(paneRows(claudeCommand)),
    now: NOW,
  });
  await rec.reconcileAll();
  return recorded;
}

function makeLaunchFixture(managedMode = false) {
  const { dir: root, io: mcpTrustIo } = mcpTrustFixture("v5o1");
  tempDirs.push(root);
  const repoDir = nodePath.join(root, "repo");
  const seatCwd = nodePath.join(repoDir, ".workspaces", "build-arch");
  const claudeConfigDir = nodePath.join(root, "claude-home");
  const marketplaceDir = nodePath.join(claudeConfigDir, "plugins", "marketplaces", "claude-plugins-official");
  const lspWrapperRoot = nodePath.join(root, "state", "claude-lsp");
  const mcpConfigRoot = nodePath.join(root, "state", "claude-mcp");
  const binDir = nodePath.join(root, "bin");
  const specDir = nodePath.join(root, "spec");

  for (const dir of [
    seatCwd,
    nodePath.join(marketplaceDir, ".claude-plugin"),
    nodePath.join(marketplaceDir, "plugins", "swift-lsp", ".claude-plugin"),
    lspWrapperRoot,
    mcpConfigRoot,
    binDir,
    specDir,
  ]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const fakeLspScript = nodePath.join(binDir, "fake-lsp.mjs");
  fs.writeFileSync(fakeLspScript, "#!/usr/bin/env node\n", { mode: 0o700 });
  fs.writeFileSync(nodePath.join(claudeConfigDir, "settings.json"), JSON.stringify({
    enabledPlugins: { "swift-lsp@claude-plugins-official": true },
  }));
  fs.writeFileSync(nodePath.join(claudeConfigDir, "plugins", "known_marketplaces.json"), JSON.stringify({
    "claude-plugins-official": {
      source: { source: "github", repo: "anthropics/claude-plugins-official" },
      installLocation: marketplaceDir,
    },
  }));
  fs.writeFileSync(nodePath.join(marketplaceDir, ".claude-plugin", "marketplace.json"), JSON.stringify({
    name: "claude-plugins-official",
    plugins: [{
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
    }],
  }));

  const mcpBin = nodePath.join(binDir, "mcpls");
  fs.writeFileSync(mcpBin, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  const mcpSha = createHash("sha256").update(fs.readFileSync(mcpBin)).digest("hex");
  const mcpSelection: SeatMcpSelection = {
    ok: true,
    servers: [{
      name: "lsp",
      declaration: { command: mcpBin, args: ["--stdio"], enabledTools: ["hover", "definition"] },
      specDir,
      commandSha256: mcpSha,
      argFiles: [],
    }],
  };

  const fsOps: ClaudeAdapterFsOps = {
    exists: (p) => fs.existsSync(p),
    readFile: (p) => fs.readFileSync(p, "utf8"),
    writeFile: (p, c) => {
      fs.mkdirSync(nodePath.dirname(p), { recursive: true });
      fs.writeFileSync(p, c, "utf8");
    },
    mkdirp: (p) => fs.mkdirSync(p, { recursive: true }),
    copyFile: (src, dest) => fs.copyFileSync(src, dest),
    chmod: (p, mode) => fs.chmodSync(p, mode),
    lstat: (p): ClaudeLspLstatKind => {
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
    homedir: root,
  };

  const binding: NodeBinding = stubOf<NodeBinding>({
    id: "binding-v5o1",
    nodeId: mintNodeId("n-arch"),
    cwd: seatCwd,
    tmuxSession: mintSessionName("build-arch@openrig"),
    model: "claude-opus-4-6",
    effort: "high",
    ...(managedMode ? { permissionMode: "auto" as const } : {}),
    launchPosture: "full_bypass",
    remoteControl: true,
  });

  return { root, repoDir, seatCwd, claudeConfigDir, lspWrapperRoot, mcpConfigRoot, mcpSelection, mcpTrustIo, fsOps, binding };
}

function makeTmuxRecorder() {
  const sent: string[] = [];
  const tmux = stubOf<TmuxAdapter>({
    sendShellCommand: vi.fn((_session: string, cmd: string) => { sent.push(cmd); return Promise.resolve({ ok: true as const }); }),
    sendText: vi.fn(() => Promise.resolve({ ok: true as const })),
    sendKeys: vi.fn(() => Promise.resolve({ ok: true as const })),
    getPaneCommand: vi.fn(() => Promise.resolve("claude")),
    getPanePid: vi.fn(() => Promise.resolve(100)),
    capturePaneContent: vi.fn(() => Promise.resolve("Claude Code\n❯ ")),
    hasSession: vi.fn(() => Promise.resolve(true)),
    listPanes: vi.fn(() => Promise.resolve([])),
  });
  return { tmux, sent };
}

function makeManagedStub(configDir: string) {
  let capturedArgv: readonly string[] = [];
  const managed = stubOf<ClaudeManagedLaunch>({
    seatConfigDir: () => configDir,
    knownSeatHomes: () => [configDir],
    prepare: () => Promise.resolve({
      configDir,
      executable: "claude",
      assertCurrent: () => undefined,
      command: (args: readonly string[]) => {
        capturedArgv = args;
        return `claude ${args.join(" ")}`;
      },
    }),
  });
  return { managed, getArgv: () => capturedArgv };
}

async function assertFullIdentityChain(psCmd: string, expectedToken: string) {
  expect(psCmd).toContain("--plugin-dir");
  expect(psCmd).toContain("--mcp-config");
  expect(psCmd).toContain("--strict-mcp-config");
  expect(psCmd).toContain("--allowedTools");
  expect(psCmd).toContain("--settings");

  expect(claudeCommandSessionToken(psCmd)).toBe(expectedToken);
  const verified = await verifyClaudePaneProcess({
    target: "%1",
    tmux: { getPanePid: () => Promise.resolve(100) },
    listProcesses: () => paneRows(psCmd),
    expectedToken,
  });
  expect(verified?.process.pid).toBe(102);
  const delivery = await observeClaudeDelivery({
    target: "%1",
    tmux: { getPanePid: () => Promise.resolve(100) },
    listProcesses: () => paneRows(psCmd),
    expectedToken,
  });
  expect(delivery.state).toBe("verified");
  const verdict = await reconcileCommand(psCmd, expectedToken);
  expect(verdict).toMatchObject({ verdict: "verified", reason: null });
}

describe("workspaces-v5o1: Claude launch/resume/fork argv -> native-process-lineage round-trip contract", () => {
  it.each(["fresh", "resume", "fork"] as const)(
    "classic ClaudeCodeAdapter (%s) with LSP --plugin-dir + HarnessTax MCP flags verifies end-to-end",
    async (mode) => {
      const fx = makeLaunchFixture();
      const { tmux, sent } = makeTmuxRecorder();
      const adapter = new ClaudeCodeAdapter({
        tmux,
        fsOps: fx.fsOps,
        lspWrapperRoot: fx.lspWrapperRoot,
        claudeConfigDir: fx.claudeConfigDir,
        readSeatMcpServers: () => fx.mcpSelection,
        mcpTrustIo: fx.mcpTrustIo,
        mcpConfigRoot: fx.mcpConfigRoot,
        mcpFilterProxyPath: DIST_PROXY_PATH,
        sessionIdFactory: () => TOKEN,
        sleep: () => Promise.resolve(),
        listProcesses: () => Promise.resolve([]),
      });
      const result = await adapter.launchHarness(fx.binding, {
        name: mintSessionName("build-arch@openrig"),
        ...(mode === "resume" ? { resumeToken: TOKEN, readinessTimeoutMs: 10 } : {}),
        ...(mode === "fork" ? { forkSource: { kind: "native_id", value: PARENT_TOKEN } } : {}),
      });
      expect(result.ok, JSON.stringify(result)).toBe(true);
      expect(sent).toHaveLength(1);
      await assertFullIdentityChain(shellCommandToPsClaudeLine(sent[0]!), TOKEN);
    },
  );

  it.each(["fresh", "resume", "fork"] as const)(
    "managed ClaudeCodeAdapter (%s) with LSP --plugin-dir + HarnessTax MCP flags verifies end-to-end",
    async (mode) => {
      const fx = makeLaunchFixture(true);
      const { tmux } = makeTmuxRecorder();
      const { managed, getArgv } = makeManagedStub(fx.claudeConfigDir);
      const adapter = new ClaudeCodeAdapter({
        tmux,
        fsOps: fx.fsOps,
        lspWrapperRoot: fx.lspWrapperRoot,
        claudeConfigDir: fx.claudeConfigDir,
        readSeatMcpServers: () => fx.mcpSelection,
        mcpTrustIo: fx.mcpTrustIo,
        mcpConfigRoot: fx.mcpConfigRoot,
        mcpFilterProxyPath: DIST_PROXY_PATH,
        claudeManagedLaunch: managed,
        sessionIdFactory: () => TOKEN,
        sleep: () => Promise.resolve(),
        listProcesses: () => Promise.resolve([]),
      });
      const result = await adapter.launchHarness(fx.binding, {
        name: mintSessionName("build-arch@openrig"),
        ...(mode === "resume" ? { resumeToken: TOKEN, readinessTimeoutMs: 10 } : {}),
        ...(mode === "fork" ? { forkSource: { kind: "native_id", value: PARENT_TOKEN } } : {}),
      });
      expect(result.ok, JSON.stringify(result)).toBe(true);
      const argv = getArgv();
      expect(argv.length).toBeGreaterThan(0);
      await assertFullIdentityChain(`claude ${argv.join(" ")}`, TOKEN);
    },
  );

  it("classic ClaudeResumeAdapter with LSP --plugin-dir + HarnessTax MCP flags verifies end-to-end", async () => {
    const fx = makeLaunchFixture();
    const { tmux, sent } = makeTmuxRecorder();
    const resume = new ClaudeResumeAdapter(tmux, {
      lspWrapperRoot: fx.lspWrapperRoot,
      claudeConfigDir: fx.claudeConfigDir,
      readSeatMcpServers: () => fx.mcpSelection,
      mcpTrustIo: fx.mcpTrustIo,
      mcpConfigRoot: fx.mcpConfigRoot,
      mcpFilterProxyPath: DIST_PROXY_PATH,
      pollMs: 1,
      maxWaitMs: 20,
      settleMs: 1,
      listProcesses: () => Promise.resolve([]),
    });
    await resume.resume(
      mintSessionName("build-arch@openrig"),
      "claude_id",
      TOKEN,
      fx.seatCwd,
      "full_bypass",
      "claude-opus-4-6",
      undefined,
      fx.binding.nodeId,
      "high",
      undefined,
      undefined,
      undefined,
      true,
    );
    expect(sent).toHaveLength(1);
    await assertFullIdentityChain(shellCommandToPsClaudeLine(sent[0]!), TOKEN);
  });

  it("managed ClaudeResumeAdapter with LSP --plugin-dir + HarnessTax MCP flags verifies end-to-end", async () => {
    const fx = makeLaunchFixture(true);
    const { tmux } = makeTmuxRecorder();
    const { managed, getArgv } = makeManagedStub(fx.claudeConfigDir);
    const resume = new ClaudeResumeAdapter(tmux, {
      lspWrapperRoot: fx.lspWrapperRoot,
      claudeConfigDir: fx.claudeConfigDir,
      readSeatMcpServers: () => fx.mcpSelection,
      mcpTrustIo: fx.mcpTrustIo,
      mcpConfigRoot: fx.mcpConfigRoot,
      mcpFilterProxyPath: DIST_PROXY_PATH,
      claudeManagedLaunch: managed,
      pollMs: 1,
      maxWaitMs: 20,
      settleMs: 1,
      listProcesses: () => Promise.resolve([]),
    });
    await resume.resume(
      mintSessionName("build-arch@openrig"),
      "claude_id",
      TOKEN,
      fx.seatCwd,
      "full_bypass",
      "claude-opus-4-6",
      "auto",
      fx.binding.nodeId,
      "high",
      undefined,
      undefined,
      undefined,
      true,
    );
    const argv = getArgv();
    expect(argv.length).toBeGreaterThan(0);
    await assertFullIdentityChain(`claude ${argv.join(" ")}`, TOKEN);
  });
});

describe("workspaces-v5o1: flag-form allowlist and fail-closed negative controls", () => {
  it.each([
    ["--plugin-dir <dir>", `claude --dangerously-skip-permissions --plugin-dir /state/claude-lsp/build-arch@openrig --session-id ${TOKEN} --name=build-arch@openrig`],
    ["--plugin-dir=<dir>", `claude --dangerously-skip-permissions --plugin-dir=/state/claude-lsp/build-arch@openrig --session-id ${TOKEN} --name=build-arch@openrig`],
    ["--mcp-config <file>", `claude --dangerously-skip-permissions --mcp-config /state/claude-mcp/build-arch@openrig.mcp.json --session-id ${TOKEN}`],
    ["--mcp-config=<file>", `claude --dangerously-skip-permissions --mcp-config=/state/claude-mcp/build-arch@openrig.mcp.json --session-id ${TOKEN}`],
    ["--strict-mcp-config", `claude --dangerously-skip-permissions --strict-mcp-config --session-id ${TOKEN}`],
    ["--allowedTools <list>", `claude --dangerously-skip-permissions --allowedTools mcp__exa__search,mcp__ctx__docs --session-id ${TOKEN}`],
    ["--allowedTools=<list>", `claude --dangerously-skip-permissions --allowedTools=mcp__exa__search,mcp__ctx__docs --session-id ${TOKEN}`],
    ["combined all flags on fork", `claude --dangerously-skip-permissions --settings {"a":1} --mcp-config /s/a.mcp.json --strict-mcp-config --allowedTools mcp__lsp__hover --plugin-dir /s/lsp --resume ${PARENT_TOKEN} --fork-session --session-id ${TOKEN} --name=build-arch@openrig`],
  ])("accepts valid OpenRig flag form: %s", async (_label, cmd) => {
    expect(claudeCommandSessionToken(cmd)).toBe(TOKEN);
    const verified = await verifyClaudePaneProcess({
      target: "%1",
      tmux: { getPanePid: () => Promise.resolve(100) },
      listProcesses: () => paneRows(cmd),
      expectedToken: TOKEN,
    });
    expect(verified?.process.pid).toBe(102);
    const delivery = await observeClaudeDelivery({
      target: "%1",
      tmux: { getPanePid: () => Promise.resolve(100) },
      listProcesses: () => paneRows(cmd),
      expectedToken: TOKEN,
    });
    expect(delivery.state).toBe("verified");
  });

  it("directClaudeChildren (via findExactNativeResumeProcess and observeClaudeDelivery) parses child Claude carrying --plugin-dir and MCP flags", async () => {
    const scriptParent = (childCmd: string): NativeProcessRow[] => [
      { pid: 10, ppid: 1, pgid: 10, tpgid: 11, executableName: "zsh", command: "/usr/bin/zsh -l", startedAt: STARTED },
      { pid: 11, ppid: 10, pgid: 11, tpgid: 11, executableName: "sh", command: `/bin/sh /shim/claude --resume ${TOKEN} --name dev@rig`, startedAt: STARTED },
      { pid: 12, ppid: 11, pgid: 11, tpgid: 11, executableName: "claude", command: childCmd, startedAt: STARTED },
    ];
    const conflictingChild = `claude --dangerously-skip-permissions --plugin-dir /state/lsp --mcp-config /state/a.mcp.json --strict-mcp-config --allowedTools mcp__lsp__hover --session-id ${OTHER_TOKEN}`;
    // Because claudeSessionIdentity parses the child and sees OTHER_TOKEN != TOKEN, findExactNativeResumeProcess refuses the script launcher.
    expect(findExactNativeResumeProcess(scriptParent(conflictingChild), 10, "claude-code", TOKEN)).toBeNull();

    const matchingChild = `claude --dangerously-skip-permissions --plugin-dir /state/lsp --mcp-config /state/a.mcp.json --strict-mcp-config --allowedTools mcp__lsp__hover --session-id ${TOKEN}`;
    expect(findExactNativeResumeProcess(scriptParent(matchingChild), 10, "claude-code", TOKEN)?.pid).toBe(12);

    // A two-Claude launcher chain where the deeper child carries --plugin-dir + MCP flags and names OTHER_TOKEN produces delivery conflict.
    const claudeChain: NativeProcessRow[] = [
      { pid: 10, ppid: 1, pgid: 10, tpgid: 11, executableName: "zsh", command: "/usr/bin/zsh -l", startedAt: STARTED },
      { pid: 11, ppid: 10, pgid: 11, tpgid: 11, executableName: "claude", command: `claude --resume ${TOKEN} --name dev@rig`, startedAt: STARTED },
      { pid: 12, ppid: 11, pgid: 11, tpgid: 11, executableName: "claude", command: conflictingChild, startedAt: STARTED },
    ];
    const deliveryConflict = await observeClaudeDelivery({
      target: "%1",
      tmux: { getPanePid: () => Promise.resolve(10) },
      listProcesses: () => claudeChain,
      expectedToken: TOKEN,
    });
    expect(deliveryConflict.state).toBe("conflict");
  });

  it.each([
    ["unknown boolean flag", `claude --dangerously-skip-permissions --unknown-flag --session-id ${TOKEN}`],
    ["unknown value flag", `claude --dangerously-skip-permissions --unknown-flag value --session-id ${TOKEN}`],
    ["unknown equals flag", `claude --dangerously-skip-permissions --unknown-flag=value --session-id ${TOKEN}`],
    ["unknown prefix-collision --plugin-dirx=/x", `claude --plugin-dirx=/x --session-id ${TOKEN}`],
    ["trailing value-less --plugin-dir", `claude --session-id ${TOKEN} --plugin-dir`],
    ["trailing value-less --mcp-config", `claude --session-id ${TOKEN} --mcp-config`],
    ["trailing value-less --allowedTools", `claude --session-id ${TOKEN} --allowedTools`],
    ["value-less --plugin-dir followed by flag", `claude --plugin-dir --session-id ${TOKEN}`],
    ["value-less --plugin-dir followed by boolean flag --strict-mcp-config", `claude --plugin-dir --strict-mcp-config --session-id ${TOKEN}`],
    ["value-less --mcp-config followed by flag", `claude --mcp-config --session-id ${TOKEN}`],
    ["value-less --allowedTools followed by flag", `claude --allowedTools --session-id ${TOKEN}`],
    ["empty --plugin-dir=", `claude --plugin-dir= --session-id ${TOKEN}`],
    ["empty --mcp-config=", `claude --mcp-config= --session-id ${TOKEN}`],
    ["empty --allowedTools=", `claude --allowedTools= --session-id ${TOKEN}`],
    ["flag-like --plugin-dir=-x", `claude --plugin-dir=-x --session-id ${TOKEN}`],
    ["flag-like --mcp-config=-x", `claude --mcp-config=-x --session-id ${TOKEN}`],
    ["flag-like --allowedTools=-x", `claude --allowedTools=-x --session-id ${TOKEN}`],
    ["boolean --strict-mcp-config given =value", `claude --strict-mcp-config=true --session-id ${TOKEN}`],
    ["boolean --dangerously-skip-permissions given =value", `claude --dangerously-skip-permissions=1 --session-id ${TOKEN}`],
    ["two session ids with --plugin-dir", `claude --plugin-dir /s/lsp --session-id ${TOKEN} --session-id ${OTHER_TOKEN}`],
    ["resume + session-id without --fork-session", `claude --plugin-dir /s/lsp --resume ${PARENT_TOKEN} --session-id ${TOKEN}`],
  ])("negative control fails closed on %s", async (_label, cmd) => {
    expect(claudeCommandSessionToken(cmd)).toBeNull();
    const verified = await verifyClaudePaneProcess({
      target: "%1",
      tmux: { getPanePid: () => Promise.resolve(100) },
      listProcesses: () => paneRows(cmd),
      expectedToken: TOKEN,
    });
    expect(verified).toBeNull();
    const delivery = await observeClaudeDelivery({
      target: "%1",
      tmux: { getPanePid: () => Promise.resolve(100) },
      listProcesses: () => paneRows(cmd),
      expectedToken: TOKEN,
    });
    expect(delivery.state).toBe("unknown");
  });

  it("negative control: valid flags naming a DIFFERENT session id fail closed (null/unverified/mismatch)", async () => {
    const cmd = `claude --dangerously-skip-permissions --plugin-dir /state/lsp --mcp-config /state/a.mcp.json --strict-mcp-config --allowedTools mcp__lsp__hover --session-id ${OTHER_TOKEN}`;
    expect(claudeCommandSessionToken(cmd)).toBe(OTHER_TOKEN);
    const verified = await verifyClaudePaneProcess({
      target: "%1",
      tmux: { getPanePid: () => Promise.resolve(100) },
      listProcesses: () => paneRows(cmd),
      expectedToken: TOKEN,
    });
    expect(verified).toBeNull();
    const delivery = await observeClaudeDelivery({
      target: "%1",
      tmux: { getPanePid: () => Promise.resolve(100) },
      listProcesses: () => paneRows(cmd),
      expectedToken: TOKEN,
    });
    expect(delivery.state).toBe("unknown");
    expect(delivery.detail).toContain("differs from the stored conversation");
    const verdict = await reconcileCommand(cmd, TOKEN);
    expect(verdict?.verdict).toBe("mismatch");
  });
});
