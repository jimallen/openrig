import { describe, it, expect, vi } from "vitest";
import { mockShellCommand } from "./helpers/shell-command-mock.js";
import { ClaudeResumeAdapter } from "../src/adapters/claude-resume.js";
import type { TmuxAdapter, TmuxResult } from "../src/adapters/tmux.js";
import { GUARD_FLAG } from "./helpers/claude-guard.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { must } from "./helpers/must.js";

const CLAUDE_FLOOR_EFFECT = {
  runtime: "claude-code",
  axis: "permission",
  state: "observed",
  value: "acceptEdits",
  reason: "emitted_launch_arguments",
} as const;

function mockTmux(overrides?: {
  sendText?: (target: string, text: string) => Promise<TmuxResult>;
  sendKeys?: (target: string, keys: string[]) => Promise<TmuxResult>;
  getPaneCommand?: (target: string) => Promise<string | null>;
  capturePaneContent?: (target: string, lines?: number) => Promise<string | null>;
  getPanePid?: (target: string) => Promise<number | null>;
}) {
  return mockShellCommand(stubOf<TmuxAdapter>({
    sendText: overrides?.sendText ?? vi.fn(() => Promise.resolve({ ok: true as const })),
    sendKeys: overrides?.sendKeys ?? vi.fn(() => Promise.resolve({ ok: true as const })),
    getPaneCommand: overrides?.getPaneCommand ?? vi.fn(() => Promise.resolve("claude")),
    capturePaneContent: overrides?.capturePaneContent ?? vi.fn(() => Promise.resolve("")),
    getPanePid: overrides?.getPanePid ?? vi.fn(() => Promise.resolve(null)),
    createSession: () => Promise.resolve({ ok: true as const }),
    killSession: () => Promise.resolve({ ok: true as const }),
    listSessions: () => Promise.resolve([]),
    listWindows: () => Promise.resolve([]),
    listPanes: () => Promise.resolve([]),
    hasSession: () => Promise.resolve(false),
  }));
}

describe("ClaudeResumeAdapter", () => {
  it.each(["claude", "2.1.283"])("reports an observed Claude trust gate (%s) followed by a shell as an exit", async (foreground) => {
    let observations = 0;
    const tmux = mockTmux({
      getPaneCommand: () => Promise.resolve(observations === 0 ? foreground : "zsh"),
      capturePaneContent: () => Promise.resolve(observations++ === 0 ? "Accessing workspace:\nYes, I trust this folder" : "Error: Claude exited\n$ "),
    });
    const adapter = new ClaudeResumeAdapter(tmux, { pollMs: 200, maxWaitMs: 400, sleep: () => Promise.resolve() });
    expect(await adapter.resume(mintSessionName("worker"), "claude_id", "retained-history", "/repo"))
      .toMatchObject({ ok: false, code: "retry_fresh" });
  });
  it("accepts a Claude TUI after a transient shell following the trust gate", async () => {
    let observations = 0;
    const tmux = mockTmux({
      getPaneCommand: () => Promise.resolve(observations === 0 ? "claude" : "zsh"),
      capturePaneContent: () => Promise.resolve(observations++ === 0 ? "Accessing workspace:\nYes, I trust this folder" : observations === 2 ? "$ " : "Claude Code v2\n❯ "),
    });
    const adapter = new ClaudeResumeAdapter(tmux, { pollMs: 200, maxWaitMs: 400, sleep: () => Promise.resolve(), settleMs: 0 });
    expect(await adapter.resume(mintSessionName("worker"), "claude_id", "retained-history", "/repo")).toMatchObject({ ok: true });
  });
  it("does not call a shell first seen at the deadline a stable exit", async () => {
    let observations = 0;
    const tmux = mockTmux({
      getPaneCommand: () => Promise.resolve(observations === 0 ? "claude" : "zsh"),
      capturePaneContent: () => Promise.resolve(observations++ === 0 ? "Accessing workspace:\nYes, I trust this folder" : "$ "),
    });
    const adapter = new ClaudeResumeAdapter(tmux, { pollMs: 200, maxWaitMs: 200, sleep: () => Promise.resolve() });
    expect(await adapter.resume(mintSessionName("worker"), "claude_id", "retained-history", "/repo"))
      .toMatchObject({ ok: false, code: "attention_required" });
  });
  it("does not treat a trust prompt under an initial shell as proof Claude started", async () => {
    const tmux = mockTmux({ getPaneCommand: () => Promise.resolve("zsh"),
      capturePaneContent: () => Promise.resolve("Accessing workspace:\nYes, I trust this folder") });
    const adapter = new ClaudeResumeAdapter(tmux, { pollMs: 200, maxWaitMs: 400, sleep: () => Promise.resolve() });
    expect(await adapter.resume(mintSessionName("worker"), "claude_id", "retained-history", "/repo"))
      .toMatchObject({ ok: false, code: "attention_required" });
  });
  it("does not call shell reads separated by a Claude read a stable exit: a non-shell read resets the count", async () => {
    // gate, shell, gate, shell, ...: no two shell reads are consecutive, so the run reaches its deadline, never the exit.
    let observations = 0;
    const tmux = mockTmux({
      getPaneCommand: () => Promise.resolve(observations % 2 === 0 ? "claude" : "zsh"),
      capturePaneContent: () => Promise.resolve(observations++ % 2 === 0 ? "Accessing workspace:\nYes, I trust this folder" : "$ "),
    });
    const adapter = new ClaudeResumeAdapter(tmux, { pollMs: 200, maxWaitMs: 800, sleep: () => Promise.resolve() });
    expect(await adapter.resume(mintSessionName("worker"), "claude_id", "retained-history", "/repo"))
      .toMatchObject({ ok: false, code: "attention_required" });
    expect(observations).toBeGreaterThanOrEqual(4);
  });
  describe("canResume", () => {
    it("claude_name + token -> true", () => {
      const adapter = new ClaudeResumeAdapter(mockTmux(), { settleMs: 0 });
      expect(adapter.canResume("claude_name", "my-session")).toBe(true);
    });

    it("claude_id + token -> true", () => {
      const adapter = new ClaudeResumeAdapter(mockTmux(), { settleMs: 0 });
      expect(adapter.canResume("claude_id", "abc-123")).toBe(true);
    });

    it("no token -> false", () => {
      const adapter = new ClaudeResumeAdapter(mockTmux(), { settleMs: 0 });
      expect(adapter.canResume("claude_name", null)).toBe(false);
    });

    it("resume_type=none -> false", () => {
      const adapter = new ClaudeResumeAdapter(mockTmux(), { settleMs: 0 });
      expect(adapter.canResume("none", "token")).toBe(false);
    });

    it("codex_id -> false (cross-harness)", () => {
      const adapter = new ClaudeResumeAdapter(mockTmux(), { settleMs: 0 });
      expect(adapter.canResume("codex_id", "token")).toBe(false);
    });
  });

  describe("resume", () => {
    it("sends sendText then sendKeys Enter", async () => {
      const sendText = vi.fn<(target: string, text: string) => Promise<{ ok: true }>>(() => Promise.resolve({ ok: true as const }));
      const sendKeys = vi.fn<(target: string, keys: string[]) => Promise<{ ok: true }>>(() => Promise.resolve({ ok: true as const }));
      const tmux = mockTmux({ sendText, sendKeys });
      const adapter = new ClaudeResumeAdapter(tmux, { settleMs: 0 });

      await adapter.resume(mintSessionName("r99-demo1-lead"), "claude_name", "my-session", "/repo");

      expect(sendText).toHaveBeenCalledOnce();
      expect(must(sendText.mock.calls[0])[0]).toBe("r99-demo1-lead");
      // OPR.0.4.8.2: restore now carries the launch-posture floor (acceptEdits), same as fresh.
      expect(must(sendText.mock.calls[0])[1]).toBe(`OPENRIG_RESUME_LAUNCH='my-session' CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN=1 claude --permission-mode acceptEdits ${GUARD_FLAG} --resume 'my-session'`);
      expect(sendKeys).toHaveBeenCalledOnce();
      expect(must(sendKeys.mock.calls[0])[0]).toBe("r99-demo1-lead");
      expect(must(sendKeys.mock.calls[0])[1]).toEqual(["Enter"]);
      // sendText called before sendKeys
      expect(sendText.mock.invocationCallOrder[0]).toBeLessThan(must(sendKeys.mock.invocationCallOrder[0]));
    });

    it("0.5.2-07: a SPEC-pinned model emits --model on the legacy resume command", async () => {
      const sendText = vi.fn<(target: string, text: string) => Promise<{ ok: true }>>(() => Promise.resolve({ ok: true as const }));
      const tmux = mockTmux({ sendText });
      const adapter = new ClaudeResumeAdapter(tmux, { settleMs: 0 });

      await adapter.resume(mintSessionName("r99-demo1-lead"), "claude_name", "my-session", "/repo", undefined, "gpt-5.4-cheap");

      expect(must(sendText.mock.calls[0])[1]).toBe(
        `OPENRIG_RESUME_LAUNCH='my-session' CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN=1 claude --permission-mode acceptEdits ${GUARD_FLAG} --model 'gpt-5.4-cheap' --resume 'my-session'`
      );
    });

    it("#75: a SPEC-pinned effort emits --effort on the legacy resume command", async () => {
      const sendText = vi.fn<(target: string, text: string) => Promise<{ ok: true }>>(() => Promise.resolve({ ok: true as const }));
      const tmux = mockTmux({ sendText });
      const adapter = new ClaudeResumeAdapter(tmux, { settleMs: 0 });

      await adapter.resume(mintSessionName("r99-demo1-lead"), "claude_name", "my-session", "/repo", undefined, "gpt-5.4-cheap", undefined, undefined, "high");

      expect(must(sendText.mock.calls[0])[1]).toBe(
        `OPENRIG_RESUME_LAUNCH='my-session' CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN=1 claude --permission-mode acceptEdits ${GUARD_FLAG} --model 'gpt-5.4-cheap' --effort 'high' --resume 'my-session'`
      );
    });

    it("returns { ok: true } on success", async () => {
      const adapter = new ClaudeResumeAdapter(mockTmux(), { settleMs: 0 });
      const result = await adapter.resume(mintSessionName("r99-demo1-lead"), "claude_name", "my-session", "/repo");
      expect(result).toEqual({ ok: true, appliedLaunch: CLAUDE_FLOOR_EFFECT });
    });

    it("returns { ok: false, code: 'resume_failed' } on sendText failure", async () => {
      const sendText = vi.fn(() => Promise.resolve({ ok: false as const, code: "session_not_found", message: "err" }));
      const adapter = new ClaudeResumeAdapter(mockTmux({ sendText }));
      const result = await adapter.resume(mintSessionName("r99-demo1-lead"), "claude_name", "my-session", "/repo");
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.code).toBe("resume_failed");
    });

    it("resume_type=none -> { ok: false, code: 'no_resume' }", async () => {
      const adapter = new ClaudeResumeAdapter(mockTmux(), { settleMs: 0 });
      const result = await adapter.resume(mintSessionName("r99-demo1-lead"), "none", "token", "/repo");
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.code).toBe("no_resume");
    });

    it("no token -> { ok: false, code: 'no_resume' }", async () => {
      const adapter = new ClaudeResumeAdapter(mockTmux(), { settleMs: 0 });
      const result = await adapter.resume(mintSessionName("r99-demo1-lead"), "claude_name", null, "/repo");
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.code).toBe("no_resume");
    });

    it("shell-sensitive token is quoted in command", async () => {
      const sendText = vi.fn<(target: string, text: string) => Promise<{ ok: true }>>(() => Promise.resolve({ ok: true as const }));
      const sendKeys = vi.fn(() => Promise.resolve({ ok: true as const }));
      const adapter = new ClaudeResumeAdapter(mockTmux({ sendText, sendKeys }), { settleMs: 0 });

      await adapter.resume(mintSessionName("r99-demo1-lead"), "claude_name", "tok; rm -rf /", "/repo");

      expect(must(sendText.mock.calls[0])[1]).toBe(`OPENRIG_RESUME_LAUNCH='tok; rm -rf /' CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN=1 claude --permission-mode acceptEdits ${GUARD_FLAG} --resume 'tok; rm -rf /'`);
    });

    // The Enter-failure -> C-c cleanup and the no-Enter-after-a-failed-paste rule belong to
    // TmuxAdapter.sendShellCommand, which the launch goes through; they are pinned against the
    // production method in tmux-shell-command.test.ts ("removes the unconsumed script when ... fails").
    // A row here would only exercise the shared mockShellCommand helper.

    it("returns retry_fresh when Claude prints no conversation found and drops back to shell", async () => {
      const getPaneCommand = vi.fn(() => Promise.resolve("zsh"));
      const capturePaneContent = vi.fn(() => Promise.resolve("No conversation found with session ID: abc123\nuser@example.test %"));
      const adapter = new ClaudeResumeAdapter(
        mockTmux({ getPaneCommand, capturePaneContent }),
        { pollMs: 0, maxWaitMs: 0, sleep: async () => { await Promise.resolve(); } }
      );

      const result = await adapter.resume(mintSessionName("r99-demo1-lead"), "claude_name", "missing-session", "/repo");

      expect(result).toEqual({
        ok: false,
        code: "retry_fresh",
        message: "Claude resume failed: no conversation found for the requested session",
      });
    });

    it.each([
      [null, null],
      ["2.1.283", "Restored conversation\n❯\n  ⏵⏵ bypass permissions on (shift+tab to cycle)"],
      ["zsh", "Accessing workspace:\nYes, I trust this folder"],
    ])("preserves inconclusive observations without claiming resume (%s)", async (command, content) => {
      const adapter = new ClaudeResumeAdapter(mockTmux({
        getPaneCommand: () => Promise.resolve(command),
        capturePaneContent: () => Promise.resolve(content),
      }), { pollMs: 0, maxWaitMs: 0 });
      expect(await adapter.resume(mintSessionName("worker"), "claude_id", "retained-history", "/repo"))
        .toMatchObject({ ok: false, code: "attention_required", message: expect.stringContaining("launch retained") as unknown });
    });

    it.each(["command", "capture"])("preserves the launch when %s observation throws", async failedRead => {
      const adapter = new ClaudeResumeAdapter(mockTmux({
        getPaneCommand: () => Promise.resolve().then(() => { if (failedRead === "command") throw new Error("observation unavailable"); return "2.1.283"; }),
        capturePaneContent: () => Promise.reject(new Error("observation unavailable")),
      }), { pollMs: 0, maxWaitMs: 0 });
      expect(await adapter.resume(mintSessionName("worker"), "claude_id", "retained-history", "/repo"))
        .toMatchObject({ ok: false, code: "attention_required", message: expect.stringContaining("observation unavailable") as unknown });
    });

    it.each([
      ["No conversation found", "retry_fresh"],
      ["How would you like to resume?\n❯ Resume from summary\n  Resume full session as-is", "attention_required"],
    ])("retains the final observation's distinction: %s", async (content, code) => {
      const capturePaneContent = vi.fn().mockResolvedValueOnce("").mockResolvedValue(content);
      const adapter = new ClaudeResumeAdapter(mockTmux({
        getPaneCommand: () => Promise.resolve("2.1.283"), capturePaneContent,
      }), { pollMs: 0, maxWaitMs: 0 });
      expect(await adapter.resume(mintSessionName("worker"), "claude_id", "retained-history", "/repo"))
        .toMatchObject({ ok: false, code });
    });

    it("retains an unverified shell as a timeout, without fresh fallback", async () => {
      const adapter = new ClaudeResumeAdapter(mockTmux({
        getPaneCommand: () => Promise.resolve("zsh"), capturePaneContent: () => Promise.resolve("$ "),
      }), { pollMs: 0, maxWaitMs: 0 });
      const result = await adapter.resume(mintSessionName("worker"), "claude_id", "retained-history", "/repo");
      expect(result).toMatchObject({ ok: false, code: "attention_required" });
      if (result.ok) throw new Error("Expected an unresolved resume");
      expect(result.message).toContain("not ready within 0 seconds");
    });

    it("reports a terminal that ended during resume as an exit", async () => {
      const tmux = mockTmux();
      Object.defineProperty(tmux, "hostKind", { value: "hc" });
      tmux.probeSession = vi.fn(() => Promise.resolve({ state: "absent" as const }));
      const adapter = new ClaudeResumeAdapter(tmux, { pollMs: 0, maxWaitMs: 0 });
      expect(await adapter.resume(mintSessionName("worker"), "claude_id", "retained-history", "/repo"))
        .toMatchObject({ ok: false, code: "retry_fresh", message: "Claude resume failed: the terminal ended during launch" });
    });

    it("keeps the missing-conversation reason when the terminal ended", async () => {
      const tmux = mockTmux({ capturePaneContent: () => Promise.resolve("No conversation found with session ID: retained-history") });
      Object.defineProperty(tmux, "hostKind", { value: "hc" });
      tmux.probeSession = vi.fn(() => Promise.resolve({ state: "absent" as const }));
      const adapter = new ClaudeResumeAdapter(tmux, { pollMs: 0, maxWaitMs: 0 });
      expect(await adapter.resume(mintSessionName("worker"), "claude_id", "retained-history", "/repo"))
        .toMatchObject({ ok: false, code: "retry_fresh", message: "Claude resume failed: no conversation found for the requested session" });
    });

    it("waits for Claude to become the foreground command before succeeding", async () => {
      const getPaneCommand = vi
        .fn<(_: string) => Promise<string | null>>()
        .mockResolvedValueOnce("zsh")
        .mockResolvedValueOnce("claude")
        .mockResolvedValue("claude"); // the OF-167 settle read
      const capturePaneContent = vi.fn(() => Promise.resolve(""));
      const adapter = new ClaudeResumeAdapter(
        mockTmux({ getPaneCommand, capturePaneContent }),
        { pollMs: 0, maxWaitMs: 1, sleep: async () => { await Promise.resolve(); } }
      );

      const result = await adapter.resume(mintSessionName("r99-demo1-lead"), "claude_name", "my-session", "/repo");

      expect(result).toEqual({ ok: true, appliedLaunch: CLAUDE_FLOOR_EFFECT });
      expect(getPaneCommand).toHaveBeenCalledTimes(3); // two polls plus the OF-167 settle read
    });

    it("treats a live Claude TUI as success even when tmux reports a version-string foreground command", async () => {
      const getPaneCommand = vi
        .fn<(_: string) => Promise<string | null>>()
        .mockResolvedValueOnce("zsh")
        .mockResolvedValueOnce("2.1.89")
        .mockResolvedValue("2.1.89"); // the OF-167 settle read sees the same live pane
      const tui = [
        "Claude Code v2.1.89",
        "❯ Baseline warmup 4/6 for dev.impl.",
        "────────────────────────────────────────────────────────────────────────────────",
        "  ? for shortcuts                                             ● high · /effort",
      ].join("\n");
      const capturePaneContent = vi
        .fn<(_: string, __?: number) => Promise<string | null>>()
        .mockResolvedValueOnce("")
        .mockResolvedValue(tui);
      const adapter = new ClaudeResumeAdapter(
        mockTmux({ getPaneCommand, capturePaneContent }),
        { pollMs: 0, maxWaitMs: 1, sleep: async () => { await Promise.resolve(); } }
      );

      const result = await adapter.resume(mintSessionName("r99-demo1-lead"), "claude_name", "my-session", "/repo");

      expect(result).toEqual({ ok: true, appliedLaunch: CLAUDE_FLOOR_EFFECT });
    });

    // OPR.0.3.4.5 — regression guard behavior 05: CONSUMER human gate.
    // On a Claude resume-selection menu, the REAL consumer sends ZERO
    // selection keystrokes and returns attention_required. This is
    // safety-critical: auto-keying the menu is governance BLOCKING.
    it("OPR.0.3.4.5 guard (05): resume-selection menu -> attention_required, ZERO selection keystrokes sent", async () => {
      const sendText = vi.fn<(target: string, text: string) => Promise<{ ok: true }>>(() => Promise.resolve({ ok: true as const }));
      const sendKeys = vi.fn<(target: string, keys: string[]) => Promise<{ ok: true }>>(() => Promise.resolve({ ok: true as const }));
      const getPaneCommand = vi.fn(() => Promise.resolve("claude"));
      const capturePaneContent = vi.fn(() => Promise.resolve().then(() => [
        "Choose a conversation to resume:",
        "",
        "  1. project-foo",
        "  2. project-bar",
        "  3. project-baz",
        "",
        "Enter your choice (1-3):",
      ].join("\n")));
      const adapter = new ClaudeResumeAdapter(
        mockTmux({ sendText, sendKeys, getPaneCommand, capturePaneContent }),
        { pollMs: 0, maxWaitMs: 0, sleep: async () => { await Promise.resolve(); } },
      );

      const result = await adapter.resume(mintSessionName("r99-worker"), "claude_name", "my-session", "/repo");

      // attention_required, not failed
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.code).toBe("attention_required");
        expect(result.message).toBeTruthy();
      }
      // THE GUARD: no numeric selection keystroke was sent.
      // sendText has only the initial `claude --resume ...` command.
      // sendKeys has only the initial Enter. Nothing else — no "1", no "2".
      const allSendTextArgs = sendText.mock.calls.map((c) => c[1] ?? "");
      const allSendKeysArgs = sendKeys.mock.calls.flatMap((c) => {
        const arg = c[1];
        return Array.isArray(arg) ? arg : [String(arg ?? "")];
      });
      for (const s of [...allSendTextArgs, ...allSendKeysArgs]) {
        expect(s).not.toMatch(/^[0-9]+$/);
      }
      // Explicitly: only the launch command + Enter were sent.
      expect(sendText).toHaveBeenCalledTimes(1);
      expect(must(sendText.mock.calls[0])[1]).toContain(`claude --permission-mode acceptEdits ${GUARD_FLAG} --resume`);
      expect(sendKeys).toHaveBeenCalledTimes(1);
      expect(must(sendKeys.mock.calls[0])[1]).toEqual(["Enter"]);
    });

    it("current resume-mode chooser returns attention immediately with no selection input", async () => {
      const sendText = vi.fn(() => Promise.resolve({ ok: true as const }));
      const sendKeys = vi.fn(() => Promise.resolve({ ok: true as const }));
      const sleep = vi.fn(async () => { await Promise.resolve(); });
      const adapter = new ClaudeResumeAdapter(
        mockTmux({
          sendText,
          sendKeys,
          getPaneCommand: vi.fn(() => Promise.resolve("claude")),
          capturePaneContent: vi.fn(() => Promise.resolve().then(() => [
            "How would you like to resume?",
            "❯ Resume from summary",
            "  Resume full session as-is",
          ].join("\n"))),
        }),
        { pollMs: 200, maxWaitMs: 5_000, sleep },
      );

      const result = await adapter.resume(mintSessionName("r99-worker"), "claude_name", "my-session", "/repo");

      expect(result).toMatchObject({ ok: false, code: "attention_required" });
      expect(sleep).not.toHaveBeenCalled();
      expect(sendText).toHaveBeenCalledTimes(1);
      expect(sendKeys).toHaveBeenCalledTimes(1);
      expect(sendKeys).toHaveBeenCalledWith("r99-worker", ["Enter"]);
    });

    it("treats both chooser labels in ordinary active-TUI prose as resumed", async () => {
      const adapter = new ClaudeResumeAdapter(
        mockTmux({
          getPaneCommand: vi.fn(() => Promise.resolve("2.1.89")),
          capturePaneContent: vi.fn(() => Promise.resolve().then(() => [
            "Claude Code v2.1.89",
            "❯ Compare Resume from summary with Resume full session as-is in the recovery notes.",
            "────────────────────────────────────────────────────────────────────────────────",
            "  ⏵⏵ accept edits on (shift+tab to cycle)                     ● high · /effort",
          ].join("\n"))),
        }),
        { pollMs: 0, maxWaitMs: 0, sleep: async () => { await Promise.resolve(); } },
      );

      const result = await adapter.resume(mintSessionName("r99-worker"), "claude_name", "my-session", "/repo");

      expect(result).toEqual({ ok: true, appliedLaunch: CLAUDE_FLOOR_EFFECT });
    });

    it("treats the edit-approval footer as a live Claude TUI during resume verification", async () => {
      const getPaneCommand = vi
        .fn<(_: string) => Promise<string | null>>()
        .mockResolvedValue("2.1.89");
      const capturePaneContent = vi
        .fn<(_: string, __?: number) => Promise<string | null>>()
        .mockResolvedValue(
          [
            "Loading startup skills and recovering identity.",
            "",
            "────────────────────────────────────────────────────────────────────────────────",
            "❯ ",
            "────────────────────────────────────────────────────────────────────────────────",
            "  ⏵⏵ accept edits on (shift+tab to cycle)                     ● high · /effort",
          ].join("\n")
        );
      const adapter = new ClaudeResumeAdapter(
        mockTmux({ getPaneCommand, capturePaneContent }),
        { pollMs: 0, maxWaitMs: 1, sleep: async () => { await Promise.resolve(); } }
      );

      const result = await adapter.resume(mintSessionName("r99-demo1-lead"), "claude_name", "my-session", "/repo");

      expect(result).toEqual({ ok: true, appliedLaunch: CLAUDE_FLOOR_EFFECT });
    });

    it.each(["2.1.283", "sh"])("accepts a headerless bypass-mode prompt with exact resume lineage behind %s", async (paneCommand) => {
      const tmux = mockTmux({
        getPanePid: vi.fn(() => Promise.resolve(1234)),
        getPaneCommand: vi.fn(() => Promise.resolve(paneCommand)),
        capturePaneContent: vi.fn(() => Promise.resolve().then(() => [
          "Restored conversation",
          "❯",
          "⏵⏵ bypass permissions on (shift+tab to cycle)",
        ].join("\n"))),
      });
      const adapter = new ClaudeResumeAdapter(tmux, {
        pollMs: 0,
        maxWaitMs: 0,
        sleep: async () => { await Promise.resolve(); },
        listProcesses: () => Promise.resolve([
          { pid: 1234, ppid: 1, pgid: 1234, tpgid: 1235, command: "bash", executableName: "bash", startedAt: "Sat Jan  1 12:00:00 2000" },
          { pid: 1235, ppid: 1234, pgid: 1235, tpgid: 1235, command: "claude --permission-mode acceptEdits --resume resume-id", executableName: "claude", startedAt: "Sat Jan  1 12:00:00 2000" },
        ]),
      });

      const result = await adapter.resume(mintSessionName("r99-demo1-lead"), "claude_id", "resume-id", "/repo");

      // The process the identity check proved is the launch's record of what it started (#1077).
      expect(result).toEqual({ ok: true, appliedLaunch: CLAUDE_FLOOR_EFFECT, launchedProcess: { pid: 1235, startedAt: "Sat Jan  1 12:00:00 2000" } });
    });

    it.each([
      ["2.1.283", "attention_required"],
      ["sh", "attention_required"],
    ] as const)("does not accept the prompt behind %s when the native process carries another resume token", async (paneCommand, expectedCode) => {
      const tmux = mockTmux({
        getPanePid: vi.fn(() => Promise.resolve(1234)),
        getPaneCommand: vi.fn(() => Promise.resolve(paneCommand)),
        capturePaneContent: vi.fn(() => Promise.resolve("Restored conversation\n❯\n⏵⏵ bypass permissions on")),
      });
      const adapter = new ClaudeResumeAdapter(tmux, {
        pollMs: 0,
        maxWaitMs: 0,
        sleep: async () => { await Promise.resolve(); },
        listProcesses: () => Promise.resolve([
          { pid: 1234, ppid: 1, pgid: 1234, tpgid: 1235, command: "bash", executableName: "bash", startedAt: "Sat Jan  1 12:00:00 2000" },
          { pid: 1235, ppid: 1234, pgid: 1235, tpgid: 1235, command: "claude --permission-mode acceptEdits --resume another-session", executableName: "claude", startedAt: "Sat Jan  1 12:00:00 2000" },
        ]),
      });

      const result = await adapter.resume(mintSessionName("r99-demo1-lead"), "claude_id", "resume-id", "/repo");

      expect(result).toMatchObject({ ok: false, code: expectedCode });
    });
  });
});
