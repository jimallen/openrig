import { hcTitleRecord } from "./runner-hc-title.js";
import { shellQuote } from "./shell-quote.js";

/** The Codex config key the hc title override sets. It changes only what the terminal title shows. */
export const CODEX_HC_TITLE_KEY = "tui.terminal_title";

/** Launch-local override: leave the title set immediately before Codex starts. */
export const CODEX_HC_TITLE_ARG: string = ` -c ${shellQuote(`${CODEX_HC_TITLE_KEY}=[]`)}`;

/** A shell wrapper preserves the terminal while replacing itself with the launch command. */
export function codexHcTitleCommand(sessionName: string, command: string): string {
  let title: string;
  try {
    title = hcTitleRecord(sessionName);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.warn(`[openrig] Codex HC title for ${JSON.stringify(sessionName)} was refused: ${reason}; launching without setting the title.`);
    return command;
  }
  const script = `printf '%s' ${shellQuote(title)}; exec "$@"`;
  return `/bin/sh -c ${shellQuote(script)} openrig-title ${command}`;
}
