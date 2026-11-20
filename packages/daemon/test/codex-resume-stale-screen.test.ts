// workspaces-jx8: a shell-backed restart in place stops the running Codex, types the resume command into the seat's shell, and
// proves the resume from the pane before checking the process. A Codex screen proves nothing while the shell holds the foreground:
// the stopped original's last screen is still in the terminal (Codex draws inline), so the first probe matched it and called the
// resume proven before the shell had even started the replacement. The identity check that follows then read the pane's
// foreground as `sh` and the restart ended native_unknown ("foreground command 'sh' does not positively identify runtime
// 'codex'"), under load only, when the replacement was slow to take the foreground. A script-backed seat is different: its
// launch script is the terminal's program and stays the foreground process under Codex, so that path keeps accepting the screen.
import { describe, it, expect } from "vitest";
import { CodexRuntimeAdapter } from "../src/adapters/codex-runtime-adapter.js";

const THREAD = "019d45bc-117d-78a3-a4ad-6fb186e5a86d";
const fsOps = { readFile: () => "", writeFile: () => {}, exists: () => false, mkdirp: () => {}, listFiles: () => [] };
/** What the terminal shows right after the resume is typed: the stopped original's inline screen, its shell's prompt, the command. */
const STALE = `history line 40 from pid 4100\nOpenAI Codex (v0.0.0-stub)\nstub conversation ${THREAD} pid 4100\n\n› \n$ codex resume ${THREAD}\n`;
const FRESH = `${STALE}OpenAI Codex (v0.0.0-stub)\nstub conversation ${THREAD} pid 4200\n\n› \n`;

/** A pane that reports `commands` in turn (the last one repeats) and shows `screen(i)` after the i-th read of its command. `seen` is
 *  every command it reported, in order (the update-prompt check reads it too, so this counts reads, not loop probes). */
function pane(commands: string[], screen: (i: number) => string = () => STALE) {
  let probes = 0;
  const seen: string[] = [];
  const tmux = {
    sendShellCommand: async () => ({ ok: true as const }),
    sendText: async () => ({ ok: true as const }),
    sendKeys: async () => ({ ok: true as const }),
    getPaneCommand: async () => { const c = commands[Math.min(probes++, commands.length - 1)]!; seen.push(c); return c; },
    capturePaneContent: async () => screen(Math.max(0, probes - 1)),
    capturePaneScreen: async () => screen(Math.max(0, probes - 1)),
    getPanePid: async () => null,
    hasSession: async () => true,
  };
  return { tmux, probes: () => probes, seen };
}
const adapter = (tmux: unknown) => new CodexRuntimeAdapter({ tmux: tmux as never, fsOps: fsOps as never, sleep: async () => {} });

describe("a shell-backed resume is proven only once Codex holds the pane's foreground (workspaces-jx8)", () => {
  it("the stopped original's screen with the shell in the foreground is not a proven resume", async () => {
    const p = pane(["sh"]);
    const result = await adapter(p.tmux).sendResumeCommand("seat-1", `codex resume ${THREAD}`, THREAD);
    expect(result.ok, JSON.stringify(result)).toBe(false);
    expect(p.probes(), "it kept looking, through the boot wait, rather than deciding on the first screen").toBeGreaterThan(1);
  });

  it("it is proven once Codex holds the foreground, and not on any read before", async () => {
    const p = pane(["sh", "sh", "sh", "codex"], (i) => (i < 3 ? STALE : FRESH));
    const result = await adapter(p.tmux).sendResumeCommand("seat-1", `codex resume ${THREAD}`, THREAD);
    expect(result.ok, JSON.stringify(result)).toBe(true);
    expect(p.seen.at(-1), `accepted at the read that saw Codex (${p.seen.join(",")})`).toBe("codex");
  });

  it("control: Codex in the foreground with its screen is proven at once", async () => {
    const p = pane(["codex"], () => FRESH);
    expect((await adapter(p.tmux).sendResumeCommand("seat-1", `codex resume ${THREAD}`, THREAD)).ok).toBe(true);
    expect(p.seen.every((c) => c === "codex")).toBe(true);
  });

  it("a missing saved session is still reported while the shell is back in the foreground", async () => {
    const p = pane(["sh"], () => `${STALE}No saved session found with ID ${THREAD}\n$ `);
    const result = await adapter(p.tmux).sendResumeCommand("seat-1", `codex resume ${THREAD}`, THREAD);
    expect(result).toMatchObject({ ok: false, missingConversation: true });
  });

  it("control: the script-backed path keeps accepting Codex's screen under its launch script's shell", async () => {
    const p = pane(["sh"], () => FRESH);
    expect((await adapter(p.tmux).verifyResumeInPane("seat-1", THREAD)).ok).toBe(true);
  });
});
