import { hcTitleRecord } from "./runner-hc-title.js";
import { shellQuote } from "./shell-quote.js";

/** Launch-local override: leave the title set immediately before Codex starts. */
export const CODEX_HC_TITLE_ARG = ` -c ${shellQuote("tui.terminal_title=[]")}`;

/** A shell wrapper preserves the terminal while replacing itself with the launch command. */
export function codexHcTitleCommand(sessionName: string, command: string): string {
  const script = `printf '%s' ${shellQuote(hcTitleRecord(sessionName))}; exec "$@"`;
  return `/bin/sh -c ${shellQuote(script)} openrig-title ${command}`;
}
