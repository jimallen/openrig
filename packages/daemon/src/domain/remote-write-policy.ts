// remote-write-policy.ts — whether a request that arrived over a listener may reach the routes. Pure: the caller (the HTTP adapter,
// middleware/auth-bearer-token.ts remoteWriteGateMiddleware) translates the request into domain terms first: which action it is
// (a read, a write, the pairing request), where the connection came from, how many tokens this daemon holds, and whether the
// bearer it presented matches one of them. HTTP verbs stay in the adapter, and so do route paths, with one accepted exception: the
// list of POST routes that only read (domain/read-only-post-routes.ts) names paths, because the CoS ruled it one daemon-owned list in
// the domain that the gate and the CLI both import (workspaces-annq review F2, 2026-11-26). It holds data only; the rule stays here.
//
// workspaces-annq review F1 (Jim, 2026-11-26: "stay on tailnet, reads open by design, tokens gate writes"; "Always hold the token"):
// on any listener that is not loopback, every write requires a token this daemon holds; with no token held, writes are refused (fail
// closed). Reads stay open.
// workspaces-annq review F2: a POST that only reads is a read here (domain/read-only-post-routes.ts), except one that can return a
// credential, which is gated like a write.
// workspaces-lxf5 (option C, 2026-11-28; it reverses annq's loopback exemption): a loopback peer is NOT trusted. Another OS user on the
// same host reaches 127.0.0.1:<port> like any local process, so a loopback write or credential read needs a held token's bearer exactly
// as a remote one does. Only an in-process call (no listener carried it) passes. The activity routes that check the local hook token in
// their handler (domain/hook-checked-post-routes.ts) pass from loopback to that check; beyond loopback they are writes like any other.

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
  /** It reads only (reads are open by design). */
  | "read"
  /** It reads only, but what it returns is a credential (domain/read-only-post-routes.ts CREDENTIAL_READ_POST_ROUTES): from every peer,
   *  loopback included, it needs a token, as a write does (workspaces-annq review F2; workspaces-lxf5). */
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

/** The decision for one request: a read, an in-process request, the pairing bootstrap, or a hook-checked write that did not come from
 *  beyond loopback passes; any other write, and any credential read, from loopback or beyond, needs a token this daemon holds, and none
 *  held refuses it (fail closed). */
export function writeVerdict(request: WriteRequest): WriteVerdict {
  if (request.action === "pairing-poll" || request.action === "pairing-request") return { allow: true };
  if (request.peer === "in-process") return { allow: true };
  if (request.action === "hook-checked-write" && request.peer === "loopback") return { allow: true };
  if (request.heldTokens === 0) return { allow: false, reason: "no_token_held" };
  if (request.bearer === "absent") return { allow: false, reason: "missing_bearer" };
  if (request.bearer === "mismatch") return { allow: false, reason: "bearer_mismatch" };
  return { allow: true };
}
