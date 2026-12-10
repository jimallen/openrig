import { shellQuote } from "../../shell-quote.js";

/** The visible first-run informational panel, excluding a panel superseded by a later composer. */
export function isClaudeChromeIntroduction(paneContent: string): boolean {
  const end = paneContent.lastIndexOf("enter to continue · esc to close");
  if (end < 0 || !paneContent.includes("Claude in Chrome") || !paneContent.includes("Claude can use Chrome through its extension")) return false;
  return !/(^|\n)\s*❯/.test(paneContent.slice(end));
}
/** Operator remedy for the informational panel; this does not authorize browser actions. */
export function claudeChromeIntroductionRemedy(session: string): string {
  return `Run rig send ${shellQuote(session)} $'\\r' --dangerously-interact --reason 'acknowledge Claude in Chrome introduction'.`;
}
