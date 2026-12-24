import { mockShellCommand } from "./helpers/shell-command-mock.js";
import { describe, it, expect, vi } from "vitest";
import { CodexResumeAdapter } from "../src/adapters/codex-resume.js";
import type { TmuxAdapter, TmuxResult } from "../src/adapters/tmux.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { must } from "./helpers/must.js";

const CODEX_FLOOR_EFFECT = {
  runtime: "codex",
  axis: "sandbox",
  state: "observed",
  value: "workspace-write",
  reason: "emitted_launch_arguments",
} as const;

function mockTmux(overrides?: {
  sendText?: (target: string, text: string) => Promise<TmuxResult>;
  sendKeys?: (target: string, keys: string[]) => Promise<TmuxResult>;
  getPaneCommand?: (target: string) => Promise<string | null>;
  capturePaneContent?: (target: string, lines?: number) => Promise<string | null>;
}) {
  const tmux = stubOf<TmuxAdapter>({
    sendText: overrides?.sendText ?? vi.fn(() => Promise.resolve({ ok: true as const })),
    sendKeys: overrides?.sendKeys ?? vi.fn(() => Promise.resolve({ ok: true as const })),
    // A ready prompt corroborates the foreground process; process name alone is insufficient.
    getPaneCommand: overrides?.getPaneCommand ?? vi.fn(() => Promise.resolve("codex")),
    capturePaneContent: overrides?.capturePaneContent ?? vi.fn(() => Promise.resolve("OpenAI Codex (v0.0.0)\n› Ask Codex to do anything")),
    createSession: () => Promise.resolve({ ok: true as const }),
    killSession: () => Promise.resolve({ ok: true as const }),
    listSessions: () => Promise.resolve([]),
    listWindows: () => Promise.resolve([]),
    listPanes: () => Promise.resolve([]),
    hasSession: () => Promise.resolve(false),
  });
  return mockShellCommand(tmux);
}

describe("CodexResumeAdapter", () => {
  it("has the launch shell record itself before it resumes Codex (workspaces-hsx5w)", async () => {
    const tmux = mockTmux();
    const send = vi.spyOn(tmux, "sendShellCommand");
    await new CodexResumeAdapter(tmux, { settleMs: 0, launchRecords: { command: (name) => "record " + name } })
      .resume(mintSessionName("impl@rig"), "codex_id", "uuid-123", "/work");
    expect(must(send.mock.calls[0])[1]).toMatch(/^record impl@rig\n(?:.* )?codex /);
  });
  describe("canResume", () => {
    it("codex_id + token -> true", () => {
      const adapter = new CodexResumeAdapter(mockTmux(), { settleMs: 0 });
      expect(adapter.canResume("codex_id", "uuid-123")).toBe(true);
    });

    it("codex_last WITHOUT token -> true", () => {
      const adapter = new CodexResumeAdapter(mockTmux(), { settleMs: 0 });
      expect(adapter.canResume("codex_last", null)).toBe(true);
    });

    it("no token + not codex_last -> false", () => {
      const adapter = new CodexResumeAdapter(mockTmux(), { settleMs: 0 });
      expect(adapter.canResume("codex_id", null)).toBe(false);
    });

    it("claude_name -> false (cross-harness)", () => {
      const adapter = new CodexResumeAdapter(mockTmux(), { settleMs: 0 });
      expect(adapter.canResume("claude_name", "token")).toBe(false);
    });
  });

  describe("resume", () => {
    it("codex_id: sendText then sendKeys Enter", async () => {
      const sendText = vi.fn<(...args: unknown[]) => Promise<{ ok: true }>>(() => Promise.resolve({ ok: true as const }));
      const sendKeys = vi.fn<(...args: unknown[]) => Promise<{ ok: true }>>(() => Promise.resolve({ ok: true as const }));
      const tmux = mockTmux({ sendText, sendKeys });
      const adapter = new CodexResumeAdapter(tmux, { settleMs: 0 });

      await adapter.resume(mintSessionName("r99-demo1-impl"), "codex_id", "uuid-123", "/repo");

      expect(sendText).toHaveBeenCalledOnce();
      expect(must(sendText.mock.calls[0])[0]).toBe("r99-demo1-impl");
      expect(must(sendText.mock.calls[0])[1]).toBe("codex -s workspace-write '-c' 'check_for_update_on_startup=false' '-c' 'allow_login_shell=false' resume 'uuid-123'");
      expect(sendKeys).toHaveBeenCalledOnce();
      expect(must(sendKeys.mock.calls[0])[1]).toEqual(["Enter"]);
      expect(sendText.mock.invocationCallOrder[0]).toBeLessThan(must(sendKeys.mock.invocationCallOrder[0]));
    });

    it("0.5.2-07: a SPEC-pinned model threads -m onto the legacy codex resume command", async () => {
      const sendText = vi.fn<(...args: unknown[]) => Promise<{ ok: true }>>(() => Promise.resolve({ ok: true as const }));
      const sendKeys = vi.fn<(...args: unknown[]) => Promise<{ ok: true }>>(() => Promise.resolve({ ok: true as const }));
      const tmux = mockTmux({ sendText, sendKeys });
      const adapter = new CodexResumeAdapter(tmux, { settleMs: 0 });

      await adapter.resume(mintSessionName("r99-demo1-impl"), "codex_id", "uuid-123", "/repo", null, undefined, "gpt-5.4-cheap");

      expect(must(sendText.mock.calls[0])[1]).toBe("codex -s workspace-write '-c' 'check_for_update_on_startup=false' '-c' 'allow_login_shell=false' -m 'gpt-5.4-cheap' resume 'uuid-123'");
    });

    it("#75: reasoning effort threads -c model_reasoning_effort onto the legacy codex resume command", async () => {
      const sendText = vi.fn<(...args: unknown[]) => Promise<{ ok: true }>>(() => Promise.resolve({ ok: true as const }));
      const sendKeys = vi.fn<(...args: unknown[]) => Promise<{ ok: true }>>(() => Promise.resolve({ ok: true as const }));
      const tmux = mockTmux({ sendText, sendKeys });
      const adapter = new CodexResumeAdapter(tmux, { settleMs: 0 });

      await adapter.resume(mintSessionName("r99-demo1-impl"), "codex_id", "uuid-123", "/repo", null, undefined, "gpt-5.4-cheap", "high");

      expect(must(sendText.mock.calls[0])[1]).toBe("codex -s workspace-write '-c' 'check_for_update_on_startup=false' '-c' 'allow_login_shell=false' -m 'gpt-5.4-cheap' -c 'model_reasoning_effort=\"high\"' resume 'uuid-123'");
    });

    it("codex_last: sendText posture-preserving codex -s workspace-write resume --last", async () => {
      const sendText = vi.fn<(...args: unknown[]) => Promise<{ ok: true }>>(() => Promise.resolve({ ok: true as const }));
      const sendKeys = vi.fn<(...args: unknown[]) => Promise<{ ok: true }>>(() => Promise.resolve({ ok: true as const }));
      const tmux = mockTmux({ sendText, sendKeys });
      const adapter = new CodexResumeAdapter(tmux, { settleMs: 0 });

      await adapter.resume(mintSessionName("r99-demo1-impl"), "codex_last", null, "/repo");

      expect(sendText).toHaveBeenCalledOnce();
      expect(must(sendText.mock.calls[0])[1]).toBe("codex -s workspace-write '-c' 'check_for_update_on_startup=false' '-c' 'allow_login_shell=false' resume --last");
      expect(sendKeys).toHaveBeenCalledOnce();
    });

    it("returns { ok: true } on success", async () => {
      const adapter = new CodexResumeAdapter(mockTmux(), { settleMs: 0 });
      const result = await adapter.resume(mintSessionName("r99-demo1-impl"), "codex_id", "uuid-123", "/repo");
      expect(result).toEqual({ ok: true, appliedLaunch: CODEX_FLOOR_EFFECT });
    });

    it("returns { ok: false, code: 'resume_failed' } on failure", async () => {
      const sendText = vi.fn(() => Promise.resolve({ ok: false as const, code: "session_not_found", message: "err" }));
      const adapter = new CodexResumeAdapter(mockTmux({ sendText }));
      const result = await adapter.resume(mintSessionName("r99-demo1-impl"), "codex_id", "uuid-123", "/repo");
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.code).toBe("resume_failed");
    });

    it("resume_type=none -> { ok: false, code: 'no_resume' }", async () => {
      const adapter = new CodexResumeAdapter(mockTmux(), { settleMs: 0 });
      const result = await adapter.resume(mintSessionName("r99-demo1-impl"), "none", null, "/repo");
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.code).toBe("no_resume");
    });

    it("no token + not codex_last -> { ok: false, code: 'no_resume' }", async () => {
      const adapter = new CodexResumeAdapter(mockTmux(), { settleMs: 0 });
      const result = await adapter.resume(mintSessionName("r99-demo1-impl"), "codex_id", null, "/repo");
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.code).toBe("no_resume");
    });

    it("shell-sensitive token is quoted in command", async () => {
      const sendText = vi.fn<(...args: unknown[]) => Promise<{ ok: true }>>(() => Promise.resolve({ ok: true as const }));
      const sendKeys = vi.fn<(...args: unknown[]) => Promise<{ ok: true }>>(() => Promise.resolve({ ok: true as const }));
      const adapter = new CodexResumeAdapter(mockTmux({ sendText, sendKeys }), { settleMs: 0 });

      await adapter.resume(mintSessionName("r99-demo1-impl"), "codex_id", "uuid; rm -rf /", "/repo");

      expect(must(sendText.mock.calls[0])[1]).toBe("codex -s workspace-write '-c' 'check_for_update_on_startup=false' '-c' 'allow_login_shell=false' resume 'uuid; rm -rf /'");
    });

    it("profile-bearing resume uses -p flag after preflight passes", async () => {
      const sendText = vi.fn<(...args: unknown[]) => Promise<{ ok: true }>>(() => Promise.resolve({ ok: true as const }));
      const sendKeys = vi.fn<(...args: unknown[]) => Promise<{ ok: true }>>(() => Promise.resolve({ ok: true as const }));
      const exec = vi.fn(() => Promise.resolve("[my-profile]\n"));
      const adapter = new CodexResumeAdapter(mockTmux({ sendText, sendKeys }), { exec });

      await adapter.resume(mintSessionName("r99-demo1-impl"), "codex_id", "uuid-123", "/repo", "my-profile");

      expect(exec).toHaveBeenCalled();
      expect(must(sendText.mock.calls[0])[1]).toBe("codex -p 'my-profile' '-c' 'check_for_update_on_startup=false' '-c' 'allow_login_shell=false' resume 'uuid-123'");
    });

    it("profile preflight failure blocks resume before sendText", async () => {
      const sendText = vi.fn<(...args: unknown[]) => Promise<{ ok: true }>>(() => Promise.resolve({ ok: true as const }));
      const sendKeys = vi.fn<(...args: unknown[]) => Promise<{ ok: true }>>(() => Promise.resolve({ ok: true as const }));
      const exec = vi.fn(() => { return Promise.reject(new Error("codex not found")); });
      const adapter = new CodexResumeAdapter(mockTmux({ sendText, sendKeys }), { exec });

      const result = await adapter.resume(mintSessionName("r99-demo1-impl"), "codex_id", "uuid-123", "/repo", "bad-profile");

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.code).toBe("resume_failed");
        expect(result.message).toContain("Profile preflight failed");
      }
      expect(sendText).not.toHaveBeenCalled();
      expect(sendKeys).not.toHaveBeenCalled();
    });

    it("uses the ambient Codex home in profile failure guidance when no home was selected", async () => {
      vi.stubEnv("CODEX_HOME", "/fixture/resume-codex");
      try {
        const adapter = new CodexResumeAdapter(mockTmux(), { exec: () => Promise.reject(new Error("invalid")) });
        const result = await adapter.resume(mintSessionName("r99-demo1-impl"), "codex_id", "uuid-123", "/repo", "bad-profile");
        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.message).toContain("/fixture/resume-codex/bad-profile.config.toml");
      } finally { vi.unstubAllEnvs(); }
    });

    it("sendKeys(Enter) fails after sendText -> C-c sent to clear buffer", async () => {
      const sendText = vi.fn<(...args: unknown[]) => Promise<{ ok: true }>>(() => Promise.resolve({ ok: true as const }));
      const sendKeys = vi.fn()
        .mockResolvedValueOnce({ ok: false as const, code: "session_not_found", message: "err" })
        .mockResolvedValueOnce({ ok: true as const });
      const adapter = new CodexResumeAdapter(mockTmux({ sendText, sendKeys }), { settleMs: 0 });

      const result = await adapter.resume(mintSessionName("r99-demo1-impl"), "codex_id", "uuid-123", "/repo");

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.code).toBe("resume_failed");
      expect(sendKeys).toHaveBeenCalledTimes(2);
      expect(must(sendKeys.mock.calls[1])[1]).toEqual(["C-c"]);
    });

    it("sendText fails -> NO C-c attempt", async () => {
      const sendText = vi.fn(() => Promise.resolve({ ok: false as const, code: "session_not_found", message: "err" }));
      const sendKeys = vi.fn<(...args: unknown[]) => Promise<{ ok: true }>>(() => Promise.resolve({ ok: true as const }));
      const adapter = new CodexResumeAdapter(mockTmux({ sendText, sendKeys }), { settleMs: 0 });

      await adapter.resume(mintSessionName("r99-demo1-impl"), "codex_id", "uuid-123", "/repo");

      expect(sendKeys).not.toHaveBeenCalled();
    });
  });

  // verifyResume — closes the false-positive `resumed` gap that fire-and-forget
  // left open. Mirrors ClaudeResumeAdapter.verifyResume; uses the existing
  // Codex shape in assessNativeResumeProbe (no new probe patterns).
  describe("verifyResume", () => {
    const fastOptions = { pollMs: 1, maxWaitMs: 5, sleep: async () => { await Promise.resolve(); } };

    it("does not claim readiness from a Codex process name alone", async () => {
      const adapter = new CodexResumeAdapter(mockTmux({
        getPaneCommand: () => Promise.resolve("codex"), capturePaneContent: () => Promise.resolve(""),
      }), fastOptions);
      expect(await adapter.resume(mintSessionName("pane"), "codex_id", "same-id", "/repo")).toMatchObject({ ok: false, code: "resume_failed" });
    });

    it("probe returns resumed (codex foreground and ready prompt) -> { ok: true }", async () => {
      const getPaneCommand = vi.fn(() => Promise.resolve("codex"));
      const capturePaneContent = vi.fn(() => Promise.resolve("OpenAI Codex (v0.0.0)\n› Ask Codex to do anything"));
      const adapter = new CodexResumeAdapter(
        mockTmux({ getPaneCommand, capturePaneContent }),
        fastOptions,
      );

      const result = await adapter.resume(mintSessionName("r99-demo1-impl"), "codex_id", "uuid-123", "/repo");

      expect(result).toEqual({ ok: true, appliedLaunch: CODEX_FLOOR_EFFECT });
      expect(getPaneCommand).toHaveBeenCalled();
    });

    it("probe sees Codex TUI banner (paneContent) -> { ok: true }", async () => {
      const adapter = new CodexResumeAdapter(
        mockTmux({
          getPaneCommand: () => Promise.resolve("node"),
          capturePaneContent: () => Promise.resolve("OpenAI Codex (v0.42.0)\n  ›  ready\n  gpt-5 · context"),
        }),
        fastOptions,
      );

      const result = await adapter.resume(mintSessionName("r99-demo1-impl"), "codex_id", "uuid-123", "/repo");

      expect(result).toEqual({ ok: true, appliedLaunch: CODEX_FLOOR_EFFECT });
    });

    it("probe sees `No saved session found` -> { ok: false, code: 'retry_fresh' }", async () => {
      const adapter = new CodexResumeAdapter(
        mockTmux({
          getPaneCommand: () => Promise.resolve("codex"),
          capturePaneContent: () => Promise.resolve("Error: No saved session found for that token.\n"),
        }),
        fastOptions,
      );

      const result = await adapter.resume(mintSessionName("r99-demo1-impl"), "codex_id", "uuid-123", "/repo");

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.code).toBe("retry_fresh");
        expect(result.message).toContain("no saved session");
      }
    });

    it("pane falls back to shell after timeout -> { ok: false, code: 'retry_fresh' }", async () => {
      const adapter = new CodexResumeAdapter(
        mockTmux({
          // Inconclusive during polls (unknown command, empty content), then
          // shell on the final assessment.
          getPaneCommand: () => Promise.resolve("zsh"),
          capturePaneContent: () => Promise.resolve(""),
        }),
        fastOptions,
      );

      const result = await adapter.resume(mintSessionName("r99-demo1-impl"), "codex_id", "uuid-123", "/repo");

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.code).toBe("retry_fresh");
        expect(result.message).toContain("returned to shell");
      }
    });

    it.each(["-zsh", "dash", "tcsh", "ksh", "csh"])("workspaces-pocg.39 (F610): final pane command %j classifies as shell via domain shell-classifier -> retry_fresh", async (shellCmd) => {
      const adapter = new CodexResumeAdapter(
        mockTmux({
          getPaneCommand: () => Promise.resolve(shellCmd),
          capturePaneContent: () => Promise.resolve(""),
        }),
        fastOptions,
      );

      const result = await adapter.resume(mintSessionName("r99-demo1-impl"), "codex_id", "uuid-123", "/repo");

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.code).toBe("retry_fresh");
        expect(result.message).toContain("returned to shell");
      }
    });

    it("probe stays inconclusive (unknown pane) past timeout -> { ok: false, code: 'resume_failed' }", async () => {
      const adapter = new CodexResumeAdapter(
        mockTmux({
          getPaneCommand: () => Promise.resolve("unknown-binary"),
          capturePaneContent: () => Promise.resolve("still booting..."),
        }),
        fastOptions,
      );

      const result = await adapter.resume(mintSessionName("r99-demo1-impl"), "codex_id", "uuid-123", "/repo");

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.code).toBe("resume_failed");
        expect(result.message).toContain("timed out");
      }
    });

    it("polls until resumed: first inconclusive, then Codex ready prompt -> { ok: true }", async () => {
      let attempt = 0;
      const adapter = new CodexResumeAdapter(
        mockTmux({
          getPaneCommand: () => Promise.resolve((attempt++ === 0 ? "node" : "codex")),
          capturePaneContent: () => Promise.resolve(attempt > 1 ? "OpenAI Codex (v0.0.0)\n› Ask Codex to do anything" : ""),
        }),
        { pollMs: 1, maxWaitMs: 50, sleep: async () => { await Promise.resolve(); } },
      );

      const result = await adapter.resume(mintSessionName("r99-demo1-impl"), "codex_id", "uuid-123", "/repo");

      expect(result).toEqual({ ok: true, appliedLaunch: CODEX_FLOOR_EFFECT });
      expect(attempt).toBeGreaterThanOrEqual(2);
    });

    // Codex auth-refusal -> attention_required pass-through. Mirrors
    // ClaudeResumeAdapter.verifyResume's evidence shape (last 12 pane lines).
    // Closes the lifecycle scenario matrix slice's documented Codex deferral.
    it("probe says attention_required (codex auth-refusal) -> { ok: false, code: 'attention_required', evidence }", async () => {
      const refusalPane = [
        "$ codex -s workspace-write resume 019d-token",
        "Error: Your access token could not be refreshed because you have since",
        "logged out or signed in to another account. Please sign in again.",
      ].join("\n");
      const adapter = new CodexResumeAdapter(
        mockTmux({
          getPaneCommand: () => Promise.resolve("zsh"),
          capturePaneContent: () => Promise.resolve(refusalPane),
        }),
        fastOptions,
      );

      const result = await adapter.resume(mintSessionName("r99-demo1-impl"), "codex_id", "uuid-123", "/repo");

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.code).toBe("attention_required");
        expect(result.message).toContain("codex login");
        expect(result.message).toContain("Codex home that supplies this seat");
        expect(result.message).toContain("then relaunch the seat");
        expect(result.message).toContain("do not recover by copying or switching one");
        // Evidence should be the last-12-lines tail of pane content
        // (mirrors claude-resume.ts:97 shape exactly).
        expect((result as { evidence?: string }).evidence).toBeDefined();
        expect((result as { evidence?: string }).evidence).toContain("access token could not be refreshed");
        expect((result as { evidence?: string }).evidence).toContain("Please sign in again");
      }
    });

    it("attention_required does NOT trigger when only access-token phrase present (no operator instruction)", async () => {
      const adapter = new CodexResumeAdapter(
        mockTmux({
          getPaneCommand: () => Promise.resolve("codex"),
          capturePaneContent: () => Promise.resolve("debug: access token could not be refreshed (retrying...)\nOpenAI Codex (v0.0.0)\n› Ask Codex to do anything"),
        }),
        fastOptions,
      );

      const result = await adapter.resume(mintSessionName("r99-demo1-impl"), "codex_id", "uuid-123", "/repo");

      // A ready prompt is still present; the auth-refusal pattern requires both anchors.
      expect(result.ok).toBe(true);
    });
  });
});

describe("legacy Codex restore of a Code Mode seat (workspaces-vf4pb.4)", () => {
  it("resumes in Codex's native code mode with no openrig MCP server", async () => {
    const sendText = vi.fn<(...args: unknown[]) => Promise<{ ok: true }>>(() => Promise.resolve({ ok: true as const }));
    const adapter = new CodexResumeAdapter(mockTmux({ sendText }), { settleMs: 0 });
    await adapter.resume(mintSessionName("r99-demo1-impl"), "codex_id", "uuid-123", "/repo", null, undefined, null, null, false, false, false, undefined, true);
    expect(must(sendText.mock.calls[0])[1]).toBe("codex -s workspace-write '-c' 'check_for_update_on_startup=false' '-c' 'allow_login_shell=false' --enable code_mode_host resume 'uuid-123'");
  });

  it("an opted-out seat resumes with Codex's native code mode pinned off (workspaces-2cmxa)", async () => {
    const sendText = vi.fn<(...args: unknown[]) => Promise<{ ok: true }>>(() => Promise.resolve({ ok: true as const }));
    const adapter = new CodexResumeAdapter(mockTmux({ sendText }), { settleMs: 0 });
    await adapter.resume(mintSessionName("r99-demo1-impl"), "codex_id", "uuid-123", "/repo", null, undefined, null, null, false, false, false, undefined, false);
    expect(must(sendText.mock.calls[0])[1]).toBe("codex -s workspace-write '-c' 'check_for_update_on_startup=false' '-c' 'allow_login_shell=false' --disable code_mode_host resume 'uuid-123'");
  });
});
