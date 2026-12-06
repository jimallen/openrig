/** A connected client socket and the corresponding server-side tuple. */
export interface SocketEndpoint { address: string; port: number }
export interface ConnectedSocket { local: SocketEndpoint; peer: SocketEndpoint }

/** Why the ownership of a connected peer could not be proved (workspaces-clkz): every withheld path names one. */
export type InspectionReason = "inspection-spawn-failed" | "inspection-timeout" | "inspection-nonzero" | "inspection-stderr"
  | "inspection-malformed" | "inspection-unavailable" | "no-matching-socket" | "ambiguous-socket" | "uid-mismatch" | "uid-unavailable";
export type InspectionResult = { ok: true } | { ok: false; reason: InspectionReason };
export interface ConnectionOwnership {
  ownedByCurrentUser(connection: ConnectedSocket, timeoutMs?: number): boolean;
  /** The same check, with the reason when it fails. Optional: an injected ownership may answer the boolean only.
   *  When an ownership omits `lastInspection`, `checkSocketOwnership` falls back to calling `inspect()` after a
   *  `false` boolean; an `{ ok: true }` result from `inspect()` then outranks the `false` boolean and verifies the
   *  connection (workspaces-fz4r). Implementations that want `ownedByCurrentUser` to remain the sole authority
   *  should also provide `lastInspection` (as `connectionOwnership` does). */
  inspect?(connection: ConnectedSocket, timeoutMs?: number): InspectionResult;
  /** Read-only lookup of the exact InspectionResult recorded by the preceding `ownedByCurrentUser(connection)` call,
   *  so callers do not run the OS socket inspection twice for one verification attempt (workspaces-fz4r). */
  lastInspection?(connection: ConnectedSocket): InspectionResult | undefined;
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

/**
 * Bounded wall-clock retry budget for `no-matching-socket` after TCP `connect` (workspaces-fz4r).
 * On macOS, `lsof` sees the server socket only after the daemon calls `accept()`, which can lag behind
 * `connect()` under event-loop pressure (stu 3ctl measured p99 2.7 s). 3_000 ms rides out transient
 * accept lag inside the 5 s client timeout while keeping unverified peers strictly bounded.
 */
export const NO_MATCHING_SOCKET_RETRY_BUDGET_MS = 3_000;
export const NO_MATCHING_SOCKET_INITIAL_DELAY_MS = 25;
export const NO_MATCHING_SOCKET_MAX_DELAY_MS = 400;
export const DARWIN_LSOF_DEFAULT_TIMEOUT_MS = 3_000;

/** Cap one OS inspection's timeout at the remaining wall-clock budget (at least 1 ms while budget remains; 0 when exhausted). */
export function remainingInspectionTimeoutMs(
  elapsedMs: number,
  budgetMs: number = NO_MATCHING_SOCKET_RETRY_BUDGET_MS,
): number {
  return Math.max(0, Math.min(budgetMs, Math.ceil(budgetMs - elapsedMs)));
}

/**
 * Pure exponential backoff delay (`25, 50, 100, 200, 400, ...` ms) for `no-matching-socket`, clamped to
 * the remaining wall-clock budget. Returns `null` once `elapsedMs >= budgetMs` so an unverified daemon
 * always fails closed within the bounded budget.
 */
export function nextNoMatchingSocketRetryDelayMs(
  attempt: number,
  elapsedMs: number,
  budgetMs: number = NO_MATCHING_SOCKET_RETRY_BUDGET_MS,
): number | null {
  const remaining = budgetMs - elapsedMs;
  if (remaining <= 0) return null;
  const step = Math.min(NO_MATCHING_SOCKET_MAX_DELAY_MS, NO_MATCHING_SOCKET_INITIAL_DELAY_MS * (2 ** Math.max(0, attempt)));
  return Math.min(step, remaining);
}
