import { describe, it, expect, vi } from "vitest";
import { TmuxAdapter, type TmuxFileOps } from "../src/adapters/tmux.js";
import { ClaudeCodeAdapter } from "../src/adapters/claude-code-adapter.js";
import { ClaudeResumeAdapter } from "../src/adapters/claude-resume.js";
import { StubRuntimeAdapter } from "../src/adapters/stub-runtime-adapter.js";
import { ResumeMetadataRefresher } from "../src/domain/resume-metadata-refresher.js";
import { tmuxAttachCommand } from "../src/adapters/tmux-server.js";
import type { NodeBinding } from "../src/domain/runtime-adapter.js";
import type { SessionRecords } from "../src/domain/session-records.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { createNodeWorkspaceRepository } from "../src/adapters/node-workspace-repository.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { must } from "./helpers/must.js";

// Every command line OpenRig types into a pane shell is TYPED: a keystroke-rewriting line-editor
// widget (zsh-autopair inserts the closer for each opener) sees it. A launch whose typed line is
// rewritten ends in a parse error and the harness never starts (OF-64: `( . file )` became
// `( . file ) )`). These rows pin the production consequence for each path that types a command:
// what reaches the pane is only `. <path>` or `/bin/sh <path>` with a path of plain characters.
//
// The recipe is restated here on purpose (not imported from the module it pins): the characters an
// autopair widget rewrites, and the typed shape.
const WIDGET_CHARS = ["(", ")", "[", "]", "{", "}", '"', "'", "`"];
const TYPED_SHAPE = /^(\. |\/bin\/sh )\/[A-Za-z0-9_./-]+$/;

function harness(paneShell: string | ((typedSoFar: string[], scriptFor: (line: string) => string) => string) = "zsh", tmpPrefix = "/tmp") {
  const writes: { path: string; content: string }[] = [];
  const commands: string[] = [];
  let n = 0;
  const fileOps: TmuxFileOps = {
    tmpName: () => `${tmpPrefix}/of65-${String(n++)}.txt`,
    bufferName: () => `buf${String(n++)}`,
    writeFile: vi.fn((path: string, content: string) => { writes.push({ path, content }); return Promise.resolve(); }),
    unlink: vi.fn(() => Promise.resolve()),
  };
  const exec = vi.fn((command: string) => {
    commands.push(command);
    if (command.includes("#{pane_current_command}")) return Promise.resolve(typeof paneShell === "string" ? paneShell : paneShell(typed(), scriptFor));
    if (command.includes("capture-pane")) return Promise.resolve("user@host % ");
    return Promise.resolve("");
  });
  const tmux = new TmuxAdapter(exec, fileOps);
  /** The text each load-buffer put in front of the pane shell: the typed bytes, after the one leading space every typed line
   *  carries (workspaces-sgoa: a shell startup still reading the terminal eats it instead of the line's first character). */
  function typed(): string[] { return commands.flatMap(command => {
    const m = /load-buffer -b '[^']*' '([^']*)'/.exec(command);
    if (!m) return [];
    const line = must(writes.find(w => w.path === m[1])).content;
    if (!/^ \S/.test(line)) throw new Error(`a typed line must lead with exactly one space: ${JSON.stringify(line)}`);
    return [line.slice(1)];
  }); }
  const sendKeysArgs = (): string[] => commands.flatMap(command => {
    const m = /send-keys -t '[^']*' (.*)$/.exec(command);
    return m ? [must(m[1])] : [];
  });
  function scriptFor(typedLine: string): string {
    const path = must(typedLine.split(" ").at(-1));
    // A sourced script holds the command in a second file the subshell sources.
    return (writes.find(w => w.path === `${path}.cmd`) ?? must(writes.find(w => w.path === path))).content;
  }
  return { tmux, typed, sendKeysArgs, scriptFor, commands };
}

function expectOnlySafeTyping(h: ReturnType<typeof harness>, shape = TYPED_SHAPE) {
  const typed = h.typed();
  expect(typed.length).toBeGreaterThan(0);
  for (const line of typed) {
    expect(line).toMatch(shape);
    for (const c of WIDGET_CHARS) expect(line).not.toContain(c);
  }
  // No key chord carries text: exactly one Enter per typed line, and nothing else, is sent as a key.
  expect(h.sendKeysArgs()).toEqual(typed.map(() => "'Enter'"));
}

const binding = (over: Partial<NodeBinding> = {}): NodeBinding => ({
  id: "b", nodeId: "n", tmuxSession: "seat@rig", tmuxPane: "%1", tmuxWindow: null,
  updatedAt: "", cwd: "/work", ...over,
} as NodeBinding);

describe("typed command lines are safe from keystroke-rewriting widgets (OF-65)", () => {
  describe("sendShellCommand stageIfLong (pi / omp runner commands)", () => {
    const piCommand = `node '/opt/rig/pi-runner.js' --cwd '/work dir' --model 'm (x)' --session '[tok]'`;

    it("stages a short quoted runner command so only `/bin/sh <path>` is typed", async () => {
      const h = harness();
      expect(Buffer.byteLength(piCommand)).toBeLessThanOrEqual(512);
      expect(await h.tmux.sendShellCommand("seat@rig", piCommand, undefined, { stageIfLong: true, execInScript: true })).toEqual({ ok: true });
      expectOnlySafeTyping(h);
      expect(h.scriptFor(must(h.typed()[0]))).toContain(`exec ${piCommand}\n`);
    });

    it.each(WIDGET_CHARS)("stages a short command holding only %s", async char => {
      const h = harness();
      const command = `runner a${char}b`;
      expect(await h.tmux.sendShellCommand("seat@rig", command, undefined, { stageIfLong: true, execInScript: true })).toEqual({ ok: true });
      expectOnlySafeTyping(h);
    });

    // KNOWN GAP (accepted, not fixed here): when the staged invocation would pass the 512-byte bound
    // (a very long TMPDIR) a Pi command under 1024 bytes is typed raw, widget characters included,
    // as it was before OF-65. Refusing it instead would stop launches that work today (quotes alone
    // overtype under autopair), so the gap is recorded rather than closed. A change that refuses
    // must change this row on purpose.
    it("KNOWN GAP: under a TMPDIR too long to stage, a short quoted Pi command is still typed raw", async () => {
      const h = harness("zsh", "/tmp/" + "a".repeat(512));
      const command = `node '/opt/rig/pi-runner.js' --model 'm (x)'`;
      expect(await h.tmux.sendShellCommand("seat@rig", command, undefined, { stageIfLong: true, execInScript: true })).toEqual({ ok: true });
      expect(h.typed()).toEqual([command]);
    });

    it("control: a short command with no widget character is still typed as it stands", async () => {
      const h = harness();
      const command = "node /opt/rig/pi-runner.js --cwd /work --model m";
      expect(await h.tmux.sendShellCommand("seat@rig", command, undefined, { stageIfLong: true, execInScript: true })).toEqual({ ok: true });
      expect(h.typed()).toEqual([command]);
    });
  });

  describe("claude-code fallback without a seat launch environment", () => {
    const adapter = (h: ReturnType<typeof harness>) => new ClaudeCodeAdapter(stubOf<ConstructorParameters<typeof ClaudeCodeAdapter>[0]>({
      tmux: h.tmux, listProcesses: () => Promise.resolve([]), sleep: async () => { await Promise.resolve(); }, sessionIdFactory: () => "11111111-1111-4111-8111-111111111111",
    }));

    it.each<readonly [string, Parameters<ClaudeCodeAdapter["launchHarness"]>[1]]>([
      ["fresh launch", { name: mintSessionName("seat") }],
      ["resume", { name: mintSessionName("seat"), resumeToken: "tok'en" }],
      ["fork", { name: mintSessionName("seat"), forkSource: { kind: "native_id", value: "parent'id" } }],
    ])("%s types only the staged-script source line", async (_label, opts) => {
      const h = harness();
      await adapter(h).launchHarness(binding(), opts);
      expectOnlySafeTyping(h, /^\. \/tmp\/of65-\d+\.txt$/);
      expect(h.scriptFor(must(h.typed()[0]))).toContain("claude ");
    });
  });

  describe("claude-resume fallback without a seat launch environment", () => {
    it("types only the staged-script source line", async () => {
      const h = harness();
      await new ClaudeResumeAdapter(h.tmux, { sleep: async () => { await Promise.resolve(); } }).resume(mintSessionName("seat@rig"), "claude_id", "tok'en (1)", "/work").catch(() => undefined);
      expectOnlySafeTyping(h, /^\. \/tmp\/of65-\d+\.txt$/);
      expect(h.scriptFor(must(h.typed()[0]))).toContain("--resume 'tok'\"'\"'en (1)'");
    });
  });

  describe("stub runner launch", () => {
    it("types only `/bin/sh <path>`, the runner command stays in the script", async () => {
      const h = harness();
      const stub = new StubRuntimeAdapter({ workspaceRepository: createNodeWorkspaceRepository(),
        tmux: h.tmux, runtime: "stub", runnerEntryPath: "/opt/rig/stub (runner).js", sleep: async () => { await Promise.resolve(); },
        fsOps: { exists: () => true, readFile: () => { throw new Error("no sidecar"); }, writeFile: () => { return; }, mkdirp: () => { return; } },
      });
      await stub.launchHarness(binding({ cwd: "/work [x]" }), { name: mintSessionName("seat") });
      expectOnlySafeTyping(h, /^\/bin\/sh \/tmp\/of65-\d+\.txt$/);
      // The staged script replaces its shell with the runner, as the Pi runner's does.
      expect(h.scriptFor(must(h.typed()[0]))).toContain("exec node '/opt/rig/stub (runner).js'");
    });
  });

  describe("resume-metadata refresher claude probe", () => {
    const probe = (h: ReturnType<typeof harness>, seat = "seat@rig") => {
      const refresher = new ResumeMetadataRefresher({ workingDirectory: () => process.cwd(), claudeConfigDir: undefined, host: fixedHostEnvironment(),
        sessionRecords: stubOf<SessionRecords>({}), tmuxAdapter: h.tmux, sleep: async () => { await Promise.resolve(); }, homeDir: "/tmp",
      });
      const fn: unknown = Reflect.get(refresher, "defaultProbeClaudeResume");
      if (typeof fn !== "function") throw new Error("missing defaultProbeClaudeResume");
      return Reflect.apply(fn, refresher, [seat, "tok-1", "/tmp"]) as Promise<string>;
    };

    it("types claude itself, holding only shell-quoted words (no bracket, brace, parenthesis or backtick)", async () => {
      const h = harness(typed => typed.length ? "claude" : "zsh");
      await probe(h);
      expect(h.typed()).toEqual(["claude --resume 'tok-1' --name='seat@rig'"]);
      for (const c of WIDGET_CHARS.filter(c => c !== "'" && c !== '"')) expect(h.typed()[0]).not.toContain(c);
      expect(h.sendKeysArgs()).toEqual(["'Enter'"]);
    });

    it("names its probe session from the seat: each run of other characters becomes one '-', and none leads or trails (workspaces-43k2.69)", async () => {
      const h = harness(typed => typed.length ? "claude" : "zsh");
      await probe(h, "@dev.design@@my-rig.");
      const created = h.commands.filter(c => c.includes("new-session"));
      expect(created).toHaveLength(1);
      expect(created[0]).toMatch(/ -s 'rigged-refresh-dev-design-my-rig-[0-9a-z]+'/);
    });

    // The probe's verdict reads the pane's foreground command. What tmux reports for each launch
    // shape was measured on a private socket (OF-65 review): typed claude -> claude; `. file` (a
    // sourced subshell) -> the shell; `/bin/sh file` -> sh; `/bin/sh file` that execs claude -> claude.
    const foreground = (shell: string) => (typed: string[], scriptFor: (line: string) => string) => {
      const line = typed.at(-1) ?? "";
      if (line.startsWith("claude ")) return "claude";
      if (line.startsWith("/bin/sh ") && /^exec /m.test(scriptFor(line))) return "claude";
      return line.startsWith("/bin/sh ") ? "sh" : shell;
    };

    it.each(["bash", "zsh"])("a resumable session reads as resumable while the pane reports what each launch shape reports (%s)", async shell => {
      const h = harness(foreground(shell));
      expect(await probe(h)).toBe("resumable");
    });

    it("control: a pane that keeps reporting the shell reads as not resumable", async () => {
      // Pins the consequence the probe must avoid, so the row above cannot pass for a reason other
      // than the foreground command: with the same probe, a pane stuck on the shell is "failed".
      const h = harness("zsh");
      expect(await probe(h)).toBe("not_resumable");
    });
  });

  describe("tmux attach line (a widget-safe line for a canonical session name)", () => {
    it("holds no widget character for a canonical session name on the default tmux server", () => {
      const line = tmuxAttachCommand("dev-impl@rig-1");
      expect(line).toBe("tmux attach -t \\=dev-impl@rig-1");
      for (const c of WIDGET_CHARS) expect(line).not.toContain(c);
    });
  });
});
