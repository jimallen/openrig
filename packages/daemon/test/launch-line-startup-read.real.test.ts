// @gate-subprocess-targets: none
// workspaces-sgoa: a fresh seat launch typed its line into a zsh whose startup was still reading the terminal (oh-my-zsh's
// "update? [Y/n]" reads one key). The key read ate the `.` of `. <script>`, zsh ran the bare 0600 path ("permission denied:
// /tmp/openrig-tmux-send-….txt"), nothing launched, and readiness timed out after 30 s. These rows drive the REAL TmuxAdapter
// against a REAL zsh on a PRIVATE tmux server (its own TMUX_TMPDIR and HOME, `tmux -f /dev/null`, exact `=name` targets, the
// pane's start command checked); the variants are the private ~/.zshrc. Without zsh or tmux on this host they are NOT RUN.
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { access, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import { privateTmuxEnv } from "./helpers/private-tmux-env.js";
import { MAX_LOAD_SCALE } from "./helpers/wait-timeout.js";

const onPath = (name: string): string | null => {
  for (const dir of ["/usr/bin", "/bin", "/usr/local/bin", "/opt/homebrew/bin"]) if (existsSync(join(dir, name))) return join(dir, name);
  return null;
};
const ZSH = onPath("zsh");
const TMUX = onPath("tmux");
/** Up to 60 samples 100 ms apart for the launch's marker: a fixed count, since one row expects no launch at all. */
const SAMPLES = 60;
const ROW_MS = (SAMPLES * 100 + 8_000) * MAX_LOAD_SCALE;

const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

/** One private tmux server with a fresh zsh pane whose ~/.zshrc is `zshrc`; the adapter types `echo LAUNCHED > <marker>`. */
async function launchInto(zshrc: string): Promise<{ launched: boolean; unrun: () => Promise<boolean>; screen: string }> {
  if (ZSH === null || TMUX === null) throw new Error("zsh and tmux are required for this fixture");
  const zshPath = ZSH, tmuxPath = TMUX;
  const root = mkdtempSync(join(tmpdir(), "sgoa-"));
  roots.push(root);
  // The shared private env (workspaces-4bq): HOME, XDG_CONFIG_HOME and TMUX_TMPDIR inside this root, checked before any tmux.
  const env = { ...privateTmuxEnv(root, { shell: zshPath }), LANG: "C.UTF-8" };
  const tmp = join(root, "tmp");
  mkdirSync(tmp, { mode: 0o700 });
  writeFileSync(join(root, ".zshrc"), zshrc);
  const sh = (cmd: string) => new Promise<string>((resolve, reject) =>
    execFile("/bin/sh", ["-c", cmd], { env }, (err, out, errOut) => {
      if (err) reject(new Error(`${cmd}: ${errOut || err.message}`));
      else resolve(out);
    }));
  const session = "sgoa-seat";
  try {
    await sh(`${tmuxPath} -f /dev/null new-session -d -s ${session} -x 200 -y 50 ${zshPath}`);
    expect((await sh(`${tmuxPath} display-message -p -t '=${session}:' '#{pane_start_command}'`)).trim(), "the private pane runs zsh").toBe(zshPath);
    let n = 0;
    const adapter = new TmuxAdapter((cmd) => sh(cmd.replace(/^tmux /, `${tmuxPath} `)), {
      writeFile: (p, content, options) => writeFile(p, content, { encoding: "utf8", ...options }),
      unlink: (p) => unlink(p),
      exists: (p) => access(p).then(() => true, () => false),
      tmpName: () => join(tmp, `openrig-tmux-send-${String(process.pid)}-${String(n++)}.txt`),
      bufferName: () => `openrig_sgoa_${String(n++)}`,
    });
    const marker = join(root, "launched");
    await new Promise((r) => setTimeout(r, 300)); // the shell is running its startup file, as when a launch types into a new pane
    expect(await adapter.sendShellCommand(`=${session}:`, `echo LAUNCHED > ${marker}`, undefined, { sourceInPane: true })).toEqual({ ok: true });
    for (let sample = 0; sample < SAMPLES && !existsSync(marker); sample++) await new Promise((r) => setTimeout(r, 100));
    const screen = (await sh(`${tmuxPath} capture-pane -p -t '=${session}:'`)).split("\n").filter((l) => l.trim()).join(" | ");
    // `unrun` reads only whether the staged script is still there, so it answers after the server is gone.
    return { launched: existsSync(marker), unrun: () => adapter.launchLinePending(`=${session}:`), screen };
  } finally {
    await sh(`${tmuxPath} kill-server`).catch(() => { return; });
  }
}

describe.skipIf(ZSH === null || TMUX === null)("a launch typed into a fresh zsh whose startup reads the terminal (workspaces-sgoa; NOT RUN without zsh and tmux)", () => {
  it("a startup that reads ONE key (oh-my-zsh's update prompt) eats the line's leading space, and the launch still runs", async () => {
    const r = await launchInto(`read -k 1 "REPLY?[oh-my-zsh] Would you like to update? [Y/n] "\necho\nPS1='$ '\n`);
    expect(r.screen).not.toContain("permission denied");
    expect(r.launched, r.screen).toBe(true);
    expect(await r.unrun()).toBe(false);
  }, ROW_MS);

  it("a startup that reads a whole line swallows the launch line: nothing runs, and the adapter can tell (its script is still there)", async () => {
    const r = await launchInto(`read -r "REPLY?Press enter to continue: "\nPS1='$ '\n`);
    expect(r.launched, r.screen).toBe(false);
    expect(await r.unrun()).toBe(true);
  }, ROW_MS);

  it("control: a startup that reads nothing runs the launch", async () => {
    const r = await launchInto(`PS1='$ '\n`);
    expect(r.launched, r.screen).toBe(true);
  }, ROW_MS);
});
