// Which tmux server the daemon's sessions live on, as the flags a person's attach command needs.
//
// The daemon runs every tmux command without -L or -S, so tmux uses the server named by the
// daemon's inherited $TMUX when it was started from inside tmux, and otherwise the default
// server. A person attaching from a new terminal reaches the default server, so an attach
// command printed for a daemon on another server must name that server.

import fs from "node:fs";
import path from "node:path";
import type { SeatAttachCommand } from "../domain/seat-attach-command.js";
import { hcTerminalName } from "../domain/terminal/ports.js";

function realpath(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}

/** workspaces-43k2.69: the variables tmux sets in a client's environment, which tie a process to that client's server and pane. */
export const TMUX_CLIENT_ENV_KEYS: readonly string[] = ["TMUX", "TMUX_PANE"];

/**
 * The tmux server flags for an environment. `-L <name>` and the bare form resolve under the attaching
 * terminal's own TMUX_TMPDIR, so they're used only for tmux's standard directory (`/tmp/tmux-<uid>`)
 * with no custom TMUX_TMPDIR in play: nothing for its `default` socket, `-L <name>` for another.
 * Every other socket is named by its path, `-S <path>`. Outside tmux (no $TMUX), nothing: the daemon
 * shares the TMUX_TMPDIR of the shell that started it, so the default form stays as it was.
 */
export function tmuxServerArgs(env: NodeJS.ProcessEnv, uid: number | undefined = process.getuid?.()): string[] {
  // tmux puts the socket path first, as is: keep any whitespace in it.
  const socket = env["TMUX"]?.split(",")[0];
  if (!socket?.trim()) return [];
  const tmpdir = env["TMUX_TMPDIR"]?.trim() ?? "";
  const customTmpdir = tmpdir !== "" && realpath(tmpdir) !== realpath("/tmp");
  if (!customTmpdir && uid !== undefined) {
    const standardDirs = [path.join("/tmp", `tmux-${String(uid)}`), path.join(realpath("/tmp"), `tmux-${String(uid)}`)];
    const socketDirs = [path.dirname(socket), realpath(path.dirname(socket))];
    if (socketDirs.some((dir) => standardDirs.includes(dir))) {
      const name = path.basename(socket);
      return name === "default" ? [] : ["-L", name];
    }
  }
  return ["-S", socket];
}

// workspaces-43k2.69: the attach command lines and the server flags they carry are this adapter's grammar. They were in
// src/domain/attach-commands.ts (moved there from here by workspaces-pocg.3 so the domain could print them); the domain now asks for an attach
// command through its SeatAttachCommand port, which seatAttachCommand below implements, and the composition root wires it in. The recorded
// server flags stay process state, set once at startup (setDaemonTmuxServer, from tmuxServerArgs above).
let daemonServerArgs: string[] = [];

/** Recorded once at daemon startup, from the daemon's own environment. */
export function setDaemonTmuxServer(args: readonly string[]): void {
  daemonServerArgs = [...args];
}

/** The daemon's tmux server flags; empty for the default server. */
export function daemonTmuxServerArgs(): readonly string[] {
  return daemonServerArgs;
}

/**
 * A shell word for a typed or scripted line: the value as it stands when it is plain, otherwise single-quoted.
 * A value that starts with `=` is always quoted: zsh rewrites an unquoted `=name` to the path of `name` (EQUALS
 * expansion), so the word that reaches the command would not be the value. A value that starts with `-` is left
 * as it is, because quoting does not change how a command parses it: where a name follows a command that reads
 * options, the caller puts `--` before it.
 */
export function shellWord(value: string): string {
  return /^[A-Za-z0-9_@%+:,./-][A-Za-z0-9_@%+=:,./-]*$/.test(value) ? value : "'" + value.replace(/'/g, "'\"'\"'") + "'";
}

/** `tmux attach -t <session>`, with the daemon's server flags when it isn't on the default server. */
export function tmuxAttachCommand(session: string): string {
  const server = daemonServerArgs.map((arg, i) => (i % 2 === 0 ? arg : shellWord(arg))).join(" ");
  // Escaping the leading equals prevents zsh expansion without introducing quote widgets for ordinary seat names.
  const target = shellWord(session) === session ? `\\=${session}` : shellWord(`=${session}`);
  return `tmux${server ? ` ${server}` : ""} attach -t ${target}`;
}

/**
 * `hc attach -- <terminal>` for a seat bound to an hc terminal. `seat` is the canonical seat name; hc refuses names like
 * `verify-qa@eztrack`, so the terminal is addressed by `hcTerminalName(seat)` (hc accepts a name in the TERMINAL argument:
 * `hc attach --help`, hc 0.1.15). `--` ends options, as in the composer's pane commands. No server flags: the core is
 * the default one (design-hc-cutover section 12), so there is nothing to name.
 */
export function hcAttachCommand(seat: string): string {
  return `hc attach -- ${shellWord(hcTerminalName(seat))}`;
}

/** The domain's SeatAttachCommand port (domain/seat-attach-command.ts): the hc line for a seat bound to an hc terminal, the tmux line otherwise. */
export const seatAttachCommand: SeatAttachCommand = (attachment, session) => attachment === "hc" ? hcAttachCommand(session) : tmuxAttachCommand(session);
