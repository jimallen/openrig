/** A connected client socket and the corresponding server-side tuple. */
export interface SocketEndpoint { address: string; port: number }
export interface ConnectedSocket { local: SocketEndpoint; peer: SocketEndpoint }

/** Why the ownership of a connected peer could not be proved (workspaces-clkz): every withheld path names one. */
export type InspectionReason = "inspection-spawn-failed" | "inspection-timeout" | "inspection-nonzero" | "inspection-stderr"
  | "inspection-malformed" | "inspection-unavailable" | "no-matching-socket" | "ambiguous-socket" | "uid-mismatch" | "uid-unavailable";
export type InspectionResult = { ok: true } | { ok: false; reason: InspectionReason };
export interface ConnectionOwnership {
  ownedByCurrentUser(connection: ConnectedSocket): boolean;
  /** The same check, with the reason when it fails. Optional: an injected ownership may answer the boolean only. */
  inspect?(connection: ConnectedSocket): InspectionResult;
}
/** Whether the connected peer belongs to this host; failure must not be treated as remote. */
export interface ConnectionLocality { isLocal(connection: ConnectedSocket): boolean }
export interface ObservedSocket { local: SocketEndpoint; remote: SocketEndpoint; uid: number }

/** The ownership verdict: exactly one established server-side match, held by `uid`. Otherwise the reason it is not proved. */
export function ownershipVerdict(connection: ConnectedSocket, rows: readonly ObservedSocket[], uid: number): InspectionResult {
  const matches = rows.filter((row) => row.local.address === connection.peer.address && row.local.port === connection.peer.port
    && row.remote.address === connection.local.address && row.remote.port === connection.local.port);
  if (matches.length === 1 && matches[0]?.uid === uid) return { ok: true };
  return { ok: false, reason: matches.length > 1 ? "ambiguous-socket" : matches.length === 1 ? "uid-mismatch" : "no-matching-socket" };
}

/** A positive result requires one and only one established server-side match. */
export function serverOwnedByUser(connection: ConnectedSocket, rows: readonly ObservedSocket[], uid: number): boolean {
  return ownershipVerdict(connection, rows, uid).ok;
}

/** Why the home terminal token was not read: the file is absent, empty, or refused by the credential-file rule. */
export type TokenWithheldReason = "token-file-missing" | "token-file-empty" | "token-file-unreadable";
/** Where the token was looked for: the bearer environment variable, OPENRIG_HOME, HOME, or the passwd home when HOME is absent. */
export type TokenSource = "bearer-env" | "OPENRIG_HOME" | "HOME" | "passwd-home";
/** Every reason a credential was withheld from, or not sent to, a request: one stable code per path (workspaces-clkz). */
export type WithheldReason = InspectionReason | TokenWithheldReason | "socket-coordinates-missing" | "cross-origin-redirect" | "not-eligible-destination";

/** A credential-bearing write cannot use an opaque transport without ownership protection. */
export function requiresCredentialProtection(method: string | undefined, hasCredential: boolean): boolean {
  const verb = (method ?? "GET").toUpperCase();
  return hasCredential && verb !== "GET" && verb !== "HEAD";
}

/** One lookup of the home terminal token. */
export type HomeTokenLookup =
  | { token: string; source: TokenSource }
  | { token: null; reason: TokenWithheldReason; source: TokenSource; tokenPath: string };

/** What a request does with the home token it may carry. */
export type HomeTokenDecision =
  | { kind: "send"; token: string }
  | { kind: "anonymous"; missing?: { source: TokenSource; tokenPath: string } }
  | { kind: "refuse"; reason: TokenWithheldReason; source: TokenSource };

/**
 * The home-token rule (CoS ruling 2026-11-29T19:04Z): a token found is sent. A MISSING token file sends the request without one,
 * keeping where the token was looked for so a 401 can name it (token-file-missing). An empty or unreadable token file refuses a
 * write before it is sent, naming the reason and the source; a read goes on without the token.
 */
export function decideHomeToken(lookup: HomeTokenLookup, writes: boolean): HomeTokenDecision {
  if (lookup.token !== null) return { kind: "send", token: lookup.token };
  if (lookup.reason === "token-file-missing") return { kind: "anonymous", missing: { source: lookup.source, tokenPath: lookup.tokenPath } };
  return writes ? { kind: "refuse", reason: lookup.reason, source: lookup.source } : { kind: "anonymous" };
}
