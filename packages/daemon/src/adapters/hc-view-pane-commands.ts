// workspaces-19wdz (43k2 G20, F521): the terminal context's ViewPaneCommands port (domain/terminal/view-pane-commands.ts),
// written in hc's and the Herdr app's own grammar. Moved byte for byte from the composer (domain/terminal/view-composer.ts) and
// the page grid (domain/terminal/terminal-grid.ts); the composition root hands it to the terminal service and the app provider.
//
// Size (measured on a private hc 0.1.15 core, 2026-10-31): a plain `hc attach` resizes the program to the attaching terminal at
// once, with no key typed, and the program goes back to its creation size (200x120) when the last viewer leaves. `--observe`
// never resizes and never types. So a read-only pane is an observer, and a writable pane is the person's seat.

import { hcTerminalName } from "../domain/terminal/hc-terminal-name.js";
import { isNativeRuntime, vendorOf } from "../domain/runtime.js";
import type { ViewPaneCommands } from "../domain/terminal/view-pane-commands.js";

/** POSIX single-quote a string so session names / targets are shell-inert in the composed command. */
function shellQuote(s: string): string {
  return "'" + s.replace(/'/g, "'\"'\"'") + "'";
}

export const hcViewPaneCommands: ViewPaneCommands = {
  /** `hc attach [--observe] -- <terminal>`, or `<machine>/<terminal>` for a remote seat: the host id names the hc machine
   *  (`hc machine add --name <id>`), and a remote member attaches through the local hc, which forwards over its machine link.
   *  `--` ends options, so a terminal or machine name that starts with `-` stays a name (measured: `hc attach -- -x` looks the
   *  terminal up as "-x"). hc refuses a canonical seat name as a terminal name, so the terminal is hcTerminalName(session). */
  attach(target, program) {
    const hc = program ? shellQuote(program) : "hc";
    const terminal = hcTerminalName(target.session);
    return `${hc} attach ${target.readOnly ? "--observe " : ""}-- ${shellQuote(target.machine !== null ? `${target.machine}/${terminal}` : terminal)}`;
  },
  /** `sh -c <line>`, so the composed quoting is kept; with the hint, a known Claude/Codex runtime adds Herdr's detection variable. */
  run(pane, opts) {
    const agent = opts?.agentHint === true && isNativeRuntime(pane.runtime) ? vendorOf(pane.runtime) : null;
    return ["sh", "-c", agent ? `env HERDR_AGENT=${agent} ${pane.paneCommand}` : pane.paneCommand];
  },
  blank: () => ["sh"],
};
