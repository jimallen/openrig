// workspaces-9cx: daemon prose an operator reads gives a reason in words, not as its token. The rule is the TUI's (workspaces-m4z
// ruling (c), packages/tui/src/words.ts plainWords): underscores become spaces, with no phrase table, so a token added later reads
// the same way. Only the prose changes; the structured field beside it (a reason, a raw subtype) keeps the token.

/** A token in plain words: permission_prompt → permission prompt. */
export function plainWords(token: string): string {
  return token.replaceAll("_", " ");
}
