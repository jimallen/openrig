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

/** Every reason a credential was withheld from, or not sent to, a request: one stable code per path (workspaces-clkz). */
export type WithheldReason = InspectionReason | "socket-coordinates-missing" | "cross-origin-redirect";

/** A credential-bearing write cannot use an opaque transport without ownership protection. */
export function requiresCredentialProtection(method: string | undefined, hasCredential: boolean): boolean {
  const verb = (method ?? "GET").toUpperCase();
  return hasCredential && verb !== "GET" && verb !== "HEAD";
}
