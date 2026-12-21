// workspaces-9rjou (ue6n option B; Jim 2026-12-15 "Build it as proposed") & workspaces-43k2.70 (F702):
// the peer proof, the seat-identity context's transport-neutral rule for "the peer on this connection is the
// daemon that minted this seat's credential".
//
// Before a seat credential is sent, the client asks the peer, on the same connection, to answer a fresh nonce: HMAC-SHA256 under
// K = sha256(credential), over the nonce and both ends of the connection as each side sees them. The daemon already stores exactly that
// digest for every credential it minted (sqlite-seat-credentials.ts) and the seat already holds the credential, so no new secret exists.
// The request names K by sha256(K), which does not give K. Binding the connection's ends defeats a relay: a listener that forwards the
// challenge to the real daemon gets an answer for its own connection, not the client's. A fresh nonce per request defeats replay.
// Out of scope (kzjz threat line): root and code running as the daemon's own user, which can read the seat's environment.
//
// Transport framing (HTTP route path, HTTP status codes, wire JSON error codes) belongs strictly in the HTTP boundary
// (adapters/peer-proof-http.ts, routes/peer-proof.ts, adapters/verified-credential-fetch.ts).
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { WithheldReason } from "../connection-ownership.js";
import type { SeatCredential } from "./seat-credential.js";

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

/** The challenge payload sent by a seat to prove the peer minted its credential. */
export function peerProofRequest(key: PeerProofKey, nonce: PeerProofNonce): { readonly key: string; readonly nonce: string } {
  return { key: key.name(), nonce: nonce.hex };
}

/** Transport-neutral challenge fields decoded at the inbound boundary. */
export interface PeerProofChallengeInput {
  readonly key?: unknown;
  readonly nonce?: unknown;
}

/** Transport-neutral peer reply decoded by the client adapter before domain verification. */
export type PeerProofResponse =
  /** The peer does not expose the peer-proof capability (e.g., an older daemon). */
  | { readonly kind: "route-absent" }
  /** The peer explicitly reported that it does not hold a live credential for this key. */
  | { readonly kind: "unknown-credential" }
  /** The peer returned a candidate proof answer to verify against the challenge. */
  | { readonly kind: "answered"; readonly proof: unknown }
  /** The peer rejected the request or answered in an unexpected shape. */
  | { readonly kind: "rejected" };

/** What the client concludes from the peer's reply to the proof request. */
export type PeerProofVerdict =
  | { readonly kind: "proven" }
  /** The peer has no proof capability. The one-release fallback decides (the socket-owner check). */
  | { readonly kind: "route-absent" }
  /** The peer does not know this credential: another OpenRig instance, or a revoked credential. */
  | { readonly kind: "unknown-credential" }
  /** Any other reply: a wrong answer, a replayed or relayed answer, an unreadable body, or any unexpected rejection. */
  | { readonly kind: "failed" }
  /** No reply to judge: the time ran out, or the connection went first (workspaces-xzed4). It says nothing about who the peer is. */
  | { readonly kind: "unanswered"; readonly cause: "timeout" | "connection-lost" };

/** Why the credential is withheld after a proof that neither succeeded nor left the decision to the fallback. */
export function peerProofWithheldReason(verdict: Exclude<PeerProofVerdict, { kind: "proven" | "route-absent" }>): WithheldReason {
  if (verdict.kind === "unknown-credential") return "peer-proof-unknown-credential";
  if (verdict.kind === "failed") return "peer-proof-failed";
  return verdict.cause === "timeout" ? "peer-proof-timeout" : "peer-proof-connection-lost";
}

export function peerProofVerdict(response: PeerProofResponse, key: PeerProofKey, nonce: PeerProofNonce, ends: ConnectionEnds): PeerProofVerdict {
  if (response.kind === "route-absent") return { kind: "route-absent" };
  if (response.kind === "unknown-credential") return { kind: "unknown-credential" };
  if (response.kind !== "answered") return { kind: "failed" };
  return key.accepts(nonce, ends, response.proof) ? { kind: "proven" } : { kind: "failed" };
}

/** The daemon side's domain outcome for a peer-proof challenge. */
export type PeerProofAnswerOutcome =
  | { readonly kind: "proven"; readonly proof: string }
  | { readonly kind: "no-connection" }
  | { readonly kind: "malformed" }
  | { readonly kind: "unknown-credential" };

export function answerPeerProof(
  challenge: PeerProofChallengeInput | null,
  ends: ConnectionEnds | null,
  keyNamed: (name: string) => PeerProofKey | null,
): PeerProofAnswerOutcome {
  if (ends === null) return { kind: "no-connection" };
  if (challenge === null) return { kind: "malformed" };
  const nonce = PeerProofNonce.parse(challenge.nonce);
  const name = challenge.key;
  if (!nonce || typeof name !== "string" || !HEX_256.test(name)) return { kind: "malformed" };
  const key = keyNamed(name);
  if (!key) return { kind: "unknown-credential" };
  return { kind: "proven", proof: key.answer(nonce, ends) };
}

/** Find, among the stored digests of live credentials, the key with this public name. */
export function keyNamedAmong(digests: readonly string[], name: string): PeerProofKey | null {
  for (const digest of digests) {
    const key = PeerProofKey.fromStoredDigest(digest);
    if (key?.name() === name) return key;
  }
  return null;
}
