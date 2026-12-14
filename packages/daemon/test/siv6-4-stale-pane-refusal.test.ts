// workspaces-siv6.4: a restore relaunches a seat into its kept pane, so the pane still holds the last launch's output. A Codex auth
// refusal printed by an EARLIER launch sat in that scrollback above the live composer of the new one, and the resume was reported
// attention_required ("Codex could not refresh the stored access token") for a seat that was running (stu, 2026-12-12 11:01-11:11Z).
// A resumed Codex prints no header, so nothing in the new output marks where it starts: the startup check reads only what was written
// after THIS launch's own typed line. Driven through the real TmuxAdapter (its staging and capture), with a fake tmux server.
import { describe, expect, it } from "vitest";
import { CodexResumeAdapter } from "../src/adapters/codex-resume.js";
import { TmuxAdapter, type TmuxFileOps } from "../src/adapters/tmux.js";
import { terminalLaunchMarker } from "../src/adapters/terminal-launch-marker.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";

const SESSION = mintSessionName("verify-qa2@cel-identity");
const OLD_REFUSAL = [
  "% codex -s workspace-write resume 019d-token",
  "Error: Your access token could not be refreshed because your refresh token was revoked.",
  "Please log out and sign in again.",
  "% ",
];
const LIVE_COMPOSER = ["", "› Ask Codex to do anything", "", "  gpt-6-astra xhigh · ~/work"];

/** A one-pane tmux server. The launch is staged in a script and its short line pasted, as TmuxAdapter types it: the pasted line is
 *  echoed in the pane, and Enter starts Codex, which draws `afterLaunch`. */
function fakePane(afterLaunch: string[], opts: { before?: string[] } = {}) {
  const lines = [...(opts.before ?? OLD_REFUSAL)];
  const files: Map<string, string> = new Map();
  let names = 0;
  let buffer = "";
  let typed = false;
  const exec = (cmd: string): Promise<string> => {
    if (cmd.startsWith("tmux capture-pane")) {
      const from = Number(/-S -(\d+)/.exec(cmd)?.[1] ?? "40");
      return Promise.resolve(`${lines.slice(-from).join("\n")}\n`);
    }
    if (cmd.startsWith("tmux display-message") && cmd.includes("pane_current_command")) return Promise.resolve(typed ? "codex\n" : "zsh\n");
    if (cmd.startsWith("tmux load-buffer")) buffer = [...files.entries()].find(([path]) => cmd.includes(path))?.[1] ?? "";
    if (cmd.startsWith("tmux paste-buffer")) { lines.push(`%${buffer.replace(/\n$/, "")}`); typed = true; }
    if (cmd.startsWith("tmux send-keys") && /\bEnter\b/.test(cmd) && typed) {
      const script = [...files.keys()].find(path => path.endsWith(".sh"));
      if (script) lines.push(terminalLaunchMarker(script));
      lines.push(...afterLaunch);
    }
    return Promise.resolve("");
  };
  const fileOps: TmuxFileOps = {
    writeFile: (path, content) => { files.set(path, content); return Promise.resolve(); },
    unlink: (path) => { files.delete(path); return Promise.resolve(); },
    tmpName: () => `/tmp/openrig-send-4242-${String(++names).padStart(4, "0")}.sh`,
    exists: () => Promise.resolve(false),
    bufferName: () => `openrig-send-${String(++names)}`,
  };
  return { tmux: new TmuxAdapter(exec, fileOps), lines };
}

const options = { pollMs: 1, maxWaitMs: 20, sleep: () => Promise.resolve(), settleMs: 0 };

describe("workspaces-siv6.4: a stale Codex refusal in the reused pane", () => {
  it("RED: an old refusal line above the live composer of THIS launch is not an auth refusal (the seat resumed)", async () => {
    const { tmux, lines } = fakePane(LIVE_COMPOSER);
    const result = await new CodexResumeAdapter(tmux, options).resume(SESSION, "codex_id", "019d-token", "/work");
    expect(lines.join("\n")).toContain("access token could not be refreshed"); // the stale line is in the pane the probe reads
    expect(result, JSON.stringify(result)).toMatchObject({ ok: true });
  });

  it("control: a refusal printed by THIS launch is still attention_required", async () => {
    const { tmux } = fakePane([
      "Error: Your access token could not be refreshed because your refresh token was revoked.",
      "Please log out and sign in again.",
      "% ",
    ], { before: ["% echo earlier work", "earlier work", "% "] });
    const result = await new CodexResumeAdapter(tmux, options).resume(SESSION, "codex_id", "019d-token", "/work");
    expect(result).toMatchObject({ ok: false, code: "attention_required" });
  });
});
