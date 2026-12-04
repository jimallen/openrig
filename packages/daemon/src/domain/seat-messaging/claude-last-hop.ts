// Seat Messaging, stage S2: how an attempt reaches a Claude seat, and what a retry may do. A decision over what the caller observed,
// with no I/O: the pump (S3) is its first caller. Measured in S0, on Claude 2.1.316:
//   - M1: Claude drops a socket line identical to the one before it, inside a window of 25 to 40 s, before any hook, and a write returns
//     the same either way. So a completed write proves nothing, and only the gate confirms. A retry inside the window would be swallowed
//     with no trace, so it waits.
//   - M3: a multi-line paste shows as `[Pasted text #N +L lines]`, which carries no id, so a staged multi-line paste cannot be told from a
//     person's, and is treated as one. A paste is appended to a person's draft, and a blocked paste comes back to the
//     composer. Only `ctrl+c` clears it, only at rest, and only when the composer holds exactly that text. `esc esc` on an empty
//     composer opens the rewind picker, so it is never used.
//   - M10: a slash command on the socket is text, so a command goes by paste and carries no marker.

export const CLAUDE_SOCKET_REPEAT_WINDOW_MS = 40_000;

export type ClaudeRetryStep =
  | { readonly kind: "socket" }
  /** Not before `notBefore`, an instant in ms: an earlier identical write would vanish. */
  | { readonly kind: "wait"; readonly notBefore: number }
  | { readonly kind: "paste" }
  /** The message is staged and unsubmitted: Enter alone. */
  | { readonly kind: "enter_only" }
  /** A blocked copy sits in the composer. */
  | { readonly kind: "clear_composer"; readonly key: "ctrl+c" }
  /** The composer holds text that may be a person's. */
  | { readonly kind: "paused"; readonly reason: "screen_unreadable" | "busy" | "draft" };

export interface ClaudeRetryInput {
  /** The message's text as an attempt would carry it, marker included. */
  readonly text: string;
  readonly socketEligible: boolean;
  readonly nowMs: number;
  /** When the last socket attempt of this message was written; null when there was none. */
  readonly lastSocketAttemptMs: number | null;
  readonly gateSeen: boolean;
  readonly atRest: boolean;
  /** The composer's text, null when it could not be read. */
  readonly composer: string | null;
  /** True only when one styled read proved the composer holds nothing but Claude's own suggestion, all of it faint (workspaces-6lw1).
   *  Typed text is never faint, so this can never be true of a person's draft. Absent is false. */
  readonly composerIsSuggestion?: boolean;
}

/** Outbound port (workspaces-6lw1): the composer of a Claude seat, read with its styling from ONE snapshot of the screen, so the text and
 *  whether it is all faint come from the same instant. `suggestion` is true only when the composer is a single line, has text, and every
 *  character of it is faint, as Claude draws its suggestion. Anything that cannot be read that way is `unavailable`, which proves nothing. */
export type ClaudeStyledComposer = { readonly kind: "read"; readonly composer: string; readonly suggestion: boolean } | { readonly kind: "unavailable" };
export interface ClaudeComposerStyle {
  read(seat: string, terminalAddress?: string): Promise<ClaudeStyledComposer>;
}

/** Whether a styled read may stand in for the plain composer the hop decided on: only the same text counts, so a composer that changed
 *  between the two reads is decided on the plain read, where it stays a draft. */
export function styledReadIsSuggestionFor(composer: string, styled: ClaudeStyledComposer): boolean {
  return styled.kind === "read" && styled.suggestion && styled.composer.trim() !== "" && sameText(styled.composer, composer);
}

/** Whitespace goes: a narrow seat wraps the composer, and that is the only difference it makes. */
function sameText(a: string, b: string): boolean {
  return a.replace(/\s+/g, "") === b.replace(/\s+/g, "");
}

export function decideClaudeRetry(input: ClaudeRetryInput): ClaudeRetryStep {
  if (input.socketEligible) {
    const notBefore = (input.lastSocketAttemptMs ?? Number.NEGATIVE_INFINITY) + CLAUDE_SOCKET_REPEAT_WINDOW_MS;
    return input.nowMs < notBefore ? { kind: "wait", notBefore } : { kind: "socket" };
  }
  if (!input.atRest) return { kind: "paused", reason: "busy" };
  if (input.composer === null) return { kind: "paused", reason: "screen_unreadable" };
  const composer = input.composer.trim();
  // Claude's own suggestion, proven faint, is not text anybody typed: the composer is empty (workspaces-6lw1).
  if (composer === "" || input.composerIsSuggestion === true) return { kind: "paste" };
  // Only this exact text is ours. Anything else, a collapsed placeholder included, may be a person's draft (Jim's rule): it is never pressed,
  // pasted onto or cleared, and the message goes the moment it clears.
  if (!sameText(composer, input.text.trim())) return { kind: "paused", reason: "draft" };
  return input.gateSeen ? { kind: "clear_composer", key: "ctrl+c" } : { kind: "enter_only" };
}
