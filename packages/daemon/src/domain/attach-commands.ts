// workspaces-pocg.3: the commands a person types to attach to a seat, and the tmux server flags they carry. They are the domain's words (node inventory and
// switch-client print them); they were in src/adapters/tmux-server.ts, so two domain files imported an adapter for string building. The one thing
// the daemon must tell this module is which tmux server it runs on: the composition root records it once at startup (setDaemonTmuxServer, from
// the adapter's tmuxServerArgs, which is the part that reads the file system). That recorded value is process state the domain holds, as it was.
import { hcTerminalName } from "./terminal/hc-terminal-name.js";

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
