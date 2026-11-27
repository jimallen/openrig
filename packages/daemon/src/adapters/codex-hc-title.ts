import { hcTitleRecord } from "./runner-hc-title.js";
import { shellQuote } from "./shell-quote.js";

/** Launch-local override: leave the title set immediately before Codex starts. */
export const CODEX_HC_TITLE_ARG = ` -c ${shellQuote("tui.terminal_title=[]")}`;

/** A shell wrapper preserves the terminal while replacing itself with the launch command. */
export function codexHcTitleCommand(sessionName: string, command: string): string {
  let title: string;
  try {
    title = hcTitleRecord(sessionName);
  } catch {
    console.warn("[openrig] Codex HC title was refused; launching without setting the title.");
    return command;
  }
  const script = `printf '%s' ${shellQuote(title)}; exec "$@"`;
  return `/bin/sh -c ${shellQuote(script)} openrig-title ${command}`;
}
