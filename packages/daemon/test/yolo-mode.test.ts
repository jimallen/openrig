import { timeTextOf } from "../src/domain/time-values.js";
import { mockShellCommand } from "./helpers/shell-command-mock.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { readFileSync } from "node:fs";
import { describe, it, expect, vi, afterEach } from "vitest";
import { yoloEnabled, codexPostureArg, piTrust } from "../src/adapters/yolo-mode.js";
import { buildCodexResumeCore } from "../src/domain/native-resume-probe.js";
import { ClaudeCodeAdapter, type ClaudeAdapterFsOps } from "../src/adapters/claude-code-adapter.js";
import { ClaudeResumeAdapter } from "../src/adapters/claude-resume.js";
import { CodexRuntimeAdapter } from "../src/adapters/codex-runtime-adapter.js";
import type { NodeBinding } from "../src/domain/runtime-adapter.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { must } from "./helpers/must.js";

// OPR.0.4.8.2 seam 3 — OpenRig YOLO mode (opt-in, default OFF; launch-flag surface only, zero
// config writes). RED-first: on f81018fb yoloEnabled/the bypass flags don't exist yet.

afterEach(() => {
  delete process.env["OPENRIG_YOLO"];
});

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
function mockFs(): ClaudeAdapterFsOps {
  const store: Record<string, string> = {};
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
    listFiles: () => [],
  };
}
function makeBinding(cwd = "/project"): NodeBinding {
  return { id: "b1", nodeId: mintNodeId("n1"), tmuxSession: mintSessionName("r01-impl"), tmuxWindow: null, tmuxPane: null, updatedAt: timeTextOf(""), cwd };
}
async function claudeLaunchCmd(): Promise<string> {
  const tmux = mockTmux();
  const adapter = new ClaudeCodeAdapter({ tmux, fsOps: mockFs(), sessionIdFactory: () => "11111111-1111-4111-8111-111111111111" });
  await adapter.launchHarness(makeBinding(), { name: mintSessionName("dev-impl@test-rig") });
  return (tmux.sendText as ReturnType<typeof vi.fn>).mock.calls[0]?.[1] as string;
}

describe("OPR.0.4.8.2 YOLO mode — opt-in, default OFF, launch-flag surface only", () => {
  it("yoloEnabled: OFF unless OPENRIG_YOLO is explicitly 1/true", () => {
    expect(yoloEnabled({})).toBe(false);
    expect(yoloEnabled({ OPENRIG_YOLO: "1" })).toBe(true);
    expect(yoloEnabled({ OPENRIG_YOLO: "true" })).toBe(true);
    expect(yoloEnabled({ OPENRIG_YOLO: "0" })).toBe(false);
    expect(yoloEnabled({ OPENRIG_YOLO: "yes" })).toBe(false);
  });

  it("Claude: OFF -> floor --permission-mode acceptEdits; ON -> --dangerously-skip-permissions", async () => {
    delete process.env["OPENRIG_YOLO"];
    const off = await claudeLaunchCmd();
    expect(off).toContain("--permission-mode acceptEdits");
    expect(off).not.toContain("--dangerously-skip-permissions");

    process.env["OPENRIG_YOLO"] = "1";
    const on = await claudeLaunchCmd();
    expect(on).toContain("--dangerously-skip-permissions");
    expect(on).not.toContain("--permission-mode acceptEdits");
  });

  it("Codex resume: OFF -> explicit -s workspace-write floor flag; ON -> explicit env bypass; ambient env ignored", () => {
    process.env["OPENRIG_YOLO"] = "1";
    const off = buildCodexResumeCore("tok-1", null, false, undefined, undefined, undefined, undefined, undefined, undefined, {});
    expect(off).toBe("codex -s workspace-write resume 'tok-1'");

    delete process.env["OPENRIG_YOLO"];
    const on = buildCodexResumeCore("tok-1", null, false, undefined, undefined, undefined, undefined, undefined, undefined, { OPENRIG_YOLO: "1" });
    expect(on).toContain("-s danger-full-access");
  });

  it("Codex resume ON retains the named config profile and sets full bypass via explicit env", () => {
    delete process.env["OPENRIG_YOLO"];
    const on = buildCodexResumeCore("tok-1", "my-profile", false, undefined, undefined, undefined, undefined, undefined, undefined, { OPENRIG_YOLO: "1" });
    expect(on).toContain("-s danger-full-access");
    expect(on).toContain("-p 'my-profile'");
    expect(on).toContain("-a never");
  });

  // ── The three managed launch paths the fresh-only wiring missed (guard finding) ──

  it("Claude RESTORE (ClaudeResumeAdapter) carries the posture flag: OFF floor / ON bypass", async () => {
    delete process.env["OPENRIG_YOLO"];
    const tmuxOff = mockTmux();
    await new ClaudeResumeAdapter(tmuxOff).resume(mintSessionName("r01-impl"), "claude_name", "my-session", "/repo");
    const off = (tmuxOff.sendText as ReturnType<typeof vi.fn>).mock.calls[0]?.[1] as string;
    expect(off).toContain("--permission-mode acceptEdits");
    expect(off).toContain("--resume 'my-session'");

    process.env["OPENRIG_YOLO"] = "1";
    const tmuxOn = mockTmux();
    await new ClaudeResumeAdapter(tmuxOn).resume(mintSessionName("r01-impl"), "claude_name", "my-session", "/repo");
    const on = (tmuxOn.sendText as ReturnType<typeof vi.fn>).mock.calls[0]?.[1] as string;
    expect(on).toContain("--dangerously-skip-permissions");
    expect(on).not.toContain("--permission-mode acceptEdits");
  });

  it("Codex native FORK carries the posture: OFF -s workspace-write / ON -s danger-full-access", async () => {
    const codexFs = stubOf<NonNullable<ConstructorParameters<typeof CodexRuntimeAdapter>[0]["fsOps"]>>({
      readFile: () => { throw new Error("nf"); },
      writeFile: () => { return; },
      exists: () => false,
      mkdirp: () => { return; },
      listFiles: () => [],
    });
    const forkOpts = { name: mintSessionName("dev-impl@test-rig"), forkSource: { kind: "native_id" as const, value: "parent-123" } };

    delete process.env["OPENRIG_YOLO"];
    const tmuxOff = mockTmux();
    await new CodexRuntimeAdapter({ tmux: tmuxOff, fsOps: codexFs }).launchHarness(makeBinding(), forkOpts);
    const off = (tmuxOff.sendText as ReturnType<typeof vi.fn>).mock.calls[0]?.[1] as string;
    expect(off).toContain("fork");
    expect(off).toContain("-s workspace-write");
    expect(off).not.toContain("-s danger-full-access");

    process.env["OPENRIG_YOLO"] = "1";
    const tmuxOn = mockTmux();
    await new CodexRuntimeAdapter({ tmux: tmuxOn, fsOps: codexFs }).launchHarness(makeBinding(), forkOpts);
    const on = (tmuxOn.sendText as ReturnType<typeof vi.fn>).mock.calls[0]?.[1] as string;
    expect(on).toContain("-s danger-full-access");
    expect(on).toContain("fork");
  });

  it("codexPostureArg: OFF no-profile -> explicit -s workspace-write floor; OFF profile passes through; ON -> profile and full bypass", () => {
    expect(codexPostureArg(" -p 'x'", {})).toBe(" -p 'x'");
    expect(codexPostureArg("", {})).toBe(" -s workspace-write");
    expect(codexPostureArg(" -p 'x'", { OPENRIG_YOLO: "1" })).toBe(" -p 'x' -s danger-full-access -a never");
  });

  it("piTrust (RESOURCE TRUST, not permission policy): OFF keeps configured/no-approve; ON forces approve", () => {
    expect(piTrust("no-approve", {})).toBe("no-approve");
    expect(piTrust(undefined, {})).toBe("no-approve");
    expect(piTrust("approve", {})).toBe("approve");
    expect(piTrust("no-approve", { OPENRIG_YOLO: "1" })).toBe("approve");
  });
});

describe("workspaces-pocg.3 (verify-sec): the launch posture rules read no ambient process state", () => {
  it("domain/yolo-mode.ts names no process.env: every helper takes the environment it judges, and its callers pass it", () => {
    const text = readFileSync(new URL("../src/domain/yolo-mode.ts", import.meta.url), "utf8");
    expect(text.length, "positive control: the file was read").toBeGreaterThan(500);
    expect(text.match(/process\.env/g) ?? []).toEqual([]);
  });

  it("the verdict follows the environment it is given, not the process's own", () => {
    vi.stubEnv("OPENRIG_YOLO", "1");
    try {
      expect(yoloEnabled({}, undefined)).toBe(false);
      expect(yoloEnabled({ OPENRIG_YOLO: "1" }, undefined)).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
