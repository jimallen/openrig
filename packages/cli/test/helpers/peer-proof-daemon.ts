// workspaces-9rjou: a fake daemon's side of the peer proof, for tests whose loopback listener stands in for the daemon that minted the
// seat credential. Before it sends a seat credential, the client asks POST /api/peer-proof { key, nonce } on that connection; this answers
// as the real daemon does (routes/peer-proof.ts), computed here from node:crypto and the wire format, not from the code under test.
import { createHash, createHmac } from "node:crypto";
import type http from "node:http";

export const PEER_PROOF_PATH = "/api/peer-proof";

const plain = (address: string | undefined): string => (address ?? "").replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/, "");

/** Handle the request when it is a peer-proof request: answer it for `credential` and return true. Any other request: return false. */
export function answersPeerProof(request: http.IncomingMessage, response: http.ServerResponse, credential: string): boolean {
  if (request.url !== PEER_PROOF_PATH) return false;
  const key = createHash("sha256").update(credential).digest();
  const socket = request.socket;
  const ends = `client=${plain(socket.remoteAddress)}:${String(socket.remotePort)}\nserver=${plain(socket.localAddress)}:${String(socket.localPort)}`;
  let body = "";
  request.on("data", (chunk: Buffer) => { body += chunk.toString(); });
  request.on("end", () => {
    const asked = JSON.parse(body) as { key?: string; nonce?: string };
    if (asked.key !== createHash("sha256").update(key).digest("hex")) {
      response.writeHead(403, { "content-type": "application/json" }).end('{"error":"peer-proof-unknown-key"}');
      return;
    }
    const proof = createHmac("sha256", key).update(`openrig-peer-proof/1\nnonce=${asked.nonce ?? ""}\n${ends}`).digest("hex");
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ proof }));
  });
  return true;
}

/** Answer a peer-proof request with 404, as a daemon without the proof route does, so the one-release socket-owner fallback decides. */
export function lacksPeerProofRoute(request: http.IncomingMessage, response: http.ServerResponse): boolean {
  if (request.url !== PEER_PROOF_PATH) return false;
  request.resume();
  response.writeHead(404, { "content-type": "application/json" }).end('{"error":"not found"}');
  return true;
}
