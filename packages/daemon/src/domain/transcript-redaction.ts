// transcript-redaction.ts — daemon-side twin of the transcript redaction policy.
//
// Twin of packages/cli/src/restore-packet/redaction.ts SECRET_PATTERNS
// (M1 contract § 4). Patterns duplicated rather than imported because
// @openrig/cli is not a daemon dependency (and adding it would invert the
// package graph). The two arrays must stay identical, pattern for pattern:
// test/transcript-redaction.test.ts imports both and fails on any drift.
//
// One list of credential SHAPES, whatever text carries them (workspaces-o9o.28).
// It deliberately leaves out shapes that eat ordinary text: a generic 32-hex run
// (md5 sums, ids) and `sk-` keys under 16 characters. Every pattern carries the
// `g` flag and nothing else, so a caller may rebuild it from `source` alone.

/** Secret names in UPPER_SNAKE: an env-var assignment (DB_PASSWORD=, MY_API_KEY=, SESSION_TOKEN=, OPENRIG_SEAT_CREDENTIAL=). */
const UPPER_SECRET_NAME = String.raw`(?:(?:[A-Z0-9]+_)*(?:PASSWORD|PASSWD|SECRET|TOKEN|API_?KEY|ACCESS_KEY|PRIVATE_KEY|SECRET_KEY)|OPENRIG_SEAT_CREDENTIAL)`;
/** The other secret names: a lower snake/kebab compound (client_secret, db-password), camelCase (accessToken), or bare password. */
const OTHER_SECRET_NAME = String.raw`(?:[a-z0-9]+(?:[_-][a-z0-9]+)*[_-](?:password|passwd|secret|token|api_?key|access_?key|private_?key)|[a-z][a-z0-9]*(?:[A-Z][a-z0-9]*)*(?:Password|Passwd|Secret|Token|ApiKey|AccessKey|PrivateKey)|password|passwd)`;

/** The value of a `name` assignment, `minLength` characters or more and not a reference ($VAR, ${VAR}, <placeholder>,
 *  %VAR%, or an already-redacted marker), as three rules in order: a "double-quoted" and a 'single-quoted' value whole,
 *  up to the closing quote, spaces and all; then an unquoted value up to whitespace or punctuation. The name and the quotes are kept. */
function assignmentRules(name: string, minLength: number): RegExp[] {
  const at = String.raw`(?<=(?<![A-Za-z0-9_])${name}["']?\s*[=:]\s*`;
  const notRef = String.raw`(?![$<{%]|\[(?:REDACTED|redacted-secret)\])`;
  return [
    new RegExp(String.raw`${at}")${notRef}[^"\n]{${minLength},}(?=")`, "g"),
    new RegExp(String.raw`${at}')${notRef}[^'\n]{${minLength},}(?=')`, "g"),
    new RegExp(String.raw`${at}["']?)${notRef}[^\s"',;}]{${minLength},}`, "g"),
  ];
}

const SEAT_CREDENTIAL_TOKEN_PATTERN = /orseat1_[A-Za-z0-9_-]{43}/g;

/** Seat-credential-specific patterns (intact orseat1_<43> token + OPENRIG_SEAT_CREDENTIAL= assignments, including truncated values). */
export const SEAT_CREDENTIAL_PATTERNS: readonly RegExp[] = [
  SEAT_CREDENTIAL_TOKEN_PATTERN,
  ...assignmentRules("OPENRIG_SEAT_CREDENTIAL", 1),
];

/** Structured secret shapes and secret-named assignments from the shared transcript policy (without the generic 40+ base64 catch-all). */
export const TRANSCRIPT_STRUCTURED_SECRET_PATTERNS: readonly RegExp[] = [
  SEAT_CREDENTIAL_TOKEN_PATTERN,
  // v0 (Velocity prior art).
  /\bsk-[A-Za-z0-9_-]{16,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  // The auth scheme name is case-insensitive (RFC 9110 11.1): bearer, BEARER and bEaReR are the same credential
  // (workspaces-o9o.28 review). Spelled with letter classes, since every pattern carries the g flag and nothing else.
  /\b[Bb][Ee][Aa][Rr][Ee][Rr]\s+[A-Za-z0-9._~+/=-]{20,}\b/g,
  // Vendor token shapes.
  /\bxox[abeposr]-[A-Za-z0-9-]{10,}/g, // Slack bot/user/app/refresh/config tokens
  /\bxapp-[A-Za-z0-9-]{10,}/g, // Slack app-level token
  /\bglpat-[A-Za-z0-9_-]{20,}/g, // GitLab personal access token
  /\bnpm_[A-Za-z0-9]{36}\b/g, // npm access token
  /\beyJ[A-Za-z0-9_-]{5,}\.eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}/g, // JWT (header.payload.signature)
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, // AWS access key id
  /\bAIza[0-9A-Za-z_-]{35}/g, // Google API key
  // The password in scheme://user:password@host; the user and host are kept.
  /(?<=\b[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s:@/]+:)[^\s@/]+(?=@)/g,
  // The value of a secret-named assignment (NAME=value, name: value, "name": "value"); the name is kept.
  // Names: an UPPER_SNAKE name ending in a secret word (plus OPENRIG_SEAT_CREDENTIAL); a lower snake/kebab compound ending in one
  // (client_secret, db-password); a camelCase one (accessToken, apiKey); or bare password/passwd.
  // Bare "key", "token" or "secret" in lower case is prose or code ("the key: ...", "{ key: value }"),
  // and SORT_KEY / primary_key are not secret names, so none of those match. The value must not be a reference
  // ($VAR, ${VAR}, <placeholder>, %VAR%); its length floor depends on the name's casing (below).
  // A quoted value is redacted whole, up to its closing quote, spaces and all (workspaces-o9o.28 review): a phrase
  // password otherwise leaked whole when its first word was under the floor, or kept every word after the first.
  // These two run before the unquoted rule below.
  // An UPPER_SNAKE name redacts any value, however short: that is where real secrets sit (workspaces-o9o.48, CoS
  // decision A, 2026-11-17). The other names keep an 8-character floor, so prose and code ("password: none") stay.
  ...assignmentRules(UPPER_SECRET_NAME, 1),
  ...assignmentRules(OTHER_SECRET_NAME, 8),
];

/** The transcript secret-pattern list. Identical to packages/cli/src/restore-packet/redaction.ts SECRET_PATTERNS. */
export const TRANSCRIPT_SECRET_PATTERNS: readonly RegExp[] = [
  ...TRANSCRIPT_STRUCTURED_SECRET_PATTERNS,
  // v0: any unbroken base64-shaped run of 40+ (last: the generic catch-all), EXCEPT a pure-hex run of
  // exactly 40 or 64 characters (a git sha, a sha256), which stays visible. Jim, 2026-11-16 (o9o.49):
  // "Keep shas, exempt hex 40/64". A 41-hex run, or any 40+ run with a non-hex character, is still redacted.
  // Only a STANDALONE hash is exempt (workspaces-o9o.28 review): a hex run joined to a prefix or a suffix by - or _
  // (token-<40hex>, key_<64hex>, <40hex>-prod) is a token's tail, and a run may start right after an _.
  /(?:\b|(?<=_))(?!(?<![-_])(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})(?![A-Za-z0-9+/=_-]))[A-Za-z0-9+/]{40,}={0,2}\b/g,
];

/**
 * Mask seat credentials in capture and runner pane output (workspaces-7eyg): replaces any exact
 * supplied credential value, any intact `orseat1_<43>` token, and any `OPENRIG_SEAT_CREDENTIAL=`
 * assignment (including truncated values) with `[REDACTED]`, leaving ordinary paths, hashes, and
 * non-credential text untouched. Pure function; no side effects.
 */
export function redactSeatCredential(text: string, exactCredential?: string): string {
  let out = exactCredential ? text.split(exactCredential).join("[REDACTED]") : text;
  for (const pattern of SEAT_CREDENTIAL_PATTERNS) {
    out = out.replace(pattern, "[REDACTED]");
  }
  return out;
}

/**
 * Apply the transcript redaction policy to transcript content. Returns
 * the input with each match of the secret patterns replaced by the
 * literal string `[REDACTED]`. Pure function; no side effects.
 *
 * Used by GET /api/transcripts/:session/full and transcript-rotation.ts to
 * redact content BEFORE storage or wire serialization.
 */
export function redactTranscriptContent(text: string): string {
  let out = text;
  for (const pattern of TRANSCRIPT_SECRET_PATTERNS) {
    out = out.replace(pattern, "[REDACTED]");
  }
  return out;
}
