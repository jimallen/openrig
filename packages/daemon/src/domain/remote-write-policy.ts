// remote-write-policy.ts — whether a write that arrived over a listener may reach the routes. Pure: the caller (the HTTP adapter,
// middleware/auth-bearer-token.ts remoteWriteGateMiddleware) passes what it read from the request: its method and path, where the
// connection came from, how many tokens this daemon holds, and whether the bearer it presented matches one of them.
//
// workspaces-annq review F1 (Jim, 2026-11-26: "stay on tailnet, reads open by design, tokens gate writes"; "Always hold the token"):
// on any listener that is not loopback, every write requires a token this daemon holds; with no token held, writes are refused (fail
// closed). Reads stay open. A loopback peer is unchanged: the same host's processes already share the daemon's user and its files.

/** Where the request came from, as the transport reports it. */
export type RequestPeer =
  /** The connection's remote address is loopback (127.0.0.0/8, ::1, an IPv4-mapped loopback). */
  | "loopback"
  /** Any other remote address, or a connection whose address could not be read (fail closed). */
  | "remote"
  /** No connection at all: an in-process call that no listener carried (tests drive the app this way; production has none). */
  | "in-process";

/** The bearer the request presented, compared with the tokens this daemon holds. */
export type PresentedBearer = "absent" | "matches" | "mismatch";

export interface WriteRequest {
  method: string;
  /** The request path, without its query string. */
  path: string;
  peer: RequestPeer;
  /** How many tokens this daemon holds (terminal, operator). */
  heldTokens: number;
  bearer: PresentedBearer;
}

export type WriteVerdict =
  | { allow: true }
  | { allow: false; reason: "no_token_held" | "missing_bearer" | "bearer_mismatch" };

/** Methods that read: they pass on every listener (reads open by design). */
const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/** Writes another host makes before it can hold any token of this daemon. Only the pairing request: it creates a human-approved
 *  gate and issues the operator token on one approved poll (routes/hosts.ts), and refuses on a daemon that holds no operator token. */
const BOOTSTRAP_WRITES: ReadonlyArray<{ method: string; path: string }> = [
  { method: "POST", path: "/api/hosts/pair-request" },
];

/** The decision for one request: a read, a loopback or in-process write, or the pairing bootstrap passes; any other write needs a
 *  token this daemon holds, and none held refuses it. */
export function writeVerdict(request: WriteRequest): WriteVerdict {
  const method = request.method.toUpperCase();
  if (READ_METHODS.has(method)) return { allow: true };
  if (request.peer !== "remote") return { allow: true };
  const path = request.path.length > 1 ? request.path.replace(/\/+$/, "") : request.path;
  if (BOOTSTRAP_WRITES.some((w) => w.method === method && w.path === path)) return { allow: true };
  if (request.heldTokens === 0) return { allow: false, reason: "no_token_held" };
  if (request.bearer === "absent") return { allow: false, reason: "missing_bearer" };
  if (request.bearer === "mismatch") return { allow: false, reason: "bearer_mismatch" };
  return { allow: true };
}
