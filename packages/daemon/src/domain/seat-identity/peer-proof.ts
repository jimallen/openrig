// workspaces-9rjou (ue6n option B; Jim 2026-12-15 "Build it as proposed"): the peer proof, the seat-identity context's rule for "the peer on
// this connection is the daemon that minted this seat's credential".
//
// Before a seat credential is sent, the client asks the peer, on the same connection, to answer a fresh nonce: HMAC-SHA256 under
// K = sha256(credential), over the nonce and both ends of the connection as each side sees them. The daemon already stores exactly that
// digest for every credential it minted (sqlite-seat-credentials.ts) and the seat already holds the credential, so no new secret exists.
// The request names K by sha256(K), which does not give K. Binding the connection's ends defeats a relay: a listener that forwards the
// challenge to the real daemon gets an answer for its own connection, not the client's. A fresh nonce per request defeats replay.
// Out of scope (kzjz threat line): root and code running as the daemon's own user, which can read the seat's environment.
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { SeatCredential } from "./seat-credential.js";

/** The daemon route that answers the proof. A peer that answers 404 here has no proof route (an older daemon, or not a daemon). */
export const PEER_PROOF_PATH = "/api/peer-proof";
/** The daemon's error code for a key name that matches no live credential it minted. */
export const PEER_PROOF_UNKNOWN_KEY = "peer-proof-unknown-key";
const PEER_PROOF_LABEL = "openrig-peer-proof/1";
const NONCE_BYTES = 32;
const HEX_256 = /^[0-9a-f]{64}$/;

/** One end of a TCP connection. */
export interface ConnectionEnd {
  readonly address: string;
  readonly port: number;
}

/** Both ends of the connection, named by role: the client that connected and the server that accepted. */
export interface ConnectionEnds {
  readonly client: ConnectionEnd;
  readonly server: ConnectionEnd;
}

/** An IPv4 address as a dual-stack listener reports it (::ffff:a.b.c.d) is the same address as a.b.c.d. */
export function plainPeerAddress(address: string): string {
  return address.replace(/^::ffff:(?=\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$)/i, "");
}

/** A fresh challenge: 32 random bytes the client draws for one request (the bytes come from the adapter's random source). */
export class PeerProofNonce {
  readonly hex: string;
  private constructor(hex: string) {
    this.hex = hex;
  }

  static fromBytes(bytes: Uint8Array): PeerProofNonce {
    if (bytes.length !== NONCE_BYTES) throw new Error("peer proof nonce must be 32 bytes");
    return new PeerProofNonce(Buffer.from(bytes).toString("hex"));
  }

  /** A presented nonce, or null when it is not 64 lowercase hex characters. */
  static parse(presented: unknown): PeerProofNonce | null {
    return typeof presented === "string" && HEX_256.test(presented) ? new PeerProofNonce(presented) : null;
  }
}

/** K = sha256(seat credential). Never printed: toString and toJSON give a redacted form. */
export class PeerProofKey {
  private readonly key: Buffer;
  private constructor(key: Buffer) {
    this.key = key;
  }

  /** The seat side: the credential it is about to send. */
  static fromCredential(credential: SeatCredential): PeerProofKey {
    return new PeerProofKey(createHash("sha256").update(credential.reveal()).digest());
  }

  /** The daemon side: the hex digest it stored when it minted the credential; null when the stored value is not one. */
  static fromStoredDigest(digestHex: string): PeerProofKey | null {
    return HEX_256.test(digestHex) ? new PeerProofKey(Buffer.from(digestHex, "hex")) : null;
  }

  /** The key's public name, sha256(K) as hex: what the client sends so the daemon can find K. */
  name(): string {
    return createHash("sha256").update(this.key).digest("hex");
  }

  /** The daemon's answer for this nonce on this connection. */
  answer(nonce: PeerProofNonce, ends: ConnectionEnds): string {
    return createHmac("sha256", this.key).update(proofMessage(nonce, ends)).digest("hex");
  }

  /** Whether a presented answer is this key's answer for this nonce on this connection, compared in constant time. */
  accepts(nonce: PeerProofNonce, ends: ConnectionEnds, presented: unknown): boolean {
    if (typeof presented !== "string" || !HEX_256.test(presented)) return false;
    return timingSafeEqual(Buffer.from(this.answer(nonce, ends), "hex"), Buffer.from(presented, "hex"));
  }

  toString(): string {
    return "PeerProofKey(…redacted)";
  }

  toJSON(): string {
    return this.toString();
  }
}

function proofMessage(nonce: PeerProofNonce, ends: ConnectionEnds): string {
  const end = (e: ConnectionEnd): string => `${plainPeerAddress(e.address)}:${String(e.port)}`;
  return `${PEER_PROOF_LABEL}\nnonce=${nonce.hex}\nclient=${end(ends.client)}\nserver=${end(ends.server)}`;
}

/** The proof request's body. */
export function peerProofRequest(key: PeerProofKey, nonce: PeerProofNonce): { key: string; nonce: string } {
  return { key: key.name(), nonce: nonce.hex };
}

/** What the client concludes from the peer's reply to the proof request. */
export type PeerProofVerdict =
  | { readonly kind: "proven" }
  /** 404: the peer has no proof route. The one-release fallback decides (the socket-owner check). */
  | { readonly kind: "route-absent" }
  /** The peer does not know this credential: another OpenRig instance, or a revoked credential. */
  | { readonly kind: "unknown-credential" }
  /** Any other reply: a wrong answer, a replayed or relayed answer, an unreadable body, any other status. */
  | { readonly kind: "failed" };

export function peerProofVerdict(reply: { status: number; body: unknown }, key: PeerProofKey, nonce: PeerProofNonce, ends: ConnectionEnds): PeerProofVerdict {
  if (reply.status === 404) return { kind: "route-absent" };
  if (reply.status === 403 && isRecord(reply.body) && reply.body["error"] === PEER_PROOF_UNKNOWN_KEY) return { kind: "unknown-credential" };
  if (reply.status !== 200 || !isRecord(reply.body)) return { kind: "failed" };
  return key.accepts(nonce, ends, reply.body["proof"]) ? { kind: "proven" } : { kind: "failed" };
}

/** The daemon side: the reply to a proof request, given the live keys it holds and the connection the request arrived on. */
export type PeerProofReply =
  | { readonly status: 200; readonly body: { readonly proof: string } }
  | { readonly status: 400; readonly body: { readonly error: "peer-proof-malformed" | "peer-proof-no-connection" } }
  | { readonly status: 403; readonly body: { readonly error: typeof PEER_PROOF_UNKNOWN_KEY } };

export function answerPeerProof(request: unknown, ends: ConnectionEnds | null, keyNamed: (name: string) => PeerProofKey | null): PeerProofReply {
  if (ends === null) return { status: 400, body: { error: "peer-proof-no-connection" } };
  if (!isRecord(request)) return { status: 400, body: { error: "peer-proof-malformed" } };
  const nonce = PeerProofNonce.parse(request["nonce"]);
  const name = request["key"];
  if (!nonce || typeof name !== "string" || !HEX_256.test(name)) return { status: 400, body: { error: "peer-proof-malformed" } };
  const key = keyNamed(name);
  if (!key) return { status: 403, body: { error: PEER_PROOF_UNKNOWN_KEY } };
  return { status: 200, body: { proof: key.answer(nonce, ends) } };
}

/** Find, among the stored digests of live credentials, the key with this public name. */
export function keyNamedAmong(digests: readonly string[], name: string): PeerProofKey | null {
  for (const digest of digests) {
    const key = PeerProofKey.fromStoredDigest(digest);
    if (key && key.name() === name) return key;
  }
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
