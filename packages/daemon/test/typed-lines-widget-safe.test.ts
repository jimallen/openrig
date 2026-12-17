import { describe, it, expect, vi } from "vitest";
import { TmuxAdapter, type TmuxFileOps } from "../src/adapters/tmux.js";
import { ClaudeCodeAdapter } from "../src/adapters/claude-code-adapter.js";
import { ClaudeResumeAdapter } from "../src/adapters/claude-resume.js";
import { StubRuntimeAdapter } from "../src/adapters/stub-runtime-adapter.js";
import { ResumeMetadataRefresher } from "../src/domain/resume-metadata-refresher.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { systemClock } from "../src/adapters/system-clock.js";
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

  describe("resume-metadata refresher claude probe (workspaces-nh8w: read-only file check, zero tmux typing)", () => {
    const probe = (
      h: ReturnType<typeof harness>,
      check: { kind: "present"; sizeBytes: number; head: string } | { kind: "absent" },
      seat = "seat@rig",
    ) => {
      const refresher = new ResumeMetadataRefresher({ workingDirectory: () => process.cwd(), claudeConfigDir: "/claude", host: fixedHostEnvironment(),
        sessionRecords: stubOf<SessionRecords>({}), tmuxAdapter: h.tmux,
        files: { readBoundedSessionFile: () => undefined, inspectClaudeConversation: () => check },
        sleep: async () => { await Promise.resolve(); }, homeDir: "/tmp", clock: systemClock, monotonicClock: nodeMonotonicClock,
      });
      const fn: unknown = Reflect.get(refresher, "defaultProbeClaudeResume");
      if (typeof fn !== "function") throw new Error("missing defaultProbeClaudeResume");
      return Reflect.apply(fn, refresher, [seat, "tok-1", "/tmp"]) as string;
    };

    it("types nothing into tmux and creates no probe session when verifying a resumable conversation file", () => {
      const h = harness("zsh");
      expect(probe(h, { kind: "present", sizeBytes: 18, head: '{"type":"user"}\n' })).toBe("resumable");
      expect(h.typed()).toEqual([]);
      expect(h.commands).toEqual([]);
      expect(h.sendKeysArgs()).toEqual([]);
    });

    it("control: an absent conversation file reads as not_resumable without touching tmux", () => {
      const h = harness("zsh");
      expect(probe(h, { kind: "absent" })).toBe("not_resumable");
      expect(h.typed()).toEqual([]);
      expect(h.commands).toEqual([]);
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
