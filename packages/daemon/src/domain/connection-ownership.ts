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
  /** DIAGNOSTIC ONLY, never a verdict (workspaces-0xcq, build-arch ruling): who holds a listening socket the peer's port could reach.
   *  Read once when a no-matching-socket check gives up, so the refusal can name the listener's owner. A LISTEN row has no unique key
   *  and does not show which process accepts a given connection, so nothing here may ever let a credential through. */
  listeners?(peer: SocketEndpoint, timeoutMs?: number): ListenerObservation;
}
/** A listening socket on the peer's port, as the OS reports it (pid only where the inspection names one). */
export interface ListeningSocket { address: string; port: number; uid: number; pid?: number }
/** What a listener lookup saw: the listening sockets on the peer's address (or a wildcard) and port, or why it could not look. */
export type ListenerObservation = { kind: "observed"; listeners: readonly ListeningSocket[] } | { kind: "unavailable"; reason: string };
const WILDCARD_ADDRESSES = new Set(["0.0.0.0", "::", "*"]);
/** The listening sockets a connection to `peer` could reach: same port, and the peer's own address or a wildcard. */
export function listenersFor(rows: readonly ListeningSocket[], peer: SocketEndpoint): ListeningSocket[] {
  return rows.filter((row) => row.port === peer.port && (row.address === peer.address || WILDCARD_ADDRESSES.has(row.address)));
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
/** workspaces-9rjou: the peer failed the peer proof (domain/seat-identity/peer-proof.ts), or did not know the seat's credential. */
/** workspaces-xzed4: peer-proof-timeout and peer-proof-connection-lost are a proof that never finished, so nothing was judged. */
export type WithheldReason = InspectionReason | "socket-coordinates-missing" | "cross-origin-redirect" | "peer-proof-failed" | "peer-proof-unknown-credential"
  | "peer-proof-timeout" | "peer-proof-connection-lost";

/** The peer proof never finished: a stalled daemon, not a verdict on the peer. The credential stayed here, so a new attempt is safe. */
export function isUnfinishedPeerProof(reason: WithheldReason): boolean {
  return reason === "peer-proof-timeout" || reason === "peer-proof-connection-lost";
}

/** A credential-bearing write cannot use an opaque transport without ownership protection. */
export function requiresCredentialProtection(method: string | undefined, hasCredential: boolean): boolean {
  const verb = (method ?? "GET").toUpperCase();
  return hasCredential && verb !== "GET" && verb !== "HEAD";
}

/**
 * Bounded wall-clock retry budget for transient socket-ownership inspection misses
 * (`no-matching-socket`, `inspection-timeout` and `ambiguous-socket`) after TCP `connect`
 * (workspaces-fz4r, workspaces-ng4h, workspaces-d1og).
 * On macOS under heavy load (load 50-100), `lsof` walks PIDs low-to-high and can scan a low-PID daemon
 * before its starved event loop calls `accept()` (`no-matching-socket`) or exceed a single-call timeout
 * (`inspection-timeout`). A 10_000 ms bounded budget with a 5_000 ms per-scan `lsof` cap rides out transient
 * scan/accept lag while failing closed cleanly once the bound expires.
 */
export const OWNER_VERIFICATION_RETRY_BUDGET_MS = 10_000;
export const OWNER_VERIFICATION_HTTP_HEADROOM_MS = 5_000;
export const NO_MATCHING_SOCKET_RETRY_BUDGET_MS: typeof OWNER_VERIFICATION_RETRY_BUDGET_MS = OWNER_VERIFICATION_RETRY_BUDGET_MS;
export const NO_MATCHING_SOCKET_INITIAL_DELAY_MS = 25;
export const NO_MATCHING_SOCKET_MAX_DELAY_MS = 800;
export const DARWIN_LSOF_DEFAULT_TIMEOUT_MS = 5_000;

/**
 * Only transient scan races may retry within the bounded wall-clock budget: `no-matching-socket` and
 * `inspection-timeout` (workspaces-ng4h), and `ambiguous-socket` (workspaces-d1og). One read of
 * /proc/net/tcp is several read() calls, and between them the kernel resumes its walk of the socket
 * hash by bucket and offset, so a connection opened in that bucket meanwhile can list an established
 * socket twice in one read; on macOS, lsof lists a socket once per process holding it, which a fork or
 * exit mid-scan changes. A retry never widens the verdict: only exactly one matching socket held by
 * this user verifies, and a socket that stays ambiguous fails closed when the budget runs out.
 * Every other reason — notably `uid-mismatch`, `inspection-stderr`, `inspection-nonzero`,
 * `inspection-spawn-failed`, `inspection-malformed`, `inspection-unavailable`, `uid-unavailable`, and
 * `socket-coordinates-missing` — fails closed immediately on attempt 0 with zero retries.
 */
export function isTransientOwnershipReason(reason: WithheldReason): boolean {
  return reason === "no-matching-socket" || reason === "inspection-timeout" || reason === "ambiguous-socket";
}

/**
 * Clamp any caller-supplied retry budget to `[1, OWNER_VERIFICATION_RETRY_BUDGET_MS]`.
 * Non-finite values (`undefined`, `NaN`, `Infinity`) fall back to the bounded default so no caller
 * can ever turn ownership verification into an unbounded wait.
 */
export function normalizeOwnershipRetryBudgetMs(budgetMs?: number): number {
  if (budgetMs === undefined || !Number.isFinite(budgetMs)) return OWNER_VERIFICATION_RETRY_BUDGET_MS;
  return Math.max(1, Math.min(OWNER_VERIFICATION_RETRY_BUDGET_MS, Math.trunc(budgetMs)));
}

/**
 * Coordinate the CLI client's HTTP timeout with the bounded owner-verification retry budget (workspaces-ng4h):
 * - When the caller did not specify an explicit timeout (e.g. `rig queue update` using the 5 s default),
 *   keep the full verification budget and expand the outer HTTP timeout to leave HTTP headroom so
 *   verification either recovers or fails cleanly with `ERR_CREDENTIAL_OWNER_UNVERIFIED` (never a
 *   misleading `DaemonTimeoutError`).
 * - When the caller DID specify an explicit timeout, never exceed it; if it is shorter than the default
 *   budget plus headroom, cap the verification budget inside it so `ERR_CREDENTIAL_OWNER_UNVERIFIED`
 *   surfaces before the HTTP timer fires.
 */
export function ownerVerificationBudgetForClientTimeout(
  clientTimeoutMs: number,
  callerSpecifiedTimeout: boolean,
  requestedBudgetMs?: number,
): { effectiveTimeoutMs: number; verifyBudgetMs: number } {
  const defaultBudget = normalizeOwnershipRetryBudgetMs(requestedBudgetMs);
  if (!callerSpecifiedTimeout) {
    return {
      effectiveTimeoutMs: Math.max(clientTimeoutMs, defaultBudget + OWNER_VERIFICATION_HTTP_HEADROOM_MS),
      verifyBudgetMs: defaultBudget,
    };
  }
  if (clientTimeoutMs >= defaultBudget + OWNER_VERIFICATION_HTTP_HEADROOM_MS) {
    return { effectiveTimeoutMs: clientTimeoutMs, verifyBudgetMs: defaultBudget };
  }
  const reserveMs = Math.min(500, Math.floor(clientTimeoutMs * 0.2));
  const verifyBudgetMs = Math.max(1, Math.min(defaultBudget, Math.trunc(clientTimeoutMs - reserveMs)));
  return { effectiveTimeoutMs: clientTimeoutMs, verifyBudgetMs };
}

/** Cap one OS inspection's timeout at the remaining wall-clock budget (at least 1 ms while budget remains; 0 when exhausted). */
export function remainingInspectionTimeoutMs(
  elapsedMs: number,
  budgetMs: number = OWNER_VERIFICATION_RETRY_BUDGET_MS,
): number {
  return Math.max(0, Math.min(budgetMs, Math.ceil(budgetMs - elapsedMs)));
}

/**
 * Pure exponential backoff delay (`25, 50, 100, 200, 400, 800, ...` ms) for transient ownership
 * inspection misses, clamped to the remaining wall-clock budget. Returns `null` once
 * `elapsedMs >= budgetMs` so an unverified daemon always fails closed within the bounded budget.
 */
export function nextNoMatchingSocketRetryDelayMs(
  attempt: number,
  elapsedMs: number,
  budgetMs: number = OWNER_VERIFICATION_RETRY_BUDGET_MS,
): number | null {
  const remaining = budgetMs - elapsedMs;
  if (remaining <= 0) return null;
  const step = Math.min(NO_MATCHING_SOCKET_MAX_DELAY_MS, NO_MATCHING_SOCKET_INITIAL_DELAY_MS * (2 ** Math.max(0, attempt)));
  return Math.min(step, remaining);
}
