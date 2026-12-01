// remote-write-policy.ts — whether a request that arrived over a listener may reach the routes. Pure: the caller (the HTTP adapter,
// middleware/auth-bearer-token.ts remoteWriteGateMiddleware) translates the request into domain terms first: which action it is
// (a read, a write, the pairing request), where the connection came from, how many tokens this daemon holds, and whether the
// bearer it presented matches one of them. The adapter translates HTTP verbs and paths using daemon-owned route lists:
// read-only POSTs and the one pairing poll each have a named domain module. The access decision stays here.
//
// workspaces-98yn: loopback peers pass the daemon token gate; a handler may still require its own activity hook token or seat
// credential. Every non-loopback listener keeps the existing bearer policy, and an unreadable peer is remote (fail closed).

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

/** What the request does, as the adapter classified it. */
export type RequestAction =
  /** It reads only and requires a held token beyond loopback. */
  | "read"
  /** It reads only, but what it returns is a credential (domain/read-only-post-routes.ts CREDENTIAL_READ_POST_ROUTES): from every peer,
   *  a non-loopback peer needs a token, as a write does. */
  | "credential-read"
  /** It changes state. */
  | "write"
  /** It changes state, and its handler checks the local activity hook token itself (domain/hook-checked-post-routes.ts): from loopback the
   *  gate leaves it to that check; beyond loopback it is a write (workspaces-lxf5). */
  | "hook-checked-write"
  /** Another host asks to pair: the one write it can make before it holds any token of this daemon. It creates a human-approved
   *  gate and the operator token is issued on one approved poll (routes/hosts.ts); a daemon with no operator token refuses it. */
  | "pairing-request"
  /** The exact unauthenticated pairing poll, needed before a peer receives a token. */
  | "pairing-poll";

export interface WriteRequest {
  action: RequestAction;
  peer: RequestPeer;
  /** How many tokens this daemon holds (terminal, operator). */
  heldTokens: number;
  bearer: PresentedBearer;
}

export type WriteVerdict =
  | { allow: true }
  | { allow: false; reason: "no_token_held" | "missing_bearer" | "bearer_mismatch" };

/** In-process and loopback requests and the pairing bootstrap pass; remote requests require a held token. */
export function writeVerdict(request: WriteRequest): WriteVerdict {
  if (request.action === "pairing-poll" || request.action === "pairing-request") return { allow: true };
  if (request.peer === "in-process" || request.peer === "loopback") return { allow: true };
  if (request.heldTokens === 0) return { allow: false, reason: "no_token_held" };
  if (request.bearer === "absent") return { allow: false, reason: "missing_bearer" };
  if (request.bearer === "mismatch") return { allow: false, reason: "bearer_mismatch" };
  return { allow: true };
}
