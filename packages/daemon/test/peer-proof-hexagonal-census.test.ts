import { requirePresent } from "./helpers/require-present.js";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  decodePeerProofHttpRequest,
  decodePeerProofHttpResponse,
  encodePeerProofHttpReply,
  PEER_PROOF_MALFORMED,
  PEER_PROOF_NO_CONNECTION,
  PEER_PROOF_PATH,
  PEER_PROOF_UNKNOWN_KEY,
} from "../src/adapters/peer-proof-http.js";
import {
  answerPeerProof,
  PeerProofKey,
  PeerProofNonce,
  peerProofRequest,
  peerProofVerdict,
  type ConnectionEnds,
} from "../src/domain/seat-identity/peer-proof.js";
import { SeatCredential } from "../src/domain/seat-identity/seat-credential.js";

const DOMAIN_SEAT_IDENTITY_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../src/domain/seat-identity",
);

const HTTP_LEAK_PATTERNS: readonly { readonly label: string; readonly regex: RegExp }[] = [
  { label: "http-route-path", regex: /\/api\/peer-proof/ },
  { label: "wire-error-unknown-key", regex: /peer-proof-unknown-key/ },
  { label: "wire-error-malformed", regex: /peer-proof-malformed/ },
  { label: "wire-error-no-connection", regex: /peer-proof-no-connection/ },
  { label: "http-status-literal", regex: /\bstatus\s*[:=]\s*(?:200|400|401|403|404|409|500)\b/ },
  { label: "http-status-comparison", regex: /\.status\s*[!=]==?\s*(?:200|400|401|403|404|409|500)\b/ },
];

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, " "))
    .replace(/\/\/[^\n]*/g, "");
}

function scanHttpLeaks(source: string): string[] {
  const code = stripComments(source);
  const hits: string[] = [];
  for (const [idx, line] of code.split("\n").entries()) {
    for (const { label, regex } of HTTP_LEAK_PATTERNS) {
      if (regex.test(line)) hits.push(`L${String(idx + 1)}:${label}`);
    }
  }
  return hits;
}

const ENDS: ConnectionEnds = {
  client: { address: "127.0.0.1", port: 41001 },
  server: { address: "127.0.0.1", port: 41002 },
};

describe("workspaces-43k2.70 (F702): seat-identity peer-proof domain stays transport-neutral", () => {
  it("positive control: detector catches planted HTTP path, wire error code, and status checks", () => {
    const planted = [
      'export const PEER_PROOF_PATH = "/api/peer-proof";',
      "if (reply.status === 404) return null;",
      'return { status: 403, body: { error: "peer-proof-unknown-key" } };',
    ].join("\n");
    expect(scanHttpLeaks(planted)).toEqual([
      "L1:http-route-path",
      "L2:http-status-comparison",
      "L3:wire-error-unknown-key",
      "L3:http-status-literal",
    ]);
  });

  it("positional census: zero HTTP route paths, wire error strings, or HTTP status codes in domain/seat-identity/*.ts", () => {
    const files = readdirSync(DOMAIN_SEAT_IDENTITY_DIR)
      .filter((name) => name.endsWith(".ts"))
      .sort();
    expect(files.length).toBeGreaterThanOrEqual(5);
    const violations: string[] = [];
    for (const file of files) {
      const source = readFileSync(path.join(DOMAIN_SEAT_IDENTITY_DIR, file), "utf8");
      for (const hit of scanHttpLeaks(source)) {
        violations.push(`${file}:${hit}`);
      }
    }
    expect(violations).toEqual([]);
  });

  it("answerPeerProof returns domain outcome value objects (kind: proven | unknown-credential | malformed | no-connection)", () => {
    const cred = requirePresent(SeatCredential.parse(`orseat1_${"A".repeat(20)}synthetic${"b".repeat(14)}`));
    const key = PeerProofKey.fromCredential(cred);
    const nonce = PeerProofNonce.fromBytes(Uint8Array.from({ length: 32 }, (_, i) => i));
    const lookup = (name: string) => (name === key.name() ? key : null);

    expect(peerProofRequest(key, nonce)).toEqual({ key: key.name(), nonce: nonce.hex });
    expect(answerPeerProof({ key: key.name(), nonce: nonce.hex }, ENDS, lookup)).toEqual({
      kind: "proven",
      proof: key.answer(nonce, ENDS),
    });
    expect(answerPeerProof({ key: "0".repeat(64), nonce: nonce.hex }, ENDS, lookup)).toEqual({
      kind: "unknown-credential",
    });
    expect(answerPeerProof({ key: "short", nonce: nonce.hex }, ENDS, lookup)).toEqual({
      kind: "malformed",
    });
    expect(answerPeerProof(null, ENDS, lookup)).toEqual({
      kind: "malformed",
    });
    expect(answerPeerProof({ key: key.name(), nonce: nonce.hex }, null, lookup)).toEqual({
      kind: "no-connection",
    });
  });

  it("peerProofVerdict evaluates transport-neutral PeerProofResponse outcomes without HTTP status numbers", () => {
    const cred = requirePresent(SeatCredential.parse(`orseat1_${"A".repeat(20)}synthetic${"b".repeat(14)}`));
    const key = PeerProofKey.fromCredential(cred);
    const nonce = PeerProofNonce.fromBytes(Uint8Array.from({ length: 32 }, (_, i) => i + 1));
    const validProof = key.answer(nonce, ENDS);

    expect(peerProofVerdict({ kind: "answered", proof: validProof }, key, nonce, ENDS)).toEqual({
      kind: "proven",
    });
    expect(peerProofVerdict({ kind: "answered", proof: "0".repeat(64) }, key, nonce, ENDS)).toEqual({
      kind: "failed",
    });
    expect(peerProofVerdict({ kind: "route-absent" }, key, nonce, ENDS)).toEqual({
      kind: "route-absent",
    });
    expect(peerProofVerdict({ kind: "unknown-credential" }, key, nonce, ENDS)).toEqual({
      kind: "unknown-credential",
    });
    expect(peerProofVerdict({ kind: "rejected" }, key, nonce, ENDS)).toEqual({
      kind: "failed",
    });
  });

  it("HTTP wire adapter owns /api/peer-proof and translates every server and client status/body faithfully", () => {
    expect(PEER_PROOF_PATH).toBe("/api/peer-proof");

    // Request decoding: only non-array JSON objects pass through to domain.
    expect(decodePeerProofHttpRequest(null)).toBeNull();
    expect(decodePeerProofHttpRequest([1])).toBeNull();
    expect(decodePeerProofHttpRequest("not-an-object")).toBeNull();
    expect(decodePeerProofHttpRequest({ key: "k", nonce: "n" })).toEqual({ key: "k", nonce: "n" });

    // Server reply encoding: exact wire status & body for every domain outcome.
    expect(encodePeerProofHttpReply({ kind: "proven", proof: "a".repeat(64) })).toEqual({
      status: 200,
      body: { proof: "a".repeat(64) },
    });
    expect(encodePeerProofHttpReply({ kind: "no-connection" })).toEqual({
      status: 400,
      body: { error: PEER_PROOF_NO_CONNECTION },
    });
    expect(encodePeerProofHttpReply({ kind: "malformed" })).toEqual({
      status: 400,
      body: { error: PEER_PROOF_MALFORMED },
    });
    expect(encodePeerProofHttpReply({ kind: "unknown-credential" })).toEqual({
      status: 403,
      body: { error: PEER_PROOF_UNKNOWN_KEY },
    });

    // Client response decoding: exact wire status & body translation.
    expect(decodePeerProofHttpResponse(404, {})).toEqual({ kind: "route-absent" });
    expect(decodePeerProofHttpResponse(404, null)).toEqual({ kind: "route-absent" });
    expect(decodePeerProofHttpResponse(403, { error: PEER_PROOF_UNKNOWN_KEY })).toEqual({
      kind: "unknown-credential",
    });
    expect(decodePeerProofHttpResponse(403, { error: "other-error" })).toEqual({ kind: "rejected" });
    expect(decodePeerProofHttpResponse(403, null)).toEqual({ kind: "rejected" });
    expect(decodePeerProofHttpResponse(403, ["peer-proof-unknown-key"])).toEqual({ kind: "rejected" });
    expect(decodePeerProofHttpResponse(200, { proof: "b".repeat(64) })).toEqual({
      kind: "answered",
      proof: "b".repeat(64),
    });
    expect(decodePeerProofHttpResponse(200, null)).toEqual({ kind: "rejected" });
    expect(decodePeerProofHttpResponse(200, ["b".repeat(64)])).toEqual({ kind: "rejected" });
    expect(decodePeerProofHttpResponse(400, { error: PEER_PROOF_MALFORMED })).toEqual({ kind: "rejected" });
    expect(decodePeerProofHttpResponse(500, {})).toEqual({ kind: "rejected" });
    expect(decodePeerProofHttpResponse(0, null)).toEqual({ kind: "rejected" });
  });
});
