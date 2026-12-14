/**
 * workspaces-eb1z.1: a replace key names a message its sender may later replace. A newer message from the same sender to the same seat with the
 * same key supersedes the earlier one while the earlier one has not departed (Supersession). The key is minted here, at the edge of seat
 * messaging, and nothing past that point holds it as a bare string.
 *
 * Bounds: 1 to 128 characters of letters, digits and `. _ : @ / -`. A key is an identifier a sender chooses ("status", "build/42"), never prose,
 * so the charset leaves out spaces, quotes and control characters, which keeps it safe to print in a closed reason and in a listing.
 */
export type ReplaceKey = string & { readonly __replaceKey: unique symbol };

export const REPLACE_KEY_MAX_LENGTH = 128;
const REPLACE_KEY_CHARS = /^[A-Za-z0-9._:@/-]+$/;

export type ReplaceKeyRefusal = "replace_key_empty" | "replace_key_too_long" | "replace_key_charset";

export class ReplaceKeyError extends Error {
  readonly code: ReplaceKeyRefusal;
  constructor(code: ReplaceKeyRefusal, message: string) {
    super(message);
    this.code = code;
    this.name = "ReplaceKeyError";
  }
}

/** The one way to make a ReplaceKey. Refuses, never trims or repairs: a key that is not exactly what the sender wrote would replace the wrong message. */
export function replaceKeyOf(text: string): ReplaceKey {
  if (text.length === 0) throw new ReplaceKeyError("replace_key_empty", "A replace key cannot be empty.");
  if (text.length > REPLACE_KEY_MAX_LENGTH) {
    throw new ReplaceKeyError("replace_key_too_long", `A replace key is at most ${String(REPLACE_KEY_MAX_LENGTH)} characters; this one has ${String(text.length)}.`);
  }
  if (!REPLACE_KEY_CHARS.test(text)) {
    throw new ReplaceKeyError("replace_key_charset", "A replace key may hold only letters, digits and . _ : @ / - (no spaces, quotes or control characters).");
  }
  return text as ReplaceKey;
}
