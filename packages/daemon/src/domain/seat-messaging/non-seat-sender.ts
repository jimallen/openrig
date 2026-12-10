/**
 * workspaces-utzs: non-seat sender display attribution.
 *
 * When a message has no authenticated seat identity (`X-OpenRig-Session` absent, or cross-host
 * `origin.sender === "unknown"`), every recipient surface (Claude native `from-name`, `outbox_entries` /
 * `seat_messages` attribution, cross-host origin) names the sender from its non-seat label and host,
 * visibly marked as NOT a seat (`shell:<who>:on:<host>` or `shell:on:<host>`), never bare `"unknown"`.
 *
 * Security invariants (threat line):
 *  - A non-seat label is a display name only: never a seat credential, never a routable reply address,
 *    never a queue owner (`hasReturnQueue` is always false; zero `@` characters by construction).
 *  - A label equal to a real seat name (any `@`-qualified address, legacy `rNN-...` seat name, or
 *    registered seat in the local directory) is rejected and never shown or routed as that seat.
 *  - Header-injection payloads (quotes, angle brackets, newlines, control/format characters, non-ASCII
 *    confusables, overlong strings) are rejected or strictly bounded within Claude's 64-char plain name limit.
 */

import { validateSessionName } from "../session-name.js";

/** Visible non-seat marker prefix. Contains no `@`, so it never parses as a seat or queue address. */
export const NON_SEAT_SENDER_PREFIX = "shell:";
/** Matches Claude Code's `cross-session-message from-name` plain-name budget (`native-name-envelope.ts`). */
export const MAX_NON_SEAT_SENDER_LEN = 64;
const MAX_HOST_LEN = 24;
const MAX_USER_LEN = 24;

/** Allowed characters for a raw non-seat display label before space normalization.
 *  Excludes `"`, `'`, `<`, `>`, `\n`, `\r`, control/format chars, `@`, `:`, and shell metacharacters. */
const RAW_LABEL_ALLOWED_RE = /^[A-Za-z0-9._ -]+$/;
/** Allowed characters for a single token inside `shell:<who>:on:<host>`. */
const SAFE_TOKEN_RE = /^[A-Za-z0-9._-]+$/;
/** True when `text` contains any ASCII control char or Unicode format/line-separator control char. */
function hasUnsafeControlChar(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (
      code <= 0x1f
      || (code >= 0x7f && code <= 0x9f)
      || (code >= 0x200b && code <= 0x200f)
      || (code >= 0x2028 && code <= 0x202f)
      || (code >= 0x2060 && code <= 0x206f)
      || code === 0xfeff
    ) return true;
  }
  return false;
}

/** True when `sender` is a formatted non-seat display identity (`shell:...`). */
export function isNonSeatSender(sender: string | null | undefined): boolean {
  return typeof sender === "string" && sender.startsWith(NON_SEAT_SENDER_PREFIX);
}

/** True when a stored or incoming sender represents an unattributed/non-seat sender
 *  (legacy `"unknown"`, blank, or a `shell:...` display attribution). */
export function isUnattributedSender(sender: string | null | undefined): boolean {
  if (typeof sender !== "string") return true;
  const trimmed = sender.trim();
  return trimmed === "" || trimmed.toLowerCase() === "unknown" || isNonSeatSender(trimmed);
}

/** True when `incomingSender` matches `priorSender` on an idempotent retry under the same deliveryId.
 *  Authenticated seat senders must match strictly; unattributed/non-seat senders match any prior
 *  unattributed/non-seat sender (legacy `"unknown"` rows, pre-host-id rows, or different OS user),
 *  never an authenticated seat sender (and vice versa). */
export function senderMatchesPrior(priorSender: string, incomingSender: string): boolean {
  if (priorSender === incomingSender) return true;
  return isUnattributedSender(priorSender) && isUnattributedSender(incomingSender);
}

/** True when `candidate` is shaped like a seat/system address or matches a registered seat name. */
export function isSeatLikeLabel(candidate: string, isKnownSeat?: (name: string) => boolean): boolean {
  const trimmed = candidate.trim();
  if (!trimmed) return false;
  if (trimmed.includes("@")) return true;
  if (validateSessionName(trimmed)) return true;
  return isKnownSeat?.(trimmed) === true;
}

/** Sanitize a non-seat display label. Returns null when blank, `"unknown"`, seat-like, or containing
 *  any header-injection / disallowed character (never partially strips an attack payload). */
export function sanitizeNonSeatLabel(raw: string | null | undefined, isKnownSeat?: (name: string) => boolean): string | null {
  if (typeof raw !== "string") return null;
  if (hasUnsafeControlChar(raw)) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.toLowerCase() === "unknown") return null;
  if (isSeatLikeLabel(trimmed, isKnownSeat)) return null;
  if (!RAW_LABEL_ALLOWED_RE.test(trimmed)) return null;
  const normalized = trimmed.replace(/\s+/g, "-");
  if (!SAFE_TOKEN_RE.test(normalized)) return null;
  if (normalized.toLowerCase() === "unknown") return null;
  if (isSeatLikeLabel(normalized, isKnownSeat)) return null;
  return normalized;
}

/** Sanitize a host identifier into a safe token (max 24 chars, falls back to `"local"`). */
export function sanitizeHostToken(raw: string | null | undefined): string {
  if (typeof raw !== "string") return "local";
  const trimmed = raw.trim();
  if (!trimmed) return "local";
  const cleaned = SAFE_TOKEN_RE.test(trimmed) ? trimmed : trimmed.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  if (!cleaned || cleaned.toLowerCase() === "unknown") return "local";
  return cleaned.slice(0, MAX_HOST_LEN);
}

/** Sanitize a standalone OS username for fallback when no non-seat label is set. */
export function sanitizeUserToken(raw: string | null | undefined, isKnownSeat?: (name: string) => boolean): string | null {
  if (typeof raw !== "string") return null;
  if (hasUnsafeControlChar(raw)) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === "unknown") return null;
  if (!SAFE_TOKEN_RE.test(trimmed)) return null;
  if (isSeatLikeLabel(trimmed, isKnownSeat)) return null;
  return trimmed.slice(0, MAX_USER_LEN);
}

export interface NonSeatSenderInput {
  label?: string | null | undefined;
  host?: string | null | undefined;
  osUser?: string | null | undefined;
  isKnownSeat?: ((name: string) => boolean) | undefined;
}

/** Format a non-seat sender's display attribution (`shell:<who>:on:<host>` or `shell:on:<host>`).
 *  Always <= 64 ASCII chars matching Claude's plain-name envelope grammar, zero `@`, never `"unknown"`. */
export function formatNonSeatSender(input: NonSeatSenderInput): string {
  const host = sanitizeHostToken(input.host);
  const label = sanitizeNonSeatLabel(input.label, input.isKnownSeat);
  const who = label ?? sanitizeUserToken(input.osUser, input.isKnownSeat);
  const suffix = `:on:${host}`;
  if (!who) return `${NON_SEAT_SENDER_PREFIX}on:${host}`;
  const maxWho = Math.max(1, MAX_NON_SEAT_SENDER_LEN - NON_SEAT_SENDER_PREFIX.length - suffix.length);
  return `${NON_SEAT_SENDER_PREFIX}${who.slice(0, maxWho)}${suffix}`;
}

/** Extract the `<who>` label token from a formatted `shell:<who>:on:<host>` string, or null for `shell:on:<host>`. */
export function extractNonSeatLabel(sender: string | null | undefined): string | null {
  if (!isNonSeatSender(sender) || typeof sender !== "string") return null;
  const match = /^shell:([A-Za-z0-9._-]+):on:[A-Za-z0-9._-]+$/.exec(sender);
  return match?.[1] ?? null;
}

/** Human-readable envelope `From:` and closing `↩ No reply path:` lines for a non-seat sender. */
export function nonSeatEnvelopeLines(input: NonSeatSenderInput): { fromLine: string; replyLine: string } {
  const host = sanitizeHostToken(input.host);
  const who = sanitizeNonSeatLabel(input.label, input.isKnownSeat) ?? sanitizeUserToken(input.osUser, input.isKnownSeat);
  const shell = `a shell on ${host}`;
  return {
    fromLine: who ? `${who} (${shell})` : shell,
    replyLine: who
      ? `↩ No reply path: ${who} is ${shell}, not a seat; no rig address answers it`
      : `↩ No reply path: ${shell} is not a seat; no rig address answers it`,
  };
}
