import { describe, it, expect, vi } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, promises as fsp } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { shellQuote } from "../src/adapters/shell-quote.js";
import { TmuxAdapter, type TmuxFileOps } from "../src/adapters/tmux.js";
import { captureLaunchOutput } from "../src/domain/terminal/launch-output.js";
import { terminalLaunchMarker } from "../src/adapters/terminal-launch-marker.js";
import { must } from "./helpers/must.js";

/** workspaces-sgoa: a typed shell line leads with exactly one space (a startup still reading the terminal eats it instead of
 *  the launch's first character); the rest is the line these rows pin. */
function typed(line: unknown): string {
  if (typeof line !== "string") throw new Error(`not a typed line: ${String(line)}`);
  expect(line).toMatch(/^ \S/);
  return line.slice(1);
}


function fixture(fail?: string, scriptPath = "/tmp/launch 'quoted'.sh", alternate?: string[]) {
  const files: Map<string, string> = new Map();
  let names = 0;
  const writeFile = vi.fn<TmuxFileOps["writeFile"]>((path, text) => {
    files.set(path, text);
    return Promise.resolve();
  });
  const unlink = vi.fn<TmuxFileOps["unlink"]>((path) => {
    files.delete(path);
    return Promise.resolve();
  });
  const fileOps: TmuxFileOps = {
    tmpName: () => names++ === 0 ? scriptPath : "/tmp/paste.txt",
    bufferName: () => "buffer",
    writeFile,
    unlink,
  };
  const commands: string[] = [];
  const exec = vi.fn((command: string): Promise<string> => {
    commands.push(command);
    if (fail && command.includes(fail)) return Promise.reject(new Error("transport refused"));
    if (command.includes("#{alternate_on}")) return Promise.resolve(alternate?.shift() ?? "");
    if (command.includes("#{pane_current_command}")) return Promise.resolve("bash");
    return Promise.resolve("");
  });
  return { adapter: new TmuxAdapter(exec, fileOps), fileOps, writeFile, unlink, files, commands, scriptPath };
}

describe("shell launch transport", () => {
  it.each(["fish", "-fish"])("selects fish sourcing or the older-fish sh fallback before launching (%s)", async shell => {
    const f = fixture();
    vi.spyOn(f.adapter, "getPaneCommand").mockResolvedValue(shell);
    const command = `OPENRIG_HOME='/instance' PATH='/rig/bin':"$PATH" claude --model '${"m".repeat(4096)}'`;
    expect(await f.adapter.sendShellCommand("pane", command, undefined, { sourceInPane: true })).toEqual({ ok: true });
    const invocation = typed(must(f.writeFile.mock.calls.at(-1))[1]);
    const quotedPath = shellQuote(f.scriptPath);
    expect(invocation).toBe(`if eval 'OPENRIG_FISH_ASSIGNMENT_PROBE=1 /bin/sh -c :'; source ${quotedPath}; else; /bin/sh ${quotedPath}; end`);
    expect(Buffer.byteLength(invocation)).toBeLessThan(512);
    expect(f.files.get(f.scriptPath)).toBe(`/bin/rm -f -- '/tmp/launch '"'"'quoted'"'"'.sh'\n${command}\n`);
    expect(f.commands.at(-1)).toBe("tmux send-keys -t 'pane' 'Enter'");
  });

  it("uses only the existing sh dependency for the fish capability probe", async () => {
    const f = fixture();
    vi.spyOn(f.adapter, "getPaneCommand").mockResolvedValue("fish");
    expect(await f.adapter.sendShellCommand("pane", "claude", undefined, { sourceInPane: true })).toEqual({ ok: true });
    const invocation = typed(must(f.writeFile.mock.calls.at(-1))[1]);
    const probe = (/^if eval '([^']+)';/.exec(invocation))?.[1];
    expect(probe).toBe("OPENRIG_FISH_ASSIGNMENT_PROBE=1 /bin/sh -c :");
    expect(execFileSync("/bin/sh", ["-c", must(probe)], { encoding: "utf8" })).toBe("");
  });

  // workspaces-sgoa: the bound counts the typed line's leading space, so the fish boundary sits one byte lower than before.
  it.each([213, 214])("respects the input bound at a %i-byte quoted fish staging path", async quotedBytes => {
    const f = fixture(undefined, "/tmp/" + "p".repeat(quotedBytes - 7));
    vi.spyOn(f.adapter, "getPaneCommand").mockResolvedValue("fish");
    expect(Buffer.byteLength(shellQuote(f.scriptPath))).toBe(quotedBytes);
    expect(await f.adapter.sendShellCommand("pane", "claude", undefined, { sourceInPane: true })).toEqual({ ok: true });
    const invocation = typed(must(f.writeFile.mock.calls.at(-1))[1]);
    if (quotedBytes === 213) {
      expect(invocation).toContain("OPENRIG_FISH_ASSIGNMENT_PROBE=1 /bin/sh -c :");
      // The quoted path is in the fish line twice: one more path byte is two more line bytes, so 214 would type 513.
      expect(Buffer.byteLength(` ${invocation}`)).toBe(511);
    } else {
      expect(invocation).toBe(`/bin/sh ${shellQuote(f.scriptPath)}`);
      expect(Buffer.byteLength(invocation)).toBeLessThan(512);
    }
  });

  it.each(["pair\\\\backslashes", "trailing\\", "quote\\'backslash"])("keeps a backslash payload on sh without changing its value (%s)", async value => {
    const root = mkdtempSync(join(tmpdir(), "fish-staging-"));
    try {
      const f = fixture(undefined, join(root, "launch.sh"));
      vi.spyOn(f.adapter, "getPaneCommand").mockResolvedValue("fish");
      const command = `VALUE=${shellQuote(value)} /bin/sh -c 'printf %s "$VALUE"'`;
      expect(await f.adapter.sendShellCommand("pane", command, undefined, { sourceInPane: true })).toEqual({ ok: true });
      expect(typed(must(f.writeFile.mock.calls.at(-1))[1])).toBe(`/bin/sh ${shellQuote(f.scriptPath)}`);
      // Execute the selected POSIX payload with a real shell, not a quoting model.
      expect(execFileSync("/bin/sh", ["-c", must(f.files.get(f.scriptPath))], { encoding: "utf8" })).toBe(value);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("keeps the existing sh invocation for a backslash staging path", async () => {
    const f = fixture(undefined, "/tmp/launch\\\\tail\\");
    vi.spyOn(f.adapter, "getPaneCommand").mockResolvedValue("fish");
    expect(await f.adapter.sendShellCommand("pane", "claude", undefined, { sourceInPane: true })).toEqual({ ok: true });
    expect(typed(must(f.writeFile.mock.calls.at(-1))[1])).toBe(`/bin/sh ${shellQuote(f.scriptPath)}`);
    expect(f.files.get(f.scriptPath)).toBe(`/bin/rm -f -- ${shellQuote(f.scriptPath)}\nclaude\n`);
  });

  it("keeps the short sh invocation when fish fallback syntax would exceed the input bound", async () => {
    const f = fixture(undefined, "/tmp/" + "p".repeat(240));
    vi.spyOn(f.adapter, "getPaneCommand").mockResolvedValue("fish");
    expect(await f.adapter.sendShellCommand("pane", "claude", undefined, { sourceInPane: true })).toEqual({ ok: true });
    const invocation = typed(must(f.writeFile.mock.calls.at(-1))[1]);
    expect(invocation).toBe(`/bin/sh ${shellQuote(f.scriptPath)}`);
    expect(Buffer.byteLength(invocation)).toBeLessThan(512);
  });

  it("keeps ordinary staging unchanged in fish without sourceInPane", async () => {
    const f = fixture();
    const paneCommand = vi.spyOn(f.adapter, "getPaneCommand").mockResolvedValue("fish");
    expect(await f.adapter.sendShellCommand("pane", "codex")).toEqual({ ok: true });
    expect(paneCommand).not.toHaveBeenCalled();
    expect(typed(must(f.writeFile.mock.calls.at(-1))[1])).toBe(`/bin/sh '/tmp/launch '"'"'quoted'"'"'.sh'`);
  });

  it.each(["nu", "unknown", "pwsh", null])("retains /bin/sh staging when the pane reports %s", async shell => {
    const f = fixture();
    vi.spyOn(f.adapter, "getPaneCommand").mockResolvedValue(shell);
    expect(await f.adapter.sendShellCommand("pane", "claude", undefined, { sourceInPane: true })).toEqual({ ok: true });
    expect(typed(must(f.writeFile.mock.calls.at(-1))[1])).toBe(`/bin/sh '/tmp/launch '"'"'quoted'"'"'.sh'`);
  });

  it("retains /bin/sh staging when the pane command read fails", async () => {
    const f = fixture("display-message");
    expect(await f.adapter.sendShellCommand("pane", "claude", undefined, { sourceInPane: true })).toEqual({ ok: true });
    expect(typed(must(f.writeFile.mock.calls.at(-1))[1])).toBe(`/bin/sh '/tmp/launch '"'"'quoted'"'"'.sh'`);
  });

  it.each(["bash", "zsh", "sh", "dash", "ksh", "-bash"])("retains subshell sourcing for a reported POSIX shell (%s)", async shell => {
    const f = fixture();
    vi.spyOn(f.adapter, "getPaneCommand").mockResolvedValue(shell);
    expect(await f.adapter.sendShellCommand("pane", "claude", undefined, { sourceInPane: true })).toEqual({ ok: true });
    expect(typed(must(f.writeFile.mock.calls.at(-1))[1])).toBe(`. '/tmp/launch '"'"'quoted'"'"'.sh'`);
  });

  // OF-64: the launch line is typed into an interactive shell whose line editor may rewrite it.
  // Measured on Sparky (zsh 5.9, hlissner/zsh-autopair): `( . '/p' )` became `( . '/p' ) )`.
  const LINE_EDITOR_SENSITIVE = /[()'"`\\$;&|<>*?[\]{}!#~ ]/;
  it.each(["bash", "zsh", "sh", "dash", "ksh"])("types a sourced launch line with no paired or quoting characters after the dot (%s)", async shell => {
    const f = fixture(undefined, "/tmp/openrig-tmux-send-1234-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.txt");
    vi.spyOn(f.adapter, "getPaneCommand").mockResolvedValue(shell);
    expect(await f.adapter.sendShellCommand("pane", "claude", undefined, { sourceInPane: true })).toEqual({ ok: true });
    const line = typed(must(f.writeFile.mock.calls.at(-1))[1]);
    expect(line).toBe(`. ${f.scriptPath}`);
    expect(line.slice(2)).not.toMatch(LINE_EDITOR_SENSITIVE);
  });

  it("keeps subshell isolation inside the staged script instead of typed parentheses", async () => {
    const f = fixture(undefined, "/tmp/openrig-tmux-send-1.txt");
    vi.spyOn(f.adapter, "getPaneCommand").mockResolvedValue("zsh");
    const command = "FOO=bar claude";
    expect(await f.adapter.sendShellCommand("pane", command, undefined, { sourceInPane: true })).toEqual({ ok: true });
    expect(f.files.get(f.scriptPath)).toBe(`/bin/rm -f -- '/tmp/openrig-tmux-send-1.txt'\n( . '/tmp/openrig-tmux-send-1.txt.cmd' )\n`);
    expect(f.files.get(`${f.scriptPath}.cmd`)).toBe(`/bin/rm -f -- '/tmp/openrig-tmux-send-1.txt.cmd'\n${command}\n`);
  });

  it("types the /bin/sh launch line without quotes when the staging path is plain", async () => {
    const f = fixture(undefined, "/tmp/openrig-tmux-send-1.txt");
    expect(await f.adapter.sendShellCommand("pane", "codex")).toEqual({ ok: true });
    expect(typed(must(f.writeFile.mock.calls.at(-1))[1])).toBe("/bin/sh /tmp/openrig-tmux-send-1.txt");
  });

  // NIT-2: every character class the plain-path charset must exclude, plus the absolute-path anchor.
  it.each(["relative/openrig.txt", "/tmp/a*b", "/tmp/~x", "/tmp/a!b", "/tmp/a#b", "/tmp/a-b\n", "-/tmp/x", "/tmp/a?b", "/tmp/a[b]", "/tmp/a=b", "/tmp/a{b}", "/tmp/a^b", "/tmp/a`b"])("still quotes a staging path outside the plain set (%j)", async scriptPath => {
    const f = fixture(undefined, scriptPath);
    vi.spyOn(f.adapter, "getPaneCommand").mockResolvedValue("zsh");
    expect(await f.adapter.sendShellCommand("pane", "claude", undefined, { sourceInPane: true })).toEqual({ ok: true });
    expect(typed(must(f.writeFile.mock.calls.at(-1))[1])).toBe(`. ${shellQuote(scriptPath)}`);
  });

  // NIT-1: a stray `)` in the command must not be able to close the subshell wrapper.
  it("keeps a command with a stray ) inside the subshell (real files, real sh)", async () => {
    const root = mkdtempSync(join(tmpdir(), "stray-paren-"));
    try {
      const scriptPath = join(root, "openrig-tmux-send-1.txt");
      let names = 0;
      const fileOps: TmuxFileOps = {
        tmpName: () => names++ === 0 ? scriptPath : join(root, "paste.txt"), bufferName: () => "buffer",
        writeFile: (p, c, o) => fsp.writeFile(p, c, { encoding: "utf8", ...o }), unlink: p => fsp.unlink(p),
      };
      const adapter = new TmuxAdapter((c: string) => Promise.resolve(c.includes("#{pane_current_command}") ? "zsh" : ""), fileOps);
      const leak = join(root, "leak");
      expect(await adapter.sendShellCommand("pane", `echo a ) ; : > ${shellQuote(leak)}`, undefined, { sourceInPane: true })).toEqual({ ok: true });
      const r = spawnSync("/bin/sh", ["-c", `( . ${shellQuote(scriptPath)} ) 2>/dev/null; echo done`], { encoding: "utf8" });
      expect(r.stdout).toContain("done");
      // The stray ) is a parse error inside the command file; nothing after it ran in the outer shell.
      expect(existsSync(leak)).toBe(false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it.each(["/tmp/with space/x.txt", "/tmp/a(b).txt", "/tmp/it's.txt", "/tmp/a$b.txt", "/tmp/a;b.txt"])("still quotes a staging path outside the plain set (%s)", async scriptPath => {
    const f = fixture(undefined, scriptPath);
    vi.spyOn(f.adapter, "getPaneCommand").mockResolvedValue("zsh");
    expect(await f.adapter.sendShellCommand("pane", "claude", undefined, { sourceInPane: true })).toEqual({ ok: true });
    expect(typed(must(f.writeFile.mock.calls.at(-1))[1])).toBe(`. ${shellQuote(scriptPath)}`);
  });

  it("keeps long PATH/quoted arguments out of terminal input and retains script until consumption", async () => {
    const f = fixture();
    const command = `env PATH='${"p".repeat(4096)}' codex -s workspace-write resume 'same-native-id' -m 'chosen-model'`;
    expect(await f.adapter.sendShellCommand("pane", command)).toEqual({ ok: true });
    expect(f.writeFile).toHaveBeenNthCalledWith(1, f.scriptPath,
      `/bin/rm -f -- '/tmp/launch '"'"'quoted'"'"'.sh'\n${command}\n`, { mode: 0o600, flag: "wx" });
    const invocation = typed(must(f.writeFile.mock.calls.at(-1))[1]);
    expect(Buffer.byteLength(invocation)).toBeLessThan(512);
    expect(invocation).toBe(`/bin/sh '/tmp/launch '"'"'quoted'"'"'.sh'`);
    expect(f.files.get(f.scriptPath)).toContain(command);
    expect(f.files.has("/tmp/paste.txt")).toBe(false);
    expect(f.commands.at(-1)).toBe("tmux send-keys -t 'pane' 'Enter'");
  });

  it("sources a long classic command in a pane-shell subshell using the same short-input bound", async () => {
    const f = fixture();
    const command = `OPENRIG_HOME='/instance' claude --model '${"m".repeat(4096)}'`;
    expect(await f.adapter.sendShellCommand("pane", command, undefined, { sourceInPane: true })).toEqual({ ok: true });
    const invocation = typed(must(f.writeFile.mock.calls.at(-1))[1]);
    expect(invocation).toBe(`. '/tmp/launch '"'"'quoted'"'"'.sh'`);
    expect(Buffer.byteLength(invocation)).toBeLessThan(512);
    expect(f.files.get(`${f.scriptPath}.cmd`)).toBe(`/bin/rm -f -- '/tmp/launch '"'"'quoted'"'"'.sh.cmd'\n${command}\n`);
    expect(f.files.get(f.scriptPath)).toBe(`/bin/rm -f -- '/tmp/launch '"'"'quoted'"'"'.sh'\n( . '/tmp/launch '"'"'quoted'"'"'.sh.cmd' )\n`);
    expect(f.commands.at(-1)).toBe("tmux send-keys -t 'pane' 'Enter'");
  });

  it.each(["load-buffer", "paste-buffer", "'Enter'"].flatMap(failure => [
    { failure, sourceInPane: false }, { failure, sourceInPane: true },
  ]))("removes the unconsumed script when $failure fails (source=$sourceInPane)", async ({ failure, sourceInPane }) => {
    const f = fixture(failure);
    expect(await f.adapter.sendShellCommand("pane", "inert launch", undefined, { sourceInPane })).toMatchObject({ ok: false });
    expect(f.files.size).toBe(0);
    expect(f.commands.some(command => command.endsWith("'C-c'"))).toBe(failure === "'Enter'");
    expect(f.commands.some(command => command.endsWith("'Enter'"))).toBe(failure === "'Enter'");
  });

  it("refuses an oversized bootstrap path before writing or sending", async () => {
    const f = fixture(undefined, "/tmp/" + "a".repeat(512));
    expect(await f.adapter.sendShellCommand("pane", "codex")).toMatchObject({ ok: false, code: "launch_path_too_long" });
    expect(f.writeFile).not.toHaveBeenCalled();
    expect(f.commands).toEqual([]);
  });

  it("uses a short private script path when TMPDIR is too deep, retaining the launch boundary", async () => {
    const f = fixture(undefined, "/tmp/" + "a".repeat(512));
    const short = "/tmp/openrig-short-launch.sh";
    f.fileOps.shortTmpName = () => short;
    expect(await f.adapter.sendShellCommand("pane", "pi --continue", undefined,
      { stageIfLong: true, execInScript: true, asTerminalProgram: true })).toEqual({ ok: true });
    expect(f.files.get(short)).toContain(`'${terminalLaunchMarker(short)}'`);
    expect(f.files.get(short)).toContain("exec pi --continue\n");
    expect(f.adapter.launchAnchor("pane")).toBe(short);
    expect(f.adapter.launchMarker("pane")).toBe(terminalLaunchMarker(short));
    expect(must(f.writeFile.mock.calls[0])[2]).toEqual({ mode: 0o600, flag: "wx" });
  });

  it.each([513, 1023])("falls back to direct Pi input for a %i-byte command under a long TMPDIR", async bytes => {
    const f = fixture(undefined, "/tmp/" + "a".repeat(512));
    const command = "é".repeat((bytes - 1) / 2) + "x";
    expect(Buffer.byteLength(command, "utf8")).toBe(bytes);
    expect(await f.adapter.sendShellCommand("pane", command, undefined, { stageIfLong: true, execInScript: true }))
      .toEqual({ ok: true });
    expect(f.writeFile).toHaveBeenCalledOnce();
    expect(typed(must(f.writeFile.mock.calls[0])[1])).toBe(command);
    expect(f.commands.at(-1)).toBe("tmux send-keys -t 'pane' 'Enter'");
  });

  it("refuses a 1024-byte Pi command when its staged invocation exceeds the bound", async () => {
    const f = fixture(undefined, "/tmp/" + "a".repeat(512));
    const command = "é".repeat(512);
    expect(Buffer.byteLength(command, "utf8")).toBe(1024);
    expect(await f.adapter.sendShellCommand("pane", command, undefined, { stageIfLong: true, execInScript: true }))
      .toMatchObject({ ok: false, code: "launch_path_too_long" });
    expect(f.writeFile).not.toHaveBeenCalled();
    expect(f.commands).toEqual([]);
  });

  it("does not remove a preexisting file when exclusive creation fails", async () => {
    const f = fixture();
    f.files.set(f.scriptPath, "retained bytes");
    f.writeFile.mockRejectedValueOnce(new Error("EEXIST"));
    expect(await f.adapter.sendShellCommand("pane", "codex")).toMatchObject({ ok: false });
    expect(f.files.get(f.scriptPath)).toBe("retained bytes");
    expect(f.unlink).not.toHaveBeenCalled();
    expect(f.commands).toEqual([]);
  });
});

// workspaces-sgoa: a launch line a shell's startup ate leaves its staged script behind (the script removes itself when run).
describe("TmuxAdapter.launchLinePending", () => {
  it("proves a new alternate screen only from a measured normal pre-launch mode", async () => {
    const changed = fixture(undefined, "/tmp/launch-one.sh", ["0", "1"]);
    expect(await changed.adapter.sendShellCommand("pane", "claude", undefined, { asTerminalProgram: true })).toEqual({ ok: true });
    expect(await changed.adapter.launchModeTransition("pane")).toBe(true);
    expect(changed.commands.filter(command => command.includes("#{alternate_on}")))
      .toEqual(["tmux display-message -p -t '=pane:' '#{alternate_on}'", "tmux display-message -p -t '=pane:' '#{alternate_on}'"]);
    const alreadyAlt = fixture(undefined, "/tmp/launch-two.sh", ["1", "1"]);
    expect(await alreadyAlt.adapter.sendShellCommand("pane", "claude", undefined, { asTerminalProgram: true })).toEqual({ ok: true });
    expect(await alreadyAlt.adapter.launchModeTransition("pane")).toBe(false);
  });
  it("preserves visible rows for a shell-backed restart while printing a short marker", async () => {
    const f = fixture();
    expect(await f.adapter.sendShellCommand("pane", "codex resume x", undefined,
      { asTerminalProgram: true, preserveVisibleScreen: true })).toEqual({ ok: true });
    expect(f.files.get(f.scriptPath)).toContain(`printf '%s\\n' ${shellQuote(terminalLaunchMarker(f.scriptPath))}\n`);
    expect(f.adapter.launchScreenReset("pane")).toBe(false);
  });
  it("invalidates an old staged boundary on direct pane respawn and reads the new visible screen", async () => {
    const f = fixture();
    expect(await f.adapter.sendShellCommand("pane", "codex", undefined, { asTerminalProgram: true })).toEqual({ ok: true });
    expect(f.adapter.launchAnchor("pane")).toBe(f.scriptPath);
    expect(await f.adapter.respawnPane("pane", "exec codex resume token")).toEqual({ ok: true });
    expect(f.adapter.launchAnchor("pane")).toBeNull();
    expect(f.adapter.launchScreenOnly("pane")).toBe(true);
    const history = vi.spyOn(f.adapter, "capturePaneContent").mockResolvedValue("OLD REFUSAL\nnew composer\n");
    const screen = vi.spyOn(f.adapter, "capturePaneScreen").mockResolvedValue("new composer\n");
    expect(await captureLaunchOutput(f.adapter, "pane", 40)).toBe("new composer\n");
    expect(history).not.toHaveBeenCalled();
    expect(screen).toHaveBeenCalledOnce();
  });
  it("forgets a staged boundary when its session is killed", async () => {
    const f = fixture();
    expect(await f.adapter.sendShellCommand("pane", "codex", undefined, { asTerminalProgram: true })).toEqual({ ok: true });
    expect(f.adapter.launchAnchor("pane")).toBe(f.scriptPath);
    expect(await f.adapter.killSession("pane")).toEqual({ ok: true });
    expect(f.adapter.launchAnchor("pane")).toBeNull();
    expect(f.adapter.launchScreenReset("pane")).toBe(false);
  });
  it("forgets a staged boundary when a session name is created again", async () => {
    const f = fixture();
    expect(await f.adapter.sendShellCommand("pane", "codex", undefined, { asTerminalProgram: true })).toEqual({ ok: true });
    expect(f.adapter.launchAnchor("pane")).toBe(f.scriptPath);
    expect(await f.adapter.createSession("pane")).toMatchObject({ ok: true });
    expect(f.adapter.launchAnchor("pane")).toBeNull();
  });
  it("replaces a staged launch anchor when a later launch is typed directly", async () => {
    const f = fixture();
    expect(await f.adapter.sendShellCommand("pane", "claude")).toEqual({ ok: true });
    expect(f.adapter.launchAnchor("pane")).toBe(f.scriptPath);
    expect(await f.adapter.sendShellCommand("pane", "pi --continue", undefined, { stageIfLong: true, execInScript: true })).toEqual({ ok: true });
    expect(f.adapter.launchAnchor("pane")).toBeNull();
  });
  it("is true while the staged launch script is still there, and false once the shell has run it (the script removed itself)", async () => {
    const f = fixture();
    f.fileOps.exists = (path) => Promise.resolve(f.files.has(path));
    expect(await f.adapter.sendShellCommand("pane", "claude")).toEqual({ ok: true });
    expect(await f.adapter.launchLinePending("pane")).toBe(true);
    expect(await f.adapter.launchScriptConsumed("pane")).toBe(false);
    f.files.delete(f.scriptPath);
    expect(await f.adapter.launchLinePending("pane")).toBe(false);
    expect(await f.adapter.launchScriptConsumed("pane")).toBe(true);
  });
  it("is false for a target nothing was staged for", async () => {
    const f = fixture();
    f.fileOps.exists = () => Promise.resolve(true);
    expect(await f.adapter.sendShellCommand("pane", "claude")).toEqual({ ok: true });
    expect(await f.adapter.launchLinePending("another-pane")).toBe(false);
  });
  it("records nothing when the send failed (it removed its own script), however the file check answers", async () => {
    const f = fixture("paste-buffer");
    f.fileOps.exists = () => Promise.resolve(true);
    expect((await f.adapter.sendShellCommand("pane", "claude")).ok).toBe(false);
    expect(await f.adapter.launchLinePending("pane")).toBe(false);
  });
  it("is false when it cannot be told: no file check wired, or the check throws", async () => {
    const f = fixture();
    expect(await f.adapter.sendShellCommand("pane", "claude")).toEqual({ ok: true });
    expect(await f.adapter.launchLinePending("pane")).toBe(false);
    expect(await f.adapter.launchScriptConsumed("pane")).toBe(false);
    f.fileOps.exists = () => Promise.reject(new Error("EACCES"));
    expect(await f.adapter.launchLinePending("pane")).toBe(false);
    expect(await f.adapter.launchScriptConsumed("pane")).toBe(false);
  });
});
