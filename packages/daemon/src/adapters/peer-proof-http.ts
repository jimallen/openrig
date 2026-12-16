// workspaces-43k2.70 (F702): HTTP wire anti-corruption layer for the peer-proof protocol
// (domain/seat-identity/peer-proof.ts). Owns the HTTP route path, HTTP status codes, and JSON
// error codes so the seat-identity domain core speaks only transport-neutral value objects.
import type {
  PeerProofAnswerOutcome,
  PeerProofChallengeInput,
  PeerProofResponse,
} from "../domain/seat-identity/peer-proof.js";

/** The daemon HTTP route that answers the peer proof. A peer answering 404 here has no proof route. */
export const PEER_PROOF_PATH = "/api/peer-proof";
/** Wire error code for a key name that matches no live credential minted by this daemon. */
export const PEER_PROOF_UNKNOWN_KEY = "peer-proof-unknown-key";
/** Wire error code for a malformed peer-proof request payload. */
export const PEER_PROOF_MALFORMED = "peer-proof-malformed";
/** Wire error code when the request arrived without TCP connection coordinates to bind. */
export const PEER_PROOF_NO_CONNECTION = "peer-proof-no-connection";

export type PeerProofHttpReply =
  | { readonly status: 200; readonly body: { readonly proof: string } }
  | { readonly status: 400; readonly body: { readonly error: typeof PEER_PROOF_MALFORMED | typeof PEER_PROOF_NO_CONNECTION } }
  | { readonly status: 403; readonly body: { readonly error: typeof PEER_PROOF_UNKNOWN_KEY } };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Decode an untrusted HTTP JSON body into the domain challenge input (null when not a JSON object). */
export function decodePeerProofHttpRequest(body: unknown): PeerProofChallengeInput | null {
  if (!isRecord(body)) return null;
  return { key: body["key"], nonce: body["nonce"] };
}

/** Translate a domain peer-proof answer outcome into its HTTP status code and JSON body. */
export function encodePeerProofHttpReply(outcome: PeerProofAnswerOutcome): PeerProofHttpReply {
  switch (outcome.kind) {
    case "proven":
      return { status: 200, body: { proof: outcome.proof } };
    case "no-connection":
      return { status: 400, body: { error: PEER_PROOF_NO_CONNECTION } };
    case "malformed":
      return { status: 400, body: { error: PEER_PROOF_MALFORMED } };
    case "unknown-credential":
      return { status: 403, body: { error: PEER_PROOF_UNKNOWN_KEY } };
  }
}

/** Translate an HTTP status code and parsed JSON body into the domain client response value object. */
export function decodePeerProofHttpResponse(status: number, body: unknown): PeerProofResponse {
  if (status === 404) return { kind: "route-absent" };
  if (status === 403 && isRecord(body) && body["error"] === PEER_PROOF_UNKNOWN_KEY) {
    return { kind: "unknown-credential" };
  }
  if (status === 200 && isRecord(body)) {
    return { kind: "answered", proof: body["proof"] };
  }
  return { kind: "rejected" };
}
