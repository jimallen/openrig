import { timeTextOf } from "../src/domain/time-values.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { describe, it, expect, vi } from "vitest";
import { mockShellCommand } from "./helpers/shell-command-mock.js";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ClaudeCodeAdapter, type ClaudeAdapterFsOps } from "../src/adapters/claude-code-adapter.js";
import type { NodeBinding } from "../src/domain/runtime-adapter.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { must } from "./helpers/must.js";

// OPR.0.4.8.2 — agnostic permission RIP-OUT (founder-locked; rip-list = ASSESSMENT sha 5d450fdd).
// Strips the three OpenRig-baked CONFIG-FILE policy writes beyond the floor: C1b (fragment
// permissions.allow), C1c (fragment permissions.ask), C2 (provisionRigPermissions global allow).
// KEEPS the usability floor byte-identical (fragment defaultMode=acceptEdits + the
// --permission-mode acceptEdits launch flag). Two-surface rule: config-file writes go, launch-flag
// floor stays. RED-first: the rip assertions FAIL on f81018fb (which ships allow/ask + rig allow).

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FRAGMENT_PATH = path.join(__dirname, "../specs/agents/shared/runtime/claude-settings.fragment.json");

function mockTmux(): TmuxAdapter {
  return mockShellCommand(stubOf<TmuxAdapter>({
    sendText: vi.fn(() => Promise.resolve({ ok: true as const })),
    hasSession: vi.fn(() => Promise.resolve(true)),
    getPaneCommand: vi.fn(() => Promise.resolve("claude")),
    capturePaneContent: vi.fn(() => Promise.resolve("")),
    createSession: vi.fn(() => Promise.resolve({ ok: true as const })),
    killSession: vi.fn(() => Promise.resolve({ ok: true as const })),
    listSessions: vi.fn(() => Promise.resolve([])),
    listWindows: vi.fn(() => Promise.resolve([])),
    listPanes: vi.fn(() => Promise.resolve([])),
    sendKeys: vi.fn(() => Promise.resolve({ ok: true as const })),
  }));
}

function mockFs(files?: Record<string, string>): ClaudeAdapterFsOps & { _store: Record<string, string> } {
  const store: Record<string, string> = { ...files };
  return {
    readFile: (p: string) => {
      if (p in store) return must(store[p]);
      throw new Error(`Not found: ${p}`);
    },
    writeFile: (p: string, c: string) => {
      store[p] = c;
    },
    exists: (p: string) => p in store,
    mkdirp: () => { return; },
    copyFile: () => { return; },
    listFiles: (dir: string) => Object.keys(store).filter((k) => k.startsWith(dir + "/")).map((k) => k.slice(dir.length + 1)),
    _store: store,
  };
}

function makeBinding(cwd = "/project"): NodeBinding {
  return {
    id: "b1",
    nodeId: mintNodeId("n1"),
    tmuxSession: mintSessionName("r01-impl"),
    tmuxWindow: null,
    tmuxPane: null,
    updatedAt: timeTextOf(""),
    cwd,
  };
}

describe("OPR.0.4.8.2 agnostic rip-out — config-file policy writes stripped, launch-flag floor kept", () => {
  it("C1b/C1c: the shipped fragment carries NO permissions.allow / ask / deny", () => {
    const frag = JSON.parse(fs.readFileSync(FRAGMENT_PATH, "utf8")) as {
      permissions: { allow?: unknown; ask?: unknown; deny?: unknown; defaultMode?: string };
      enabledMcpjsonServers?: string[];
    };
    expect(frag.permissions.allow).toBeUndefined();
    expect(frag.permissions.ask).toBeUndefined();
    expect(frag.permissions.deny).toBeUndefined();
  });

  it("floor KEPT: fragment permissions.defaultMode is exactly acceptEdits (default MCP opt-in lives in its own fragment)", () => {
    const frag = JSON.parse(fs.readFileSync(FRAGMENT_PATH, "utf8")) as {
      permissions: { defaultMode?: string };
      enabledMcpjsonServers?: string[];
    };
    expect(Object.keys(frag.permissions)).toEqual(["defaultMode"]); // ONLY the floor key remains
    expect(frag.permissions.defaultMode).toBe("acceptEdits");
    expect(frag.enabledMcpjsonServers).toBeUndefined();
    const mcpSettingsPath = path.resolve(path.dirname(FRAGMENT_PATH), "claude-mcp-settings.fragment.json");
    const mcpSettings = JSON.parse(fs.readFileSync(mcpSettingsPath, "utf8")) as { enabledMcpjsonServers?: string[] };
    expect(mcpSettings.enabledMcpjsonServers).toEqual(["exa", "context7"]);
  });

  it("C2: a fresh startup authors NO ~/.claude/settings.json for permissions", async () => {
    const fsm = mockFs({});
    const adapter = new ClaudeCodeAdapter({ tmux: mockTmux(), fsOps: { ...fsm, homedir: "/home/test" } });
    await adapter.deliverStartup([], makeBinding());
    // Post-rip: nothing authored solely for permissions. (Trust/onboarding write ~/.claude.json,
    // not settings.json.)
    expect(fsm._store["/home/test/.claude/settings.json"]).toBeUndefined();
  });

  it("NO retro-scrub: a pre-existing provenance-marked settings.json is left BYTE-IDENTICAL", async () => {
    // NOTE: no Bash(rig:*) here — so the pre-rip code WOULD add it and rewrite (that is the RED).
    const existing = JSON.stringify(
      { permissions: { allow: ["Bash(npm:*)"] }, _openrig_provenance: { author: "openrig-at-spawn", baseline: "convenience" } },
      null,
      2,
    );
    const fsm = mockFs({ "/home/test/.claude/settings.json": existing });
    const adapter = new ClaudeCodeAdapter({ tmux: mockTmux(), fsOps: { ...fsm, homedir: "/home/test" } });
    await adapter.deliverStartup([], makeBinding());
    expect(fsm._store["/home/test/.claude/settings.json"]).toBe(existing); // byte-identical, untouched
  });

  it("floor launch flag KEPT byte-for-byte: launch command still contains --permission-mode acceptEdits", async () => {
    const tmux = mockTmux();
    const sendText = vi.spyOn(tmux, "sendText");
    const adapter = new ClaudeCodeAdapter({
      tmux,
      fsOps: mockFs(),
      sessionIdFactory: () => "11111111-1111-4111-8111-111111111111",
    });
    const result = await adapter.launchHarness(makeBinding(), { name: mintSessionName("dev-impl@test-rig") });
    expect(result.ok).toBe(true);
    const cmd = sendText.mock.calls[0]?.[1] ?? "";
    expect(cmd).toContain("--permission-mode acceptEdits");
  });
});
